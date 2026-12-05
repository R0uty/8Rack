import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
import { exportMission } from "./missionExport.js";
import { getMission } from "./missionManager.js";
import { missionDir } from "./missionStore.js";
import { MissionNotFoundError } from "./errors.js";

vi.mock("./missionManager.js", () => ({ getMission: vi.fn() }));
vi.mock("./missionStore.js", () => ({ missionDir: vi.fn() }));

const ID = "11111111-1111-4111-8111-111111111111";
let dir: string;

/** File names and contents in a zip, read from its central directory. */
function entries(zip: Buffer): Record<string, string> {
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let offset = zip.readUInt32LE(eocd + 16);
  const out: Record<string, string> = {};
  for (let i = 0; i < zip.readUInt16LE(eocd + 10); i++) {
    const nameLength = zip.readUInt16LE(offset + 28);
    const name = zip.subarray(offset + 46, offset + 46 + nameLength).toString();
    const local = zip.readUInt32LE(offset + 42);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + zip.readUInt32LE(offset + 20));
    out[name] = (zip.readUInt16LE(offset + 10) === 8 ? inflateRawSync(data) : data).toString();
    offset += 46 + nameLength + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
  }
  return out;
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "8rack-export-"));
  vi.mocked(missionDir).mockReturnValue(dir);
  vi.mocked(getMission).mockResolvedValue({ id: ID, name: "HTB: Easy Box!", notes: "", createdAt: 1 });
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("exportMission", () => {
  it("zips every file of the mission under one folder named after it, raw tool output included", async () => {
    await writeFile(path.join(dir, "mission.json"), '{"name":"HTB"}');
    await mkdir(path.join(dir, "execution-output"));
    await writeFile(path.join(dir, "execution-output", "e1.json"), '{"stdout":"80/tcp open"}');

    const { filename, zip } = await exportMission(ID);

    expect(filename).toMatch(/^htb-easy-box-\d{4}-\d{2}-\d{2}\.zip$/);
    const files = entries(zip);
    expect(files["htb-easy-box/mission.json"]).toBe('{"name":"HTB"}');
    expect(files["htb-easy-box/execution-output/e1.json"]).toBe('{"stdout":"80/tcp open"}');
    expect(files["htb-easy-box/README.txt"]).toMatch(/8Rack/);
  });

  it("adds each report as a Markdown file", async () => {
    await writeFile(path.join(dir, "reports.json"), JSON.stringify([{ id: "abcdef12-0000", title: "SQLi in /login", markdown: "# SQLi\n\nDetails" }]));

    const files = entries((await exportMission(ID)).zip);

    expect(files["htb-easy-box/reports/sqli-in-login-abcdef12.md"]).toBe("# SQLi\n\nDetails");
  });

  it("leaves out a link, so nothing outside the mission's folder gets in", async () => {
    const outside = path.join(dir, "..", `outside-${path.basename(dir)}.txt`);
    await writeFile(outside, "secret");
    await symlink(outside, path.join(dir, "link.txt"));
    try {
      const files = entries((await exportMission(ID)).zip);
      expect(Object.keys(files).some((n) => n.endsWith("link.txt"))).toBe(false);
    } finally {
      await rm(outside, { force: true });
    }
  });

  it("throws MissionNotFoundError for a mission that doesn't exist", async () => {
    vi.mocked(getMission).mockResolvedValue(undefined);
    await expect(exportMission(ID)).rejects.toBeInstanceOf(MissionNotFoundError);
  });
});
