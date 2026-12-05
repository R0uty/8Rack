import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { AgentToolAccess } from "./AgentToolAccess";
import type { McpToolInfo } from "../types/mcp";

function fixtureTool(overrides: Partial<McpToolInfo> = {}): McpToolInfo {
  return { id: "tools.nmap", name: "nmap", description: "", enabled: true, requiresApproval: true, installed: true, ...overrides };
}

describe("AgentToolAccess", () => {
  it("shows unrestricted when execTools is undefined", () => {
    render(<AgentToolAccess agent={{ execTools: undefined }} tools={[fixtureTool()]} />);
    expect(screen.getByText(/Unrestricted/)).toBeInTheDocument();
  });

  it("splits tools into allowed/restricted by the agent's execTools allowlist", () => {
    render(
      <AgentToolAccess
        agent={{ execTools: ["tools.nmap"] }}
        tools={[fixtureTool(), fixtureTool({ id: "tools.curl", name: "curl" })]}
      />,
    );
    expect(screen.getByText("Allowed (1)")).toBeInTheDocument();
    expect(screen.getByText("tools.nmap")).toBeInTheDocument();
    expect(screen.getByText("Restricted (1)")).toBeInTheDocument();
    expect(screen.getByText("tools.curl")).toBeInTheDocument();
  });

  it("treats an empty execTools array as no tools allowed", () => {
    render(<AgentToolAccess agent={{ execTools: [] }} tools={[fixtureTool()]} />);
    expect(screen.getByText("Allowed (0)")).toBeInTheDocument();
    expect(screen.getByText("Restricted (1)")).toBeInTheDocument();
  });
});
