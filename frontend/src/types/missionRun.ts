/** Mirrors backend/src/types/missionRun.ts. */
export type MissionRunStatus = "idle" | "running" | "waiting_approval" | "waiting_guidance" | "blocked";

export interface MissionRunState {
  missionId: string;
  status: MissionRunStatus;
  workOrderId?: string;
  /** Orders whose Retry or note waits its turn in the run that's going. */
  queuedWorkOrderIds?: string[];
  reason?: string;
  startedAt?: number;
  updatedAt: number;
}

export type MissionStreamEvent =
  | { type: "run_state"; run: MissionRunState }
  | { type: "chunk"; workOrderId?: string; content: string; replay?: boolean }
  | { type: "tool_output"; executionId: string; content: string }
  /** `resource` is a store name (work-orders, executions, findings, assets, activity,
   * orchestrator-tasks, reports, scans, mission), or "*" after a reconnect, when anything may have
   * changed while the stream was down. */
  | { type: "changed"; resource: string };
