import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { COMPOSABLE_SCAN_TOOLS, createCustomProfile, deleteCustomProfile, loadCustomScanProfiles, updateCustomProfile } from "./scanProfileStore.js";
import { getScanProfile, listScanProfiles, registerScanProfile, unregisterScanProfile } from "../extensions/scannerRegistry.js";
import { InvalidScanProfileError, ScanProfileNotFoundError } from "./errors.js";

let dir: string;
let file: string;
const input = {
  name: "Box recon",
  description: "Ports then web",
  steps: [
    { toolId: "nmap", arguments: ["-sV", "-p", "80,443", "{target}"] },
    { toolId: "http_request", arguments: ["http://{target}/"], label: "Front page" },
  ],
};

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "8rack-profiles-"));
  file = path.join(dir, "scanners", "custom-profiles.json");
  for (const p of listScanProfiles()) unregisterScanProfile(p.id);
  registerScanProfile({ id: "quick-recon", name: "Quick Recon", description: "", icon: "x", steps: [{ toolId: "dig", arguments: ["{target}"] }], builtin: true });
  await loadCustomScanProfiles(file);
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("custom scan profiles", () => {
  it("creates a profile, registers it next to the built-ins and saves it", async () => {
    const profile = await createCustomProfile(input);

    expect(profile).toMatchObject({ name: "Box recon", builtin: false, icon: "🧩", steps: input.steps });
    expect(profile.id).toMatch(/^custom-/);
    expect(getScanProfile(profile.id)).toEqual(profile);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual([profile]);
  });

  it("loads saved profiles back after a restart", async () => {
    const profile = await createCustomProfile(input);
    unregisterScanProfile(profile.id);

    await loadCustomScanProfiles(file);

    expect(getScanProfile(profile.id)).toEqual(profile);
  });

  it("updates and deletes a custom profile", async () => {
    const profile = await createCustomProfile(input);
    const updated = await updateCustomProfile(profile.id, { ...input, name: "Renamed" });
    expect(updated).toMatchObject({ id: profile.id, name: "Renamed" });

    await deleteCustomProfile(profile.id);
    expect(getScanProfile(profile.id)).toBeUndefined();
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual([]);
  });

  it("leaves the built-in profiles alone", async () => {
    await expect(updateCustomProfile("quick-recon", input)).rejects.toBeInstanceOf(InvalidScanProfileError);
    await expect(deleteCustomProfile("quick-recon")).rejects.toBeInstanceOf(InvalidScanProfileError);
    await expect(deleteCustomProfile("custom-nope")).rejects.toBeInstanceOf(ScanProfileNotFoundError);
  });

  it("offers only tools that reach a target - never the workspace tools", () => {
    expect(COMPOSABLE_SCAN_TOOLS).toContain("nmap");
    expect(COMPOSABLE_SCAN_TOOLS).not.toContain("write_file");
    expect(COMPOSABLE_SCAN_TOOLS).not.toContain("read_file");
  });

  it.each([
    ["no name", { ...input, name: "  " }],
    ["no steps", { ...input, steps: [] }],
    ["an unknown tool", { ...input, steps: [{ toolId: "rm", arguments: ["{target}"] }] }],
    ["a workspace tool", { ...input, steps: [{ toolId: "write_file", arguments: ["{target}", "x"] }] }],
    ["a step that never names the target", { ...input, steps: [{ toolId: "nmap", arguments: ["-sV", "10.0.0.1"] }] }],
    ["a non-string argument", { ...input, steps: [{ toolId: "nmap", arguments: ["{target}", 5] }] }],
    ["too many steps", { ...input, steps: Array.from({ length: 11 }, () => input.steps[0]) }],
  ])("refuses a profile with %s", async (_label, bad) => {
    await expect(createCustomProfile(bad as never)).rejects.toBeInstanceOf(InvalidScanProfileError);
  });
});
