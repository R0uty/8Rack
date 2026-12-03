import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getMission, updateMission } from "./missionManager.js";
import { listAssets, upsertAsset } from "./assetManager.js";
import { getMissionFindings } from "./findingsManager.js";
import { createWorkOrder, dependenciesSatisfied, listWorkOrders, resumeWorkOrderIfReady, startWorkOrder, workOrderNeedsGuidance } from "./workOrderManager.js";
import { MissionNotFoundError } from "./errors.js";
import { advanceMission, previewAdvance, validatorObjective } from "./factoryDirector.js";
import type { Mission } from "../types/mission.js";
import type { Asset } from "../types/asset.js";
import type { Finding } from "../types/finding.js";
import type { WorkOrder } from "../types/workOrder.js";

vi.mock("./missionManager.js", () => ({ getMission: vi.fn(), updateMission: vi.fn(), onMissionDeleted: vi.fn() }));
vi.mock("./assetManager.js", () => ({
  listAssets: vi.fn(),
  upsertAsset: vi.fn(async (missionId: string, input: object) => ({ id: "scope-asset", missionId, ...input })),
}));
vi.mock("./findingsManager.js", () => ({ getMissionFindings: vi.fn() }));
vi.mock("./workOrderManager.js", () => ({
  createWorkOrder: vi.fn(),
  dependenciesSatisfied: vi.fn(() => true),
  listWorkOrders: vi.fn(),
  resumeWorkOrderIfReady: vi.fn(),
  startWorkOrder: vi.fn(),
  workOrderNeedsGuidance: vi.fn(() => false),
}));
vi.mock("./activityLog.js", () => ({ logActivity: vi.fn() }));

const mockGetMission = vi.mocked(getMission);
const mockUpdateMission = vi.mocked(updateMission);
const mockListAssets = vi.mocked(listAssets);
const mockGetMissionFindings = vi.mocked(getMissionFindings);
const mockCreateWorkOrder = vi.mocked(createWorkOrder);
const mockDependenciesSatisfied = vi.mocked(dependenciesSatisfied);
const mockListWorkOrders = vi.mocked(listWorkOrders);
const mockStartWorkOrder = vi.mocked(startWorkOrder);
const mockResumeWorkOrderIfReady = vi.mocked(resumeWorkOrderIfReady);

function fixtureMission(overrides: Partial<Mission> = {}): Mission {
  return { id: "mission-1", name: "Acme Pentest", notes: "", createdAt: 0, scope: ["example.com"], ...overrides };
}

function fixtureAsset(overrides: Partial<Asset> = {}): Asset {
  return {
    id: randomUUID(),
    missionId: "mission-1",
    type: "domain",
    value: "example.com",
    status: "active",
    discoveredBy: "recon-agent",
    source: "agent",
    firstSeen: 0,
    lastSeen: 0,
    metadata: {},
    ...overrides,
  };
}

function fixtureFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: randomUUID(),
    missionId: "mission-1",
    type: "potential_vulnerability",
    severity: "high",
    title: "Reflected XSS",
    description: "",
    source: "agent",
    tool: "web-analyzer",
    confidence: 0.8,
    target: "example.com",
    value: "/search?q",
    metadata: {},
    evidence: [],
    tags: [],
    status: "potential",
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

function fixtureWorkOrder(overrides: Partial<WorkOrder> = {}): WorkOrder {
  return {
    id: randomUUID(),
    missionId: "mission-1",
    agentId: "recon-agent",
    objective: "recon",
    status: "pending",
    priority: 0,
    dependencies: [],
    createdAt: 0,
    relatedAssets: [],
    relatedFindings: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockDependenciesSatisfied.mockReturnValue(true);
  mockUpdateMission.mockImplementation(async (id, patch) => ({ ...fixtureMission({ id }), ...patch }));
});

