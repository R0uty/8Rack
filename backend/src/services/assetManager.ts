import { randomUUID } from "node:crypto";
import { listMissionIds, readMissionJson, writeMissionJson } from "./missionStore.js";
import { onMissionDeleted } from "./missionManager.js";
import { logActivity } from "./activityLog.js";
import { AssetNotFoundError } from "./errors.js";
import type { Asset, AssetCreateInput, AssetPatchInput } from "../types/asset.js";

const assets = new Map<string, Asset>();
const ASSETS_FILE = "assets.json";

function missionAssets(missionId: string): Asset[] {
  return [...assets.values()].filter((a) => a.missionId === missionId).sort((a, b) => b.lastSeen - a.lastSeen);
}

async function persistAssets(missionId: string): Promise<void> {
  await writeMissionJson(missionId, ASSETS_FILE, missionAssets(missionId));
}

// See missionManager.ts#onMissionDeleted - a deleted mission's assets must stop returning from the
// Asset Inventory instead of lingering as ghost records, same purge pattern every other
// mission-scoped store here registers.
onMissionDeleted((missionId) => {
  for (const [id, asset] of assets) {
    if (asset.missionId === missionId) assets.delete(id);
  }
});

/** Hydrates in-memory assets from disk - called once at server startup, mirrors
 * findingsManager.ts#loadFindingsFromDisk. */
export async function loadAssetsFromDisk(): Promise<void> {
  const missionIds = await listMissionIds();
  for (const missionId of missionIds) {
    const onDisk = await readMissionJson<Asset>(missionId, ASSETS_FILE);
    for (const asset of onDisk) assets.set(asset.id, asset);
  }
}

/** "port 3001/tcp", "service http" - the word an agent puts before the value it means. */
function withoutTypeWord(value: string): string {
  return value.trim().replace(/^(?:port|service)\s+/i, "");
}

/** A port arrives as "8765", "port 8765" or "127.0.0.1:8765" from an agent and as "8765/tcp" from a
 * scanner parser. */
function parsePort(value: string): { host?: string; port: number; protocol: string } | undefined {
  const match = /^(?:(.+):)?(\d{1,5})(?:\/(tcp|udp))?$/i.exec(withoutTypeWord(value));
  if (!match) return undefined;
  return { host: match[1]?.toLowerCase(), port: Number(match[2]), protocol: match[3]?.toLowerCase() ?? "tcp" };
}

/** Same port and protocol, with hosts that don't conflict - a scanner's "8765/tcp" carries no host, so
 * it matches a host-qualified entry, while "a.com:80" and "b.com:80" stay separate assets. */
function samePort(a: string, b: string): boolean {
  const left = parsePort(a);
  const right = parsePort(b);
  if (!left || !right || left.port !== right.port || left.protocol !== right.protocol) return false;
  return !left.host || !right.host || left.host === right.host;
}

interface ServiceParts {
  port?: number;
  protocol: string;
  name?: string;
}

const NAME = "([a-z][\\w.-]*)";
const PORT = "(\\d{1,5})(?:/(tcp|udp))?";
/** A scanner writes a service as "3001/tcp:http"; agents wrote the same one as "service 3001", "http",
 * "http on 3001/tcp", "http:3001" and "3001/tcp (http)" - four assets for one port in one live run. */
const SERVICE_SHAPES: { re: RegExp; read: (m: RegExpExecArray) => ServiceParts }[] = [
  { re: new RegExp(`^${PORT}:${NAME}$`, "i"), read: (m) => ({ port: +m[1], protocol: m[2] ?? "tcp", name: m[3] }) },
  { re: new RegExp(`^${PORT}\\s*\\(${NAME}\\)$`, "i"), read: (m) => ({ port: +m[1], protocol: m[2] ?? "tcp", name: m[3] }) },
  { re: new RegExp(`^${NAME}:(\\d{1,5})$`, "i"), read: (m) => ({ port: +m[2], protocol: "tcp", name: m[1] }) },
  { re: new RegExp(`^${NAME}\\s+on\\s+(?:port\\s+)?${PORT}$`, "i"), read: (m) => ({ port: +m[2], protocol: m[3] ?? "tcp", name: m[1] }) },
  { re: new RegExp(`^${PORT}$`, "i"), read: (m) => ({ port: +m[1], protocol: m[2] ?? "tcp" }) },
  { re: new RegExp(`^${NAME}$`, "i"), read: (m) => ({ protocol: "tcp", name: m[1] }) },
];

function parseService(value: string): ServiceParts | undefined {
  const v = withoutTypeWord(value);
  for (const { re, read } of SERVICE_SHAPES) {
    const m = re.exec(v);
    if (m) {
      const parts = read(m);
      return { ...parts, protocol: parts.protocol.toLowerCase(), name: parts.name?.toLowerCase() };
    }
  }
  return undefined;
}

/** The scanner's spelling ("3001/tcp:http"), as far as the value says it. */
function serviceValue(parts: ServiceParts): string {
  if (parts.port === undefined) return parts.name!;
  return parts.name ? `${parts.port}/${parts.protocol}:${parts.name}` : `${parts.port}/${parts.protocol}`;
}

/** An existing service this value means: the same port and name, or - when the value gives only one
 * of them - the one service of the mission that has it. Two ports running http keep "http" apart. */
