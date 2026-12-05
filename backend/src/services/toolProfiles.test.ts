import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_TOOL_PROFILE, TOOL_PROFILES, toolNamesWhere, toolProfile } from "./toolProfiles.js";

const CATALOG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../mcp-servers/tools/tools_server/catalog.py");
const catalogIds = [...readFileSync(CATALOG, "utf-8").matchAll(/\bid="([a-z][a-z0-9_]*)"/g)].map((m) => m[1]);

const sorted = (names: Iterable<string>) => [...names].sort();

describe("tool profiles", () => {
  it("cover every tool in the tool server's catalog, and nothing else", () => {
    expect(catalogIds.length).toBeGreaterThan(20);
    expect(sorted(Object.keys(TOOL_PROFILES))).toEqual(sorted(catalogIds));
  });

  it("give an unknown tool the safe default: asks first, full scope check, never reused", () => {
    expect(toolProfile("brand_new_tool")).toBe(DEFAULT_TOOL_PROFILE);
    expect(DEFAULT_TOOL_PROFILE).toMatchObject({ approvalByDefault: true, kind: "network" });
    expect(DEFAULT_TOOL_PROFILE.reusableRuns).toBeFalsy();
    expect(DEFAULT_TOOL_PROFILE.sameTaskFetch).toBeFalsy();
  });

  // The lists the registry replaced (ADR-001), exactly as they were - the move changes no behaviour.
  it.each([
    [
      "run without approval by default",
      (p: (typeof TOOL_PROFILES)[string]) => !p.approvalByDefault,
      ["dig", "whois", "nslookup", "subfinder", "dnsx", "gau", "waybackurls", "httpx", "whatweb", "wafw00f", "sslscan",
        "http_request", "read_file", "list_directory", "search_files", "grep"],
    ],
    ["workspace", (p: (typeof TOOL_PROFILES)[string]) => p.kind === "workspace", ["read_file", "write_file", "list_directory", "search_files", "grep"]],
    ["host arguments", (p: (typeof TOOL_PROFILES)[string]) => !!p.hostArguments, ["curl", "http_request", "dig", "nslookup", "whois"]],
    ["stdin", (p: (typeof TOOL_PROFILES)[string]) => !!p.stdin, ["write_file"]],
    [
      "reusable runs",
      (p: (typeof TOOL_PROFILES)[string]) => !!p.reusableRuns,
      ["nmap", "httpx", "ffuf", "katana", "nuclei", "subfinder", "whois", "dig", "nslookup", "nikto", "wpscan", "naabu", "dnsx",
        "gau", "waybackurls", "whatweb", "wafw00f", "feroxbuster", "gobuster", "arjun", "sslscan"],
    ],
    ["same-task fetch", (p: (typeof TOOL_PROFILES)[string]) => !!p.sameTaskFetch, ["http_request", "curl"]],
    ["used by the Director", (p: (typeof TOOL_PROFILES)[string]) => !!p.directorUses, ["nmap", "http_request"]],
  ])("derive the %s list as it was", (_label, predicate, expected) => {
    expect(sorted(toolNamesWhere(predicate))).toEqual(sorted(expected));
  });

  it("keep the install hints that aren't a plain apt package", () => {
    expect(toolProfile("httpx").install).toContain("httpx-toolkit");
    expect(toolProfile("dig").install).toBe("sudo apt install dnsutils");
    expect(toolProfile("nmap").install).toBeUndefined();
  });
});
