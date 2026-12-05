import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ndjsonLines, startTestServer, type TestServer } from "../test-utils/httpHarness.js";
import { getMission } from "../services/missionManager.js";
import { createReport, deleteReport, getReport, listReports, updateReportStatus } from "../services/reportManager.js";
import { AgentNotFoundError } from "../services/errors.js";
import type { Report } from "../types/report.js";

vi.mock("../services/missionManager.js", () => ({
  getMission: vi.fn(),
  listMissions: vi.fn(async () => []),
  onMissionDeleted: vi.fn(),
}));
vi.mock("../services/reportManager.js", () => ({
  createReport: vi.fn(),
  deleteReport: vi.fn(),
  getReport: vi.fn(),
  listReports: vi.fn(() => []),
  updateReportStatus: vi.fn(),
}));

const M1 = "11111111-1111-4111-8111-111111111111";
const M2 = "22222222-2222-4222-8222-222222222222";

const report = (overrides: Partial<Report> = {}): Report => ({
  id: "r1",
  missionId: M1,
  title: "Acme",
  findingIds: ["f1"],
  agentId: "report-writer",
  model: "m",
  markdown: "# Acme",
  sections: [],
  status: "ai_generated",
  createdAt: 0,
  ...overrides,
});

let server: TestServer;
beforeAll(async () => (server = await startTestServer()));
afterAll(() => server.close());
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getMission).mockImplementation(async (id) => (id === M1 || id === M2 ? { id, name: "m", notes: "", createdAt: 1 } : undefined));
  vi.mocked(getReport).mockImplementation((id) => (id === "r1" ? report() : undefined));
});

describe("/api/missions/:missionId/reports", () => {
  it("lists and reads the mission's reports", async () => {
    vi.mocked(listReports).mockReturnValue([report()]);
    expect((await server.request("GET", `/api/missions/${M1}/reports`)).body.reports).toHaveLength(1);
    expect((await server.request("GET", `/api/missions/${M1}/reports/r1`)).body.report.id).toBe("r1");
  });

  it("treats another mission's report as not found", async () => {
    const res = await server.request("GET", `/api/missions/${M2}/reports/r1`);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("REPORT_NOT_FOUND");
    expect((await server.request("DELETE", `/api/missions/${M2}/reports/r1`)).status).toBe(404);
    expect(deleteReport).not.toHaveBeenCalled();
  });

  it("streams the agent's text as it writes, then the saved report", async () => {
    vi.mocked(createReport).mockImplementation(async (_m, _t, _f, onChunk) => {
      onChunk?.("## Summary");
      onChunk?.(" text");
      return report();
    });

    const res = await server.request("POST", `/api/missions/${M1}/reports`, { title: "Acme", findingIds: ["f1"], agentId: "w" });

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("application/x-ndjson");
    expect(ndjsonLines(res)).toEqual([
      { type: "chunk", content: "## Summary" },
      { type: "chunk", content: " text" },
      { type: "report", report: expect.objectContaining({ id: "r1" }) },
    ]);
    expect(createReport).toHaveBeenCalledWith(M1, "Acme", ["f1"], expect.any(Function), expect.any(AbortSignal), "w", undefined);
  });

  it("answers with a real status when generation fails before writing anything", async () => {
    vi.mocked(createReport).mockRejectedValue(new AgentNotFoundError("w"));
    const res = await server.request("POST", `/api/missions/${M1}/reports`, { title: "Acme", findingIds: ["f1"] });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("AGENT_NOT_FOUND");
  });

  it("ends the stream with an error line when generation fails part-way", async () => {
    vi.mocked(createReport).mockImplementation(async (_m, _t, _f, onChunk) => {
      onChunk?.("## Sum");
      throw new Error("Ollama went away");
    });
    const res = await server.request("POST", `/api/missions/${M1}/reports`, { title: "Acme", findingIds: ["f1"] });
    expect(res.status).toBe(200);
    expect(ndjsonLines(res).at(-1)).toEqual({ type: "error", error: "Ollama went away" });
  });

  it("refuses a request without a title or findings", async () => {
    for (const body of [{ findingIds: ["f1"] }, { title: "x", findingIds: [] }, { title: "x", findingIds: [1] }]) {
      expect((await server.request("POST", `/api/missions/${M1}/reports`, body)).status).toBe(400);
    }
    expect(createReport).not.toHaveBeenCalled();
  });

  it("changes a report's status, and refuses an unknown one", async () => {
    vi.mocked(updateReportStatus).mockResolvedValue(report({ status: "ready" }));
    const ok = await server.request("PATCH", `/api/missions/${M1}/reports/r1`, { status: "ready" });
    expect(ok.status).toBe(200);
    expect(updateReportStatus).toHaveBeenCalledWith("r1", "ready");
    expect((await server.request("PATCH", `/api/missions/${M1}/reports/r1`, { status: "shipped" })).status).toBe(400);
  });

  it("deletes a report", async () => {
    vi.mocked(deleteReport).mockResolvedValue(undefined);
    expect((await server.request("DELETE", `/api/missions/${M1}/reports/r1`)).status).toBe(204);
    expect(deleteReport).toHaveBeenCalledWith("r1");
  });
});
