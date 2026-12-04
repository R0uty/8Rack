import { describe, expect, it } from "vitest";
import { parse as nikto } from "./niktoParser.js";
import { parse as sqlmap } from "./sqlmapParser.js";
import { parse as dalfox } from "./dalfoxParser.js";
import { parse as wpscan } from "./wpscanParser.js";
import { findingLocation } from "../services/findingLocation.js";

describe("niktoParser", () => {
  const out = [
    "- Nikto v2.5.0",
    "+ Target IP:          127.0.0.2",
    "+ Target Hostname:    127.0.0.2",
    "+ Start Time:         2026-12-04 10:00:00 (GMT0)",
    "+ Server: Apache/2.4.41 (Ubuntu)",
    "+ /: The anti-clickjacking X-Frame-Options header is not present. See: https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/X-Frame-Options",
    "+ /: The X-Content-Type-Options header is not set. See: https://www.netsparker.com/web-vulnerability-scanner/vulnerabilities/missing-content-type-header/",
    "+ Apache/2.4.41 appears to be outdated (current is at least Apache/2.4.54).",
    "+ /.git/HEAD: Git HEAD file found. Full repo details may be present.",
    "+ OSVDB-3268: /icons/: Directory indexing found.",
    "+ 8102 requests: 0 error(s) and 5 item(s) reported on remote host",
  ].join("\n");

  it("records path items, the server and an outdated version, and skips the banner", () => {
    const findings = nikto(out, "http://127.0.0.2:8080");
    expect(findings.map((f) => [f.type, f.severity, f.title.slice(0, 30)])).toEqual([
      ["technology", "info", "Apache 2.4.41"],
      ["potential_vulnerability", "info", "/: The anti-clickjacking X-Fra"],
      ["potential_vulnerability", "info", "/: The X-Content-Type-Options "],
      ["potential_vulnerability", "low", "Outdated Apache 2.4.41"],
      ["potential_vulnerability", "medium", "/.git/HEAD: Git HEAD file foun"],
      ["potential_vulnerability", "low", "/icons/: Directory indexing fo"],
    ]);
  });

  it("keeps two items at one path apart, and places each on the target", () => {
    const [, a, b] = nikto(out, "http://127.0.0.2:8080");
    expect(a.value).not.toBe(b.value);
    expect(a.metadata).toEqual({ reference: expect.stringContaining("developer.mozilla.org") });
    expect(findingLocation(a)).toBe("127.0.0.2:8080");
  });
});

describe("sqlmapParser", () => {
  const out = [
    "[10:00:01] [INFO] testing connection to the target URL",
    "[10:00:05] [INFO] GET parameter 'id' appears to be 'AND boolean-based blind' injectable",
    "sqlmap identified the following injection point(s) with a total of 46 HTTP(s) requests:",
    "---",
    "Parameter: id (GET)",
    "    Type: boolean-based blind",
    "    Title: AND boolean-based blind - WHERE or HAVING clause",
    "    Payload: id=1 AND 5345=5345",
    "",
    "    Type: time-based blind",
    "    Title: MySQL >= 5.0.12 AND time-based blind (query SLEEP)",
    "    Payload: id=1 AND (SELECT 1 FROM (SELECT(SLEEP(5)))a)",
    "---",
    "[10:00:09] [INFO] the back-end DBMS is MySQL",
    "back-end DBMS: MySQL >= 5.0.12",
  ].join("\n");

  it("records each injection point sqlmap identified, with its techniques and payloads", () => {
    const [point, dbms] = sqlmap(out, "http://127.0.0.2:8080/item.php?id=1");
    expect(point).toMatchObject({
      type: "potential_vulnerability",
      severity: "high",
      title: "SQL injection in GET parameter id",
      value: "http://127.0.0.2:8080/item.php?id",
      parameter: "id",
      metadata: { place: "GET", techniques: ["boolean-based blind", "time-based blind"] },
    });
    expect(point.evidence).toContain("Payload: id=1 AND 5345=5345");
    expect(dbms).toMatchObject({ type: "technology", title: "MySQL" });
  });

  it("records nothing when sqlmap found no injection point", () => {
    const none = "[10:00:09] [WARNING] GET parameter 'id' does not seem to be injectable\n[CRITICAL] all tested parameters do not appear to be injectable.";
    expect(sqlmap(none, "http://x/item.php?id=1")).toEqual([]);
  });
});

describe("dalfoxParser", () => {
  it("rates a verified XSS above a reflection and a grep hit, and keeps them apart", () => {
    const out = [
      "[*] Using single target mode",
      "[POC][R][GET][inHTML-none(1)-URL] http://127.0.0.2:8080/search?q=%3Csvg%2Fonload%3Dalert%2845%29%3E&page=1",
      "[POC][V][GET][inHTML-none(1)-URL] http://127.0.0.2:8080/search?q=%3Csvg%2Fonload%3Dalert%2845%29%3E&page=1",
      "[POC][G][BUILTIN][GET] http://127.0.0.2:8080/search?q=1",
    ].join("\n");
    const [reflected, verified, grep] = dalfox(out, "http://127.0.0.2:8080/search?q=1");
    expect(verified).toMatchObject({ severity: "high", parameter: "q", value: "http://127.0.0.2:8080/search?q (verified XSS)" });
    expect(reflected).toMatchObject({ severity: "medium", parameter: "q" });
    expect(grep).toMatchObject({ severity: "low", parameter: undefined });
    expect(findingLocation(verified)).toBe("127.0.0.2:8080/search?q");
  });
});

describe("wpscanParser", () => {
  const json = JSON.stringify({
    target_url: "https://blog.example.com/",
    interesting_findings: [
      { url: "https://blog.example.com/xmlrpc.php", to_s: "XML-RPC seems to be enabled: https://blog.example.com/xmlrpc.php", type: "xmlrpc" },
      { url: "https://blog.example.com/wp-config.php.bak", to_s: "A backup of wp-config.php was found", type: "config_backup" },
    ],
    version: { number: "6.1.1", status: "insecure", vulnerabilities: [{ title: "WP < 6.1.2 - Stored XSS", fixed_in: "6.1.2" }] },
    main_theme: { slug: "twentytwentythree", version: { number: "1.0" }, vulnerabilities: [] },
    plugins: { akismet: { slug: "akismet", version: null, vulnerabilities: [] } },
  });

  it("records versions as technologies, listed vulnerabilities, exposed files and the rest", () => {
    const findings = wpscan(json, "https://blog.example.com");
    expect(findings.map((f) => [f.type, f.severity, f.title])).toEqual([
      ["technology", "info", "WordPress 6.1.1"],
      ["potential_vulnerability", "medium", "WP < 6.1.2 - Stored XSS"],
      ["technology", "info", "twentytwentythree 1.0"],
      ["technology", "info", "akismet"],
      ["information", "info", "XML-RPC seems to be enabled: https://blog.example.com/xmlrpc.php"],
      ["interesting_file", "medium", "A backup of wp-config.php was found"],
    ]);
    expect(findings[5].value).toBe("https://blog.example.com/wp-config.php.bak");
  });

  it("records nothing for output that isn't JSON", () => {
    expect(wpscan("Scan Aborted: The remote website is up, but does not seem to be running WordPress.", "x")).toEqual([]);
  });
});
