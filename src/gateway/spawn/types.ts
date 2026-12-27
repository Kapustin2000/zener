// Shared types of the spawn module (agent-file.ts and its callers).

/** One agent definition handed to the engine as a file (typically an AGENT.md file). */
export type AgentDefinition = {
  /** Display name: frontmatter `canonical_name`, else the AGENT.md parent directory, else the file stem. */
  name: string;
  /** Full file content; the engine wraps it with its own preamble and leaf-report footer. */
  body: string;
  /** sha256 hex of the file bytes — pinned into spawn evidence. */
  definitionHash: string;
  /** Absolute real path of the file that was read. */
  sourcePath: string;
  /** Frontmatter `agent_id` (agent identity, e.g. AGENT-12A855A0), when present. */
  agentId?: string;
};
