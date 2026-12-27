import type { CommandContext, CommandResult } from '#cli/context.ts';
type TaskmgrFlags = Record<string, string | boolean>;
type TaskmgrParse = { ok: true; parsed: { flags: TaskmgrFlags } } | { ok: false; error: string };
function parseFlags(argv:readonly string[], opts:{value:string[],boolean:string[]}){const flags:any={}; for(let i=0;i<argv.length;i++){const a=argv[i]!; if(!a.startsWith('--')) continue; const raw=a.slice(2); const equals=raw.indexOf('='); const n=equals<0?raw:raw.slice(0,equals); if(opts.boolean.includes(n)){if(equals>=0)return {ok:false,error:`flag --${n} does not take a value`};flags[n]=true;continue;} if(!opts.value.includes(n)) return {ok:false,error:`unknown flag --${n}`}; const v=equals>=0?raw.slice(equals+1):argv[++i]; if(v===undefined||v.startsWith('--'))return {ok:false,error:`flag --${n} requires a value`}; flags[n]=v;} return {ok:true,parsed:{flags}};}
import { Db } from '../../../../src/store/index.ts';
import { createEntity } from '../../../../src/gateway/taskmgr/create-entity.ts';
import { amendText, amendParent } from '../../../../src/gateway/taskmgr/amend-description.ts';
import { softDeleteProject } from '../../../../src/gateway/taskmgr/soft-delete-project.ts';
import { listEntity, showEntity } from '../../../../src/gateway/taskmgr/read-entity.ts';
import { cancelTask, uncancelTask } from '../../../../src/gateway/taskmgr/cancel-task.ts';
import { transitionTask } from '../../../../src/gateway/taskmgr/transition-task.ts';
import { transitionEntity } from '../../../../src/gateway/taskmgr/transition-entity.ts';
import { taskmgrSchema } from '../../../../src/store/repositories/taskmgr/schema.ts';
import { listTaskStateEventsForEntity } from '../../../../src/store/repositories/taskmgr/task-state-event.ts';
import { createTaskCreateGuard } from '../../../../src/gateway/taskmgr/create-guard.ts';
import { resolveRoute, OWNER_EXCEPTION_REFUSAL } from '../../../../src/orchestration/dispatch/routing/policy.ts';
import { readFile } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Recorder } from '../../../../src/orchestration/core/recorder.ts';
import { catchUpProjectorFor } from '../../../../src/gateway/taskmgr/projector.ts';
import { newTaskmgrEventId } from '../../../../src/gateway/taskmgr/ids.ts';
import { parseContentFile, validateContent, type EntityContent } from '../../../../src/gateway/taskmgr/content.ts';
import { addTaskDependency, getTaskDependencies, removeTaskDependency } from '../../../../src/gateway/taskmgr/task-dependencies.ts';
const levels=['product','project','prd','epic','story','task'];
// 'store' is a GLOBAL flag consumed by cli/harness.ts main() before dispatch (it resolves
// ctx.storeRoot / composes the evidence store); it is never re-read here. It stays in the
// argv this command sees (main() does not strip global flags from commandArgv, since several
// other commands — wave.ts, run.ts — distinguish "no --store passed" from "--store passed" to
// decide product-registry resolution). Listing it here just makes taskmgr's own parser accept
// and ignore it, matching every other command's VALUE_FLAGS list, instead of rejecting it as
// unknown (bug: `harness planning product create --store <path>` / any `taskmgr` verb failed with
// "unknown flag --store").
export const TASKMGR_FLAG_SPEC = {
  value: ['product-id','repository-path','state-root','remote','status','actor','source-event-id','project-id','name','description','prd-id','problem','solution','success-criteria','out-of-scope','problem','solution','success-criteria','out-of-scope','epic-id','title','epic-absence-reason','task-id','story-id','task-card','priority','to','from','detail','reason','limit','since','required-provider','required-model','required-thinking','owned-paths','check-command-json','reversibility','estimated-cost','depends-on-task-id','kind','content-file','content-problem','content-solution','content-success-criteria','content-out-of-scope','content-what','content-why','content-done','content-acceptance-criteria','content-owned-paths','owner-exception'],
  boolean: ['json','help'],
} as const;
const val=[...TASKMGR_FLAG_SPEC.value];
const bool=[...TASKMGR_FLAG_SPEC.boolean];
// The guard is intentionally process-local, matching its in-memory budget.
const taskCreateGuard=createTaskCreateGuard();
function output(ctx:CommandContext, data:any, json:boolean){if(json)ctx.stdout(JSON.stringify(data)); else if(Array.isArray(data)){if(!data.length)ctx.stdout('outcome=no_records reason=NO_RECORDS'); else data.forEach(x=>ctx.stdout(Object.entries(x).map(([k,v])=>`${k}=${v===null?'UNKNOWN':String(v)}`).join(' ')));} else ctx.stdout(Object.entries(data).map(([k,v])=>`${k}=${v===null?'UNKNOWN':typeof v==='object'?JSON.stringify(v):String(v)}`).join(' '));}

