import type { Finding, FindingSeverity } from "../types/finding.js";
import type { ProseIssue } from "../types/report.js";
import type { FindingEvidence } from "./reportEvidence.js";

/**
 * Checks what the Report Writer wrote against the findings it was given. The prompt already asks for
 * conditional wording and no invented details, but a small local model ignores that often enough that
 * the output has to be checked. Deterministic and deliberately narrow: each rule catches one way a
 * narrative has overstated a finding in a real run, and a flagged statement is listed for the human
 * reviewing the report, not removed.
 */

const SEVERITY_RANK: Record<FindingSeverity, number> = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };

/** Wording that makes a sentence conditional or negative, so "confirmed" or "shows" in it isn't a claim. */
const HEDGED =
  /\b(not|no|if|once|until|unless|needs?|requires?|pending|would|could|might|may|should|yet|potential(ly)?|possibl[ey]|likely|suspected|appears?|seems?)\b|unconfirmed|unverified|n't\b/i;
const ASSERTS_CONFIRMED = /\b(confirmed|verified|validated|proven|successfully exploited|was exploited|exploitation succeeded)\b/i;
const CITES_OUTPUT =
  /\b(scans?|output|responses?|results?|tools?|testing|tests|nmap|nuclei|ffuf|httpx|requests?)\b[^.]{0,40}\b(show(s|ed|n)?|reveal(s|ed)?|confirm(s|ed)?|demonstrat(es|ed)|prov(es|ed)|return(s|ed))\b|\b(we|was|were) (observed|found|identified)\b/i;
const NAMED_SEVERITY = /\b(critical|high|medium|low)(?:[- ](?:severity|risk))?\s+(?:severity|risk|vulnerabilit(?:y|ies)|issue|flaw|finding)\b/gi;

const CVE = /\bCVE-\d{4}-\d{4,}\b/gi;
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const URL = /\bhttps?:\/\/[^\s)<>\]"'`]+/gi;

function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.replace(/^[\s>*#-]+/, "").trim())
    .filter((s) => s.length > 0);
}

function trimUrl(url: string): string {
  return url.replace(/[.,;:!?]+$/, "").replace(/\/+$/, "").toLowerCase();
}

function hostOf(url: string): string | undefined {
  try {
    return new globalThis.URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/** Everything the report's input says, lowercased: the findings' own fields and the tool output behind them. */
function knownText(findings: Finding[], evidence: FindingEvidence[]): string {
  const parts: string[] = [];
  findings.forEach((f, i) => {
    parts.push(f.title, f.description, f.target, f.value, f.parameter ?? "", f.impact ?? "", f.reproductionSteps ?? "");
    parts.push(JSON.stringify(f.metadata ?? {}));
    for (const item of f.evidence) parts.push(item.content);
    for (const item of evidence[i]?.recorded ?? []) parts.push(item.content, item.command);
    parts.push(...(evidence[i]?.commands ?? []));
  });
  return parts.join("\n").toLowerCase();
}

/** Hosts the findings are about. A link to one of them is a claim about the target; any other link
 * (OWASP, a vendor advisory) is a reference and isn't checked. */
function targetHosts(findings: Finding[]): Set<string> {
  const hosts = new Set<string>();
  for (const f of findings) {
    for (const candidate of [f.target, f.value]) {
      const host = hostOf(/^https?:\/\//i.test(candidate) ? candidate : `http://${candidate}`);
      if (host) hosts.add(host);
    }
  }
  return hosts;
}

function unknownReferences(sentence: string, known: string, hosts: Set<string>): string[] {
  const unknown: string[] = [];
  for (const cve of sentence.match(CVE) ?? []) {
    if (!known.includes(cve.toLowerCase())) unknown.push(cve.toUpperCase());
  }
  for (const ip of sentence.match(IPV4) ?? []) {
    if (!known.includes(ip)) unknown.push(ip);
  }
  for (const raw of sentence.match(URL) ?? []) {
    const url = trimUrl(raw);
    const host = hostOf(url);
    if (host && hosts.has(host) && !known.includes(url)) unknown.push(url);
  }
  return [...new Set(unknown)];
}

function checkSentence(
  sentence: string,
  finding: Finding | undefined,
  backed: boolean,
  known: string,
  hosts: Set<string>,
  findingNumber: number | undefined,
): ProseIssue[] {
  const issues: ProseIssue[] = [];
  const at = findingNumber === undefined ? {} : { findingNumber };

  const unknown = unknownReferences(sentence, known, hosts);
  if (unknown.length > 0) {
    issues.push({ ...at, kind: "unknown_reference", sentence, detail: `Not in the finding data or its tool output: ${unknown.join(", ")}.` });
  }
  if (!finding) return issues;

  const hedged = HEDGED.test(sentence);
  if (finding.status !== "confirmed" && !hedged && ASSERTS_CONFIRMED.test(sentence)) {
    issues.push({ ...at, kind: "overstated_status", sentence, detail: `States it as confirmed, but the finding's status is ${finding.status.replace(/_/g, " ")}.` });
  }
  if (!backed && !hedged && CITES_OUTPUT.test(sentence)) {
    issues.push({ ...at, kind: "claimed_evidence", sentence, detail: "Cites tool output, but no recorded tool output backs this finding." });
  }
  for (const match of sentence.matchAll(NAMED_SEVERITY)) {
    const named = match[1].toLowerCase() as FindingSeverity;
    if (SEVERITY_RANK[named] > SEVERITY_RANK[finding.severity]) {
      issues.push({ ...at, kind: "severity_mismatch", sentence, detail: `Calls it ${named}, but the finding's severity is ${finding.severity}.` });
      break;
    }
  }
  return issues;
}

/**
 * Every statement in the summary and the per-finding narratives that the finding data doesn't support.
 * The summary is only checked for references (it covers every finding, so status and severity wording
 * can't be pinned to one); each narrative is checked against its own finding.
 */
export function checkProse(summary: string, narratives: string[], findings: Finding[], evidence: FindingEvidence[]): ProseIssue[] {
  const known = knownText(findings, evidence);
  const hosts = targetHosts(findings);
  const issues: ProseIssue[] = [];

  for (const sentence of sentences(summary)) issues.push(...checkSentence(sentence, undefined, true, known, hosts, undefined));

  narratives.forEach((narrative, i) => {
    const finding = findings[i];
    if (!finding) return;
    const backed = (evidence[i]?.recorded.length ?? 0) > 0;
    for (const sentence of sentences(narrative)) issues.push(...checkSentence(sentence, finding, backed, known, hosts, i + 1));
  });
  return issues;
}

/** The "## Prose Check" section, or nothing when no statement was flagged. */
export function renderProseCheck(issues: ProseIssue[]): string | undefined {
  if (issues.length === 0) return undefined;
  const lines = issues.map((issue) => {
    const where = issue.findingNumber === undefined ? "Summary" : `Finding ${issue.findingNumber}`;
    const quote = issue.sentence.replace(/\s+/g, " ").replace(/`/g, "'");
    return `- **${where}:** ${issue.detail} "${quote}"`;
  });
  return [
    "## Prose Check",
    `${issues.length} statement${issues.length === 1 ? "" : "s"} the model wrote ${issues.length === 1 ? "isn't" : "aren't"} supported by the finding data. ` +
      "Correct or remove them before submitting this report.",
    lines.join("\n"),
  ].join("\n\n");
}
