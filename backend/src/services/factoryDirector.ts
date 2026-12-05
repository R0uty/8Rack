import { sameLocationFindings } from "./findingLocation.js";
import { isIP } from "node:net";
import { getMission, updateMission } from "./missionManager.js";
import { listAssets, upsertAsset } from "./assetManager.js";
import { extractTargets, isTargetOutOfScope, tldsFromEntries } from "./scopeMatcher.js";
import { getMissionFindings } from "./findingsManager.js";
import { createWorkOrder, dependenciesSatisfied, listWorkOrders, resumeWorkOrderIfReady, startWorkOrder, workOrderNeedsGuidance } from "./workOrderManager.js";
import { logActivity } from "./activityLog.js";
import { MissionNotFoundError } from "./errors.js";
import { VALIDATOR_AGENT_ID } from "./orchestrator.js";
import type { ChunkListener } from "./orchestrator.js";
import type { Mission, MissionStatus } from "../types/mission.js";
import type { Asset } from "../types/asset.js";
import type { Finding } from "../types/finding.js";
import type { WorkOrder, WorkOrderCreateInput } from "../types/workOrder.js";

/**
 * The Factory Director: reads a mission's scope/assets/findings/work orders and drives the factory
 * pipeline forward by creating and starting Security Work Orders - never a second execution
 * mechanism, every work order it starts runs through workOrderManager.ts#startWorkOrder, which
 * itself reuses services/orchestrator.ts exactly. Started by services/missionRunner.ts (from
 * POST /api/missions/:id/factory/advance), which runs advanceMission() in the background. Each call
 * auto-chains through everything that doesn't need human approval and pauses at the same "waiting_approval" point a work order's own
 * underlying OrchestratorTask would pause at. The runner calls it again once that confirmation
 * is settled.
 */

const RECON_AGENT_ID = "recon-agent";
const WEB_ANALYZER_AGENT_ID = "web-analyzer";

/** Asset types worth an Enumeration work order - a port/service/api/technology is already the
 * *result* of enumerating a host, not something to enumerate further. */
const ENUMERABLE_ASSET_TYPES: Asset["type"][] = ["domain", "subdomain", "ip"];

const UNSETTLED_FINDING_STATUSES: Finding["status"][] = ["potential", "investigating"];

/** A work order that's still pending/queued/running/waiting on a human - the only state worth
 * deduping a fresh Recon/Validation seed against. A `completed`/`failed`/`cancelled` one is
 * history, not a reason to refuse trying again *for these two specifically*, because both already
 * have an outer condition tied directly to the observable outcome (`assets.length === 0` for
 * Recon, `UNSETTLED_FINDING_STATUSES` for Validation) - if that condition is still true, whatever
 * the previous attempt did wasn't enough, regardless of why (an agent that declined to act because
 * the mission had no scope yet at the time, a `failed` execution, or anything else). The fresh
 * advance() call a human makes by clicking the button again *is* the attention that class of
 * non-outcome needs, not a reason to wedge the pipeline forever. The "Known issues" entry this fixes is in
 * docs/history/todo-archive.md. Enumeration doesn't get this treatment - see `hasBlockingWorkOrder` below for why. */
const IN_PROGRESS_WORK_ORDER_STATUSES: WorkOrder["status"][] = ["pending", "queued", "running", "waiting_approval"];

function hasInProgressWorkOrder(existing: WorkOrder[], predicate: (wo: WorkOrder) => boolean): boolean {
  return existing.some((wo) => IN_PROGRESS_WORK_ORDER_STATUSES.includes(wo.status) && predicate(wo));
}

/** Statuses a human parks a mission at - the Director runs nothing for these until moved back. */
const HALTED_MISSION_STATUSES: (MissionStatus | undefined)[] = ["paused", "cancelled", "review", "completed"];

/** Bounds one advance call's auto-chain. Each order can register assets that seed more orders, and a
 * local model can invent assets indefinitely - this keeps that from running unattended forever. */
const MAX_WORK_ORDERS_PER_ADVANCE = 25;

/** Enumeration has no equivalent outer "didn't work yet" signal - a `completed` Enumeration work
 * order for a given asset generally did produce real analysis (findings, even if no *new* assets),
 * so unlike Recon/Validation it must stay permanently deduped once completed - re-seeding it on
 * every `advanceMission` call would mean re-analyzing the same asset forever. Only a genuine
 * non-outcome (`failed`/`cancelled`) is worth retrying. */
