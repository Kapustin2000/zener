import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export type CodexBudgetResult =
  | { status: 'available'; primaryUsedPercent: number; secondaryUsedPercent: number }
  | { status: 'unavailable'; reason: 'auth_missing' | 'invalid_response' | 'request_failed' };

export type UsageFetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

/** Reads local Codex credentials and checks account windows; secrets are never returned or logged. */
export async function readCodexBudget(options: { authPath?: string; fetchUsage?: UsageFetch; timeoutMs?: number } = {}): Promise<CodexBudgetResult> {
  let access: unknown; let accountId: unknown;
  try {
    const file = options.authPath ?? path.join(os.homedir(), '.pi', 'agent', 'auth.json');
    const auth = JSON.parse(await readFile(file, 'utf8')) as { 'openai-codex'?: { access?: unknown; accountId?: unknown } };
    access = auth['openai-codex']?.access; accountId = auth['openai-codex']?.accountId;
  } catch { return { status: 'unavailable', reason: 'auth_missing' }; }
  if (typeof access !== 'string' || !access || typeof accountId !== 'string' || !accountId) return { status: 'unavailable', reason: 'auth_missing' };

  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const fetcher = options.fetchUsage ?? (globalThis.fetch as unknown as UsageFetch);
    const request = (async () => {
      const response = await fetcher('https://chatgpt.com/backend-api/wham/usage', {
        headers: { Authorization: `Bearer ${access}`, 'ChatGPT-Account-Id': accountId }, signal: controller.signal,
      });
      if (!response.ok) throw new Error('usage request failed');
      return await response.json() as { rate_limit?: { primary_window?: { used_percent?: unknown }; secondary_window?: { used_percent?: unknown } } };
    })();
    const body = await Promise.race([request, new Promise<never>((_, reject) => {
      timeout = setTimeout(() => { controller.abort(); reject(new Error('usage request timed out')); }, options.timeoutMs ?? 5000);
    })]);
    const primary = body.rate_limit?.primary_window?.used_percent;
    const secondary = body.rate_limit?.secondary_window?.used_percent;
    if (typeof primary !== 'number' || !Number.isFinite(primary) || typeof secondary !== 'number' || !Number.isFinite(secondary)) return { status: 'unavailable', reason: 'invalid_response' };
    return primary < 85 && secondary < 90
      ? { status: 'available', primaryUsedPercent: primary, secondaryUsedPercent: secondary }
      : { status: 'unavailable', reason: 'request_failed' };
  } catch { return { status: 'unavailable', reason: 'request_failed' }; }
  finally { if (timeout !== undefined) clearTimeout(timeout); }
}