// Narrows a flag value from `TaskmgrFlags` (`string | boolean`, since VALUES and BOOLS share
// one parse result) down to `string | undefined`. Only ever called on keys that are in `val`
// (never `bool`), so `v` is never actually a boolean here; the throw is the same crash the old
// code already hit implicitly (e.g. `value.trim()` on a boolean threw `TypeError: value.trim is
// not a function`), just raised explicitly and earlier.
function asStr(v: string | boolean | undefined): string | undefined {
  if (typeof v === 'boolean') throw new Error('internal error: expected a string flag value, got boolean');
  return v;
}
/** Same as `asStr`, but for a call site that has already validated `v` is present. */
function reqStr(v: string | boolean | undefined, flag: string): string {
  const s = asStr(v);
  if (s === undefined) throw new Error(`internal error: missing required flag --${flag}`);
  return s;
}
/**
 * `createEntity`/`transitionTask` (application/taskmgr) take `Record<string, string | undefined>`
 * fields. `f`'s only non-string values are the `json`/`help` boolean flags, which neither reads
 * by key, so dropping non-string entries here changes nothing observable — it only satisfies the
 * narrower parameter type.
 */
async function toEntityFields(f: TaskmgrFlags, kind?: string): Promise<Record<string, string | undefined> & { content?: EntityContent }> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(f)) if (typeof v === 'string') out[k] = v;
  const content: EntityContent = {};
  if (f['content-file'] !== undefined) {
    if (!kind || kind === 'product' || kind === 'project') throw new Error('CONTENT_UNSUPPORTED');
    const text = await readFile(reqStr(f['content-file'], 'content-file'), 'utf8');
    Object.assign(content, parseContentFile(text));
  }
  for (const [key, value] of Object.entries(f)) if (key.startsWith('content-') && key !== 'content-file' && typeof value === 'string') content[key.slice(8)] = value;
  if (Object.keys(content).length) return { ...out, content: validateContent(kind as 'prd'|'epic'|'story'|'task', content) } as Record<string, string | undefined> & { content?: EntityContent };
  return out;
}

