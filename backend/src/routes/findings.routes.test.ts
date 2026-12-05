import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startTestServer, type TestServer } from "../test-utils/httpHarness.js";
import { getMission } from "../services/missionManager.js";
import { listFindings, updateFinding } from "../services/findingsManager.js";
import { listExecutions } from "../services/toolManager.js";
import type { Finding } from "../types/finding.js";
import type { ExecutionRecord } from "../types/execution.js";

vi.mock("../services/missionManager.js", () => ({
  getMission: vi.fn(),
  listMissions: vi.fn(async () => []),
  onMissionDeleted: vi.fn(),
}));
vi.mock("../services/findingsManager.js", () => ({
  createFinding: vi.fn(),
  deleteFinding: vi.fn(),
  listFindings: vi.fn(() => []),
  lookupCvesForFinding: vi.fn(),
  searchFindings: vi.fn(() => []),
  updateFinding: vi.fn(),
}));
vi.mock("../services/toolManager.js", () => ({
  listExecutions: vi.fn(() => []),
  listExecToolsWithStatus: vi.fn(() => []),
}));

const M1 = "11111111-1111-4111-8111-111111111111";

function finding(id: string, overrides: Partial<Finding> = {}): Finding {
  return {
    id,
    missionId: M1,
    type: "port",
    severity: "info",
    title: id,
    description: "",
    source: "agent",
    tool: "agent",
    confidence: 1,
    target: "127.0.0.1",
    value: "8080/tcp",
    metadata: {},
    evidence: [],
    tags: [],
    status: "confirmed",
    history: [],
    sourceCount: 1,
    executionIds: [],
    relatedAgents: [],
    firstSeenAt: 0,
    lastSeenAt: 0,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

let server: TestServer;
beforeAll(async () => (server = await startTestServer()));
afterAll(() => server.close());
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getMission).mockImplementation(async (id) => (id === M1 ? { id, name: "m", notes: "", createdAt: 1 } : undefined));
});

describe("findings routes: backedByRun", () => {
  it("says which listed findings a recorded run backs, without storing the flag", async () => {
    const scanned = finding("scanned", { executionIds: ["ex-1"] });
    const claimed = finding("claimed", { evidence: [{ id: "e", type: "agent_reasoning", content: "Reflected XSS came back unescaped", createdAt: 0 }] });
    vi.mocked(listFindings).mockReturnValue([scanned, claimed]);
    vi.mocked(listExecutions).mockReturnValue([{ id: "ex-1", missionId: M1, result: { stdout: "8080/tcp open", stderr: "" } } as unknown as ExecutionRecord]);

    const res = await server.request("GET", `/api/missions/${M1}/findings`);

    expect(res.status).toBe(200);
    expect(res.body.findings.map((f: { id: string; backedByRun: boolean }) => [f.id, f.backedByRun])).toEqual([
      ["scanned", true],
      ["claimed", false],
    ]);
    expect("backedByRun" in claimed).toBe(false);
  });

  it("lists the other findings at the same place on the target", async () => {
    const ffuf = finding("ffuf", { type: "interesting_file", target: "http://h:8080", value: ".env" });
    const agent = finding("agent", { type: "potential_vulnerability", target: "http://h:8080", value: "/.env", status: "potential" });
    const port = finding("port");
    vi.mocked(listFindings).mockReturnValue([ffuf, agent, port]);

    const res = await server.request("GET", `/api/missions/${M1}/findings`);

    expect(res.body.findings.map((f: { id: string; sameLocationAs: string[] }) => [f.id, f.sameLocationAs])).toEqual([
      ["ffuf", ["agent"]],
      ["agent", ["ffuf"]],
      ["port", []],
    ]);
  });

  it("adds it to a patched finding too", async () => {
    vi.mocked(updateFinding).mockResolvedValue(finding("f1"));

    const res = await server.request("PATCH", "/api/findings/f1", { status: "confirmed" });

    expect(res.status).toBe(200);
    expect(res.body.finding.backedByRun).toBe(false);
  });
});
