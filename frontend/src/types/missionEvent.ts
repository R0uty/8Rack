export type MissionEventType =
  | "mission_created"
  | "mission_status_changed"
  | "asset_discovered"
  | "asset_removed"
  | "work_order_created"
  | "work_order_started"
  | "work_order_completed"
  | "work_order_failed"
  | "work_order_cancelled"
  | "finding_created"
  | "finding_status_changed"
  | "finding_validated"
  | "report_generated"
  | "report_status_changed"
  | "scope_blocked"
  | "tool_auto_approved";

export interface MissionEvent {
  id: string;
  missionId: string;
  type: MissionEventType;
  summary: string;
  createdAt: number;
  meta?: Record<string, unknown>;
}
