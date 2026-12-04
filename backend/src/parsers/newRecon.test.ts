import { describe, expect, it } from "vitest";
import { parse as naabu } from "./naabuParser.js";
import { parse as dnsx } from "./dnsxParser.js";
import { parse as gau } from "./gauParser.js";
import { parse as whatweb } from "./whatwebParser.js";
import { parse as wafw00f } from "./wafw00fParser.js";
import { parse as feroxbuster } from "./feroxbusterParser.js";
import { parse as gobuster } from "./gobusterParser.js";
import { parse as arjun } from "./arjunParser.js";
import { parse as sslscan } from "./sslscanParser.js";
import { parse as nmap } from "./nmapParser.js";
import { MAX_ARCHIVED_FINDINGS } from "./archivedUrls.js";
import { parseExecutionOutput } from "./index.js";
import { findingLocation } from "../services/findingLocation.js";

describe("naabuParser", () => {
  it("records the same port finding nmap does", () => {
    const [port] = naabu("example.com:443\n", "example.com");
    const [fromNmap] = nmap("443/tcp open  https\n", "example.com");
    expect([port.type, port.target, port.value]).toEqual([fromNmap.type, fromNmap.target, fromNmap.value]);
  });
});

describe("dnsxParser", () => {
  it("gathers each name's answers, in both -resp formats", () => {
    const out = "api.example.com [A] [10.0.0.1]\napi.example.com [A] [10.0.0.2]\nexample.com [93.184.216.34]\nwww.example.com\n";
    const findings = dnsx(out, "example.com");
    expect(findings.map((f) => [f.type, f.value])).toEqual([
      ["subdomain", "api.example.com"],
      ["domain", "example.com"],
      ["subdomain", "www.example.com"],
    ]);
    expect(findings[0].metadata?.records).toEqual([
      { type: "A", value: "10.0.0.1" },
      { type: "A", value: "10.0.0.2" },
    ]);
  });
});

describe("archived URLs (gau, waybackurls)", () => {
  it("labels them archived, skips static files, and folds URLs that differ only in values", () => {
    const out = [
      "https://example.com/search?q=shoes",
      "https://example.com/search?q=hats",
      "https://example.com/logo.png",
      "https://example.com/old/admin.php",
    ].join("\n");
    const findings = gau(out, "example.com");
    expect(findings.map((f) => f.value)).toEqual(["https://example.com/search?q=", "https://example.com/old/admin.php"]);
    expect(findings[0]).toMatchObject({ title: "Archived URL: https://example.com/search?q=", confidence: 0.4, tags: ["archived"] });
  });

  it("stops at the cap", () => {
    const out = Array.from({ length: MAX_ARCHIVED_FINDINGS + 50 }, (_, i) => `https://example.com/p${i}`).join("\n");
    expect(gau(out, "example.com")).toHaveLength(MAX_ARCHIVED_FINDINGS);
  });

  it("takes the host as the target even when a flag value comes last", () => {
    expect(parseExecutionOutput("gau", ["example.com", "--threads", "5"], "https://example.com/a")[0].target).toBe("example.com");
  });
});

describe("whatwebParser", () => {
  it("records software as product and version, and skips page facts", () => {
    const out =
      "http://127.0.0.2:8080 [200 OK] Apache[2.4.41], Country[RESERVED][ZZ], HTTPServer[Ubuntu Linux][Apache/2.4.41 (Ubuntu)], " +
      "IP[127.0.0.2], JQuery[3.5.1], PHP[7.4.3], Title[Shop, home], X-Powered-By[PHP/7.4.3]\n";
    expect(whatweb(out, "http://127.0.0.2:8080").map((f) => f.title)).toEqual(["Apache 2.4.41", "JQuery 3.5.1", "PHP 7.4.3"]);
  });
});