const THINKING = new Set(['low', 'medium', 'high']);
const REVERSIBILITY = new Set(['reversible', 'experimental', 'hard_to_reverse']);
// Leaf routing = the owner's explicit allowlist (policy.ts LEAF_ROUTE_ALLOWLIST).
// --owner-exception is NOT checked here: the single authoritative refusal is the
// dispatch-level check right after flag parsing (task create/amend, before any Store
// write), which also covers amend paths this function never sees (e.g. a text-only
// task amend). resolveRoute below stays exception-free by design (policy.ts: no
// owner-exception path exists for leaf routing).
async function validateTaskRoute(f: TaskmgrFlags): Promise<{ error?: string }> {
  const provider = asStr(f['required-provider']);
  const model = asStr(f['required-model']);
  const thinking = asStr(f['required-thinking']);
  if (provider === undefined || model === undefined || thinking === undefined) return {};
  const route = resolveRoute({ provider, model, thinking });
  if (!route.ok) return { error: route.error };
  return {};
}
// Matches the `product_registry` table's CHECK constraint exactly (registry-sql.ts) — an
// explicit --status the constraint would reject is caught here as a usage error (exit 2)
// instead of surfacing as an opaque database failure (TASK cli-bugs.2).
const PRODUCT_STATUS = new Set(['active', 'paused', 'disabled']);
function validateOwnedPathsFlag(f: TaskmgrFlags): string | undefined {
  const ownedPaths = asStr(f['owned-paths']);
  if (ownedPaths === undefined) return undefined;
  const paths = ownedPaths.split(',').map((path: string) => path.trim());
  if (!paths.length || paths.length > 100 || paths.some((path: string) => !path || path.length > 512 || /[\u0000-\u001f\u007f]/.test(path) || path.startsWith('/') || path.split('/').includes('..'))) return 'invalid --owned-paths (expected up to 100 relative paths, comma-separated)';
  f['owned-paths'] = paths.join(',');
  return undefined;
}
function validateTaskGraphFlags(f: TaskmgrFlags): string | undefined {
  const routeKeys = ['required-provider', 'required-model', 'required-thinking', 'reversibility'];
  const routeCount = routeKeys.filter((key) => f[key] !== undefined).length;
  if (routeCount !== 0 && routeCount !== routeKeys.length) return 'routing metadata requires --required-provider --required-model --required-thinking --reversibility';
  for (const key of ['required-provider', 'required-model']) {
    const value = asStr(f[key]);
    if (value !== undefined && (!value.trim() || value.length > 200 || /[\u0000-\u001f\u007f]/.test(value))) return `invalid --${key}`;
  }
  const requiredThinking = asStr(f['required-thinking']);
  if (requiredThinking !== undefined && !THINKING.has(requiredThinking)) return '--required-thinking must be low, medium, or high';
  const reversibility = asStr(f.reversibility);
  if (reversibility !== undefined && !REVERSIBILITY.has(reversibility)) return '--reversibility must be reversible, experimental, or hard_to_reverse';
  const ownedPathsError = validateOwnedPathsFlag(f);
  if (ownedPathsError) return ownedPathsError;
  const estimatedCost = asStr(f['estimated-cost']);
  if (estimatedCost !== undefined) {
    if (!/^\d+(?:\.\d{1,6})?$/.test(estimatedCost) || Number(estimatedCost) > 99999999999999.999999) return '--estimated-cost must be a non-negative decimal with at most 6 fractional digits';
  }
  const checkCommandJson = asStr(f['check-command-json']);
  if (checkCommandJson !== undefined) {
    let parsed: unknown;
    try { parsed = JSON.parse(checkCommandJson); }
    catch { return '--check-command-json must be valid JSON'; }
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.some((part: unknown) => typeof part !== 'string')) {
      return '--check-command-json must be a non-empty JSON array of strings';
    }
  }
  return undefined;
}

