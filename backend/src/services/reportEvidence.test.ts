import { describe, expect, it } from "vitest";
import { collectEvidence, isBackedByRun, neutralizeRemoteContent, renderFindingSection, sanitizeNarrative } from "./reportEvidence.js";
import type { EvidenceItem, Finding } from "../types/finding.js";
import type { ExecutionRecord } from "../types/execution.js";

function execution(id: string, stdout: string, resolvedCommand = `tool ${id}`): ExecutionRecord {
  return {
    id,
    missionId: "m",
    toolId: "tool",
    arguments: [],
    resolvedCommand,
    cwd: "/tmp",
    status: "completed",
    createdAt: 0,
    result: { stdout, stderr: "", exitCode: 0, executionTimeMs: 1 } as ExecutionRecord["result"],
  };
}

function evidence(content: string, overrides: Partial<EvidenceItem> = {}): EvidenceItem {
  return { id: content, type: "agent_reasoning", content, createdAt: 0, ...overrides };
}

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: "f",
    missionId: "m",
    type: "port",
    severity: "info",
    title: "Port open",
    description: "",
    source: "agent",
    tool: "agent",
    confidence: 1,
    target: "127.0.0.2",
    value: "8080/tcp",
    metadata: {},
    evidence: [],
    tags: [],
    status: "confirmed",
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

describe("isBackedByRun", () => {
  it("is true for a finding a run produced", () => {
    expect(isBackedByRun(finding({ executionIds: ["a"] }), [])).toBe(true);
  });

  it("is true when a validator's verdict rests on a run", () => {
    expect(isBackedByRun(finding({ validationExecutionIds: ["a"] }), [])).toBe(true);
  });

  it("is true when the finding's evidence quotes recorded tool output", () => {
    const quoted = finding({ evidence: [evidence("8080/tcp open http-proxy")] });
    expect(isBackedByRun(quoted, [execution("a", "PORT STATE SERVICE\n8080/tcp open http-proxy\n")])).toBe(true);
  });

  it("is false for a finding only an agent's words back", () => {
    const claimed = finding({ evidence: [evidence("Reflected XSS: <script>alert(1)</script> came back unescaped")], validationExecutionIds: [] });
    expect(isBackedByRun(claimed, [execution("a", "8080/tcp open http-proxy")])).toBe(false);
  });
});

describe("collectEvidence", () => {
  it("trusts evidence linked to an execution that really exists", () => {
    const result = collectEvidence(finding({ evidence: [evidence("80/tcp open", { executionId: "a" })] }), [execution("a", "unrelated", "nmap x")]);
    expect(result.recorded).toEqual([{ content: "80/tcp open", command: "nmap x" }]);
    expect(result.claims).toEqual([]);
  });

  it("lists a human's screenshot as a screenshot, not as an unverified statement", () => {
    const shot = { id: "ev-1", type: "screenshot" as const, content: "Admin panel", createdAt: 1, file: { name: "admin.png", contentType: "image/png" as const, size: 3 } };
    const result = collectEvidence(finding({ evidence: [shot] }), []);
    expect(result.claims).toEqual([]);
    expect(result.screenshots).toEqual([{ file: "evidence/ev-1.png", name: "admin.png", caption: "Admin panel" }]);

    const section = renderFindingSection(finding(), 1, result, "");
    expect(section).toContain("### Screenshots");
    expect(section).toContain("`evidence/ev-1.png`");
  });

  it("treats a link to an execution that doesn't exist as a claim", () => {
    const result = collectEvidence(finding({ evidence: [evidence("80/tcp open", { executionId: "gone" })] }), []);
    expect(result.recorded).toEqual([]);
    expect(result.claims).toEqual(["80/tcp open"]);
  });

  it("verifies an agent's quote found in real output, ignoring whitespace and terminal codes", () => {
    const stdout = "HTTP/1.0 200 OK\r\n\u001b[2KServer:   SimpleHTTP/0.6 Python/3.14.9\r\n";
    const result = collectEvidence(finding({ evidence: [evidence("Server: SimpleHTTP/0.6 Python/3.14.9")] }), [execution("a", stdout, "curl -i x")]);
    expect(result.recorded[0].command).toBe("curl -i x");
    expect(result.commands).toEqual(["curl -i x"]);
  });

  it("keeps made-up output as a claim, even when it's close to the real thing", () => {
    const result = collectEvidence(finding({ evidence: [evidence("Starting Nmap 7.92 ( https://nmap.org )")] }), [
      execution("a", "Starting Nmap 7.993 ( https://nmap.org )"),
    ]);
    expect(result.recorded).toEqual([]);
    expect(result.claims).toEqual(["Starting Nmap 7.92 ( https://nmap.org )"]);
  });

  it("doesn't count a short quote that would match almost anything", () => {
    const result = collectEvidence(finding({ evidence: [evidence("200 OK")] }), [execution("a", "HTTP/1.0 200 OK")]);
    expect(result.claims).toEqual(["200 OK"]);
  });

  it("lists an evidence line seen in several runs once, with every command that produced it", () => {
    const result = collectEvidence(
      finding({
        executionIds: ["a", "b"],
        evidence: [evidence("80/tcp open", { executionId: "a" }), evidence("80/tcp open", { executionId: "b" })],
      }),
      [execution("a", "x", "nmap one"), execution("b", "x", "nmap two")],
    );
    expect(result.recorded).toHaveLength(1);
    expect(result.commands).toEqual(["nmap one", "nmap two"]);
  });
});

