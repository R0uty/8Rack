import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ToolsView } from "./ToolsView";
import { useTools } from "../hooks/useTools";

vi.mock("../hooks/useTools", () => ({ useTools: vi.fn() }));
vi.mock("./ExecutionHistoryPanel", () => ({ ExecutionHistoryPanel: () => <div data-testid="execution-history" /> }));
vi.mock("./KnowledgeBasePanel", () => ({ KnowledgeBasePanel: () => <div data-testid="knowledge-base" /> }));
vi.mock("./McpServersPanel", () => ({ McpServersPanel: () => <div data-testid="mcp-servers" /> }));
vi.mock("./ScannerPanel", () => ({ ScannerPanel: () => <div data-testid="scanner-panel" /> }));

const mission = { id: "m1", name: "Test Mission", notes: "", createdAt: 1 };

function setup() {
  vi.mocked(useTools).mockReturnValue({ executions: [], loading: false, error: null, refresh: vi.fn() });
}

describe("ToolsView", () => {
  it("opens on Scans and shows one tab at a time", async () => {
    setup();
    render(<ToolsView agents={[]} mission={mission} />);
    expect(screen.getByTestId("scanner-panel")).toBeVisible();
    expect(screen.getByTestId("mcp-servers").parentElement).toHaveClass("hidden");
    expect(screen.queryByRole("button", { name: "Registry" })).not.toBeInTheDocument();

    await userEvent.setup().click(screen.getByRole("button", { name: "MCP servers" }));

    expect(screen.getByTestId("mcp-servers").parentElement).not.toHaveClass("hidden");
    expect(screen.getByTestId("scanner-panel").parentElement).toHaveClass("hidden");
  });

  it("keeps a running scan mounted while another tab is open", async () => {
    setup();
    render(<ToolsView agents={[]} mission={mission} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "History" }));
    expect(screen.getByTestId("scanner-panel")).toBeInTheDocument();
  });

  it("still lists the tool servers and the knowledge base with no mission, which aren't mission-scoped", () => {
    setup();
    render(<ToolsView agents={[]} mission={null} />);
    expect(screen.getByTestId("mcp-servers")).toBeInTheDocument();
    expect(screen.getByTestId("knowledge-base")).toBeInTheDocument();
    expect(screen.queryByTestId("scanner-panel")).not.toBeInTheDocument();
  });
});
