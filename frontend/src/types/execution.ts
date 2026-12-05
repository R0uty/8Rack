/** Mirrors backend/src/types/execution.ts. */

export interface ExecutionResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  executionTimeMs: number;
  success: boolean;
  timedOut: boolean;
  cancelled: boolean;
  truncated: boolean;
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
  toolId: string;
  agentId?: string;
  arguments: string[];
  resolvedCommand: string;
  cwd: string;
  status: ExecutionStatus;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  scopeWarning?: string;
  sourceAddress?: string;
  result?: ExecutionResult;
  error?: string;
}
