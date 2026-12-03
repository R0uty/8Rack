import { describe, expect, it } from "vitest";
import { checkProse, renderProseCheck } from "./reportProseCheck.js";
import type { Finding } from "../types/finding.js";
import type { FindingEvidence } from "./reportEvidence.js";

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: "f1",
    missionId: "m1",
    type: "potential_vulnerability",
    severity: "medium",
    title: "Reflected XSS in search",
    description: "The q parameter is echoed back unescaped.",
    source: "agent",
    tool: "web-analyzer",
    confidence: 0.5,
    target: "http://127.0.0.2:8080",
    value: "xss-search",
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

const NONE: FindingEvidence = { recorded: [], claims: [], commands: [] };
const BACKED: FindingEvidence = {
  recorded: [{ content: "GET /search?q=<script> 200 <script>", command: "curl http://127.0.0.2:8080/search?q=<script>" }],
  claims: [],
  commands: ["curl http://127.0.0.2:8080/search?q=<script>"],
};

function kinds(issues: ReturnType<typeof checkProse>): string[] {
  return issues.map((i) => i.kind);
}

describe("checkProse", () => {
  it("passes careful, conditional prose", () => {
    const narrative =
      "### Impact\nIf confirmed, an attacker could run script in a victim's browser. This still needs validation.\n" +
      "### Recommended Remediation\nEncode output. See https://owasp.org/www-community/attacks/xss/ for guidance.";
    expect(checkProse("One potential issue was found.", [narrative], [finding()], [NONE])).toEqual([]);
  });

  it("flags a CVE, an IP or a target URL that nothing in the input mentions", () => {
    const narrative = "This matches CVE-2021-44228 on 10.0.0.5, reachable at http://127.0.0.2:8080/admin/panel.";
    const issues = checkProse("", [narrative], [finding()], [NONE]);
    expect(kinds(issues)).toEqual(["unknown_reference"]);
    expect(issues[0].detail).toContain("CVE-2021-44228");
    expect(issues[0].detail).toContain("10.0.0.5");
    expect(issues[0].detail).toContain("http://127.0.0.2:8080/admin/panel");
    expect(issues[0].findingNumber).toBe(1);
  });

  it("accepts references that appear in the finding or its recorded output", () => {
    const f = finding({ metadata: { cves: ["CVE-2023-1234"] } });
    const narrative = "It is tracked as CVE-2023-1234 and shows at http://127.0.0.2:8080/search?q=<script>.";
    expect(checkProse("", [narrative], [f], [BACKED])).toEqual([]);
  });

  it("checks the summary for references but not for status wording", () => {
    const issues = checkProse("The scan confirmed CVE-2020-0001.", [""], [finding()], [NONE]);
    expect(kinds(issues)).toEqual(["unknown_reference"]);
    expect(issues[0].findingNumber).toBeUndefined();
  });

  it("flags a finding that isn't confirmed being stated as confirmed", () => {
    const issues = checkProse("", ["The vulnerability was confirmed and successfully exploited."], [finding()], [BACKED]);
    expect(kinds(issues)).toEqual(["overstated_status"]);
    expect(issues[0].detail).toContain("potential");
  });

  it("lets a confirmed finding say so", () => {
    const f = finding({ status: "confirmed" });
    expect(checkProse("", ["The vulnerability was confirmed."], [f], [BACKED])).toEqual([]);
  });

  it("flags citing tool output on a finding nothing backs, but not on a backed one", () => {
    const narrative = "The scan results showed the payload reflected in the response.";
    expect(kinds(checkProse("", [narrative], [finding()], [NONE]))).toEqual(["claimed_evidence"]);
    expect(checkProse("", [narrative], [finding()], [BACKED])).toEqual([]);
  });

  it("flags a severity named above the finding's own", () => {
    const issues = checkProse("", ["This critical vulnerability puts every user at risk."], [finding()], [BACKED]);
    expect(kinds(issues)).toEqual(["severity_mismatch"]);
    expect(issues[0].detail).toContain("medium");
    expect(checkProse("", ["This low-risk issue is minor."], [finding()], [BACKED])).toEqual([]);
  });

  it("checks each narrative against its own finding", () => {
    const confirmed = finding({ id: "f2", status: "confirmed", severity: "high" });
    const issues = checkProse(
      "",
      ["This high severity issue is limited.", "This high severity issue was confirmed."],
      [finding(), confirmed],
      [BACKED, BACKED],
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ findingNumber: 1, kind: "severity_mismatch" });
  });
});

describe("renderProseCheck", () => {
  it("renders nothing when nothing was flagged", () => {
    expect(renderProseCheck([])).toBeUndefined();
  });

  it("lists each flagged statement with where it is and why", () => {
    const section = renderProseCheck([
      { kind: "unknown_reference", sentence: "Uses `CVE-2020-0001`.", detail: "Not in the finding data or its tool output: CVE-2020-0001." },
      { findingNumber: 2, kind: "overstated_status", sentence: "It was confirmed.", detail: "States it as confirmed." },
    ]);
    expect(section).toContain("## Prose Check");
    expect(section).toContain("2 statements the model wrote aren't supported");
    expect(section).toContain("- **Summary:** Not in the finding data");
    expect(section).toContain("\"Uses 'CVE-2020-0001'.\"");
    expect(section).toContain("- **Finding 2:** States it as confirmed.");
  });
});
