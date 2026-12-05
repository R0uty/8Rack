import { describe, expect, it } from "vitest";
import { classifyScopeLine, classifyScopeText } from "./scopeLines";

describe("classifyScopeLine", () => {
  it.each([
    ["example.com", "domain"],
    ["*.example.com", "wildcard"],
    ["10.0.0.5", "ip"],
    ["10.0.0.0/24", "cidr"],
    ["2001:db8::/32", "cidr"],
    ["https://app.example.com", "url"],
    ["example.com:8443", "host-port"],
    ["::1", "ipv6"],
    ["example.com/admin", "unrecognized"],
    ["not a target", "unrecognized"],
    ["10.0.0.0/40", "unrecognized"],
  ])("reads %s as %s", (line, kind) => {
    expect(classifyScopeLine(line).kind).toBe(kind);
  });

  it("says how big a CIDR range is", () => {
    expect(classifyScopeLine("10.0.0.0/24").meaning).toContain("256 addresses");
  });

  it("says a port or path limits the line to it", () => {
    expect(classifyScopeLine("example.com:8443").warning).toBeUndefined();
    expect(classifyScopeLine("example.com:8443").meaning).toMatch(/port 8443 only/);
    expect(classifyScopeLine("https://example.com/api").warning).toBeUndefined();
    expect(classifyScopeLine("https://example.com/api").meaning).toMatch(/\/api and below/);
    expect(classifyScopeLine("https://example.com:8443").meaning).toMatch(/port 8443 only/);
    expect(classifyScopeLine("https://example.com").warning).toBeUndefined();
  });

  it("flags lines that match nothing", () => {
    expect(classifyScopeLine("foo bar").warning).toMatch(/match nothing/);
  });
});

describe("classifyScopeText", () => {
  it("skips blank lines", () => {
    expect(classifyScopeText("a.com\n\n  \nb.com").map((l) => l.line)).toEqual(["a.com", "b.com"]);
  });
});