function hasBlockingWorkOrder(existing: WorkOrder[], predicate: (wo: WorkOrder) => boolean): boolean {
  return existing.some((wo) => predicate(wo) && wo.status !== "failed" && wo.status !== "cancelled");
}

/**
 * Recon reports what it finds on a host (ports, services) but rarely the host itself, which left
 * Enumeration with nothing to run on - so once recon has found anything, each concrete in-scope host
 * joins the inventory. Waiting until then keeps "no assets yet" meaning Recon goes first. A wildcard or
 * CIDR entry names a range, not a host, and is left for recon to resolve.
 */
async function withScopeHosts(mission: Mission, assets: Asset[]): Promise<Asset[]> {
  if (assets.length === 0) return assets;

  const all = [...assets];
  for (const entry of mission.scope ?? []) {
    if (entry.includes("*") || /\/\d+$/.test(entry)) continue;
    for (const host of extractTargets([entry], tldsFromEntries([entry]))) {
      if (isTargetOutOfScope(mission.scope, mission.outOfScope, host)) continue;
      if (all.some((asset) => asset.value.toLowerCase() === host)) continue;
      all.push(
        await upsertAsset(mission.id, {
          type: isIP(host) ? "ip" : "domain",
          value: host,
          status: "unverified",
          discoveredBy: "scope",
          source: "manual",
        }),
      );
    }
  }
  return all;
}

/**
 * Deterministic, rule-based work planning for v1 (see the plan's Design call #1) - reliable and
 * testable end-to-end without depending on an LLM planning call. Idempotent against *concurrent*
 * duplicates (never seeds a second work order while a matching one is still in progress).
 */
// The objectives each seeded order starts from. Exported so the tool-call compliance harness
// (cli/compliance/harness.ts) measures agents on exactly what the factory sends them.

export function reconObjective(scope: string[]): string {
  return (
    `Perform initial reconnaissance on this mission's in-scope targets: ${scope.join(", ")}. Discover ` +
    "subdomains, open ports, and running services, and register each one via the upsert_asset tool " +
    "(or let create_finding's automatic asset-mirroring do it for you when you log a domain/" +
    "subdomain/port/service/technology finding)."
  );
}

export function webAnalyzerObjective(asset: Pick<Asset, "value" | "type">, knownServices: string[]): string {
  return (
    `Enumerate and analyze "${asset.value}" (${asset.type}) for this mission - identify running ` +
    "services, technologies, and potential attack surface. Record anything notable via " +
    "create_finding, and any further assets you discover via upsert_asset." +
    (knownServices.length ? ` Already discovered on this mission: ${knownServices.join(", ")} - start from these rather than scanning again.` : "")
  );
}

/** `alreadyConfirmed`: confirmed or reported findings at the same location (findingLocation.ts). A 7b
 * validator given them only inside a query_findings list never called the finding a duplicate. */
export function validatorObjective(
  finding: Pick<Finding, "id" | "title" | "target">,
  alreadyConfirmed: Pick<Finding, "id" | "title" | "type">[] = [],
): string {
  const duplicateHint = alreadyConfirmed.length
    ? ` Already confirmed at the same location: ${alreadyConfirmed.map((f) => `"${f.title}" (id: ${f.id}, ${f.type})`).join("; ")}. ` +
      'If this finding reports the same issue as one of them, record "duplicate" with duplicateOf set to that id; ' +
      "if it is a different issue at the same place, judge it on its own."
    : "";
  return (
    `Validate finding "${finding.title}" (id: ${finding.id}, target: ${finding.target}) for this ` +
    `mission. Call query_findings with ["${finding.id}"] for its full evidence, then reproduce it with ` +
    "one narrow, real check aimed at exactly this finding - for a port or service, nmap -sV -p <port> " +
    "<host>; for a web finding, http_request to the URL. Don't repeat a broad scan that already ran: " +
    "asking for an identical command again only returns its recorded output. Assess reproducibility, whether the " +
    "target is actually in scope, whether the evidence is sufficient, whether the impact is " +
    "realistic, and whether this is likely a duplicate - then call validate_finding with your verdict." +
    duplicateHint
  );
}

