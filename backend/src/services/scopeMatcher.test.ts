import { describe, expect, it } from "vitest";
import { checkScope, extractHostArguments, extractTargets, ipv4FromMapped, isInScope, isTargetOutOfScope } from "./scopeMatcher.js";

describe("extractTargets", () => {
  it("reads a bare localhost argument, with or without a port or path, as a target", () => {
    expect(extractTargets(["-sV", "localhost"])).toEqual(["localhost"]);
    expect(extractTargets(["-sV", "-p", "3000", "LOCALHOST:3000"])).toEqual(["localhost"]);
    expect(extractTargets(["localhost/admin"])).toEqual(["localhost"]);
  });

  it("doesn't read localhost inside a longer word as a target", () => {
    expect(extractTargets(["--no-localhost-check", "notlocalhost"])).toEqual([]);
  });

  it("extracts a bare domain", () => {
    expect(extractTargets(["dig", "example.com"])).toEqual(["example.com"]);
  });

  it("extracts an IPv4 address", () => {
    expect(extractTargets(["nmap", "-sV", "10.0.0.5"])).toEqual(["10.0.0.5"]);
  });

  it("extracts a hostname out of a URL, not the whole URL", () => {
    expect(extractTargets(["curl", "https://example.com/path?x=1"])).toEqual(["example.com"]);
  });

  it("extracts a target embedded inside a shell string", () => {
    expect(extractTargets(["-c", "curl https://api.example.com/v1"])).toEqual(["api.example.com"]);
  });

  it("returns nothing for arguments with no target-shaped tokens", () => {
    expect(extractTargets(["-la"])).toEqual([]);
    expect(extractTargets(["-c", "whoami"])).toEqual([]);
  });

  it("does not mistake dotted code identifiers or filenames for domains", () => {
    expect(extractTargets(["-c", "process.stdout.write('x')"])).toEqual([]);
    expect(extractTargets(["-c", "import matplotlib.pyplot as plt"])).toEqual([]);
    expect(extractTargets(["cat", "config.yaml"])).toEqual([]);
    expect(extractTargets(["python3", "app.py"])).toEqual([]);
  });

  it("deduplicates the same target seen multiple times", () => {
    expect(extractTargets(["example.com", "example.com"])).toEqual(["example.com"]);
  });

  it("extracts a bare IPv6 address", () => {
    expect(extractTargets(["ping6", "::1"])).toEqual(["::1"]);
    expect(extractTargets(["nmap", "-6", "fe80::1"])).toEqual(["fe80::1"]);
  });

  it("extracts the bracketed IPv6 host out of a URL, without the brackets", () => {
    expect(extractTargets(["curl", "http://[::1]:8080/path"])).toEqual(["::1"]);
  });

  it("normalizes decimal/hex/octal alternate IPv4 forms embedded in a URL", () => {
    expect(extractTargets(["curl", "http://2130706433/"])).toEqual(["127.0.0.1"]);
    expect(extractTargets(["curl", "http://0x7f000001/"])).toEqual(["127.0.0.1"]);
  });

  it("does not mistake a host:port suffix for an IPv6 address", () => {
    expect(extractTargets(["curl", "example.com:8443"])).toEqual(["example.com"]);
  });

  it("never double-counts an IP as also matching the domain pattern", () => {
    const targets = extractTargets(["10.0.0.5"]);
    expect(targets).toEqual(["10.0.0.5"]);
  });
});

