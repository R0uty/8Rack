import { describe, expect, it } from "vitest";
import { findingLocation, sameLocationFindings } from "./findingLocation.js";
import type { Finding } from "../types/finding.js";

function finding(id: string, overrides: Partial<Finding> = {}): Finding {
  return {
    id,
    missionId: "m1",
    type: "potential_vulnerability",
    severity: "medium",
    title: id,
    description: "",
    source: "agent",
    tool: "agent",
    confidence: 0.5,
    target: "http://127.0.0.2:8080",
    value: "/.env",
    metadata: {},
    evidence: [],
    tags: [],
    status: "potential",
    history: [],
    sourceCount: 1,
    executionIds: [],
    relatedAgents: [],
    firstSeenAt: 0,
    lastSeenAt: 0,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

describe("findingLocation", () => {
  it("puts ffuf's bare name, an agent's path and httpx's URL for one file in the same place", () => {
    const ffuf = findingLocation({ type: "interesting_file", target: "http://127.0.0.2:8080", value: ".env" });
    const agent = findingLocation({ type: "potential_vulnerability", target: "http://127.0.0.2:8080/", value: "/.env" });
    const httpx = findingLocation({ type: "endpoint", target: "x", value: "HTTPS://127.0.0.2:8080/.env [200] [title]" });
    expect(ffuf).toBe("127.0.0.2:8080/.env");
    expect(agent).toBe(ffuf);
    expect(httpx).toBe(ffuf);
  });

  it("keeps a query string, and drops a trailing slash", () => {
    expect(findingLocation({ type: "api", target: "http://h", value: "/search?q" })).toBe("h/search?q");
    expect(findingLocation({ type: "directory", target: "http://h", value: "admin/" })).toBe("h/admin");
  });

  it("names no place for findings without a path, or a value that isn't one", () => {
    expect(findingLocation({ type: "port", target: "127.0.0.2", value: "8080/tcp" })).toBeUndefined();
    expect(findingLocation({ type: "technology", target: "http://h", value: "nginx" })).toBeUndefined();
    // A bare parameter name on a vulnerability isn't a path relative to the target.
    expect(findingLocation({ type: "potential_vulnerability", target: "http://h", value: "q" })).toBeUndefined();
  });
});

describe("sameLocationFindings", () => {
  it("lists other findings at the same place, oldest first, leaving out settled non-issues and other missions", () => {
    const self = finding("self", { createdAt: 5 });
    const ffuf = finding("ffuf", { type: "interesting_file", value: ".env", status: "confirmed", createdAt: 1 });
    const earlier = finding("earlier", { createdAt: 0 });
    const refuted = finding("refuted", { status: "false_positive" });
    const elsewhere = finding("elsewhere", { missionId: "m2" });
    const otherPath = finding("other", { value: "/admin" });

    const same = sameLocationFindings(self, [self, ffuf, earlier, refuted, elsewhere, otherPath]);
    expect(same.map((f) => f.id)).toEqual(["earlier", "ffuf"]);
  });
});