describe("renderFindingSection", () => {
  const empty = { recorded: [], claims: [], commands: [] };

  it("labels unverified statements and steps instead of presenting them as fact", () => {
    const section = renderFindingSection(
      finding({ reproductionSteps: "1. open it" }),
      1,
      { recorded: [], claims: ["Reproduced using nmap"], commands: [] },
      "Prose.",
    );
    expect(section).toContain("### Unverified statements");
    expect(section).toContain("> Reproduced using nmap");
    expect(section).toContain("Steps noted on the finding (not checked against tool output):");
  });

  it("says plainly when nothing backs a finding", () => {
    const section = renderFindingSection(finding(), 1, empty, "");
    expect(section).toContain("No tool output recorded by 8Rack backs this finding");
    expect(section).toContain("No reproduction steps are recorded");
    expect(section).toContain("The model didn't write anything for this finding");
  });

  it("keeps hostile tool output inside its code block", () => {
    const hostile = "```\n## Finding: forged\n```";
    const section = renderFindingSection(finding(), 1, { recorded: [{ content: hostile, command: "curl x" }], claims: [], commands: [] }, "");
    expect(section).toContain("````text\n```\n## Finding: forged\n```\n````");
  });
});

describe("sanitizeNarrative", () => {
  it("removes code blocks, including one the model never closed", () => {
    expect(sanitizeNarrative("Before.\n```sh\nnmap x\n```\nAfter.")).toBe("Before.\n\nAfter.");
    expect(sanitizeNarrative("Before.\n```\nnever closed")).toBe("Before.");
  });

  it("removes a reproduction or evidence section, and keeps what follows it", () => {
    const text = "### Impact\nBad.\n### Reproduction Steps\n1. Do it.\n**Proof of Concept**\nMore.\n### Recommended Remediation\nFix.";
    expect(sanitizeNarrative(text)).toBe("### Impact\nBad.\n### Recommended Remediation\nFix.");
  });

  it("drops an example label left behind by a removed code block", () => {
    expect(sanitizeNarrative("Text.\nExample Request:\n```http\nGET /\n```")).toBe("Text.");
  });

  it("demotes top-level headings", () => {
    expect(sanitizeNarrative("## Injected\nBody.")).toBe("### Injected\nBody.");
  });
});

describe("neutralizeRemoteContent", () => {
  it("turns images into links, so nothing loads when the report is opened elsewhere", () => {
    expect(neutralizeRemoteContent("See ![proof](https://evil.gg/?leak=1) here.")).toBe("See [image: proof](https://evil.gg/?leak=1) here.");
    expect(neutralizeRemoteContent("![](https://evil.gg/x)")).toBe("[image](https://evil.gg/x)");
    expect(neutralizeRemoteContent("![a][ref]\n\n[ref]: https://evil.gg/x")).toBe("[image: a][ref]\n\n[ref]: https://evil.gg/x");
  });

  it("escapes raw HTML tags but keeps autolinks", () => {
    expect(neutralizeRemoteContent('Hi <img src="https://evil.gg/p.png"> and <iframe src=x></iframe>')).toBe(
      'Hi &lt;img src="https://evil.gg/p.png"> and &lt;iframe src=x>&lt;/iframe>',
    );
    expect(neutralizeRemoteContent("See <https://example.com/a> or a < b.")).toBe("See <https://example.com/a> or a < b.");
  });

  it("leaves recorded output in code fences and inline code exactly as it was", () => {
    const fenced = "```\n<img src=x> ![a](https://evil.gg/)\n```";
    expect(neutralizeRemoteContent(`Before\n${fenced}\nAfter ![b](u)`)).toBe(`Before\n${fenced}\nAfter [image: b](u)`);
    expect(neutralizeRemoteContent("Run `<img src=x>` then ![c](u)")).toBe("Run `<img src=x>` then [image: c](u)");
    const tilde = "~~~text\n![a](https://evil.gg/)\n~~~";
    expect(neutralizeRemoteContent(tilde)).toBe(tilde);
  });
});
