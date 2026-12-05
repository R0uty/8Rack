import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ActivityFeed } from "./ActivityFeed";
import type { MissionEvent } from "../types/missionEvent";

function fixtureEvent(overrides: Partial<MissionEvent> = {}): MissionEvent {
  return {
    id: "event-1",
    missionId: "proj-1",
    type: "asset_discovered",
    summary: "domain discovered: example.com",
    createdAt: 1000,
    ...overrides,
  };
}

describe("ActivityFeed", () => {
  it("shows an empty state with no events", () => {
    render(<ActivityFeed events={[]} loading={false} error={null} />);
    expect(screen.getByText(/No activity yet/)).toBeInTheDocument();
  });

  it("shows the error message instead of the feed when error is set", () => {
    render(<ActivityFeed events={[]} loading={false} error="boom" />);
    expect(screen.getByText("boom")).toBeInTheDocument();
  });

  it("renders events, newest first as given", () => {
    render(
      <ActivityFeed
        events={[
          fixtureEvent({ id: "e2", createdAt: 2000, summary: "Work order started for recon-agent" }),
          fixtureEvent({ id: "e1", createdAt: 1000, summary: "domain discovered: example.com" }),
        ]}
        loading={false}
        error={null}
      />,
    );

    const rows = screen.getAllByText(/Work order started for recon-agent|domain discovered: example\.com/);
    expect(rows[0]).toHaveTextContent("Work order started for recon-agent");
    expect(rows[1]).toHaveTextContent("domain discovered: example.com");
  });

  it("shows a scope_blocked event with a critical tone label", () => {
    render(
      <ActivityFeed
        events={[fixtureEvent({ type: "scope_blocked", summary: "Execution blocked - target outside scope" })]}
        loading={false}
        error={null}
      />,
    );
    expect(screen.getByText("Execution blocked - target outside scope")).toBeInTheDocument();
    expect(screen.getByText("scope", { selector: "span" })).toBeInTheDocument();
  });

  it("labels a tool run that didn't ask for approval", () => {
    render(
      <ActivityFeed
        events={[fixtureEvent({ type: "tool_auto_approved", summary: "Ran tools.dig without asking: [mcp:tools] dig example.com" })]}
        loading={false}
        error={null}
      />,
    );
    expect(screen.getByText(/Ran tools\.dig without asking/)).toBeInTheDocument();
    expect(screen.getByText("no approval", { selector: "span" })).toBeInTheDocument();
  });

  describe("filters", () => {
    const events = [
      fixtureEvent({ id: "e1", type: "work_order_started", summary: "Work order started for recon-agent: Recon", meta: { workOrderId: "w1", agentId: "recon-agent" } }),
      fixtureEvent({ id: "e2", type: "work_order_completed", summary: "Work order completed: Fuzz", meta: { workOrderId: "w2" } }),
      fixtureEvent({ id: "e3", type: "asset_discovered", summary: "domain discovered: example.com" }),
      fixtureEvent({ id: "e4", type: "scope_blocked", summary: "Execution blocked - evil.com" }),
    ];
    const workOrders = [{ id: "w2", agentId: "web-analyzer" }];

    it("shows only events of the chosen type", async () => {
      render(<ActivityFeed events={events} loading={false} error={null} workOrders={workOrders} />);
      await userEvent.selectOptions(screen.getByLabelText("Event type"), "work order");
      expect(screen.getByText(/started for recon-agent/)).toBeInTheDocument();
      expect(screen.getByText(/completed: Fuzz/)).toBeInTheDocument();
      expect(screen.queryByText(/example\.com/)).not.toBeInTheDocument();
    });

    it("shows only events of the chosen agent, through its work order when the event doesn't name it", async () => {
      render(<ActivityFeed events={events} loading={false} error={null} workOrders={workOrders} />);
      await userEvent.selectOptions(screen.getByLabelText("Agent"), "web-analyzer");
      expect(screen.getByText(/completed: Fuzz/)).toBeInTheDocument();
      expect(screen.queryByText(/started for recon-agent/)).not.toBeInTheDocument();
      expect(screen.queryByText(/evil\.com/)).not.toBeInTheDocument();
    });

    it("applies the limit after filtering, and says when nothing matches", async () => {
      render(<ActivityFeed events={events} loading={false} error={null} workOrders={workOrders} limit={1} />);
      await userEvent.selectOptions(screen.getByLabelText("Event type"), "scope");
      expect(screen.getByText(/evil\.com/)).toBeInTheDocument();
      await userEvent.selectOptions(screen.getByLabelText("Agent"), "recon-agent");
      expect(screen.getByText(/No activity matches/)).toBeInTheDocument();
    });
  });
});