describe("wafw00fParser", () => {
  it("records a named WAF as a technology and nothing when none is found", () => {
    const [waf] = wafw00f("[*] Checking https://example.com\n[+] The site https://example.com is behind Cloudflare (Cloudflare Inc.) WAF.\n", "https://example.com");
    expect(waf).toMatchObject({ type: "technology", title: "Cloudflare", tags: ["waf"] });
    expect(wafw00f("[-] No WAF detected by the generic detection\n", "https://example.com")).toEqual([]);
  });
});

describe("content discovery (feroxbuster, gobuster)", () => {
  it("lands at the same place as ffuf's bare names", () => {
    const [ferox] = feroxbuster("301      GET        9l       28w      312c http://127.0.0.2:8080/admin => http://127.0.0.2:8080/admin/\nWLD      GET  ...\n", "http://127.0.0.2:8080");
    const [gob] = gobuster("/.env                 (Status: 200) [Size: 120]\n", "http://127.0.0.2:8080/");
    expect(ferox).toMatchObject({ type: "directory", title: "/admin (301)" });
    expect(gob).toMatchObject({ type: "interesting_file", severity: "medium", value: "/.env" });
    expect(findingLocation(ferox)).toBe("127.0.0.2:8080/admin");
    expect(findingLocation(gob)).toBe(findingLocation({ type: "interesting_file", target: "http://127.0.0.2:8080", value: ".env" }));
  });
});

describe("arjunParser", () => {
  it("records each hidden parameter at its own place", () => {
    const out = "[*] Probing the target for stability\n[✓] parameter detected: debug, based on: body length\n[+] Parameters found: debug, admin\n";
    const findings = parseExecutionOutput("arjun", ["-u", "https://example.com/search?x=1", "-m", "post"], out);
    expect(findings.map((f) => [f.value, f.parameter, f.metadata?.method])).toEqual([
      ["https://example.com/search?debug", "debug", "POST"],
      ["https://example.com/search?admin", "admin", "POST"],
    ]);
    expect(arjun("nothing found", "https://example.com")).toEqual([]);
  });
});

describe("sslscanParser", () => {
  const out = [
    "  SSL/TLS Protocols:",
    "SSLv2     disabled",
    "SSLv3     disabled",
    "TLSv1.0   enabled",
    "TLSv1.1   disabled",
    "TLSv1.2   enabled",
    "TLSv1.3   enabled",
    "  TLS renegotiation:",
    "Session renegotiation not supported",
    "  Heartbleed:",
    "TLSv1.2 not vulnerable to heartbleed",
    "  Supported Server Cipher(s):",
    "Preferred TLSv1.3  256 bits  TLS_AES_256_GCM_SHA384        Curve 25519 DHE 253",
    "Accepted  TLSv1.2  112 bits  DES-CBC3-SHA",
    "Accepted  TLSv1.0  128 bits  RC4-SHA",
    "  SSL Certificate:",
    "Not valid before: Jan  1 00:00:00 2024 GMT",
    "Not valid after:  Apr  1 00:00:00 2024 GMT",
  ].join("\n");

  it("records old protocols, weak ciphers and an expired certificate, and nothing for strong settings", () => {
    const findings = sslscan(out, "example.com:443", Date.parse("2026-12-04T00:00:00Z"));
    expect(findings.map((f) => [f.severity, f.title])).toEqual([
      ["low", "TLSv1.0 enabled"],
      ["low", "Weak cipher DES-CBC3-SHA (TLSv1.2, 112 bits)"],
      ["low", "Weak cipher RC4-SHA (TLSv1.0, 128 bits)"],
      ["medium", "Certificate expired"],
    ]);
  });

  it("doesn't call a valid certificate expired", () => {
    expect(sslscan(out, "example.com:443", Date.parse("2024-02-01T00:00:00Z")).some((f) => f.title === "Certificate expired")).toBe(false);
  });

  it("records heartbleed as high", () => {
    expect(sslscan("TLSv1.2 vulnerable to heartbleed\n", "x:443")[0]).toMatchObject({ severity: "high" });
  });
});