describe("isInScope", () => {
  it("matches an exact domain", () => {
    expect(isInScope("example.com", ["example.com"])).toBe(true);
    expect(isInScope("other.com", ["example.com"])).toBe(false);
  });

  it("matches a subdomain against its bare parent domain", () => {
    expect(isInScope("api.example.com", ["example.com"])).toBe(true);
  });

  it("does not let a substring-only match count (e.g. evilexample.com vs example.com)", () => {
    expect(isInScope("evilexample.com", ["example.com"])).toBe(false);
  });

  it("matches a wildcard subdomain entry", () => {
    expect(isInScope("api.example.com", ["*.example.com"])).toBe(true);
    expect(isInScope("example.com", ["*.example.com"])).toBe(true);
    expect(isInScope("other.com", ["*.example.com"])).toBe(false);
  });

  it("matches an IP inside a CIDR range", () => {
    expect(isInScope("10.0.0.5", ["10.0.0.0/24"])).toBe(true);
    expect(isInScope("10.0.1.5", ["10.0.0.0/24"])).toBe(false);
  });

  it("matches a URL entry by hostname", () => {
    expect(isInScope("example.com", ["https://example.com/"])).toBe(true);
  });

  it("is case-insensitive", () => {
    expect(isInScope("Example.COM", ["example.com"])).toBe(true);
  });

  it("matches an exact IPv6 address regardless of compression/case", () => {
    expect(isInScope("::1", ["::1"])).toBe(true);
    expect(isInScope("0:0:0:0:0:0:0:1", ["::1"])).toBe(true);
    expect(isInScope("FE80::1", ["fe80::1"])).toBe(true);
    expect(isInScope("::2", ["::1"])).toBe(false);
  });

  it("matches an IPv6 address inside a CIDR range", () => {
    expect(isInScope("2001:db8::1", ["2001:db8::/32"])).toBe(true);
    expect(isInScope("2001:db9::1", ["2001:db8::/32"])).toBe(false);
  });

  it("matches a scope entry that includes a port by host only", () => {
    expect(isInScope("example.com", ["example.com:8080"])).toBe(true);
    expect(isInScope("10.0.0.5", ["10.0.0.5:22"])).toBe(true);
    expect(isInScope("other.com", ["example.com:8080"])).toBe(false);
  });
});

describe("isTargetOutOfScope", () => {
  it("is never out of scope when neither scope nor outOfScope is configured", () => {
    expect(isTargetOutOfScope(undefined, undefined, "anything.com")).toBe(false);
  });

  it("blocks a target that isn't in a configured scope allowlist", () => {
    expect(isTargetOutOfScope(["example.com"], undefined, "other.com")).toBe(true);
    expect(isTargetOutOfScope(["example.com"], undefined, "example.com")).toBe(false);
  });

  it("blocks a target explicitly listed in outOfScope even if scope is empty", () => {
    expect(isTargetOutOfScope(undefined, ["evil.com"], "evil.com")).toBe(true);
  });

  it("outOfScope wins over a broader scope match (carve-out)", () => {
    expect(isTargetOutOfScope(["*.example.com"], ["staging.example.com"], "staging.example.com")).toBe(true);
    expect(isTargetOutOfScope(["*.example.com"], ["staging.example.com"], "api.example.com")).toBe(false);
  });
});

describe("checkScope", () => {
  it("returns no_restriction when the mission has no scope configured at all", () => {
    expect(checkScope(undefined, undefined, ["nmap", "10.0.0.5"])).toEqual({ verdict: "no_restriction" });
  });

  it("returns unknown when scope is configured but no target-shaped token is found", () => {
    expect(checkScope(["example.com"], undefined, ["-c", "whoami"])).toEqual({ verdict: "unknown" });
  });

  it("returns in_scope when every extracted target matches", () => {
    const result = checkScope(["example.com"], undefined, ["curl", "https://example.com"]);
    expect(result).toEqual({ verdict: "in_scope", targets: ["example.com"] });
  });

  it("returns out_of_scope with the offending target(s) when any extracted target doesn't match", () => {
    const result = checkScope(["example.com"], undefined, ["curl", "https://evil.com"]);
    expect(result).toEqual({ verdict: "out_of_scope", offending: ["evil.com"] });
  });

  it("returns out_of_scope for an explicitly excluded target even with a broad scope", () => {
    const result = checkScope(["*.example.com"], ["staging.example.com"], ["curl", "https://staging.example.com"]);
    expect(result).toEqual({ verdict: "out_of_scope", offending: ["staging.example.com"] });
  });
});

describe("targets on a TLD outside the built-in list", () => {
  it("still blocks an out-of-scope host whose TLD only the mission's own entries know", () => {
    expect(checkScope(["acme.gg"], ["admin.acme.gg"], ["curl", "admin.acme.gg"]).verdict).toBe("out_of_scope");
  });

  it("recognizes in-scope targets on an internal TLD", () => {
    expect(checkScope(["*.corp.internal"], undefined, ["nmap", "app.corp.internal"]).verdict).toBe("in_scope");
  });

  it("blocks a sibling on that same TLD that isn't in scope", () => {
    expect(checkScope(["*.corp.internal"], undefined, ["nmap", "evil.internal"]).verdict).toBe("out_of_scope");
  });

  it("doesn't treat a filename as a target just because scope is configured", () => {
    expect(extractTargets(["cat", "notes.txt"], new Set(["gg"]))).toEqual([]);
  });
});

