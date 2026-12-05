/** MCP servers 8Rack connects to as a client - see services/mcpClient.ts and "Knowledge base and
 * MCP" in DEVELOPMENT.md. */

/**
 * - `checking`: configured, not answered yet (startup, or a check in progress for the first time)
 * - `online`: connected and listed its tools at `checkedAt`
 * - `error`: configured correctly, but the last check failed - unreachable, timed out, or rejected the token
 * - `misconfigured`: the `.env` entry itself is wrong, so 8Rack never tries to connect
 */
export type McpServerState = "checking" | "online" | "error" | "misconfigured";

export interface McpToolInfo {
  /** The catalog id 8Rack assigns this tool - `<serverId>.<name>`. What an agent (and the
   * Orchestrator's allowlist) refer to it by, kept distinct from the server's own `name` so two
   * servers offering a `nmap` tool don't collide. */
  id: string;
  name: string;
  /** The server's own text - untrusted, and capped in length. */
  description: string;
  /** A discovered tool starts disabled; a human enables it before any agent can call it. Persisted. */
  enabled: boolean;
  /** Whether a human approves each run first. Defaults to false for passive lookups and read-only
   * workspace tools (mcpClient.ts#NO_APPROVAL_BY_DEFAULT), true for everything else. Persisted. */
  requiresApproval: boolean;
  /** Whether the scanning host has the tool's executable, from the server's `8rack/installed` `_meta`
   * (mcp-servers/tools reports it on every list). Absent when the server doesn't say. */
  installed?: boolean;
  /** The address scans from this server leave from, from its `8rack/source-address` `_meta`
   * (mcp-servers/tools TOOLS_SOURCE_ADDRESS). Absent when the server doesn't say. */
  sourceAddress?: string;
}

export interface McpServerStatus {
  id: string;
  /** Empty when the entry was too malformed to find one. Never carries credentials - those are rejected. */
  url: string;
  /** True for the server named by MCP_RAG_SERVER, which 8Rack uses as its knowledge base. */
  knowledgeBase: boolean;
  state: McpServerState;
  error?: string;
  tools: McpToolInfo[];
  /** Tools the server offered that 8Rack won't list - a name outside the accepted characters, a duplicate,
   * or past the per-server cap. */
  skippedTools: number;
  checkedAt: number | null;
}