function findService(missionId: string, value: string): Asset | undefined {
  const wanted = parseService(value);
  if (!wanted) return undefined;
  const services = [...assets.values()]
    .filter((a) => a.missionId === missionId && a.type === "service")
    .map((a) => ({ asset: a, parts: parseService(a.value) }))
    .filter((s): s is { asset: Asset; parts: ServiceParts } => s.parts !== undefined);
  const samePort = (p: ServiceParts) => p.port === wanted.port && p.protocol === wanted.protocol;
  if (wanted.port !== undefined && wanted.name) {
    const exact = services.find((s) => samePort(s.parts) && s.parts.name === wanted.name);
    if (exact) return exact.asset;
    // An agent's "3001" or "http" recorded first, now named in full.
    const partial = services.filter(
      (s) => (s.parts.name === undefined && samePort(s.parts)) || (s.parts.port === undefined && s.parts.name === wanted.name),
    );
    return partial.length === 1 ? partial[0].asset : undefined;
  }
  const matches = services.filter((s) => (wanted.port !== undefined ? samePort(s.parts) : s.parts.name === wanted.name));
  return matches.length === 1 ? matches[0].asset : undefined;
}

function findExisting(missionId: string, type: Asset["type"], value: string): Asset | undefined {
  if (type === "service") return findService(missionId, value);
  const key = value.toLowerCase();
  for (const a of assets.values()) {
    if (a.missionId !== missionId || a.type !== type) continue;
    if (a.value.toLowerCase() === key || (type === "port" && samePort(a.value, value))) return a;
  }
  return undefined;
}

/** A port or service in the scanner's spelling when the value can be read, so the next spelling of
 * it finds this asset. Anything else is kept as given. */
function canonicalValue(type: Asset["type"], value: string): string {
  if (type === "service") {
    const parts = parseService(value);
    return parts ? serviceValue(parts) : value;
  }
  if (type === "port") {
    const port = parsePort(value);
    if (port && !port.host) return `${port.port}/${port.protocol}`;
  }
  return value;
}

/** Case-insensitive lookup by raw value across every asset type for a mission - used to resolve a
 * new asset's best-effort parentId (e.g. a port asset's parent host) without the caller needing to
 * know the parent's exact type. */
export function getAssetByValue(missionId: string, value: string): Asset | undefined {
  const key = value.toLowerCase();
  return missionAssets(missionId).find((a) => a.value.toLowerCase() === key);
}

/**
 * Creates a new Asset or, if one already exists for the same (missionId, type, value), updates it
 * in place instead of duplicating: bumps lastSeen, merges metadata, and accepts a fresher
 * status/parentId if the caller supplies one. Mirrors findingsManager.ts#upsertFinding's dedup shape
 * one level simpler (no evidence/history/confidence to reconcile).
 */
export async function upsertAsset(missionId: string, input: AssetCreateInput): Promise<Asset> {
  const now = Date.now();
  const existing = findExisting(missionId, input.type, input.value);

  if (existing) {
    existing.lastSeen = now;
    // A service first recorded as just "3001" or "http" takes the full spelling once one arrives.
    if (input.type === "service") {
      const full = parseService(input.value);
      const current = parseService(existing.value);
      if (full?.port !== undefined && full.name && (current?.port === undefined || !current.name)) existing.value = serviceValue(full);
    }
    existing.metadata = { ...existing.metadata, ...input.metadata };
    if (input.status !== undefined) existing.status = input.status;
    if (input.discoveredBy !== undefined) existing.discoveredBy = input.discoveredBy;
    if (input.parentId !== undefined) existing.parentId = input.parentId;
    assets.set(existing.id, existing);
    await persistAssets(missionId);
    return existing;
  }

  const created: Asset = {
    id: randomUUID(),
    missionId,
    type: input.type,
    value: canonicalValue(input.type, input.value),
    status: input.status ?? "active",
    discoveredBy: input.discoveredBy ?? "unknown",
    source: input.source ?? "manual",
    firstSeen: now,
    lastSeen: now,
    metadata: input.metadata ?? {},
    parentId: input.parentId,
  };
  assets.set(created.id, created);
  await persistAssets(missionId);
  await logActivity(missionId, "asset_discovered", `${created.type} discovered: ${created.value}`, {
    assetId: created.id,
    type: created.type,
  });
  return created;
}

export async function updateAsset(id: string, patch: AssetPatchInput): Promise<Asset> {
  const asset = assets.get(id);
  if (!asset) throw new AssetNotFoundError(id);
  if (patch.status !== undefined) asset.status = patch.status;
  if (patch.metadata !== undefined) asset.metadata = { ...asset.metadata, ...patch.metadata };
  asset.lastSeen = Date.now();
  assets.set(asset.id, asset);
  await persistAssets(asset.missionId);
  return asset;
}

/** Removes an asset a human added by mistake, or one that isn't real. Its children keep existing
 * but lose the link to it. */
export async function deleteAsset(id: string): Promise<Asset> {
  const asset = assets.get(id);
  if (!asset) throw new AssetNotFoundError(id);
  assets.delete(id);
  for (const other of assets.values()) {
    if (other.parentId === id) delete other.parentId;
  }
  await persistAssets(asset.missionId);
  await logActivity(asset.missionId, "asset_removed", `${asset.type} removed: ${asset.value}`, { assetId: id, type: asset.type });
  return asset;
}

export function getAsset(id: string): Asset | undefined {
  return assets.get(id);
}

export function listAssets(missionId: string): Asset[] {
  return missionAssets(missionId);
}