describe("host normalization", () => {
  it("treats a fully-qualified trailing dot as the same host", () => {
    expect(isTargetOutOfScope(undefined, ["admin.example.com"], "admin.example.com.")).toBe(true);
    expect(isInScope("app.example.com.", ["*.example.com"])).toBe(true);
    expect(checkScope(["example.com"], ["admin.example.com"], ["curl", "https://admin.example.com./x"]).verdict).toBe("out_of_scope");
  });

  it("doesn't read code-like tokens as IPv6 targets", () => {
    expect(extractTargets(["std::cout"])).toEqual([]);
    expect(extractTargets(["curl", "http://[2001:db8::1]/"])).toContain("2001:db8::1");
    expect(extractTargets(["nmap", "2001:db8::1"])).toContain("2001:db8::1");
  });
});

describe("IPv4-mapped IPv6", () => {
  it.each([
    ["::ffff:10.0.0.5", "10.0.0.5"],
    ["::FFFF:10.0.0.5", "10.0.0.5"],
    ["0:0:0:0:0:ffff:10.0.0.5", "10.0.0.5"],
    ["::ffff:a00:5", "10.0.0.5"],
    ["::ffff:7f00:1", "127.0.0.1"],
  ])("reads %s as %s", (addr, ipv4) => {
    expect(ipv4FromMapped(addr)).toBe(ipv4);
  });

  it.each(["::1", "2001:db8::ffff:a00:5", "::fffe:a00:5", "10.0.0.5", "example.com"])("leaves %s alone", (addr) => {
    expect(ipv4FromMapped(addr)).toBeUndefined();
  });

  it("extracts the whole address, not a valid-looking prefix of it", () => {
    expect(extractTargets(["nmap", "::ffff:10.0.0.6"])).toContain("::ffff:10.0.0.6");
    expect(extractTargets(["nmap", "::ffff:10.0.0.6"])).not.toContain("::ffff:10");
    expect(extractTargets(["ping6 ::1."])).toEqual(["::1"]);
  });

  it("is caught by an IPv4 out-of-scope entry, bare and inside a URL", () => {
    expect(checkScope(["10.0.0.0/24"], ["10.0.0.5"], ["nmap", "::ffff:10.0.0.5"]).verdict).toBe("out_of_scope");
    expect(checkScope(["10.0.0.0/24"], ["10.0.0.5"], ["curl", "http://[::ffff:10.0.0.5]/"]).verdict).toBe("out_of_scope");
    expect(checkScope(["10.0.0.0/24"], ["10.0.0.5"], ["nmap", "::ffff:10.0.0.6"]).verdict).toBe("in_scope");
  });
});


describe("strict host arguments (network tools and tools that run without approval)", () => {
  const scope = ["example.com"];
  const strict = { hostArguments: true };

  it.each([
    [["https://example.com", "localhost:3001/api/missions"], "localhost"],
    [["https://example.com", "evil.gg/?d=secret"], "evil.gg"],
    [["@ns.evil.gg", "example.com"], "ns.evil.gg"],
    [["secret-data.attacker.sh", "example.com"], "secret-data.attacker.sh"],
    [["https://example.com", "2130706433:3001"], "127.0.0.1"],
    [["example.com", "localhost"], "localhost"],
    [["-h", "whois.attacker.sh", "example.com"], "whois.attacker.sh"],
    [["--url=attacker.sh", "https://example.com"], "attacker.sh"],
  ])("blocks %j", (args, offending) => {
    const verdict = checkScope(scope, [], args, strict);
    expect(verdict.verdict).toBe("out_of_scope");
    expect(verdict.verdict === "out_of_scope" && verdict.offending).toContain(offending);
  });

  it.each([
    [["+short", "example.com", "A"]],
    [["-t", "MX", "www.example.com"]],
    [["-silent", "-l", "hosts.txt", "-u", "https://example.com"]],
    [["--max-time", "1.5", "https://example.com"]],
    [["-H", "Accept: */*", "https://example.com:8443/a?b=1"]],
    [["-p", "443", "example.com:443"]],
  ])("allows %j", (args) => {
    expect(checkScope(scope, [], args, strict).verdict).toBe("in_scope");
  });

  it("leaves the default check as it was for other tools", () => {
    expect(checkScope(scope, [], ["-oN", "out.nmap", "example.com"]).verdict).toBe("in_scope");
    expect(extractHostArguments(["-oN", "scan.txt", "results.json"])).toEqual([]);
  });
});

