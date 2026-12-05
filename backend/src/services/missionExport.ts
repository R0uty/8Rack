/**
 * Mission export (GET /api/missions/:id/export): one zip of everything 8Rack keeps for a mission - its
 * JSON stores, every tool run's raw output, evidence files - plus each report as Markdown, for archiving
 * or attaching to a submission. Built from the files on disk, so nothing is left out when a new store is
 * added under missionDir(id).
 */
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { getMission } from "./missionManager.js";
import { missionDir } from "./missionStore.js";
import { MissionNotFoundError } from "./errors.js";
import { buildZip, type ZipEntry } from "./zipWriter.js";

function slug(text: string, fallback: string): string {
  const s = text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  return s || fallback;
}

/** Every regular file under dir, by its "/"-separated path relative to dir. Links are skipped, so a link
 * placed in a mission's folder can't pull a file from elsewhere into the export. */
async function walk(dir: string, prefix = ""): Promise<{ rel: string; abs: string; mtime: Date }[]> {
  let names: string[];
  try {
    names = (await readdir(dir)).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const out: { rel: string; abs: string; mtime: Date }[] = [];
  for (const name of names) {
    const abs = path.join(dir, name);
    const stat = await lstat(abs);
    const rel = prefix ? `${prefix}/${name}` : name;
    if (stat.isDirectory()) out.push(...(await walk(abs, rel)));
    else if (stat.isFile()) out.push({ rel, abs, mtime: stat.mtime });
  }
  return out;
}

const README = `This archive was exported by 8Rack.

- mission.json: the mission's scope, out-of-scope list and rules of engagement.
- findings.json, assets.json, workorders.json, activity.json, executions.json, tasks.json, scans.json,
  reports.json: the mission's records, as 8Rack stores them.
- execution-output/: the raw output of every finished tool run, one file per run.
- evidence/: files attached to findings (screenshots).
- reports/: each report as Markdown.
`;

export async function exportMission(missionId: string): Promise<{ filename: string; zip: Buffer }> {
  const mission = await getMission(missionId);
  if (!mission) throw new MissionNotFoundError(missionId);
  const dir = missionDir(missionId);
  const root = slug(mission.name, "mission");

  const entries: ZipEntry[] = [];
  for (const file of await walk(dir)) {
    entries.push({ name: `${root}/${file.rel}`, data: await readFile(file.abs), mtime: file.mtime });
  }

  let reports: { id?: string; title?: string; markdown?: string }[] = [];
  try {
    const parsed: unknown = JSON.parse(await readFile(path.join(dir, "reports.json"), "utf8"));
    if (Array.isArray(parsed)) reports = parsed;
  } catch {
    // No reports, or an unreadable file: it's still in the archive as it is.
  }
  for (const report of reports) {
    if (typeof report.markdown !== "string" || !report.markdown) continue;
    const id = slug(String(report.id ?? ""), "report").slice(0, 8);
    entries.push({ name: `${root}/reports/${slug(report.title ?? "", "report")}-${id}.md`, data: Buffer.from(report.markdown) });
  }
  entries.push({ name: `${root}/README.txt`, data: Buffer.from(README) });

  const date = new Date().toISOString().slice(0, 10);
  return { filename: `${root}-${date}.zip`, zip: buildZip(entries) };
}