describe("advanceMission", () => {
  it("throws MissionNotFoundError for an unknown mission", async () => {
    mockGetMission.mockResolvedValueOnce(undefined);
    await expect(advanceMission("nope")).rejects.toThrow(MissionNotFoundError);
  });

  it("seeds a Recon work order when the mission has no assets yet, and starts it", async () => {
    const mission = fixtureMission();
    mockGetMission.mockResolvedValue(mission);
    mockListAssets.mockReturnValue([]);
    mockGetMissionFindings.mockReturnValue([]);
    mockListWorkOrders.mockReturnValueOnce([]).mockReturnValueOnce([fixtureWorkOrder({ id: "wo-1", agentId: "recon-agent" })]);
    mockStartWorkOrder.mockResolvedValueOnce(fixtureWorkOrder({ id: "wo-1", agentId: "recon-agent", status: "waiting_approval" }));

    const result = await advanceMission("mission-1");

    expect(mockCreateWorkOrder).toHaveBeenCalledTimes(1);
    expect(mockCreateWorkOrder).toHaveBeenCalledWith("mission-1", expect.objectContaining({ agentId: "recon-agent" }));
    expect(mockStartWorkOrder).toHaveBeenCalledWith("wo-1", undefined, undefined);
    expect(result.workOrder?.status).toBe("waiting_approval");
  });

  it("does not seed a second Recon work order once one already exists, even if still pending", async () => {
    const mission = fixtureMission();
    mockGetMission.mockResolvedValue(mission);
    mockListAssets.mockReturnValue([]);
    mockGetMissionFindings.mockReturnValue([]);
    const existingRecon = fixtureWorkOrder({ id: "wo-1", agentId: "recon-agent" });
    mockListWorkOrders.mockReturnValue([existingRecon]);
    mockStartWorkOrder.mockResolvedValueOnce({ ...existingRecon, status: "waiting_approval" });

    await advanceMission("mission-1");

    expect(mockCreateWorkOrder).not.toHaveBeenCalled();
  });

  it("does not seed a Recon work order when the mission has no scope configured, and reports why", async () => {
    const mission = fixtureMission({ scope: undefined });
    mockGetMission.mockResolvedValue(mission);
    mockListAssets.mockReturnValue([]);
    mockGetMissionFindings.mockReturnValue([]);
    mockListWorkOrders.mockReturnValue([]);

    const result = await advanceMission("mission-1");

    expect(mockCreateWorkOrder).not.toHaveBeenCalled();
    expect(mockStartWorkOrder).not.toHaveBeenCalled();
    expect(result.blockedReason).toMatch(/no scope configured/i);
  });

  it("seeds a fresh Recon work order once scope is added, even though a prior no-scope attempt already completed", async () => {
    // Reproduces the exact bug this fixes: a mission created via quick-create (no scope) got a
    // Recon work order seeded anyway, the agent declined to act with nothing to target, and the
    // work order settled "completed" having produced zero assets - every subsequent advance() call
    // must still be able to seed a real attempt once scope is actually configured.
    const mission = fixtureMission({ scope: ["example.com"] });
    mockGetMission.mockResolvedValue(mission);
    mockListAssets.mockReturnValue([]);
    mockGetMissionFindings.mockReturnValue([]);
    const noOpRecon = fixtureWorkOrder({ id: "wo-old", agentId: "recon-agent", status: "completed" });
    mockListWorkOrders.mockReturnValueOnce([noOpRecon]).mockReturnValueOnce([noOpRecon, fixtureWorkOrder({ id: "wo-new", agentId: "recon-agent" })]);
    mockStartWorkOrder.mockResolvedValueOnce(fixtureWorkOrder({ id: "wo-new", agentId: "recon-agent", status: "waiting_approval" }));

    const result = await advanceMission("mission-1");

    expect(mockCreateWorkOrder).toHaveBeenCalledTimes(1);
    expect(mockCreateWorkOrder).toHaveBeenCalledWith("mission-1", expect.objectContaining({ agentId: "recon-agent" }));
    expect(result.workOrder?.id).toBe("wo-new");
  });

  it("seeds an Enumeration work order for a new domain/subdomain/ip asset, not for a port asset", async () => {
    const mission = fixtureMission();
    mockGetMission.mockResolvedValue(mission);
    const domainAsset = fixtureAsset({ id: "asset-1", type: "domain", value: "example.com" });
    const portAsset = fixtureAsset({ id: "asset-2", type: "port", value: "80/tcp" });
    mockListAssets.mockReturnValue([domainAsset, portAsset]);
    mockGetMissionFindings.mockReturnValue([]);
    mockListWorkOrders.mockReturnValueOnce([]).mockReturnValueOnce([fixtureWorkOrder({ id: "wo-1", agentId: "web-analyzer", target: "example.com" })]);
    mockStartWorkOrder.mockResolvedValueOnce(
      fixtureWorkOrder({ id: "wo-1", agentId: "web-analyzer", target: "example.com", status: "waiting_approval" }),
    );

    await advanceMission("mission-1");

    expect(mockCreateWorkOrder).toHaveBeenCalledTimes(1);
    expect(mockCreateWorkOrder).toHaveBeenCalledWith(
      "mission-1",
      expect.objectContaining({ agentId: "web-analyzer", target: "example.com", relatedAssets: ["asset-1"] }),
    );
  });

  it("registers a concrete in-scope host once recon found something, and enumerates it", async () => {
    mockGetMission.mockResolvedValue(fixtureMission({ scope: ["https://app.example.com/", "*.example.com", "10.0.0.0/24", "10.1.1.1", "skip.example.com"], outOfScope: ["skip.example.com"] }));
    mockListAssets.mockReturnValue([fixtureAsset({ id: "asset-1", type: "port", value: "80/tcp" })]);
    mockGetMissionFindings.mockReturnValue([]);
    mockListWorkOrders.mockReturnValue([]);

    await advanceMission("mission-1");

    expect(vi.mocked(upsertAsset).mock.calls.map(([, input]) => [input.type, input.value])).toEqual([
      ["domain", "app.example.com"],
      ["ip", "10.1.1.1"],
    ]);
    expect(mockCreateWorkOrder).toHaveBeenCalledWith("mission-1", expect.objectContaining({ agentId: "web-analyzer", target: "10.1.1.1" }));
  });

  it("leaves the inventory empty until recon has found something, so Recon still goes first", async () => {
    mockGetMission.mockResolvedValue(fixtureMission({ scope: ["example.com"] }));
    mockListAssets.mockReturnValue([]);
    mockGetMissionFindings.mockReturnValue([]);
    mockListWorkOrders.mockReturnValue([]);

    await advanceMission("mission-1");

    expect(upsertAsset).not.toHaveBeenCalled();
    expect(mockCreateWorkOrder).toHaveBeenCalledWith("mission-1", expect.objectContaining({ agentId: "recon-agent" }));
  });

  it("does not duplicate an Enumeration work order for an asset that already has one", async () => {
    const mission = fixtureMission();
    mockGetMission.mockResolvedValue(mission);
    const domainAsset = fixtureAsset({ id: "asset-1", type: "domain", value: "example.com" });
    mockListAssets.mockReturnValue([domainAsset]);
    mockGetMissionFindings.mockReturnValue([]);
    const existing = fixtureWorkOrder({ id: "wo-1", agentId: "web-analyzer", target: "example.com", status: "completed" });
    mockListWorkOrders.mockReturnValue([existing]);

    await advanceMission("mission-1");

    expect(mockCreateWorkOrder).not.toHaveBeenCalled();
  });

  it("does retry a genuinely failed Enumeration work order for the same asset (unlike a completed one)", async () => {
    const mission = fixtureMission();
    mockGetMission.mockResolvedValue(mission);
    const domainAsset = fixtureAsset({ id: "asset-1", type: "domain", value: "example.com" });
    mockListAssets.mockReturnValue([domainAsset]);
    mockGetMissionFindings.mockReturnValue([]);
    const failedEnum = fixtureWorkOrder({ id: "wo-1", agentId: "web-analyzer", target: "example.com", status: "failed" });
    mockListWorkOrders.mockReturnValueOnce([failedEnum]).mockReturnValueOnce([failedEnum, fixtureWorkOrder({ id: "wo-2", agentId: "web-analyzer", target: "example.com" })]);
    mockStartWorkOrder.mockResolvedValueOnce(
      fixtureWorkOrder({ id: "wo-2", agentId: "web-analyzer", target: "example.com", status: "waiting_approval" }),
    );

    await advanceMission("mission-1");

    expect(mockCreateWorkOrder).toHaveBeenCalledTimes(1);
    expect(mockCreateWorkOrder).toHaveBeenCalledWith(
      "mission-1",
      expect.objectContaining({ agentId: "web-analyzer", target: "example.com" }),
    );
  });

  it("seeds a Validation work order for a potential finding, targeting the vulnerability-validator", async () => {
    const mission = fixtureMission();
    mockGetMission.mockResolvedValue(mission);
    mockListAssets.mockReturnValue([fixtureAsset()]);
    const finding = fixtureFinding({ id: "finding-1", status: "potential" });
    mockGetMissionFindings.mockReturnValue([finding]);
    const existingEnum = fixtureWorkOrder({ id: "wo-enum", agentId: "web-analyzer", target: "example.com", status: "completed" });
    mockListWorkOrders
      .mockReturnValueOnce([existingEnum])
      .mockReturnValueOnce([existingEnum, fixtureWorkOrder({ id: "wo-validate", agentId: "vulnerability-validator" })]);
    mockStartWorkOrder.mockResolvedValueOnce(
      fixtureWorkOrder({ id: "wo-validate", agentId: "vulnerability-validator", status: "waiting_approval" }),
    );

    await advanceMission("mission-1");

    expect(mockCreateWorkOrder).toHaveBeenCalledWith(
      "mission-1",
      expect.objectContaining({ agentId: "vulnerability-validator", relatedFindings: ["finding-1"] }),
    );
  });

  it("tells the validator which confirmed findings are at the same place", async () => {
    const mission = fixtureMission();
    mockGetMission.mockResolvedValue(mission);
    mockListAssets.mockReturnValue([fixtureAsset()]);
    const confirmed = fixtureFinding({ id: "ffuf-1", type: "interesting_file", title: "search (200)", value: "search?q", status: "confirmed" });
    const potential = fixtureFinding({ id: "finding-1", value: "/search?q", status: "potential" });
    mockGetMissionFindings.mockReturnValue([confirmed, potential]);
    const existingEnum = fixtureWorkOrder({ id: "wo-enum", agentId: "web-analyzer", target: "example.com", status: "completed" });
    mockListWorkOrders.mockReturnValueOnce([existingEnum]).mockReturnValueOnce([existingEnum]);

    await advanceMission("mission-1");

    const input = mockCreateWorkOrder.mock.calls.map(([, i]) => i).find((i) => i.agentId === "vulnerability-validator");
    expect(input?.objective).toContain('Already confirmed at the same location: "search (200)" (id: ffuf-1, interesting_file)');
  });

  it("advances mission status to 'recon' when no assets exist yet", async () => {
    const mission = fixtureMission({ status: undefined });
    mockGetMission.mockResolvedValue(mission);
    mockListAssets.mockReturnValue([]);
    mockGetMissionFindings.mockReturnValue([]);
    mockListWorkOrders.mockReturnValueOnce([]).mockReturnValueOnce([fixtureWorkOrder()]);
    mockStartWorkOrder.mockResolvedValueOnce(fixtureWorkOrder({ status: "waiting_approval" }));

    await advanceMission("mission-1");

    expect(mockUpdateMission).toHaveBeenCalledWith("mission-1", { status: "recon" });
  });

  it("advances mission status to 'investigating' once assets exist and findings are unsettled", async () => {
    const mission = fixtureMission({ status: "recon" });
    mockGetMission.mockResolvedValue(mission);
    mockListAssets.mockReturnValue([fixtureAsset()]);
    mockGetMissionFindings.mockReturnValue([fixtureFinding({ status: "potential" })]);
    const validateWo = fixtureWorkOrder({ id: "wo-validate", agentId: "vulnerability-validator", status: "pending" });
    mockListWorkOrders.mockReturnValue([validateWo]);
    mockStartWorkOrder.mockResolvedValueOnce({ ...validateWo, status: "waiting_approval" });

    await advanceMission("mission-1");

    expect(mockUpdateMission).toHaveBeenCalledWith("mission-1", { status: "investigating" });
  });

  it("advances mission status to 'reporting' once every finding is settled and nothing is left to run", async () => {
    const mission = fixtureMission({ status: "validating" });
    mockGetMission.mockResolvedValue(mission);
    mockListAssets.mockReturnValue([fixtureAsset()]);
    mockGetMissionFindings.mockReturnValue([fixtureFinding({ status: "confirmed" })]);
    mockListWorkOrders.mockReturnValue([fixtureWorkOrder({ status: "completed" })]);

    const result = await advanceMission("mission-1");

    expect(mockUpdateMission).toHaveBeenCalledWith("mission-1", { status: "reporting" });
    expect(mockStartWorkOrder).not.toHaveBeenCalled();
    expect(result.workOrder).toBeUndefined();
  });

  it("never moves a mission backwards, and never touches one a human parked at paused/cancelled/review/completed", async () => {
    const mission = fixtureMission({ status: "reporting" });
    mockGetMission.mockResolvedValue(mission);
    mockListAssets.mockReturnValue([]); // would otherwise compute "recon", behind "reporting"
    mockGetMissionFindings.mockReturnValue([]);
    mockListWorkOrders.mockReturnValueOnce([]).mockReturnValueOnce([fixtureWorkOrder()]);
    mockStartWorkOrder.mockResolvedValueOnce(fixtureWorkOrder({ status: "waiting_approval" }));

    await advanceMission("mission-1");
    expect(mockUpdateMission).not.toHaveBeenCalled();

    vi.clearAllMocks();
    mockDependenciesSatisfied.mockReturnValue(true);
    const pausedMission = fixtureMission({ status: "paused" });
    mockGetMission.mockResolvedValue(pausedMission);
    mockListAssets.mockReturnValue([]);
    mockGetMissionFindings.mockReturnValue([]);
    mockListWorkOrders.mockReturnValue([]);

    await advanceMission("mission-1");
    expect(mockUpdateMission).not.toHaveBeenCalled();
  });

  it("pauses the chain (does not recurse) when the started work order settles at waiting_approval, failed, or cancelled", async () => {
    const mission = fixtureMission({ status: "recon" });
    mockGetMission.mockResolvedValue(mission);
    mockListAssets.mockReturnValue([fixtureAsset()]);
    mockGetMissionFindings.mockReturnValue([]);
    const wo = fixtureWorkOrder({ id: "wo-1", agentId: "web-analyzer", target: "example.com" });
    mockListWorkOrders.mockReturnValue([wo]);
    mockStartWorkOrder.mockResolvedValueOnce({ ...wo, status: "failed" });

    const result = await advanceMission("mission-1");

    expect(result.workOrder?.status).toBe("failed");
    expect(mockGetMission).toHaveBeenCalledTimes(1); // no recursive re-entry
  });

  it("recurses to pick up the next runnable work order once one completes", async () => {
    const mission = fixtureMission({ status: "recon" });
    mockGetMission.mockResolvedValue(mission);
    mockListAssets.mockReturnValue([fixtureAsset()]);
    mockGetMissionFindings.mockReturnValue([]);
    const first = fixtureWorkOrder({ id: "wo-1", agentId: "web-analyzer", target: "example.com", priority: 5 });
    const second = fixtureWorkOrder({ id: "wo-2", agentId: "web-analyzer", target: "other.example.com", priority: 1 });
    mockListWorkOrders
      .mockReturnValueOnce([first, second])
      .mockReturnValueOnce([first, second])
      .mockReturnValueOnce([{ ...first, status: "completed" }, second])
      .mockReturnValueOnce([{ ...first, status: "completed" }, second]);
    mockStartWorkOrder
      .mockResolvedValueOnce({ ...first, status: "completed" })
      .mockResolvedValueOnce({ ...second, status: "waiting_approval" });

    const result = await advanceMission("mission-1");

    expect(mockStartWorkOrder).toHaveBeenCalledTimes(2);
    expect(mockStartWorkOrder).toHaveBeenNthCalledWith(1, "wo-1", undefined, undefined);
    expect(mockStartWorkOrder).toHaveBeenNthCalledWith(2, "wo-2", undefined, undefined);
    expect(result.workOrder?.id).toBe("wo-2");
  });

  it("skips a pending work order whose dependencies aren't satisfied", async () => {
    const mission = fixtureMission({ status: "recon" });
    mockGetMission.mockResolvedValue(mission);
    mockListAssets.mockReturnValue([fixtureAsset()]);
    mockGetMissionFindings.mockReturnValue([]);
    const blocked = fixtureWorkOrder({ id: "wo-1", agentId: "web-analyzer", target: "example.com", dependencies: ["wo-0"] });
    mockListWorkOrders.mockReturnValue([blocked]);
    mockDependenciesSatisfied.mockReturnValue(false);

    const result = await advanceMission("mission-1");

    expect(mockStartWorkOrder).not.toHaveBeenCalled();
    expect(result.workOrder).toBeUndefined();
  });
});

