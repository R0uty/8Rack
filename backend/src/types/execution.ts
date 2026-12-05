/** A tool run: the request an agent or scan profile makes, and the record of it being approved, run on
 * a tool server and settled (services/toolManager.ts). */

/** The standardized Tool Request format. */
export interface ToolRequestBody {
  tool: string;
  arguments: string[];
  missionId: string;
  /** write_file's content, sent to the tool server beside the arguments. */
  stdin?: string;
  /** Set by the Orchestrator (from OrchestratorTask.agentId) when a request is agent-driven - absent
   * for a scan profile step or a direct request. Carried through onto the resulting ExecutionRecord. */
  agentId?: string;
}

/** The tool server an execution runs on (services/mcpClient.ts). See toolManager.ts#runMcpRecord. */
export interface McpExecution {
  serverId: string;
  /** The tool's name on the server (e.g. "nmap") - distinct from the catalog id ("tools.nmap"). Also
   * the key findings ingestion parses the output under, so an MCP nmap feeds the nmap parser. */
  toolName: string;
}

export interface ExecutionResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  executionTimeMs: number;
  success: boolean;
  timedOut: boolean;
  cancelled: boolean;
  /** True if stdout or stderr was truncated at the output size limit. */
  truncated: boolean;
  /** Set only on records from the removed local executor's json/lines parsers. */
  parsedOutput?: unknown;
}

export type ExecutionStatus =
  | "pending_confirmation"
  | "running"
  | "completed"
  | "rejected"
  | "cancelled"
  | "failed";

export interface ExecutionRecord {
  id: string;
  missionId: string;
  toolId: string;
  /** The agent that requested this execution, if any - see ToolRequestBody.agentId. */
  agentId?: string;
  arguments: string[];
  /** Human-readable resolved command, e.g. "[mcp:tools] nmap -sV -A 127.0.0.1". */
  resolvedCommand: string;
  cwd: string;
  status: ExecutionStatus;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  /** Set when the mission has scope configured but no target-shaped token could be found in this
   * execution's arguments - scope was NOT checked (as opposed to checked-and-clear), shown to the
   * human before they confirm. A clear violation blocks the request outright instead (see
   * services/scopeMatcher.ts#checkScope's "out_of_scope" verdict), so this only ever appears
   * alongside "pending_confirmation" or later. */
  scopeWarning?: string;
  /** The address the tool server said its scans leave from when this was requested (TOOLS_SOURCE_ADDRESS). */
  sourceAddress?: string;
  /** The tool server it runs on. Optional only because records from before every tool ran on a tool
   * server (local processes) can still be in a mission's history. */
  mcp?: McpExecution;
  result?: ExecutionResult;
  error?: string;
}
