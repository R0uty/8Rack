/**
 * Screenshots on findings: a human attaches an image as evidence (POST /api/findings/:id/evidence). The
 * bytes go in the mission's evidence/ folder as `<evidence id>.<ext>`, and the finding gets a
 * "screenshot" EvidenceItem describing them. Only PNG, JPEG, GIF and WebP, decided from the file's own
 * bytes: no SVG or HTML, which a browser would run as a page if the file were ever opened directly.
 * Mission export (missionExport.ts) includes the folder, and deleting the mission removes it.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { attachEvidence, detachEvidence, getFinding } from "./findingsManager.js";
import { missionDir, writeFileAtomic } from "./missionStore.js";
import { FindingNotFoundError, InvalidEvidenceError } from "./errors.js";
import { SCREENSHOT_EXTENSIONS } from "../types/finding.js";
import type { EvidenceFile, EvidenceItem, Finding } from "../types/finding.js";

export const MAX_SCREENSHOT_BYTES = 10 * 1024 * 1024;
/** Per finding - the findings store keeps every screenshot (findingsManager.ts#trimEvidence). */
export const MAX_SCREENSHOTS_PER_FINDING = 20;
const MAX_CAPTION = 500;

const EXTENSIONS = SCREENSHOT_EXTENSIONS;

function sniffImage(data: Buffer): EvidenceFile["contentType"] | undefined {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.length >= 6 && /^GIF8[79]a$/.test(data.subarray(0, 6).toString("latin1"))) return "image/gif";
  if (data.length >= 12 && data.subarray(0, 4).toString("latin1") === "RIFF" && data.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return undefined;
}

function displayName(name: string, fallback: string): string {
  // eslint-disable-next-line no-control-regex -- strip control characters from a user-supplied file name
  const base = path.basename(name.replace(/\\/g, "/")).replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return (base || fallback).slice(0, 200);
}

function requireFinding(findingId: string): Finding {
  const finding = getFinding(findingId);
  if (!finding) throw new FindingNotFoundError(findingId);
  return finding;
}

function screenshotOf(finding: Finding, evidenceId: string): EvidenceItem & { file: EvidenceFile } {
  const item = finding.evidence.find((e) => e.id === evidenceId);
  if (!item || item.type !== "screenshot" || !item.file) {
    throw new InvalidEvidenceError(`Finding "${finding.id}" has no screenshot "${evidenceId}"`, 404);
  }
  return item as EvidenceItem & { file: EvidenceFile };
}

function filePath(finding: Finding, item: EvidenceItem & { file: EvidenceFile }): string {
  // item.id was minted by addScreenshot (a UUID), and screenshotOf only returns items of this finding.
  return path.join(missionDir(finding.missionId), "evidence", `${item.id}.${EXTENSIONS[item.file.contentType]}`);
}

export async function addScreenshot(findingId: string, upload: { data: Buffer; name: string; caption?: string }): Promise<Finding> {
  const finding = requireFinding(findingId);
  if (upload.data.length === 0) throw new InvalidEvidenceError("The upload is empty.");
  if (upload.data.length > MAX_SCREENSHOT_BYTES) throw new InvalidEvidenceError(`A screenshot can be at most ${MAX_SCREENSHOT_BYTES / 1024 / 1024} MB.`);
  const contentType = sniffImage(upload.data);
  if (!contentType) throw new InvalidEvidenceError("Only PNG, JPEG, GIF and WebP images can be attached.");
  if (finding.evidence.filter((e) => e.type === "screenshot").length >= MAX_SCREENSHOTS_PER_FINDING) {
    throw new InvalidEvidenceError(`A finding can have at most ${MAX_SCREENSHOTS_PER_FINDING} screenshots. Remove one first.`);
  }

  const name = displayName(upload.name, `screenshot.${EXTENSIONS[contentType]}`);
  const item = {
    id: randomUUID(),
    type: "screenshot" as const,
    content: upload.caption?.trim().slice(0, MAX_CAPTION) || name,
    createdAt: Date.now(),
    file: { name, contentType, size: upload.data.length },
  };
  const target = filePath(finding, item);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFileAtomic(target, upload.data);
  try {
    return await attachEvidence(findingId, item);
  } catch (err) {
    await rm(target, { force: true });
    throw err;
  }
}

export async function readScreenshot(findingId: string, evidenceId: string): Promise<{ data: Buffer; contentType: EvidenceFile["contentType"] }> {
  const finding = requireFinding(findingId);
  const item = screenshotOf(finding, evidenceId);
  try {
    return { data: await readFile(filePath(finding, item)), contentType: item.file.contentType };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new InvalidEvidenceError(`The file of screenshot "${evidenceId}" is missing.`, 404);
    throw err;
  }
}

export async function removeScreenshot(findingId: string, evidenceId: string): Promise<Finding> {
  const finding = requireFinding(findingId);
  const item = screenshotOf(finding, evidenceId);
  const updated = await detachEvidence(findingId, evidenceId);
  await rm(filePath(finding, item), { force: true });
  return updated;
}

/** When a finding is deleted, its screenshots go with it. */
export async function removeScreenshotFiles(finding: Finding): Promise<void> {
  for (const item of finding.evidence) {
    if (item.type === "screenshot" && item.file) await rm(filePath(finding, item as EvidenceItem & { file: EvidenceFile }), { force: true });
  }
}