describe("advanceMission after a human decision", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockDependenciesSatisfied.mockReturnValue(true);
    mockListAssets.mockReturnValue([fixtureAsset()]);
    mockGetMissionFindings.mockReturnValue([]);
    mockUpdateMission.mockImplementation(async (_id, patch) => fixtureMission(patch as Partial<Mission>));
  });

  it("resumes a work order paused at waiting_approval before doing anything else", async () => {
    mockGetMission.mockResolvedValue(fixtureMission({ status: "investigating" }));
    const paused = fixtureWorkOrder({ id: "wo-1", agentId: "web-analyzer", target: "example.com", status: "waiting_approval" });
    mockListWorkOrders.mockReturnValue([paused]);
    mockResumeWorkOrderIfReady.mockImplementation(async () => {
      paused.status = "completed";
      return paused;
    });

    await advanceMission("mission-1");

    expect(mockResumeWorkOrderIfReady).toHaveBeenCalledWith("wo-1", undefined, undefined);
    expect(mockStartWorkOrder).not.toHaveBeenCalled();
  });

  it("stops and explains why when a resumed work order failed", async () => {
    mockGetMission.mockResolvedValue(fixtureMission({ status: "investigating" }));
    const paused = fixtureWorkOrder({ id: "wo-1", agentId: "web-analyzer", status: "waiting_approval" });
    mockListWorkOrders.mockReturnValue([paused]);
    mockResumeWorkOrderIfReady.mockResolvedValue({ ...paused, status: "failed", result: "model offline" });

    const result = await advanceMission("mission-1");

    expect(result.workOrder?.status).toBe("failed");
    expect(result.blockedReason).toContain("model offline");
  });

  it.each(["paused", "cancelled", "review", "completed"] as const)("runs nothing for a %s mission", async (status) => {
    mockGetMission.mockResolvedValue(fixtureMission({ status }));
    mockListWorkOrders.mockReturnValue([fixtureWorkOrder({ id: "wo-1" })]);

    const result = await advanceMission("mission-1");

    expect(result.blockedReason).toContain(status);
    expect(mockStartWorkOrder).not.toHaveBeenCalled();
    expect(mockCreateWorkOrder).not.toHaveBeenCalled();
  });

  it("doesn't move a mission out of draft when it's blocked on having no scope", async () => {
    mockGetMission.mockResolvedValue(fixtureMission({ status: "draft", scope: [] }));
    mockListAssets.mockReturnValue([]);
    mockListWorkOrders.mockReturnValue([]);

    const result = await advanceMission("mission-1");

    expect(result.blockedReason).toContain("no scope");
    expect(mockUpdateMission).not.toHaveBeenCalled();
  });
});

