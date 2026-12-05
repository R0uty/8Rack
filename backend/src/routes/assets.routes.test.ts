import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startTestServer, type TestServer } from "../test-utils/httpHarness.js";
import { getMission } from "../services/missionManager.js";
import { deleteAsset, getAsset, listAssets, updateAsset, upsertAsset } from "../services/assetManager.js";
import type { Asset } from "../types/asset.js";

vi.mock("../services/missionManager.js", () => ({
  getMission: vi.fn(),
  listMissions: vi.fn(async () => []),
  onMissionDeleted: vi.fn(),
}));
vi.mock("../services/assetManager.js", () => ({
  deleteAsset: vi.fn(),
  getAsset: vi.fn(),
  listAssets: vi.fn(() => []),
  updateAsset: vi.fn(),
  upsertAsset: vi.fn(),
}));

const M1 = "11111111-1111-4111-8111-111111111111";
const M2 = "22222222-2222-4222-8222-222222222222";

const asset = (overrides: Partial<Asset> = {}): Asset => ({
  id: "a1",
  missionId: M1,
  type: "domain",
  value: "example.com",
  status: "unverified",
  discoveredBy: "manual",
  source: "manual",
  firstSeen: 0,
  lastSeen: 0,
  metadata: {},
  ...overrides,
});

let server: TestServer;
beforeAll(async () => (server = await startTestServer()));
afterAll(() => server.close());
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getMission).mockImplementation(async (id) => (id === M1 || id === M2 ? { id, name: "m", notes: "", createdAt: 1 } : undefined));
  vi.mocked(getAsset).mockImplementation((id) => (id === "a1" ? asset() : undefined));
});

describe("/api/missions/:missionId/assets", () => {
  it("lists the mission's assets", async () => {
    vi.mocked(listAssets).mockReturnValue([asset()]);
    const res = await server.request("GET", `/api/missions/${M1}/assets`);
    expect(res.status).toBe(200);
    expect(res.body.assets).toHaveLength(1);
    expect(listAssets).toHaveBeenCalledWith(M1);
  });

  it("adds an asset by hand: trimmed, unverified, marked manual", async () => {
    vi.mocked(upsertAsset).mockResolvedValue(asset());
    const res = await server.request("POST", `/api/missions/${M1}/assets`, { type: "domain", value: "  example.com " });
    expect(res.status).toBe(201);
    expect(upsertAsset).toHaveBeenCalledWith(M1, {
      type: "domain",
      value: "example.com",
      status: "unverified",
      discoveredBy: "manual",
      source: "manual",
    });
  });

  it("refuses a bad type, an empty value or a bad status with 400", async () => {
    for (const body of [{ type: "planet", value: "x" }, { type: "domain", value: "  " }, { type: "domain", value: "x", status: "gone" }]) {
      const res = await server.request("POST", `/api/missions/${M1}/assets`, body);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("INVALID_REQUEST");
    }
    expect(upsertAsset).not.toHaveBeenCalled();
  });

  it("404s a write to a mission that doesn't exist", async () => {
    const res = await server.request("POST", "/api/missions/33333333-3333-4333-8333-333333333333/assets", { type: "domain", value: "x" });
    expect(res.status).toBe(404);
    expect(upsertAsset).not.toHaveBeenCalled();
  });

  it("changes an asset's status", async () => {
    vi.mocked(updateAsset).mockResolvedValue(asset({ status: "active" }));
    const res = await server.request("PATCH", `/api/missions/${M1}/assets/a1`, { status: "active" });
    expect(res.status).toBe(200);
    expect(res.body.asset.status).toBe("active");
    expect(updateAsset).toHaveBeenCalledWith("a1", { status: "active" });
  });

  it("refuses a patch without a valid status", async () => {
    expect((await server.request("PATCH", `/api/missions/${M1}/assets/a1`, { status: "nope" })).status).toBe(400);
    expect(updateAsset).not.toHaveBeenCalled();
  });

  it("deletes an asset", async () => {
    vi.mocked(deleteAsset).mockResolvedValue(asset());
    const res = await server.request("DELETE", `/api/missions/${M1}/assets/a1`);
    expect(res.status).toBe(200);
    expect(deleteAsset).toHaveBeenCalledWith("a1");
  });

  it("treats another mission's asset as not found", async () => {
    const patch = await server.request("PATCH", `/api/missions/${M2}/assets/a1`, { status: "active" });
    const del = await server.request("DELETE", `/api/missions/${M2}/assets/a1`);
    expect([patch.status, del.status]).toEqual([404, 404]);
    expect(patch.body.code).toBe("ASSET_NOT_FOUND");
    expect(updateAsset).not.toHaveBeenCalled();
    expect(deleteAsset).not.toHaveBeenCalled();
  });
});