function planSeeds(
  mission: Mission,
  assets: Asset[],
  findings: Finding[],
  existing: WorkOrder[],
  isFollowUp: boolean,
): WorkOrderCreateInput[] {
  const seeds: WorkOrderCreateInput[] = [];
  // Re-trying a settled Recon/Validation order is what a human's fresh advance call asks for (see
  // IN_PROGRESS_WORK_ORDER_STATUSES) - never the auto-chain's follow-up passes. A model that answers
  // in prose instead of calling a tool "completes" without changing the outcome, so re-seeding there
  // would loop forever, burning the local model with no human in the picture.
  const blocksReseed = isFollowUp ? hasBlockingWorkOrder : hasInProgressWorkOrder;

  if (assets.length === 0 && mission.scope?.length && !blocksReseed(existing, (wo) => wo.agentId === RECON_AGENT_ID)) {
    seeds.push({
      agentId: RECON_AGENT_ID,
      objective: reconObjective(mission.scope),
      target: mission.scope[0],
      priority: 10,
    });
  }

  const knownServices = assets.filter((a) => a.type === "port" || a.type === "service").map((a) => a.value);

  for (const asset of assets) {
    if (!ENUMERABLE_ASSET_TYPES.includes(asset.type)) continue;
    if (hasBlockingWorkOrder(existing, (wo) => wo.agentId === WEB_ANALYZER_AGENT_ID && wo.target === asset.value)) continue;
    seeds.push({
      agentId: WEB_ANALYZER_AGENT_ID,
      objective: webAnalyzerObjective(asset, knownServices),
      target: asset.value,
      priority: 5,
      relatedAssets: [asset.id],
    });
  }

  for (const finding of findings) {
    if (!UNSETTLED_FINDING_STATUSES.includes(finding.status)) continue;
    if (blocksReseed(existing, (wo) => wo.agentId === VALIDATOR_AGENT_ID && wo.relatedFindings.includes(finding.id))) continue;
    seeds.push({
      agentId: VALIDATOR_AGENT_ID,
      objective: validatorObjective(
        finding,
        sameLocationFindings(finding, findings).filter((f) => f.status === "confirmed" || f.status === "reported"),
      ),
      target: finding.target,
      priority: 8,
      relatedFindings: [finding.id],
    });
  }
  return seeds;
}

/** Creates the orders planSeeds asks for. Split so previewAdvance can ask the same question without
 * creating anything. */
async function seedWorkOrders(
  mission: Mission,
  assets: Asset[],
  findings: Finding[],
  existing: WorkOrder[],
  isFollowUp: boolean,
): Promise<void> {
  for (const seed of planSeeds(mission, assets, findings, existing, isFollowUp)) {
    await createWorkOrder(mission.id, seed);
  }
}

/** The pipeline stages the Director itself owns/advances through - "review"/"completed"/"paused"/
 * "cancelled" are deliberately excluded (require an explicit human action, see the plan's Phase 3
 * section), so `stageIndex` returns -1 for any of those and `maybeAdvanceMissionStatus` below never
 * touches a mission a human has moved into one of them. */
const DIRECTOR_STAGES: MissionStatus[] = ["draft", "ready", "recon", "investigating", "validating", "reporting"];

function stageIndex(status: MissionStatus | undefined): number {
  if (!status) return -1;
  return DIRECTOR_STAGES.indexOf(status);
}

/** No assets yet -> "recon". Assets exist but findings still need triage -> "investigating", or
 * "validating" specifically once a Validation work order for one of them is actually in flight (not
 * just queued) - a real, observable distinction rather than a guess. No unsettled findings but
 * discovery/enumeration work orders are still outstanding -> still "investigating" (a mission with
 * one asset and zero findings yet hasn't finished looking, it just hasn't found anything to triage
 * *yet*). Only once nothing is left to run and no finding needs triage -> "reporting" (report
 * generation itself, and the move to "review"/"completed", stay explicit human actions). */
function computeStage(assets: Asset[], findings: Finding[], workOrders: WorkOrder[]): MissionStatus {
  if (assets.length === 0) return "recon";

  const unsettled = findings.filter((f) => UNSETTLED_FINDING_STATUSES.includes(f.status));
  if (unsettled.length > 0) {
    const validationInFlight = workOrders.some(
      (wo) => wo.agentId === VALIDATOR_AGENT_ID && (wo.status === "running" || wo.status === "waiting_approval"),
    );
    return validationInFlight ? "validating" : "investigating";
  }

  const stillWorking = workOrders.some((wo) => IN_PROGRESS_WORK_ORDER_STATUSES.includes(wo.status));
  return stillWorking ? "investigating" : "reporting";
}