describe("advanceMission auto-chain termination", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockDependenciesSatisfied.mockReturnValue(true);
    mockGetMissionFindings.mockReturnValue([]);
    mockUpdateMission.mockImplementation(async (_id, patch) => fixtureMission(patch as Partial<Mission>));
  });

  /** A store-like double: createWorkOrder really adds an order, startWorkOrder really settles it. */
  function withLiveOrders(settle: (wo: WorkOrder) => void) {
    const orders: WorkOrder[] = [];
    mockListWorkOrders.mockImplementation(() => [...orders]);
    mockCreateWorkOrder.mockImplementation(async (_missionId, input) => {
      const wo = fixtureWorkOrder({ ...input, id: `wo-${orders.length}`, relatedFindings: input.relatedFindings ?? [] });
      orders.push(wo);
      return wo;
    });
    mockStartWorkOrder.mockImplementation(async (id) => {
      const wo = orders.find((o) => o.id === id)!;
      settle(wo);
      return wo;
    });
    return orders;
  }

  it("doesn't loop forever when Recon 'completes' without registering any asset", async () => {
    // A model that answers in prose instead of calling a tool completes the order but changes
    // nothing, so the seed condition stays true.
    mockGetMission.mockResolvedValue(fixtureMission({ status: "recon" }));
    mockListAssets.mockReturnValue([]);
    const orders = withLiveOrders((wo) => {
      wo.status = "completed";
    });

    await advanceMission("mission-1");

    expect(orders).toHaveLength(1);
    expect(mockStartWorkOrder).toHaveBeenCalledTimes(1);
  });

  it("doesn't loop forever when Validation 'completes' without settling its finding", async () => {
    // A range, so no scope host joins the inventory - only the Validation order is under test here.
    mockGetMission.mockResolvedValue(fixtureMission({ status: "investigating", scope: ["203.0.113.0/24"] }));
    mockListAssets.mockReturnValue([fixtureAsset({ type: "port", value: "80/tcp" })]);
    mockGetMissionFindings.mockReturnValue([fixtureFinding({ id: "f-1", status: "potential" })]);
    const orders = withLiveOrders((wo) => {
      wo.status = "completed";
    });

    await advanceMission("mission-1");

    expect(orders).toHaveLength(1);
  });

  it("still retries that no-op Recon on the human's next advance call, just once", async () => {
    mockGetMission.mockResolvedValue(fixtureMission({ status: "recon" }));
    mockListAssets.mockReturnValue([]);
    const orders = withLiveOrders((wo) => {
      wo.status = "completed";
    });

    await advanceMission("mission-1");
    await advanceMission("mission-1");

    expect(orders).toHaveLength(2);
  });

  it("pauses after a bounded number of work orders in one call instead of running unattended forever", async () => {
    mockGetMission.mockResolvedValue(fixtureMission({ status: "investigating", scope: ["203.0.113.0/24"] }));
    // Every completed order "discovers" one more enumerable asset.
    const assets = [fixtureAsset({ value: "a0.example.com", type: "subdomain" })];
    mockListAssets.mockImplementation(() => [...assets]);
    const orders = withLiveOrders((wo) => {
      wo.status = "completed";
      assets.push(fixtureAsset({ value: `a${assets.length}.example.com`, type: "subdomain" }));
    });

    const result = await advanceMission("mission-1");

    expect(result.blockedReason).toContain("Paused after 25");
    expect(mockStartWorkOrder).toHaveBeenCalledTimes(25);
    expect(orders.length).toBeLessThanOrEqual(26);
  });
});

