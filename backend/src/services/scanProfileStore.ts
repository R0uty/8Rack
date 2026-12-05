/**
 * Custom Scan Profiles: chains of tool-server tools a human composes in Tools -> Scanner, saved next to
 * the four built-ins (scanners/builtins.ts) and run the same way (scanRunner.ts: one approval for the
 * whole chain, every step scope-checked). Global, not per mission: one small file,
 * `backend/data/scanners/custom-profiles.json`.
 *
 * A step may use only a tool that reaches a target (toolProfiles.ts `kind: "network"`) - never a
 * workspace tool such as write_file - and must name the run's target with "{target}", so a profile
 * can't carry a fixed host of its own past the person who picks the target.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getScanProfile, listScanProfiles, registerScanProfile, unregisterScanProfile } from "../extensions/scannerRegistry.js";
import { writeFileAtomic } from "./missionStore.js";
import { toolNamesWhere } from "./toolProfiles.js";
import { InvalidScanProfileError, ScanProfileNotFoundError } from "./errors.js";
import type { ScanProfile, ScanProfileStep } from "../types/scanner.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const CUSTOM_PROFILES_FILE = path.resolve(__dirname, "../../data/scanners/custom-profiles.json");

/** The tools a custom profile's step can use, sorted. */
export const COMPOSABLE_SCAN_TOOLS: readonly string[] = [...toolNamesWhere((p) => p.kind === "network")].sort();

const MAX_STEPS = 10;
const MAX_ARGUMENTS = 40;
const MAX_ARGUMENT_LENGTH = 500;
const DEFAULT_ICON = "🧩";

export interface CustomProfileInput {
  name: unknown;
  description?: unknown;
  icon?: unknown;
  steps: unknown;
}

let profilesFile = CUSTOM_PROFILES_FILE;
const customIds = new Set<string>();

function text(value: unknown, field: string, max: number, required: boolean): string {
  if (value === undefined && !required) return "";
  if (typeof value !== "string") throw new InvalidScanProfileError(`${field} must be text.`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new InvalidScanProfileError(`${field} is required.`);
  if (trimmed.length > max) throw new InvalidScanProfileError(`${field} can be at most ${max} characters.`);
  return trimmed;
}

function validStep(step: unknown, index: number): ScanProfileStep {
  const where = `Step ${index + 1}`;
  if (!step || typeof step !== "object") throw new InvalidScanProfileError(`${where} is not a step.`);
  const { toolId, arguments: args, label } = step as Record<string, unknown>;
  if (typeof toolId !== "string" || !COMPOSABLE_SCAN_TOOLS.includes(toolId)) {
    throw new InvalidScanProfileError(`${where}: "${String(toolId)}" isn't a tool a scan can use (${COMPOSABLE_SCAN_TOOLS.join(", ")}).`);
  }
  if (!Array.isArray(args) || args.length === 0 || args.length > MAX_ARGUMENTS) {
    throw new InvalidScanProfileError(`${where}: give 1 to ${MAX_ARGUMENTS} arguments.`);
  }
  if (!args.every((a) => typeof a === "string" && a.length > 0 && a.length <= MAX_ARGUMENT_LENGTH)) {
    throw new InvalidScanProfileError(`${where}: every argument must be text of 1 to ${MAX_ARGUMENT_LENGTH} characters.`);
  }
  if (!args.some((a) => (a as string).includes("{target}"))) {
    throw new InvalidScanProfileError(`${where}: name the target with {target} in an argument - the run's target goes there.`);
  }
  const cleanLabel = text(label, `${where}'s label`, 80, false);
  return { toolId, arguments: args as string[], ...(cleanLabel ? { label: cleanLabel } : {}) };
}

function validProfile(id: string, input: CustomProfileInput): ScanProfile {
  if (!input || typeof input !== "object") throw new InvalidScanProfileError("A profile needs a name and steps.");
  const steps = input.steps;
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > MAX_STEPS) {
    throw new InvalidScanProfileError(`A profile has 1 to ${MAX_STEPS} steps.`);
  }
  return {
    id,
    name: text(input.name, "Name", 80, true),
    description: text(input.description, "Description", 500, false),
    icon: text(input.icon, "Icon", 8, false) || DEFAULT_ICON,
    steps: steps.map(validStep),
    builtin: false,
  };
}

async function persist(): Promise<void> {
  const custom = listScanProfiles().filter((p) => customIds.has(p.id));
  await mkdir(path.dirname(profilesFile), { recursive: true });
  await writeFileAtomic(profilesFile, JSON.stringify(custom, null, 2));
}

function requireCustom(id: string): void {
  if (customIds.has(id)) return;
  if (getScanProfile(id)) throw new InvalidScanProfileError(`"${id}" is a built-in profile; built-ins can't be changed. Make a new profile instead.`);
  throw new ScanProfileNotFoundError(id);
}

/** At startup: registers every saved profile. One that no longer holds up (a tool dropped from
 * toolProfiles.ts) is skipped with a warning, and stays in the file until the next save. */
export async function loadCustomScanProfiles(file = CUSTOM_PROFILES_FILE): Promise<void> {
  profilesFile = file;
  customIds.clear();
  let saved: unknown;
  try {
    saved = JSON.parse(await readFile(file, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.warn(`Couldn't read custom scan profiles from ${file}:`, err);
    return;
  }
  if (!Array.isArray(saved)) return;
  for (const entry of saved as (CustomProfileInput & { id?: unknown })[]) {
    try {
      if (typeof entry?.id !== "string" || !entry.id.startsWith("custom-")) throw new InvalidScanProfileError("bad id");
      const profile = validProfile(entry.id, entry);
      registerScanProfile(profile);
      customIds.add(profile.id);
    } catch (err) {
      console.warn("Skipping a saved scan profile:", err instanceof Error ? err.message : err);
    }
  }
}

export async function createCustomProfile(input: CustomProfileInput): Promise<ScanProfile> {
  const profile = validProfile(`custom-${randomUUID()}`, input);
  registerScanProfile(profile);
  customIds.add(profile.id);
  await persist();
  return profile;
}

export async function updateCustomProfile(id: string, input: CustomProfileInput): Promise<ScanProfile> {
  requireCustom(id);
  const profile = validProfile(id, input);
  registerScanProfile(profile);
  await persist();
  return profile;
}

export async function deleteCustomProfile(id: string): Promise<void> {
  requireCustom(id);
  unregisterScanProfile(id);
  customIds.delete(id);
  await persist();
}
