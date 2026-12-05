import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { addScreenshot, readScreenshot, removeScreenshot, MAX_SCREENSHOT_BYTES } from "./findingEvidence.js";
import { attachEvidence, detachEvidence, getFinding } from "./findingsManager.js";
import { missionDir } from "./missionStore.js";
import { FindingNotFoundError, InvalidEvidenceError } from "./errors.js";
import type { EvidenceItem, Finding } from "../types/finding.js";

vi.mock("./missionStore.js", async () => ({ missionDir: vi.fn(), writeFileAtomic: (await vi.importActual<typeof import("./missionStore.js")>("./missionStore.js")).writeFileAtomic }));
vi.mock("./findingsManager.js", () => ({ getFinding: vi.fn(), attachEvidence: vi.fn(), detachEvidence: vi.fn() }));

const MISSION = "11111111-1111-4111-8111-111111111111";
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 2)]);
let dir: string;
let finding: Finding;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "8rack-evidence-"));
  vi.mocked(missionDir).mockReturnValue(dir);
  finding = { id: "f1", missionId: MISSION, evidence: [] as EvidenceItem[] } as Finding;
  vi.mocked(getFinding).mockImplementation((id) => (id === "f1" ? finding : undefined));
  vi.mocked(attachEvidence).mockImplementation(async (_id, item) => {
    finding.evidence.push(item);
    return finding;
  });
  vi.mocked(detachEvidence).mockImplementation(async (_id, evidenceId) => {
    finding.evidence = finding.evidence.filter((e) => e.id !== evidenceId);
    return finding;
  });
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("addScreenshot", () => {
  it("stores the image under the mission's evidence folder and adds a screenshot item to the finding", async () => {
    await addScreenshot("f1", { data: PNG, name: "login page.png", caption: "Admin panel without auth" });

    const item = finding.evidence[0];
    expect(item).toMatchObject({ type: "screenshot", content: "Admin panel without auth", file: { name: "login page.png", contentType: "image/png", size: PNG.length } });
    expect(await readdir(path.join(dir, "evidence"))).toEqual([`${item.id}.png`]);
    expect(await readScreenshot("f1", item.id)).toEqual({ data: PNG, contentType: "image/png" });
  });

  it("decides the type from the file's bytes, not from what the upload says it is", async () => {
    await addScreenshot("f1", { data: JPEG, name: "shot.png" });
    expect(finding.evidence[0].file?.contentType).toBe("image/jpeg");
  });

  it("refuses anything that isn't a PNG, JPEG, GIF or WebP image - SVG and HTML included", async () => {
    for (const data of [Buffer.from("<svg onload=alert(1)>"), Buffer.from("<html><script>alert(1)</script>")]) {
      await expect(addScreenshot("f1", { data, name: "x.svg" })).rejects.toBeInstanceOf(InvalidEvidenceError);
    }
    expect(finding.evidence).toEqual([]);
  });

  it("refuses an empty or oversized image", async () => {
    await expect(addScreenshot("f1", { data: Buffer.alloc(0), name: "x.png" })).rejects.toBeInstanceOf(InvalidEvidenceError);
    const huge = Buffer.concat([PNG, Buffer.alloc(MAX_SCREENSHOT_BYTES)]);
    await expect(addScreenshot("f1", { data: huge, name: "x.png" })).rejects.toBeInstanceOf(InvalidEvidenceError);
  });

  it("keeps only the base name of the uploaded file, trimmed", async () => {
    await addScreenshot("f1", { data: PNG, name: "../../etc/passwd\u0000.png" });
    expect(finding.evidence[0].file?.name).toBe("passwd.png");
    expect(finding.evidence[0].content).toBe("passwd.png");
  });

  it("throws FindingNotFoundError for an unknown finding", async () => {
    await expect(addScreenshot("nope", { data: PNG, name: "x.png" })).rejects.toBeInstanceOf(FindingNotFoundError);
  });
});

describe("removeScreenshot", () => {
  it("deletes the file and the finding's item", async () => {
    await addScreenshot("f1", { data: PNG, name: "x.png" });
    const id = finding.evidence[0].id;

    await removeScreenshot("f1", id);

    expect(finding.evidence).toEqual([]);
    expect(await readdir(path.join(dir, "evidence"))).toEqual([]);
    await expect(readScreenshot("f1", id)).rejects.toBeInstanceOf(InvalidEvidenceError);
  });
});

describe("readScreenshot", () => {
  it("only serves an item that is a screenshot on that finding", async () => {
    finding.evidence.push({ id: "../mission", type: "note", content: "x", createdAt: 1 });
    await expect(readScreenshot("f1", "../mission")).rejects.toBeInstanceOf(InvalidEvidenceError);
  });
});
