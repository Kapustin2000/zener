// Module-local types for the harness-report pi extension.
//
// The minimal structural subset of pi 0.83.0's ExtensionAPI this extension
// uses, transcribed from the installed package's
// dist/core/extensions/types.d.ts (SessionStartEvent, AfterProviderResponseEvent,
// ExtensionContext.sessionManager/model/thinkingLevel, getThinkingLevel).
// Declared here rather than imported from `@earendil-works/pi-coding-agent`
// because that package is installed globally with pi, not in this repo's
// node_modules, so the repo typecheck cannot resolve it. pi's loader passes
// the real ExtensionAPI, which satisfies this shape.

export interface SessionStartEvent {
  type: 'session_start';
  reason: 'startup' | 'reload' | 'new' | 'resume' | 'fork';
  previousSessionFile?: string;
}

export interface AfterProviderResponseEvent {
  type: 'after_provider_response';
  status: number;
  headers: Record<string, string>;
}

export interface TurnStartEvent {
  type: 'turn_start';
  turnIndex: number;
  timestamp: number;
}

export interface TurnEndEvent {
  type: 'turn_end';
  turnIndex: number;
  message: unknown;
  toolResults: Array<{ toolName?: string; isError?: boolean }>;
}

export interface AgentEndEvent {
  type: 'agent_end';
  messages: unknown[];
}

export interface SessionShutdownEvent {
  type: 'session_shutdown';
  reason: 'quit' | 'reload' | 'new' | 'resume' | 'fork';
  targetSessionFile?: string;
}

export interface HookContext {
  sessionManager: { getSessionId(): string };
  model: { provider: string; id: string } | undefined;
  thinkingLevel?: string;
}

export interface HarnessReportPi {
  on(event: 'session_start', handler: (event: SessionStartEvent, ctx: HookContext) => Promise<void> | void): void;
  on(event: 'after_provider_response', handler: (event: AfterProviderResponseEvent, ctx: HookContext) => Promise<void> | void): void;
  on(event: 'turn_start', handler: (event: TurnStartEvent, ctx: HookContext) => Promise<void> | void): void;
  on(event: 'turn_end', handler: (event: TurnEndEvent, ctx: HookContext) => Promise<void> | void): void;
  on(event: 'agent_end', handler: (event: AgentEndEvent, ctx: HookContext) => Promise<void> | void): void;
  on(event: 'session_shutdown', handler: (event: SessionShutdownEvent, ctx: HookContext) => Promise<void> | void): void;
  appendEntry<T = unknown>(customType: string, data?: T): void;
  getThinkingLevel(): string;
}
