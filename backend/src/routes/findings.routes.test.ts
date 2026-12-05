import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startTestServer, type TestServer } from "../test-utils/httpHarness.js";
import { getMission } from "../services/missionManager.js";
import { createFinding, deleteFinding, getFinding, listFindings, lookupCvesForFinding, searchFindings, updateFinding } from "../services/findingsManager.js";
import { addScreenshot, readScreenshot, removeScreenshot, removeScreenshotFiles } from "../services/findingEvidence.js";
import { CveLookupError, FindingNotFoundError, InvalidEvidenceError } from "../services/errors.js";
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
  getFinding: vi.fn(),
  listFindings: vi.fn(() => []),
  lookupCvesForFinding: vi.fn(),
  searchFindings: vi.fn(() => []),
  updateFinding: vi.fn(),
}));
vi.mock("../services/findingEvidence.js", () => ({
  MAX_SCREENSHOT_BYTES: 64,
  addScreenshot: vi.fn(),
  readScreenshot: vi.fn(),
  removeScreenshot: vi.fn(),
  removeScreenshotFiles: vi.fn(async () => undefined),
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

describe("screenshot evidence", () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

  it("takes the image as the request body, with its name and caption in the query", async () => {
    vi.mocked(addScreenshot).mockResolvedValue(finding("f1"));

    const res = await server.request("POST", "/api/findings/f1/evidence?name=login.png&caption=Admin%20panel", PNG, { "Content-Type": "image/png" });

    expect(res.status).toBe(201);
    expect(res.body.finding.id).toBe("f1");
    expect(addScreenshot).toHaveBeenCalledWith("f1", { data: PNG, name: "login.png", caption: "Admin panel" });
  });

  it("refuses a body over the size limit with 413", async () => {
    const res = await server.request("POST", "/api/findings/f1/evidence?name=x.png", Buffer.alloc(200), { "Content-Type": "image/png" });
    expect(res.status).toBe(413);
    expect(addScreenshot).not.toHaveBeenCalled();
  });

  it("passes the service's refusal on as 400", async () => {
    vi.mocked(addScreenshot).mockRejectedValue(new InvalidEvidenceError("Only PNG, JPEG, GIF and WebP images can be attached."));
    const res = await server.request("POST", "/api/findings/f1/evidence?name=x.svg", Buffer.from("<svg/>"), { "Content-Type": "image/svg+xml" });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("INVALID_EVIDENCE");
  });

  it("serves a stored screenshot as an image nothing can run", async () => {
    vi.mocked(readScreenshot).mockResolvedValue({ data: PNG, contentType: "image/png" });

    const res = await server.request("GET", "/api/findings/f1/evidence/e1/file");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("image/png");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["content-security-policy"]).toMatch(/sandbox/);
    expect(res.raw.equals(PNG)).toBe(true);
  });

  it("removes a screenshot", async () => {
    vi.mocked(removeScreenshot).mockResolvedValue(finding("f1"));
    const res = await server.request("DELETE", "/api/findings/f1/evidence/e1");
    expect(res.status).toBe(200);
    expect(removeScreenshot).toHaveBeenCalledWith("f1", "e1");
  });

  it("deletes a finding's screenshot files with the finding", async () => {
    const f = finding("f1");
    vi.mocked(getFinding).mockReturnValue(f);
    vi.mocked(deleteFinding).mockResolvedValue(undefined);

    expect((await server.request("DELETE", "/api/findings/f1")).status).toBe(204);
    expect(removeScreenshotFiles).toHaveBeenCalledWith(f);
  });
});

describe("findings routes: create, search, filter, patch, delete", () => {
  const body = { type: "potential_vulnerability", severity: "high", title: "XSS", description: "d", target: "http://h", value: "/q" };

  it("adds a finding by hand with 201", async () => {
    vi.mocked(createFinding).mockResolvedValue(finding("new"));
    const res = await server.request("POST", `/api/missions/${M1}/findings`, body);
    expect(res.status).toBe(201);
    expect(res.body.finding.id).toBe("new");
    expect(createFinding).toHaveBeenCalledWith(M1, body);
  });

  it("refuses a finding missing a required field or with a bad type or severity", async () => {
    for (const bad of [{ ...body, title: " " }, { ...body, type: "rumour" }, { ...body, severity: "apocalyptic" }, { ...body, tags: "x" }]) {
      expect((await server.request("POST", `/api/missions/${M1}/findings`, bad)).status).toBe(400);
    }
    expect(createFinding).not.toHaveBeenCalled();
  });

  it("404s a finding for a mission that doesn't exist", async () => {
    expect((await server.request("POST", "/api/missions/33333333-3333-4333-8333-333333333333/findings", body)).status).toBe(404);
  });

  it("passes the valid filters from the query on, and drops the rest", async () => {
    await server.request("GET", `/api/missions/${M1}/findings?type=port&severity=bogus&tool=nmap&minConfidence=0.5&target=%20`);
    expect(listFindings).toHaveBeenCalledWith(M1, { type: "port", tool: "nmap", minConfidence: 0.5 });
  });

  it("searches, and needs a query", async () => {
    vi.mocked(searchFindings).mockReturnValue([finding("hit")]);
    const res = await server.request("GET", `/api/missions/${M1}/findings/search?q=xss`);
    expect(res.body.findings.map((f: Finding) => f.id)).toEqual(["hit"]);
    expect(searchFindings).toHaveBeenCalledWith(M1, "xss");
    expect((await server.request("GET", `/api/missions/${M1}/findings/search?q=`)).status).toBe(400);
  });

  it("refuses a malformed patch, and 404s an unknown finding", async () => {
    expect((await server.request("PATCH", "/api/findings/f1", { status: "made_up" })).status).toBe(400);
    expect((await server.request("PATCH", "/api/findings/f1", { confidence: "high" })).status).toBe(400);
    expect(updateFinding).not.toHaveBeenCalled();

    vi.mocked(updateFinding).mockRejectedValue(new FindingNotFoundError("gone"));
    const res = await server.request("PATCH", "/api/findings/gone", { status: "confirmed" });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("FINDING_NOT_FOUND");
  });

  it("deletes a finding", async () => {
    vi.mocked(getFinding).mockReturnValue(finding("f1"));
    vi.mocked(deleteFinding).mockResolvedValue(undefined as never);
    expect((await server.request("DELETE", "/api/findings/f1")).status).toBe(204);
    expect(deleteFinding).toHaveBeenCalledWith("f1");
  });

  it("looks up CVEs, and answers 502 when NVD fails", async () => {
    vi.mocked(lookupCvesForFinding).mockResolvedValueOnce([finding("cve")]);
    const ok = await server.request("POST", "/api/findings/f1/cve-lookup");
    expect(ok.body.findings.map((f: Finding) => f.id)).toEqual(["cve"]);

    vi.mocked(lookupCvesForFinding).mockRejectedValueOnce(new CveLookupError("NVD timed out"));
    const res = await server.request("POST", "/api/findings/f1/cve-lookup");
    expect(res.status).toBe(502);
    expect(res.body.code).toBe("CVE_LOOKUP_FAILED");
  });
});