/** Only moves a mission *forward* through the Director-owned stages, and only if it's currently
 * sitting in one of them - a mission a human has parked at "paused"/"cancelled"/"review"/"completed"
 * (stageIndex -1, but status is set) is left untouched; a never-advanced mission (status undefined)
 * always advances since -1 < any real target index. */
async function maybeAdvanceMissionStatus(mission: Mission, computed: MissionStatus): Promise<Mission> {
  const current = stageIndex(mission.status);
  if (current === -1 && mission.status !== undefined) return mission;
  const target = DIRECTOR_STAGES.indexOf(computed);
  if (target <= current) return mission;
  const updated = await updateMission(mission.id, { status: computed });
  await logActivity(mission.id, "mission_status_changed", `Mission status changed: ${mission.status ?? "(none)"} -> ${computed}`, {
    from: mission.status,
    to: computed,
  });
  return updated;
}

export interface FactoryAdvanceResult {
  mission: Mission;
  /** The work order this call started, if any - undefined means nothing was runnable (either the
   * mission has no pending work at all, or everything pending has unmet dependencies). */
  workOrder?: WorkOrder;
  /** Set when advanceMission did nothing and there's a specific, actionable reason a human should
   * see rather than just silence - currently only "no scope configured yet", the exact confusion
   * this field was added to fix (a mission created with only a name has no
   * scope, so the Director correctly refuses to seed a Recon work order at all rather than sending
   * an agent out with no target - previously it seeded one anyway with a "no scope configured"
   * placeholder objective, which produced a useless completed work order and looked identical to a
   * silently broken button on every subsequent click). */
  blockedReason?: string;
}

/**
 * Advances one mission's factory pipeline by exactly as much as it can without a human: seeds any
 * newly-needed work orders, starts the next runnable one, and - if it completes without pausing -
 * recurses to pick up whatever that unlocked (new assets/findings may now exist), stopping only
 * once nothing is left to run or a work order needs approval. A work order that comes back
 * "failed"/"cancelled" also stops the chain here rather than immediately retrying something else -
 * that's a signal worth a human's attention, not something to paper over by moving on.
 */
export async function advanceMission(
  missionId: string,
  onChunk?: ChunkListener,
  signal?: AbortSignal,
  onWorkOrder?: (workOrderId: string) => void,
): Promise<FactoryAdvanceResult> {
  return advanceChain(missionId, onChunk, signal, 0, onWorkOrder);
}

function failureReason(wo: WorkOrder): string | undefined {
  if (wo.status !== "failed") return undefined;
  return `A work order for ${wo.agentId} failed${wo.result ? `: ${wo.result}` : "."} Retry it from Work Orders once that's resolved.`;
}

async function advanceChain(
  missionId: string,
  onChunk: ChunkListener | undefined,
  signal: AbortSignal | undefined,
  ranSoFar: number,
  onWorkOrder?: (workOrderId: string) => void,
): Promise<FactoryAdvanceResult> {
  const mission = await getMission(missionId);
  if (!mission) throw new MissionNotFoundError(missionId);

  if (HALTED_MISSION_STATUSES.includes(mission.status)) {
    return { mission, blockedReason: `This mission is ${mission.status} - move it back to an active status to run more work.` };
  }

  let workOrders = listWorkOrders(missionId);

  // Orders a human has just unblocked come first - their agents are waiting on a tool's result.
  for (const wo of workOrders) {
    if (wo.status !== "waiting_approval") continue;
    onWorkOrder?.(wo.id);
    const resumed = await resumeWorkOrderIfReady(wo.id, onChunk, signal);
    if (resumed.status === "failed" || resumed.status === "cancelled") {
      return { mission, workOrder: resumed, blockedReason: failureReason(resumed) };
    }
    if (workOrderNeedsGuidance(resumed)) {
      return {
        mission,
        workOrder: resumed,
        blockedReason: `${resumed.agentId}'s last tool request failed and it needs a note before it can continue - open the order in Work Orders and use Inspect.`,
      };
    }
  }

  // Read after resuming: the agents that just ran may have registered assets or findings.
  const assets = await withScopeHosts(mission, listAssets(missionId));
  const findings = getMissionFindings(missionId);

  await seedWorkOrders(mission, assets, findings, workOrders, ranSoFar > 0);
  workOrders = listWorkOrders(missionId);

  const needsScope = assets.length === 0 && !mission.scope?.length;
  const settledMission = needsScope ? mission : await maybeAdvanceMissionStatus(mission, computeStage(assets, findings, workOrders));

  const runnable = workOrders
    .filter((wo) => wo.status === "pending" && dependenciesSatisfied(wo))
    .sort((a, b) => b.priority - a.priority || a.createdAt - b.createdAt);
  const next = runnable[0];
  if (!next) {
    const blockedReason = needsScope
      ? "This mission has no scope configured yet - add at least one in-scope target before starting the factory."
      : undefined;
    return { mission: settledMission, blockedReason };
  }

  if (ranSoFar >= MAX_WORK_ORDERS_PER_ADVANCE) {
    return {
      mission: settledMission,
      blockedReason: `Paused after ${MAX_WORK_ORDERS_PER_ADVANCE} work orders in one run - review the results, then advance again to continue.`,
    };
  }

  onWorkOrder?.(next.id);
  const started = await startWorkOrder(next.id, onChunk, signal);
  if (started.status !== "completed") {
    return { mission: settledMission, workOrder: started, blockedReason: failureReason(started) };
  }

  return advanceChain(missionId, onChunk, signal, ranSoFar + 1, onWorkOrder);
}

