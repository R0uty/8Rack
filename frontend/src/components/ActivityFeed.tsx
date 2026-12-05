import { useMemo, useState } from "react";
import { Activity } from "lucide-react";
import type { MissionEvent, MissionEventType } from "../types/missionEvent";
import { relativeTime } from "../lib/relativeTime";
import { GlassPanel, SELECT_CLASS, SkeletonRows, StatusPill, type Tone, Notice } from "./ui";

interface ActivityFeedProps {
  events: MissionEvent[];
  loading: boolean;
  error: string | null;
  /** The mission's work orders, to find the agent behind an event that names only its order. */
  workOrders?: { id: string; agentId: string }[];
  /** Show at most this many of the events that pass the filters. */
  limit?: number;
}

/** The agent behind an event: named in it, or the agent of the work order it's about. */
function agentOf(event: MissionEvent, workOrders: { id: string; agentId: string }[]): string | undefined {
  const meta = event.meta ?? {};
  if (typeof meta.agentId === "string") return meta.agentId;
  if (typeof meta.workOrderId === "string") return workOrders.find((w) => w.id === meta.workOrderId)?.agentId;
  return undefined;
}

const EVENT_TONE: Record<MissionEventType, Tone> = {
  mission_created: "neutral",
  mission_status_changed: "neutral",
  asset_discovered: "info",
  asset_removed: "neutral",
  work_order_created: "info",
  work_order_started: "info",
  work_order_completed: "primary",
  work_order_failed: "critical",
  work_order_cancelled: "neutral",
  finding_created: "info",
  finding_status_changed: "neutral",
  finding_validated: "primary",
  report_generated: "primary",
  report_status_changed: "neutral",
  scope_blocked: "critical",
  tool_auto_approved: "info",
};

const EVENT_LABEL: Record<MissionEventType, string> = {
  mission_created: "mission",
  mission_status_changed: "mission",
  asset_discovered: "asset",
  asset_removed: "asset",
  work_order_created: "work order",
  work_order_started: "work order",
  work_order_completed: "work order",
  work_order_failed: "work order",
  work_order_cancelled: "work order",
  finding_created: "finding",
  finding_status_changed: "finding",
  finding_validated: "finding",
  report_generated: "report",
  report_status_changed: "report",
  scope_blocked: "scope",
  tool_auto_approved: "no approval",
};

/**
 * The Mission Activity Timeline - an explicit, named-event log (see backend/src/services/
 * activityLog.ts and hooks/useActivity.ts) covering every mission-scoped action: assets
 * discovered, work orders created/started/settled, findings created/validated, reports generated,
 * mission status changes, and blocked out-of-scope executions - the factory's full audit trail.
 */
export function ActivityFeed({ events, loading, error, workOrders = [], limit }: ActivityFeedProps) {
  const [category, setCategory] = useState("");
  const [agent, setAgent] = useState("");
  const categories = useMemo(() => [...new Set(events.map((e) => EVENT_LABEL[e.type]))].sort(), [events]);
  const agents = useMemo(
    () => [...new Set(events.map((e) => agentOf(e, workOrders)).filter((a): a is string => !!a))].sort(),
    [events, workOrders],
  );
  const shown = events
    .filter((e) => !category || EVENT_LABEL[e.type] === category)
    .filter((e) => !agent || agentOf(e, workOrders) === agent)
    .slice(0, limit);

  if (error) return <Notice>{error}</Notice>;
  if (loading && events.length === 0) return <SkeletonRows count={5} />;
  if (events.length === 0) return <p className="text-xs text-muted">No activity yet for this mission.</p>;

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap gap-2">
        <select aria-label="Event type" value={category} onChange={(e) => setCategory(e.target.value)} className={SELECT_CLASS}>
          <option value="">All events</option>
          {categories.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
        <select aria-label="Agent" value={agent} onChange={(e) => setAgent(e.target.value)} className={SELECT_CLASS}>
          <option value="">All agents</option>
          {agents.map((a) => (
            <option key={a} value={a}>
              {a}
            </option>
          ))}
        </select>
      </div>
      {shown.length === 0 && <p className="text-xs text-muted">No activity matches these filters.</p>}
      {shown.map((event) => (
        <GlassPanel key={event.id} padding="sm" className="flex items-center gap-2.5">
          <Activity size={13} className="shrink-0 text-muted" />
          <StatusPill tone={EVENT_TONE[event.type]} dot={false} className="shrink-0 px-1.5 py-0.5">
            {EVENT_LABEL[event.type]}
          </StatusPill>
          <span className="min-w-0 flex-1 truncate text-xs text-text">{event.summary}</span>
          <span className="shrink-0 text-[11px] text-muted">{relativeTime(event.createdAt)}</span>
        </GlassPanel>
      ))}
    </div>
  );
}