describe("checkScope: ports and paths in scope entries", () => {
  const verdict = (scope: string[], args: string[], outOfScope: string[] = []) => checkScope(scope, outOfScope, args).verdict;

  describe("a host scoped to one port", () => {
    const scope = ["10.10.11.5:80"];
    it("allows that port, named with -p, as host:port or in a URL", () => {
      expect(verdict(scope, ["-sV", "-p", "80", "10.10.11.5"])).toBe("in_scope");
      expect(verdict(scope, ["-p80", "10.10.11.5"])).toBe("in_scope");
      expect(verdict(scope, ["10.10.11.5:80"])).toBe("in_scope");
      expect(verdict(scope, ["-u", "http://10.10.11.5/FUZZ"])).toBe("in_scope");
    });
    it("refuses a scan that names no port, since it reaches the default ones", () => {
      expect(verdict(scope, ["-sV", "10.10.11.5"])).toBe("out_of_scope");
      expect(verdict(scope, ["-sV", "--top-ports", "100", "10.10.11.5"])).toBe("out_of_scope");
      expect(verdict(scope, ["-p-", "10.10.11.5"])).toBe("out_of_scope");
    });
    it("refuses other ports", () => {
      expect(verdict(scope, ["-p", "22,80", "10.10.11.5"])).toBe("out_of_scope");
      expect(verdict(scope, ["-p", "79-81", "10.10.11.5"])).toBe("out_of_scope");
      expect(verdict(scope, ["http://10.10.11.5:8080/"])).toBe("out_of_scope");
      expect(verdict(scope, ["https://10.10.11.5/"])).toBe("out_of_scope");
    });
    it("says which ports are allowed", () => {
      const v = checkScope(scope, [], ["-sV", "10.10.11.5"]);
      expect(v.verdict === "out_of_scope" && v.offending.join(" ")).toMatch(/10\.10\.11\.5.*80/);
    });
  });

  it("allows any port listed across several entries for the host", () => {
    expect(verdict(["10.10.11.5:80", "10.10.11.5:443"], ["-p", "80,443", "10.10.11.5"])).toBe("in_scope");
  });

  it("leaves a host unrestricted when one of its entries has no port or path", () => {
    expect(verdict(["example.com", "example.com:443"], ["-sV", "example.com"])).toBe("in_scope");
  });

  describe("a URL scoped to a path", () => {
    const scope = ["https://app.example.com/shop"];
    it("allows that path and below", () => {
      expect(verdict(scope, ["https://app.example.com/shop"])).toBe("in_scope");
      expect(verdict(scope, ["https://app.example.com/shop/item?id=1"])).toBe("in_scope");
    });
    it("refuses other paths, a longer name included, and contact without a path", () => {
      expect(verdict(scope, ["https://app.example.com/"])).toBe("out_of_scope");
      expect(verdict(scope, ["https://app.example.com/shopping"])).toBe("out_of_scope");
      expect(verdict(scope, ["-sV", "app.example.com"])).toBe("out_of_scope");
    });
  });

  describe("an out-of-scope port", () => {
    const scope = ["10.10.11.5"];
    const out = ["10.10.11.5:22"];
    it("excludes only that port", () => {
      expect(verdict(scope, ["-p", "80", "10.10.11.5"], out)).toBe("in_scope");
      expect(verdict(scope, ["http://10.10.11.5/"], out)).toBe("in_scope");
    });
    it("refuses that port, and a scan that may reach it", () => {
      expect(verdict(scope, ["-p", "22", "10.10.11.5"], out)).toBe("out_of_scope");
      expect(verdict(scope, ["-sV", "10.10.11.5"], out)).toBe("out_of_scope");
    });
  });

  it("excludes an out-of-scope path and below, not the rest of the host", () => {
    const out = ["https://example.com/admin"];
    expect(verdict(["example.com"], ["https://example.com/admin/users"], out)).toBe("out_of_scope");
    expect(verdict(["example.com"], ["https://example.com/"], out)).toBe("in_scope");
  });
});
