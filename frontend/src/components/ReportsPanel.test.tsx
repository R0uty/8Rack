import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ReportsPanel } from "./ReportsPanel";
import type { Report } from "../types/report";

vi.mock("./Markdown", () => ({ Markdown: ({ content }: { content: string }) => <div>{content}</div> }));

function report(overrides: Partial<Report> = {}): Report {
  return {
    id: "r1",
    missionId: "m1",
    title: "Weekly report",
    findingIds: ["f1"],
    agentId: "report-writer",
    model: "test-model",
    markdown: "# Weekly report",
    sections: [],
    status: "ai_generated",
    proseIssues: [],
    createdAt: Date.now(),
    ...overrides,
  };
}

const flagged = report({
  proseIssues: [
    { findingNumber: 1, kind: "overstated_status", sentence: "It was confirmed.", detail: "States it as confirmed." },
    { kind: "unknown_reference", sentence: "See CVE-2020-0001.", detail: "Not in the finding data." },
  ],
});

describe("ReportsPanel", () => {
  it("marks a report whose prose check flagged statements, in the list and when opened", () => {
    render(<ReportsPanel reports={[flagged]} loading={false} error={null} onDelete={vi.fn()} />);

    expect(screen.getByText("2 unsupported statements")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Weekly report"));
    expect(screen.getByText(/the model wrote statements the finding data doesn't support/)).toBeInTheDocument();
  });

  it("shows no warning for a clean report or one generated before the check", () => {
    render(
      <ReportsPanel
        reports={[report(), report({ id: "r2", title: "Old report", proseIssues: undefined })]}
        loading={false}
        error={null}
        onDelete={vi.fn()}
      />,
    );

    expect(screen.queryByText(/unsupported statement/)).not.toBeInTheDocument();
  });
});
