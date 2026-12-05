/** Mirror of backend/src/types/mcp.ts. */
export type McpServerState = "checking" | "online" | "error" | "misconfigured";

export interface McpToolInfo {
  /** The catalog id 8Rack assigns - `<serverId>.<name>` - used to toggle the tool and by agents. */
  id: string;
  name: string;
  /** The server's own text - untrusted, and capped in length by the backend. */
  description: string;
  /** Discovered tools start disabled; a human enables each one before an agent can call it. */
  enabled: boolean;
  /** Whether a human approves each run first. Off by default for passive lookups and read-only
   * workspace tools; with it off, an agent's request runs at once (scope is still checked). */
  requiresApproval: boolean;
  /** Whether the scanning host has the tool installed; absent when the server doesn't say. */
  installed?: boolean;
  sourceAddress?: string;
}

export interface McpServerStatus {
  id: string;
  url: string;
  /** True for the server named by MCP_RAG_SERVER, which serves the knowledge base. */
  knowledgeBase: boolean;
  state: McpServerState;
  error?: string;
  tools: McpToolInfo[];
  skippedTools: number;
  checkedAt: number | null;
}