describe("advanceMission - an order waiting on a human note", () => {
  it("says so instead of returning nothing, and starts no other work", async () => {
    const paused = { id: "wo-1", missionId: "mission-1", agentId: "recon-agent", status: "waiting_approval" } as WorkOrder;
    mockGetMission.mockResolvedValue(fixtureMission());
    mockListWorkOrders.mockReturnValue([paused]);
    mockResumeWorkOrderIfReady.mockResolvedValueOnce(paused);
    vi.mocked(workOrderNeedsGuidance).mockReturnValueOnce(true);

    const result = await advanceMission("mission-1");

    expect(result.blockedReason).toContain("recon-agent");
    expect(result.blockedReason).toContain("needs a note");
    expect(mockStartWorkOrder).not.toHaveBeenCalled();
  });
});


describe("previewAdvance", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDependenciesSatisfied.mockReturnValue(true);
  });

  it("names the Recon order Advance would create, without creating it", async () => {
    mockGetMission.mockResolvedValue(fixtureMission());
    mockListAssets.mockReturnValue([]);
    mockGetMissionFindings.mockReturnValue([]);
    mockListWorkOrders.mockReturnValue([]);

    const preview = await previewAdvance("mission-1");

    expect(preview.next).toMatchObject({ agentId: "recon-agent", target: "example.com", existing: false });
    expect(mockCreateWorkOrder).not.toHaveBeenCalled();
  });

  it("prefers an existing pending order of higher priority", async () => {
    mockGetMission.mockResolvedValue(fixtureMission());
    mockListAssets.mockReturnValue([fixtureAsset({ type: "port", value: "80/tcp" })]);
    mockGetMissionFindings.mockReturnValue([]);
    mockListWorkOrders.mockReturnValue([
      { id: "wo-1", missionId: "mission-1", agentId: "recon-agent", objective: "Recon", target: "example.com", status: "pending", priority: 10, dependencies: [], createdAt: 1, relatedAssets: [], relatedFindings: [] },
    ]);

    expect((await previewAdvance("mission-1")).next).toMatchObject({ agentId: "recon-agent", existing: true });
  });

  it("explains why nothing would run, with the counts a human needs", async () => {
    mockGetMission.mockResolvedValue(fixtureMission({ status: "paused" }));
    mockListAssets.mockReturnValue([]);
    mockGetMissionFindings.mockReturnValue([fixtureFinding({ status: "confirmed" })]);
    mockListWorkOrders.mockReturnValue([]);

    const preview = await previewAdvance("mission-1");
    expect(preview.next).toBeUndefined();
    expect(preview.blockedReason).toMatch(/paused/);
    expect(preview.confirmedFindings).toBe(1);

    mockGetMission.mockResolvedValue(fixtureMission({ scope: [] }));
    expect((await previewAdvance("mission-1")).blockedReason).toMatch(/no scope/);
  });
});

describe("validatorObjective", () => {
  const finding = { id: "f2", title: "Sensitive file /.env readable", target: "http://h" };

  it("names confirmed findings at the same place and how to record a duplicate of one", () => {
    const objective = validatorObjective(finding, [{ id: "f1", title: "Exposed .env file", type: "interesting_file" }]);
    expect(objective).toContain('Already confirmed at the same location: "Exposed .env file" (id: f1, interesting_file)');
    expect(objective).toContain('record "duplicate" with duplicateOf set to that id');
    expect(objective).toContain("judge it on its own");
  });

  it("says nothing about duplicates when there are none to compare", () => {
    expect(validatorObjective(finding)).not.toContain("Already confirmed");
  });
});
