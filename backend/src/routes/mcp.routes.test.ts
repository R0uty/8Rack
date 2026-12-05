import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startTestServer, type TestServer } from "../test-utils/httpHarness.js";
import { listServers, setMcpToolApproval, setMcpToolEnabled } from "../services/mcpClient.js";
import { ExecToolNotFoundError } from "../services/errors.js";

vi.mock("../services/mcpClient.js", () => ({
  listServers: vi.fn(() => []),
  refreshServers: vi.fn(async () => []),
  setMcpToolEnabled: vi.fn(),
  setMcpToolApproval: vi.fn(),
}));

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
});
afterAll(async () => {
  await server.close();
});
beforeEach(() => {
  vi.mocked(setMcpToolEnabled).mockReset();
  vi.mocked(setMcpToolApproval).mockReset();
  vi.mocked(listServers).mockReturnValue([]);
});

describe("PATCH /api/mcp/tools/:id", () => {
  it("sets the approval switch", async () => {
    const res = await server.request("PATCH", "/api/mcp/tools/tools.nmap", { requiresApproval: false });

    expect(res.status).toBe(200);
    expect(setMcpToolApproval).toHaveBeenCalledWith("tools.nmap", false);
    expect(setMcpToolEnabled).not.toHaveBeenCalled();
    expect(res.body).toEqual({ servers: [] });
  });

  it("sets both switches in one request", async () => {
    const res = await server.request("PATCH", "/api/mcp/tools/tools.nmap", { enabled: true, requiresApproval: true });

    expect(res.status).toBe(200);
    expect(setMcpToolEnabled).toHaveBeenCalledWith("tools.nmap", true);
    expect(setMcpToolApproval).toHaveBeenCalledWith("tools.nmap", true);
  });

  it("refuses a request with neither switch, or a switch that isn't a boolean", async () => {
    expect((await server.request("PATCH", "/api/mcp/tools/tools.nmap", {})).status).toBe(400);
    expect((await server.request("PATCH", "/api/mcp/tools/tools.nmap", { requiresApproval: "no" })).status).toBe(400);
    expect(setMcpToolApproval).not.toHaveBeenCalled();
  });

  it("404s a tool no online server offers", async () => {
    vi.mocked(setMcpToolApproval).mockRejectedValue(new ExecToolNotFoundError("tools.nope"));

    const res = await server.request("PATCH", "/api/mcp/tools/tools.nope", { requiresApproval: false });

    expect(res.status).toBe(404);
  });
});

describe("the access token", () => {
  it("is required on every /api route, reads included", async () => {
    const res = await server.request("GET", "/api/mcp/servers", undefined, { "X-8Rack-Token": "" });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe("API_TOKEN_REQUIRED");
  });

  it("isn't needed for the health check", async () => {
    const res = await server.request("GET", "/health", undefined, { "X-8Rack-Token": "" });
    expect(res.status).toBe(200);
  });
});
