import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { apiTokenMatches, loadOrCreateApiToken, setApiToken } from "./apiToken.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "8rack-token-"));
});
afterEach(async () => {
  setApiToken(undefined);
  await rm(dir, { recursive: true, force: true });
});

describe("loadOrCreateApiToken", () => {
  it("creates a long random token readable only by its owner", async () => {
    const file = path.join(dir, "api-token");
    const token = await loadOrCreateApiToken(file);
    expect(token.length).toBeGreaterThanOrEqual(40);
    expect((await readFile(file, "utf-8")).trim()).toBe(token);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("keeps the same token across restarts, so a browser's saved link still works", async () => {
    const file = path.join(dir, "api-token");
    expect(await loadOrCreateApiToken(file)).toBe(await loadOrCreateApiToken(file));
  });

  it("replaces a token too short to be a secret", async () => {
    const file = path.join(dir, "api-token");
    await writeFile(file, "short\n");
    const token = await loadOrCreateApiToken(file);
    expect(token).not.toBe("short");
    expect(token.length).toBeGreaterThanOrEqual(40);
  });
});

describe("apiTokenMatches", () => {
  it("matches only the exact token, and nothing when none is loaded", () => {
    expect(apiTokenMatches("anything")).toBe(false);
    setApiToken("a".repeat(43));
    expect(apiTokenMatches("a".repeat(43))).toBe(true);
    expect(apiTokenMatches("a".repeat(42))).toBe(false);
    expect(apiTokenMatches(undefined)).toBe(false);
  });
});
