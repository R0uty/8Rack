import { describe, expect, it } from "vitest";
import { joinArgs, splitArgs } from "./shellArgs";

describe("splitArgs", () => {
  it("splits on whitespace", () => {
    expect(splitArgs("  -sV -p 80,443   {target} ")).toEqual(["-sV", "-p", "80,443", "{target}"]);
  });

  it("keeps quoted text together, in either kind of quote", () => {
    expect(splitArgs(`-H "Host: box.htb" -d 'a b' {target}`)).toEqual(["-H", "Host: box.htb", "-d", "a b", "{target}"]);
  });

  it("takes a backslash-escaped quote or space literally", () => {
    expect(splitArgs(String.raw`-d a\ b say\"hi\"`)).toEqual(["-d", "a b", 'say"hi"']);
  });

  it("returns nothing for blank input", () => {
    expect(splitArgs("   ")).toEqual([]);
  });
});

describe("joinArgs", () => {
  it("round-trips through splitArgs, quoting what needs it", () => {
    const args = ["-H", "Host: box.htb", "{target}", `it's`, ""];
    expect(splitArgs(joinArgs(args.filter(Boolean)))).toEqual(args.filter(Boolean));
    expect(joinArgs(["-sV", "{target}"])).toBe("-sV {target}");
  });
});
