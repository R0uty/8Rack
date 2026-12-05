import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ndjsonLines, startTestServer, type TestServer } from "../test-utils/httpHarness.js";
import { getMission } from "../services/missionManager.js";
import { cancelScanRun, createScanRun, getScan, listScans, previewScan } from "../services/scanRunner.js";
import { InvalidScanStateError, ScanProfileNotFoundError } from "../services/errors.js";
import type { ScanRun } from "../types/scanner.js";

vi.mock("../services/missionManager.js", () => ({
  getMission: vi.fn(),
  listMissions: vi.fn(async () => []),
  onMissionDeleted: vi.fn(),
}));
vi.mock("../services/scanRunner.js", () => ({
  cancelScanRun: vi.fn(),
  createScanRun: vi.fn(),
  getScan: vi.fn(),
  listScans: vi.fn(() => []),
  previewScan: vi.fn(),
}));

const M1 = "11111111-1111-4111-8111-111111111111";
const M2 = "22222222-2222-4222-8222-222222222222";

const scan = (overrides: Partial<ScanRun> = {}): ScanRun => ({
  id: "s1",
  missionId: M1,
  profileId: "quick-recon",
  profileName: "Quick Recon",
  target: "127.0.0.1",
  status: "running",
  steps: [],
  createdAt: 0,
  ...overrides,
});

let server: TestServer;
beforeAll(async () => (server = await startTestServer()));
afterAll(() => server.close());
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getMission).mockImplementation(async (id) => (id === M1 || id === M2 ? { id, name: "m", notes: "", createdAt: 1 } : undefined));
  vi.mocked(getScan).mockImplementation((id) => (id === "s1" ? scan() : undefined));
});

describe("/api/missions/:missionId/scans", () => {
  it("lists and reads the mission's scans", async () => {
    vi.mocked(listScans).mockReturnValue([scan()]);
    expect((await server.request("GET", `/api/missions/${M1}/scans`)).body.scans).toHaveLength(1);
    expect((await server.request("GET", `/api/missions/${M1}/scans/s1`)).body.scan.id).toBe("s1");
  });

  it("treats another mission's scan as not found", async () => {
    const res = await server.request("POST", `/api/missions/${M2}/scans/s1/cancel`);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("SCAN_NOT_FOUND");
    expect(cancelScanRun).not.toHaveBeenCalled();
  });

  it("previews a profile against a target", async () => {
    vi.mocked(previewScan).mockReturnValue({ profile: { id: "quick-recon" } } as never);
    const res = await server.request("POST", `/api/missions/${M1}/scans/preview`, { profileId: "quick-recon", target: "127.0.0.1" });
    expect(res.status).toBe(200);
    expect(previewScan).toHaveBeenCalledWith("quick-recon", "127.0.0.1");
  });

  it("refuses a run or preview without a profile and target", async () => {
    for (const path of ["", "/preview"]) {
      const res = await server.request("POST", `/api/missions/${M1}/scans${path}`, { profileId: "quick-recon" });
      expect(res.status).toBe(400);
    }
    expect(createScanRun).not.toHaveBeenCalled();
  });

  it("streams each step's progress, then the finished run", async () => {
    vi.mocked(createScanRun).mockImplementation(async (_m, _p, _t, onEvent) => {
      onEvent?.({ type: "scan", scan: scan() });
      onEvent?.({ type: "step", scanId: "s1", step: { toolId: "nmap", label: "nmap", arguments: [], status: "completed" } as never });
      return scan({ status: "completed" });
    });

    const res = await server.request("POST", `/api/missions/${M1}/scans`, { profileId: "quick-recon", target: "127.0.0.1" });

    expect(res.status).toBe(200);
    expect(ndjsonLines(res).map((l) => (l as { type: string }).type)).toEqual(["scan", "step", "done"]);
    expect(ndjsonLines(res).at(-1)).toMatchObject({ type: "done", scan: { status: "completed" } });
  });

  it("answers 404 for an unknown profile, before any line is written", async () => {
    vi.mocked(createScanRun).mockRejectedValue(new ScanProfileNotFoundError("nope"));
    const res = await server.request("POST", `/api/missions/${M1}/scans`, { profileId: "nope", target: "127.0.0.1" });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("SCAN_PROFILE_NOT_FOUND");
  });

  it("ends the stream with an error line when a run fails part-way", async () => {
    vi.mocked(createScanRun).mockImplementation(async (_m, _p, _t, onEvent) => {
      onEvent?.({ type: "scan", scan: scan() });
      throw new Error("tool server unreachable");
    });
    const res = await server.request("POST", `/api/missions/${M1}/scans`, { profileId: "quick-recon", target: "127.0.0.1" });
    expect(ndjsonLines(res).at(-1)).toEqual({ type: "error", error: "tool server unreachable" });
  });

  it("cancels a running scan, and answers 409 for one that finished", async () => {
    vi.mocked(cancelScanRun).mockReturnValueOnce(scan({ status: "cancelled" }));
    expect((await server.request("POST", `/api/missions/${M1}/scans/s1/cancel`)).body.scan.status).toBe("cancelled");

    vi.mocked(cancelScanRun).mockImplementationOnce(() => {
      throw new InvalidScanStateError("not running");
    });
    expect((await server.request("POST", `/api/missions/${M1}/scans/s1/cancel`)).status).toBe(409);
  });
});
