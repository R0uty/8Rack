/**
 * The status rules every long-running record shares, in one place: executions, Orchestrator tasks,
 * work orders and scan runs. Most race and stuck-"running" bugs came from each service settling its own
 * statuses: a cancel landing as a run finished, then the finish overwriting "cancelled" with
 * "completed"; a record left "running" after a restart with nothing driving it.
 *
 * - `final`: once there, a record stays there. A later move is refused (and logged), so the first
 *   settle wins. `reopen` lists the only ways back out.
 * - `live`: statuses that only an in-process driver moves on from. After a restart nothing will, so
 *   each store's loader settles them through `recoverInterrupted`.
 */
import type { ExecutionStatus } from "../types/execution.js";
import type { ScanRunStatus } from "../types/scanner.js";
import type { WorkOrderStatus } from "../types/workOrder.js";
import type { TaskStatus } from "./orchestrator/types.js";

export interface Lifecycle<S extends string> {
  /** For the log line a refused move writes. */
  name: string;
  live: readonly S[];
  final: readonly S[];
  reopen?: { readonly [K in S]?: readonly S[] };
}

export const EXECUTION_LIFECYCLE: Lifecycle<ExecutionStatus> = {
  name: "execution",
  live: ["running"],
  final: ["completed", "rejected", "cancelled", "failed"],
};

export const TASK_LIFECYCLE: Lifecycle<TaskStatus> = {
  name: "task",
  live: ["running"],
  final: ["completed", "failed", "cancelled", "max_executions_reached", "max_time_reached"],
  // continueTask: a human sends a completed task a follow-up.
  reopen: { completed: ["running"] },
};

export const WORK_ORDER_LIFECYCLE: Lifecycle<WorkOrderStatus> = {
  name: "work order",
  live: ["running"],
  final: ["completed", "failed", "cancelled"],
};

export const SCAN_LIFECYCLE: Lifecycle<ScanRunStatus> = {
  name: "scan",
  live: ["running"],
  final: ["completed", "cancelled"],
};

export function isFinal<S extends string>(lifecycle: Lifecycle<S>, status: S): boolean {
  return lifecycle.final.includes(status);
}

/**
 * Sets `record.status` to `to` unless the record has already settled. True when the record is now at
 * `to` (a move to the status it already has counts); false, with the record unchanged, when it was
 * refused.
 */
export function moveTo<S extends string>(lifecycle: Lifecycle<S>, record: { status: S }, to: S): boolean {
  const from = record.status;
  if (from === to) return true;
  if (isFinal(lifecycle, from) && !lifecycle.reopen?.[from]?.includes(to)) {
    console.warn(`[status] ${lifecycle.name}: ${from} -> ${to} refused, it has already settled`);
    return false;
  }
  record.status = to;
  return true;
}

/** At load: hands a record still in a `live` status to `settle`, since the process that drove it is gone. */
export function recoverInterrupted<S extends string, R extends { status: S }>(
  lifecycle: Lifecycle<S>,
  record: R,
  settle: (record: R) => void,
): R {
  if (lifecycle.live.includes(record.status)) settle(record);
  return record;
}