export interface FactoryPreview {
  /** The order Advance would start first, if any: an existing pending one, or one it would create. */
  next?: { agentId: string; objective: string; target?: string; existing: boolean };
  /** Why nothing would run, when that's the case. */
  blockedReason?: string;
  /** Orders paused on a human, which Advance resumes first once they're settled. */
  waitingOnApproval: number;
  waitingOnGuidance: number;
  /** Findings still to triage (potential/investigating) and confirmed ones, for the "nothing to run" line. */
  unsettledFindings: number;
  confirmedFindings: number;
}

/**
 * What the next Advance would do, without doing any of it: the same seeding rules and runnable-order
 * choice as advanceChain, minus creating orders or adding scope hosts. Approximate in one way: scope
 * hosts that advanceChain would add as assets aren't counted, so their Enumeration orders show up
 * one Advance later than they run.
 */
export async function previewAdvance(missionId: string): Promise<FactoryPreview> {
  const mission = await getMission(missionId);
  if (!mission) throw new MissionNotFoundError(missionId);
  const workOrders = listWorkOrders(missionId);
  const assets = listAssets(missionId);
  const findings = getMissionFindings(missionId);
  const waiting = workOrders.filter((wo) => wo.status === "waiting_approval");
  const waitingOnGuidance = waiting.filter(workOrderNeedsGuidance).length;
  const counts = {
    waitingOnApproval: waiting.length - waitingOnGuidance,
    waitingOnGuidance,
    unsettledFindings: findings.filter((f) => UNSETTLED_FINDING_STATUSES.includes(f.status)).length,
    confirmedFindings: findings.filter((f) => f.status === "confirmed").length,
  };

  if (HALTED_MISSION_STATUSES.includes(mission.status)) {
    return { ...counts, blockedReason: `This mission is ${mission.status} - move it back to an active status to run more work.` };
  }
  if (assets.length === 0 && !mission.scope?.length) {
    return { ...counts, blockedReason: "This mission has no scope yet - add at least one in-scope target." };
  }

  const pending = workOrders
    .filter((wo) => wo.status === "pending" && dependenciesSatisfied(wo))
    .map((wo) => ({ agentId: wo.agentId, objective: wo.objective, target: wo.target, priority: wo.priority, createdAt: wo.createdAt, existing: true }));
  const seeded = planSeeds(mission, assets, findings, workOrders, false).map((seed, i) => ({
    agentId: seed.agentId,
    objective: seed.objective,
    target: seed.target,
    priority: seed.priority ?? 0,
    createdAt: Number.MAX_SAFE_INTEGER - 1000 + i,
    existing: false,
  }));
  const next = [...pending, ...seeded].sort((a, b) => b.priority - a.priority || a.createdAt - b.createdAt)[0];
  if (!next) return counts;
  return { ...counts, next: { agentId: next.agentId, objective: next.objective, target: next.target, existing: next.existing } };
}
