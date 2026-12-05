import { describe, expect, it } from "vitest";
import { inflateRawSync } from "node:zlib";
import { buildZip } from "./zipWriter.js";

/** Reads a zip back the way an unzip tool does: from the end-of-central-directory record, through the
 * central directory, to each local header and its data. */
function readZip(zip: Buffer): Record<string, string> {
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(eocd).toBeGreaterThan(-1);
  const count = zip.readUInt16LE(eocd + 10);
  let offset = zip.readUInt32LE(eocd + 16);
  const files: Record<string, string> = {};
  for (let i = 0; i < count; i++) {
    expect(zip.readUInt32LE(offset)).toBe(0x02014b50);
    const method = zip.readUInt16LE(offset + 10);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const localOffset = zip.readUInt32LE(offset + 42);
    const name = zip.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    expect(zip.readUInt32LE(localOffset)).toBe(0x04034b50);
    const localData = localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
    const data = zip.subarray(localData, localData + compressedSize);
    files[name] = (method === 8 ? inflateRawSync(data) : data).toString("utf8");
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return files;
}

describe("buildZip", () => {
  it("writes a zip an unzip tool can read back, names and contents intact", () => {
    const zip = buildZip([
      { name: "mission/mission.json", data: Buffer.from('{"name":"Acme"}') },
      { name: "mission/execution-output/a.json", data: Buffer.from("x".repeat(5000)) },
      { name: "mission/empty.txt", data: Buffer.alloc(0) },
    ]);

    expect(readZip(zip)).toEqual({
      "mission/mission.json": '{"name":"Acme"}',
      "mission/execution-output/a.json": "x".repeat(5000),
      "mission/empty.txt": "",
    });
  });

  it("compresses what compresses", () => {
    expect(buildZip([{ name: "a.txt", data: Buffer.from("x".repeat(100_000)) }]).length).toBeLessThan(2000);
  });

  it("refuses a name that would unpack outside its folder", () => {
    expect(() => buildZip([{ name: "../evil.txt", data: Buffer.alloc(0) }])).toThrow();
    expect(() => buildZip([{ name: "/etc/passwd", data: Buffer.alloc(0) }])).toThrow();
  });
});
