// Schema-less table map for the typed Kysely builder. The generated `DB` type
// (src/store/generated/kysely-types.ts) only has the literal, schema-QUALIFIED keys
// ("taskmgr.task", fixed at the default schema name), because that's what's actually in
// the database today. But ZENER_TASKMGR_SCHEMA is runtime-configurable (a disposable schema per
// test), and Kysely's `.withSchema(schema)` only prefixes UNqualified table names — it can't
// re-qualify an already-schema-prefixed key. So this file re-exports the same row types under
// their bare table names, and schema.ts's `taskmgrTrx()` is the one place that casts a
// `Transaction<Database>` to `QueryCreator<TaskmgrDB>` and calls `.withSchema(schema)` on it.
// The cast is safe: TDB is purely a compile-time generic — `.withSchema()` only changes how
// table identifiers are printed into SQL, never which columns/types are checked.
import type { DB } from '#src/store/generated/kysely-types.ts';

// Exported type inventory: TaskmgrDB is internal to this module; EntityListFilters is
// consumed outside it (gateway/taskmgr/read-entity.ts and repositories/registry-kysely.ts);
// TaskDependencyKind is consumed outside it (gateway/taskmgr/task-dependencies.ts).
export type EntityListFilters = {
  productId?: string | undefined;
  projectId?: string | undefined;
  prdId?: string | undefined;
  epicId?: string | undefined;
  storyId?: string | undefined;
  status?: string | undefined;
  priority?: string | undefined;
};

export type TaskDependencyKind = 'ordinary' | 'contract';

export type TaskmgrDB = {
  projects: DB['projects'];
  prds: DB['prds'];
  epics: DB['epics'];
  stories: DB['stories'];
  tasks: DB['tasks'];
  task_dependencies: DB['task_dependencies'];
  task_state_events: DB['task_state_events'];
  // v8 single-schema consolidation put identity_values in the SAME physical schema as the
  // entity tables above (schema-v8-target-ddl.md §23); it must be reached through the same
  // `.withSchema(schema)` scoping as everything else here, never through the connection's
  // bare default search_path (see identity.ts's header for why the old unscoped access was a
  // production-schema-guard hazard under a disposable test schema).
  identity_values: DB['identity_values'];
  // Structured, template-validated entity content.

};