export async function taskmgr(ctx:CommandContext):Promise<CommandResult>{
  const p=ctx.argv[0]; const action=ctx.argv[1];
  if(!p||!levels.includes(p)||!action){ctx.stderr('taskmgr: usage requires <product|project|prd|epic|story|task> <create|list|show|amend|delete|transition|cancel|uncancel|events|dependency>');return {exitCode:2};}
  const dependencyAction = p === 'task' && action === 'dependency';
  const dependencyVerb = dependencyAction ? ctx.argv[2] : undefined;
  const parsed=parseFlags(ctx.argv.slice(dependencyAction ? 3 : 2),{value:val,boolean:bool}) as TaskmgrParse;
  if(!parsed.ok){ctx.stderr(parsed.error);return {exitCode:2};}
  const f=parsed.parsed.flags; const json=f.json === true;
  if (dependencyAction && !['add', 'list', 'remove'].includes(dependencyVerb ?? '')) { ctx.stderr('task dependency requires <add|list|remove>'); return {exitCode:2}; }
  if(f['owner-exception']!==undefined&&p==='task'&&(action==='create'||action==='amend')){ctx.stderr(OWNER_EXCEPTION_REFUSAL);return {exitCode:3};}
  if(action==='create'&&!f.actor){ctx.stderr('missing --actor');return {exitCode:2};}
  if(action==='delete'&&p!=='project'){ctx.stderr('delete supports only project');return {exitCode:2};}
  if(action==='delete'&&(!f['project-id']||!f.actor)){ctx.stderr('project delete requires --project-id --actor');return {exitCode:2};}
  if(action==='create'&&p==='task'){const invalid=validateTaskGraphFlags(f);if(invalid){ctx.stderr(invalid);return {exitCode:2};} const routeValidation=await validateTaskRoute(f);if(routeValidation.error){ctx.stderr(routeValidation.error);return {exitCode:3};}}
  if(action==='amend'&&f['owned-paths']!==undefined){const invalid=validateOwnedPathsFlag(f);if(invalid){ctx.stderr(invalid);return {exitCode:2};}}
  if(action==='amend'&&p==='product'&&['repository-path','state-root','remote'].every(key=>f[key]===undefined)){ /* existing text amendment */ }
  if(action==='amend'&&p==='product'&&f['repository-path']!==undefined){const repo=reqStr(f['repository-path'],'repository-path'); if(!path.isAbsolute(repo)||!existsSync(repo)||!statSync(repo).isDirectory()||!existsSync(path.join(repo,'.git'))){ctx.stderr('PRODUCT_REPOSITORY_PATH_INVALID');return {exitCode:2};}}
  if(action==='amend'&&p==='product'&&f['remote']!==undefined&&f['repository-path']!==undefined){try{const origin=execFileSync('git',['-C',reqStr(f['repository-path'],'repository-path'),'remote','get-url','origin'],{encoding:'utf8'}).trim();if(origin!==reqStr(f.remote,'remote')){ctx.stderr('PRODUCT_REMOTE_MISMATCH');return {exitCode:2};}}catch{ctx.stderr('PRODUCT_REMOTE_MISMATCH');return {exitCode:2};}}
  if(action==='amend'&&p==='task'&&['required-provider','required-model','required-thinking'].some(key=>f[key]!==undefined)){
    const routeKeys=['required-provider','required-model','required-thinking'];
    if(routeKeys.some(key=>f[key]===undefined)){ctx.stderr('routing amendment requires --required-provider --required-model --required-thinking');return {exitCode:2};}
    const routeValidation=await validateTaskRoute(f);
    if(routeValidation.error){ctx.stderr(routeValidation.error);return {exitCode:3};}
  }
  if(action==='create'&&p==='product'&&f.status!==undefined&&!PRODUCT_STATUS.has(reqStr(f.status,'status'))){ctx.stderr('--status must be active, paused, or disabled');return {exitCode:2};}
  if(action==='show'&&!f[`${p}-id`]&&!(p==='task'&&f['task-id'])){ctx.stderr(`missing --${p}-id`);return {exitCode:2};}
  if(action==='amend' && (!f[`${p}-id`] || !f.actor)){ctx.stderr(`${p} amend requires --${p}-id --actor and a text field`);return {exitCode:2};}
  if(action==='amend' && p !== 'prd' && !f.description && !f.name && !f.title && f['owned-paths'] === undefined && f['repository-path'] === undefined && f['state-root'] === undefined && f.remote === undefined && !['required-provider','required-model','required-thinking'].some(key=>f[key]!==undefined) && !Object.keys(f).some(k=>k.startsWith('content-')) && !(p === 'epic' && (f['project-id'] || f['prd-id'])) && !(p === 'story' && (f['project-id'] || f['prd-id'] || f['epic-id']))){ctx.stderr(`${p} amend requires --${p}-id --description|--name|--title --actor or a parent link`);return {exitCode:2};}
  if(action==='amend' && p === 'prd' && !(['name','problem','solution','success-criteria','out-of-scope'].some((key) => f[key] !== undefined))){ctx.stderr('prd amend requires --prd-id --name|--problem|--solution|--success-criteria|--out-of-scope --actor');return {exitCode:2};}
  if(action==='transition'){
    const idFlag = p === 'task' ? 'task-id' : `${p}-id`;
    if(!f[idFlag]||!f.to||!f.actor){ctx.stderr(`${p} transition requires --${idFlag} --to --actor`);return {exitCode:2};}
  }
  if((action==='cancel'||action==='uncancel')&&p!=='task'){ctx.stderr(`${action} supports only task`);return {exitCode:2};}
  if((action==='cancel'||action==='uncancel')&&(!f['task-id']||!f.actor||f.reason===undefined)){ctx.stderr(`task ${action} requires --task-id --reason --actor`);return {exitCode:2};}
  if (dependencyAction && !f['task-id']) {ctx.stderr('task dependency requires --task-id');return {exitCode:2};}
  if (dependencyAction && dependencyVerb !== 'list' && (!f['depends-on-task-id'] || !f.kind)) {ctx.stderr('task dependency add/remove requires --task-id --depends-on-task-id --kind');return {exitCode:2};}
  if (dependencyAction && f.kind !== undefined && !['ordinary', 'contract'].includes(reqStr(f.kind,'kind'))) {ctx.stderr('--kind must be ordinary or contract');return {exitCode:2};}
  if(action==='create'&&p==='task'){const guard=taskCreateGuard.checkAndRecord({actor:asStr(f.actor),taskId:asStr(f['task-id'])}); if(!guard.allowed){output(ctx,{outcome:'refused',...guard.diagnostic},json);return {exitCode:3};}}
  let db: Db | undefined;
  try{
    db=new Db(); const kdb=db.kyselyDb; let data:any;
    if(action==='delete'){data=await softDeleteProject(db!,reqStr(f['project-id'],'project-id'),reqStr(f.actor,'actor'));}
    else if(action==='create'){const fields=await toEntityFields(f,p); data=await createEntity(db,p,fields);}
    else if(action==='list'){data=await listEntity(kdb,p,{productId:asStr(f['product-id']),projectId:asStr(f['project-id']),prdId:asStr(f['prd-id']),epicId:asStr(f['epic-id']),storyId:asStr(f['story-id']),status:asStr(f.status),priority:asStr(f.priority)},Math.min(Number(f.limit||1000),1000));}
    else if(action==='show'){const key=asStr(f[`${p}-id`])??asStr(f['task-id']); data=await showEntity(kdb,p,reqStr(key,`${p}-id`)); if(!data){data={outcome:'not_found',reason_code:`${p.toUpperCase()}_NOT_FOUND`,id:f[`${p}-id`]};}}
    else if(action==='amend'){
      const id = reqStr(f[`${p}-id`],`${p}-id`);
      if(p==='product'&&['repository-path','state-root','remote'].some(key=>f[key]!==undefined)){
        const current=await showEntity(kdb,'product',id); if(!current) throw Object.assign(new Error('PRODUCT_NOT_FOUND'),{policy:true});
        for(const [flag,field] of [['repository-path','repositoryPath'],['state-root','stateRoot'],['remote','remote']] as const){
          if(f[flag]===undefined) continue; const value=reqStr(f[flag],flag); if(current[field]===value) continue;
          const recorder=await Recorder.open(`taskmgr-product-${id}-${newTaskmgrEventId()}`,{agent_id:reqStr(f.actor,'actor'),host_id:'taskmgr-cli'}); let eventId:string;
          try{eventId=(await recorder.record({event_type:'entity_amended',payload:{entity_kind:'product',entity_id:id,field,old_value:typeof current[field]==='string'?current[field] as string:null,new_value:value,actor:reqStr(f.actor,'actor')}})).event_id;}finally{await recorder.close();}
          await catchUpProjectorFor(kdb,eventId); current[field]=value;
        }
        data=current;
      } else {
      const parentField = p === 'epic' ? (f['prd-id'] !== undefined ? 'prd' : f['project-id'] !== undefined ? 'project' : undefined) : p === 'story' ? (f['epic-id'] !== undefined ? 'epic' : f['prd-id'] !== undefined ? 'prd' : f['project-id'] !== undefined ? 'project' : undefined) : p === 'prd' && f['project-id'] !== undefined ? 'project' : undefined;
      if (p === 'task' && ['required-provider','required-model','required-thinking'].some(key=>f[key]!==undefined)) {
        const current = await showEntity(kdb, 'task', id);
        if (!current) throw Object.assign(new Error('TASK_NOT_FOUND'),{policy:true});
        if (!['proposed','ready','blocked'].includes(String(current.status))) throw Object.assign(new Error('TASK_ROUTING_AMENDMENT_CLOSED'),{policy:true});
        for (const [flag, field] of [['required-provider','requiredProvider'],['required-model','requiredModel'],['required-thinking','requiredThinking']] as const) {
          const value=reqStr(f[flag],flag); if(current[field]!==value) data=await amendText(db,p,id,field,value,reqStr(f.actor,'actor'));
        }
        if(data===undefined)data=current;
      } else if (parentField !== undefined) data=await amendParent(db,p as 'epic'|'story'|'prd',id,parentField as 'project'|'prd'|'epic',reqStr(f[`${parentField}-id`],`${parentField}-id`),reqStr(f.actor,'actor'));
      else {
        if (p === 'task' && f['owned-paths'] !== undefined) {
          const paths = reqStr(f['owned-paths'], 'owned-paths').split(',');
          data = await amendText(db, p, id, 'ownedPaths', JSON.stringify(paths), reqStr(f.actor,'actor'));
        } else {
        const contentKey = Object.keys(f).find(k => k.startsWith('content-'));
        if (contentKey) {
          const id = reqStr(f[`${p}-id`],`${p}-id`);
          const current = await showEntity(kdb,p,id); if (!current) throw Object.assign(new Error(`${p.toUpperCase()}_NOT_FOUND`),{policy:true});
          const prior = current.content && typeof current.content === 'object' ? current.content as Record<string,string> : {};
          const merged = {...prior, [contentKey.slice(8)]: reqStr(f[contentKey],contentKey)};
          await validateContent(p as 'prd'|'epic'|'story'|'task', merged);
          data=await amendText(db,p,id,'content',JSON.stringify(merged),reqStr(f.actor,'actor'));
        } else {
        const field = p === 'prd' ? (['name','problem','solution','success-criteria','out-of-scope'].find((key) => f[key] !== undefined)!) : (f.name !== undefined ? 'name' : f.title !== undefined ? 'title' : 'description');
        const value = reqStr(f[field], field);
        const canonicalField = field === 'success-criteria' ? 'successCriteria' : field === 'out-of-scope' ? 'outOfScope' : field;
        data=await amendText(db,p,id,canonicalField,value,reqStr(f.actor,'actor'));
        }
      }
      }
    }
    }
    else if(action==='transition'){const fields=await toEntityFields(f); const plain=Object.fromEntries(Object.entries(fields).filter(([k])=>k!=='content')); data=p==='task' ? await transitionTask(kdb,plain) : await transitionEntity(kdb,p as 'project'|'prd'|'epic'|'story',{...plain, [`${p}-id`]: asStr(f[`${p}-id`])});}
    else if(action==='cancel'){data=await cancelTask(kdb,{taskId:reqStr(f['task-id'],'task-id'),reason:asStr(f.reason),actor:reqStr(f.actor,'actor')});}
    else if(action==='uncancel'){data=await uncancelTask(kdb,{taskId:reqStr(f['task-id'],'task-id'),reason:asStr(f.reason),actor:reqStr(f.actor,'actor')});}
    else if(action==='events'&&p==='task'){data=await listTaskStateEventsForEntity(kdb,taskmgrSchema(),'task',reqStr(f['task-id'],'task-id'));}
    else if(dependencyAction){if(dependencyVerb==='add')data=await addTaskDependency(kdb,{taskId:reqStr(f['task-id'],'task-id'),dependsOnTaskId:asStr(f['depends-on-task-id']),kind:asStr(f.kind)});else if(dependencyVerb==='remove')data=await removeTaskDependency(kdb,{taskId:reqStr(f['task-id'],'task-id'),dependsOnTaskId:asStr(f['depends-on-task-id']),kind:asStr(f.kind)});else data=await getTaskDependencies(kdb,reqStr(f['task-id'],'task-id'));}
    else {ctx.stderr('unsupported taskmgr verb');return {exitCode:2};}
    output(ctx,data,json); return {exitCode:0};
  }catch(e){const err=e as any; const policy=err.policy||['TASK_NOT_FOUND','PARENT_NOT_FOUND','PROJECT_NOT_FOUND','EPIC_NOT_FOUND','STORY_NOT_FOUND','EMPTY_DESCRIPTION','DESCRIPTION_AMENDMENT_UNSUPPORTED','DUPLICATE','ILLEGAL_TRANSITION','FROM_STATUS_MISMATCH','CANCEL_REASON_REQUIRED','CANCEL_REASON_TOO_LONG','CANCEL_NOT_ALLOWED_FROM_STATUS','CANCEL_TASK_HAS_RUN','UNCANCEL_REASON_REQUIRED','UNCANCEL_REASON_TOO_LONG','UNCANCEL_NOT_CANCELLED','UNCANCEL_NO_LIFECYCLE_EVIDENCE','UNCANCEL_PRIOR_STATUS_UNKNOWN','UNKNOWN_EPIC_WITHOUT_ABSENCE_REASON','SUPPLIED_EPIC_WITH_ABSENCE_REASON','TASK_DEPENDENCY_SELF_EDGE','TASK_DEPENDENCY_INVALID_KIND','TASK_DEPENDENCY_TASK_ID_REQUIRED','TASK_DEPENDENCY_PREREQUISITE_ID_REQUIRED','TASK_ROUTING_AMENDMENT_CLOSED','PROJECT_NOT_FOUND','EPIC_NOT_FOUND','STORY_NOT_FOUND','PROJECT_HAS_NON_TERMINAL_CHILDREN','EPIC_HAS_NON_TERMINAL_CHILDREN','STORY_HAS_NON_TERMINAL_CHILDREN','INVALID_DETAIL','DESCRIPTION_AMENDMENT_REQUIRES_AMEND','PARENT_NOT_FOUND','PARENT_KIND_INCOMPATIBLE','PARENT_CROSS_PRODUCT','PARENT_CYCLE','UNKNOWN_CONTENT_SECTION:problem','UNKNOWN_CONTENT_SECTION:solution','UNKNOWN_CONTENT_SECTION:what','UNKNOWN_CONTENT_SECTION:why','UNKNOWN_CONTENT_SECTION:done','UNKNOWN_CONTENT_SECTION:acceptance-criteria','UNKNOWN_CONTENT_SECTION:owned-paths','CONTENT_SECTION_TOO_LARGE:problem','CONTENT_SECTION_TOO_LARGE:solution','CONTENT_SECTION_TOO_LARGE:what','CONTENT_SECTION_TOO_LARGE:why','CONTENT_SECTION_TOO_LARGE:done','CONTENT_SECTION_TOO_LARGE:acceptance-criteria','CONTENT_SECTION_TOO_LARGE:owned-paths'].includes(err.message) || String(err.message).startsWith('UNKNOWN_CONTENT_SECTION:') || String(err.message).startsWith('CONTENT_SECTION_TOO_LARGE:'); const quarantined=typeof err.reasonCode==='string'; const body={outcome:policy?'refused':'failure',reason_code:quarantined?err.reasonCode:(err.message||'DATABASE_FAILURE'),message:err.message||'DATABASE_FAILURE'}; output(ctx,body,json); return {exitCode:policy?3:1};}finally{if(db)await db.close();}
}
