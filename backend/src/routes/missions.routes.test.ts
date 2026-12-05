import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startTestServer, type TestServer } from "../test-utils/httpHarness.js";
import { createMission, deleteMission, getMission, updateMission } from "../services/missionManager.js";
import { getRunOutput, getRunState, stopRun } from "../services/missionRunner.js";
import { exportMission } from "../services/missionExport.js";
import { MissionNotFoundError } from "../services/errors.js";
import type { Mission } from "../types/mission.js";

vi.mock("../services/missionManager.js", () => ({
  createMission: vi.fn(),
  deleteMission: vi.fn(),
  getMission: vi.fn(),
  listMissions: vi.fn(async () => []),
  updateMission: vi.fn(),
  onMissionDeleted: vi.fn(),
}));
vi.mock("../services/activityLog.js", () => ({ logActivity: vi.fn(), listActivity: vi.fn(() => []) }));
vi.mock("../services/missionRunner.js", () => ({
  getRunOutput: vi.fn(),
  getRunState: vi.fn(),
  startRun: vi.fn(),
  stopRun: vi.fn(),
  startWorkOrderRun: vi.fn(),
  guideWorkOrderRun: vi.fn(),
  resumeAfterExecution: vi.fn(),
}));

vi.mock("../services/missionExport.js", () => ({ exportMission: vi.fn() }));

const M1 = "11111111-1111-4111-8111-111111111111";
const mission = (overrides: Partial<Mission> = {}): Mission => ({ id: M1, name: "Acme", notes: "", createdAt: 1, ...overrides });

let server: TestServer;
beforeAll(async () => (server = await startTestServer()));
afterAll(() => server.close());
beforeEach(() => vi.clearAllMocks());

describe("/api/missions", () => {
  it("creates a mission with 201", async () => {
    vi.mocked(createMission).mockResolvedValue(mission({ scope: ["example.com"] }));
    const res = await server.request("POST", "/api/missions", { name: " Acme ", scope: ["example.com"] });
    expect(res.status).toBe(201);
    expect(res.body.mission.id).toBe(M1);
    expect(createMission).toHaveBeenCalledWith("Acme", "", expect.objectContaining({ scope: ["example.com"] }));
  });

  it("takes the mission's registered source addresses, and refuses anything but IP addresses", async () => {
    vi.mocked(createMission).mockResolvedValue(mission());
    expect((await server.request("POST", "/api/missions", { name: "x", sourceAddresses: [" 203.0.113.7 ", "2001:db8::1"] })).status).toBe(201);
    expect(createMission).toHaveBeenCalledWith("x", "", expect.objectContaining({ sourceAddresses: ["203.0.113.7", "2001:db8::1"] }));

    for (const sourceAddresses of ["203.0.113.7", ["my-vps"]]) {
      const res = await server.request("POST", "/api/missions", { name: "x", sourceAddresses });
      expect(res.status).toBe(400);
    }
  });

  it("rejects a missing name and a bad status with 400", async () => {
    expect((await server.request("POST", "/api/missions", {})).status).toBe(400);
    const res = await server.request("POST", "/api/missions", { name: "x", status: "bogus" });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("INVALID_REQUEST");
    expect(createMission).not.toHaveBeenCalled();
  });

  it("404s a mission that doesn't exist", async () => {
    vi.mocked(getMission).mockResolvedValue(undefined);
    const res = await server.request("GET", `/api/missions/${M1}`);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("MISSION_NOT_FOUND");
  });

  it("patches a status", async () => {
    vi.mocked(getMission).mockResolvedValue(mission({ status: "recon" }));
    vi.mocked(updateMission).mockResolvedValue(mission({ status: "paused" }));
    const res = await server.request("PATCH", `/api/missions/${M1}`, { status: "paused" });
    expect(res.status).toBe(200);
    expect(updateMission).toHaveBeenCalledWith(M1, expect.objectContaining({ status: "paused" }));
  });

  it("stops the run before deleting", async () => {
    vi.mocked(deleteMission).mockResolvedValue(undefined);
    const res = await server.request("DELETE", `/api/missions/${M1}`);
    expect(res.status).toBe(200);
    expect(vi.mocked(stopRun).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(deleteMission).mock.invocationCallOrder[0]);
  });

  it("refuses a write from another site", async () => {
    const res = await server.request("POST", "/api/missions", { name: "x" }, { Origin: "https://evil.example" });
    expect(res.status).toBe(403);
    expect(createMission).not.toHaveBeenCalled();
  });
});

describe("/api/missions/:id/events", () => {
  it("replays what the running order has printed so far to a client that connects mid-run", async () => {
    vi.mocked(getMission).mockResolvedValue(mission());
    vi.mocked(getRunState).mockReturnValue({ missionId: M1, status: "running", workOrderId: "wo-7", updatedAt: 1 });
    vi.mocked(getRunOutput).mockReturnValue({ workOrderId: "wo-7", content: "Scanning ports" });

    const lines = await server.readLines(`/api/missions/${M1}/events`, 2);

    expect(lines[0]).toMatchObject({ type: "run_state", run: { status: "running" } });
    expect(lines[1]).toEqual({ type: "chunk", workOrderId: "wo-7", content: "Scanning ports", replay: true });
  });

  it("replays nothing when no run is going", async () => {
    vi.mocked(getMission).mockResolvedValue(mission());
    vi.mocked(getRunState).mockReturnValue({ missionId: M1, status: "idle", updatedAt: 1 });
    vi.mocked(getRunOutput).mockReturnValue({ workOrderId: "wo-7", content: "old output" });

    const lines = await server.readLines(`/api/missions/${M1}/events`, 1);

    expect(lines).toEqual([expect.objectContaining({ type: "run_state" })]);
    expect(getRunOutput).not.toHaveBeenCalled();
  });
});

describe("GET /api/missions/:id/export", () => {
  it("sends the mission's zip as a download", async () => {
    vi.mocked(exportMission).mockResolvedValue({ filename: "acme-2026-12-05.zip", zip: Buffer.from("PK zip") });

    const res = await server.request("GET", `/api/missions/${M1}/export`);

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/zip");
    expect(res.headers["content-disposition"]).toBe('attachment; filename="acme-2026-12-05.zip"');
    expect(res.body).toBe("PK zip");
  });

  it("404s for a mission that doesn't exist", async () => {
    vi.mocked(exportMission).mockRejectedValue(new MissionNotFoundError(M1));
    expect((await server.request("GET", `/api/missions/${M1}/export`)).status).toBe(404);
  });
});
