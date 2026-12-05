import { SCREENSHOT_EXTENSIONS } from "../types/finding.js";
import type { Finding } from "../types/finding.js";
import type { ExecutionRecord } from "../types/execution.js";

/**
 * The part of a report no model gets to write. A local model asked for evidence writes convincing
 * command output and HTTP responses that never happened, so these sections are built from what the
 * Tool Execution Framework actually recorded, and anything else on a finding is labelled as a claim.
 */

/** Below this, a match in tool output means nothing - "200" or "open" appears everywhere. */
const MIN_MATCHABLE_LENGTH = 12;
const MAX_EVIDENCE_CHARS = 2000;

const TERMINAL_CONTROL = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

export interface RecordedEvidence {
  content: string;
  command: string;
}

export interface FindingEvidence {
  /** Backed by a real execution: linked when it was ingested, or found verbatim in tool output. */
  recorded: RecordedEvidence[];
  /** Everything else on the finding - an agent's or a person's statement, nothing proves it. */
  claims: string[];
  /** Every command that produced this finding's recorded evidence, oldest first. */
  commands: string[];
  /** Images a human attached (findingEvidence.ts), by their path in the mission export. */
  screenshots?: { file: string; name: string; caption: string }[];
}

function normalize(text: string): string {
  return text.replace(TERMINAL_CONTROL, "").replace(/\s+/g, " ").trim();
}

/** Whether `content` appears in `output`, ignoring whitespace and terminal codes. Too short a quote
 * matches nothing - "200" or "open" appears everywhere. */
export function quotedIn(content: string, output: string): boolean {
  const needle = normalize(content);
  return needle.length >= MIN_MATCHABLE_LENGTH && normalize(output).includes(needle);
}

/** An agent's create_finding evidence carries no execution link, but when it quotes real output the
 * quote can be checked. */
export function executionContaining(content: string, executions: ExecutionRecord[]): ExecutionRecord | undefined {
  return executions.find((e) => e.result && quotedIn(content, `${e.result.stdout}\n${e.result.stderr}`));
}

export function collectEvidence(finding: Finding, executions: ExecutionRecord[]): FindingEvidence {
  const byId = new Map(executions.map((e) => [e.id, e]));
  const recorded = new Map<string, RecordedEvidence>();
  const claims = new Set<string>();
  const commands = new Set<string>();
  const screenshots: NonNullable<FindingEvidence["screenshots"]> = [];

  for (const id of finding.executionIds) {
    const execution = byId.get(id);
    if (execution) commands.add(execution.resolvedCommand);
  }

  for (const item of finding.evidence) {
    if (item.type === "screenshot") {
      if (item.file) {
        screenshots.push({ file: `evidence/${item.id}.${SCREENSHOT_EXTENSIONS[item.file.contentType]}`, name: item.file.name, caption: item.content });
      }
      continue;
    }
    const execution = (item.executionId ? byId.get(item.executionId) : undefined) ?? executionContaining(item.content, executions);
    if (execution) {
      commands.add(execution.resolvedCommand);
      if (!recorded.has(item.content)) recorded.set(item.content, { content: item.content, command: execution.resolvedCommand });
    } else {
      claims.add(item.content);
    }
  }

  return { recorded: [...recorded.values()], claims: [...claims], commands: [...commands], screenshots };
}

/**
 * Whether anything 8Rack actually ran backs this finding: a run that produced or re-observed it, a run
 * a validator's verdict rests on, or evidence found in recorded tool output. False for a finding that
 * exists only because an agent or a person said so. Reports leave those out unless a human picks them.
 */
export function isBackedByRun(finding: Finding, executions: ExecutionRecord[]): boolean {
  if (finding.executionIds.length > 0 || (finding.validationExecutionIds?.length ?? 0) > 0) return true;
  return collectEvidence(finding, executions).recorded.length > 0;
}

function truncate(text: string): string {
  return text.length > MAX_EVIDENCE_CHARS ? `${text.slice(0, MAX_EVIDENCE_CHARS)}\n...[truncated]` : text;
}

/** Tool output is attacker-influenced: the fence must outlast any backtick run inside it, or the
 * content could close it and render as part of the report. */
function fenced(text: string): string {
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${fence}text\n${text}\n${fence}`;
}

/** The same concern for finding fields that land in Markdown prose - one line, so they can't start a heading. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function quoted(text: string): string {
  return text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

function renderEvidence(evidence: FindingEvidence): string {
  const parts = ["### Recorded evidence"];
  if (evidence.recorded.length === 0) {
    parts.push("No tool output recorded by 8Rack backs this finding. Check it by hand before relying on it.");
  }
  for (const item of evidence.recorded) {
    parts.push(`From \`${oneLine(item.command).replace(/`/g, "'")}\`:`, fenced(truncate(item.content)));
  }
  if (evidence.claims.length > 0) {
    parts.push("### Unverified statements", "Reported on the finding, but not found in any recorded tool output:");
    for (const claim of evidence.claims) parts.push(quoted(truncate(claim)));
  }
  if (evidence.screenshots?.length) {
    parts.push("### Screenshots", "Attached by a human; the images are in the mission export:");
    const tick = (text: string) => oneLine(text).replace(/`/g, "'");
    parts.push(evidence.screenshots.map((s) => `- \`${tick(s.file)}\` (${tick(s.name)}): ${tick(truncate(s.caption))}`).join("\n"));
  }
  return parts.join("\n\n");
}

function renderReproduction(finding: Finding, evidence: FindingEvidence): string {
  const parts = ["### Reproduction"];
  if (evidence.commands.length > 0) {
    parts.push("Commands 8Rack ran to produce this evidence:", fenced(evidence.commands.join("\n")));
  }
  if (finding.reproductionSteps) {
    parts.push("Steps noted on the finding (not checked against tool output):", quoted(finding.reproductionSteps));
  }
  if (evidence.commands.length === 0 && !finding.reproductionSteps) {
    parts.push("No reproduction steps are recorded. Reproduce this by hand before submitting it.");
  }
  return parts.join("\n\n");
}

const NO_NARRATIVE = "_The model didn't write anything for this finding._";

export function renderFindingSection(finding: Finding, number: number, evidence: FindingEvidence, narrative: string): string {
  const facts = [
    `**Severity:** ${finding.severity}`,
    `**Status:** ${finding.status.replace(/_/g, " ")}`,
    `**Type:** ${finding.type.replace(/_/g, " ")}`,
    `**Target:** \`${oneLine(finding.target).replace(/`/g, "'")}\``,
  ].join(" · ");

  return [
    `## Finding ${number}: ${oneLine(finding.title)}`,
    facts,
    ...(finding.description ? [quoted(finding.description)] : []),
    narrative || NO_NARRATIVE,
    renderEvidence(evidence),
    renderReproduction(finding, evidence),
  ].join("\n\n");
}

/** A heading or bold line that opens a section the model was told not to write. */
const FORBIDDEN_SECTION = /reproduc|evidence|proof of concept|\bpoc\b/i;
const HEADING_LIKE = /^\s*(#{1,6}\s|\*\*[^*]+\*\*:?\s*$)/;
const DANGLING_EXAMPLE_LABEL = /^\s*(example|sample)\b.*:\s*$/i;

/**
 * Takes what a model wrote down to prose it can stand behind. The prompt asks for this already, but a
 * small local model ignores it often enough that it has to be enforced: a code block or a reproduction
 * section is where invented output lives. This also drops a genuine config snippet in a remediation -
 * telling those apart isn't possible here, and losing one costs far less than a fake scan result.
 */
export function sanitizeNarrative(text: string): string {
  const withoutFences = text.replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\1[`~]*[ \t]*$|$(?![\s\S]))/gm, "");

  const kept: string[] = [];
  let skipping = false;
  for (const line of withoutFences.split("\n")) {
    if (HEADING_LIKE.test(line)) skipping = FORBIDDEN_SECTION.test(line);
    if (skipping || DANGLING_EXAMPLE_LABEL.test(line)) continue;
    // Below this report's own "## Finding" sections, so a model's heading can't open a new one.
    kept.push(line.replace(/^\s*#{1,2}\s+/, "### "));
  }
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

const FENCE_OPEN = /^[ \t]{0,3}(`{3,}|~{3,})/;
const INLINE_CODE = /(`+)[\s\S]*?\1/g;

function neutralizeText(text: string): string {
  return (
    text
      // An image loads as soon as the report is rendered - on a bug-bounty platform or in any Markdown
      // viewer - and an injected agent chose its URL. A link only loads if a person follows it.
      .replace(/!\[([^\]]*)\]/g, (_match, alt: string) => (alt.trim() ? `[image: ${alt}]` : "[image]"))
      // Raw HTML (<img>, <iframe>, ...) shows as text. "<https://...>" autolinks and "a < b" stay.
      .replace(/<(?=\/?[a-zA-Z!])(?![a-zA-Z][a-zA-Z0-9+.-]*:)/g, "&lt;")
  );
}

/**
 * The last pass over a whole report (reportManager.ts#assembleMarkdown): nothing in it may make a
 * Markdown renderer fetch anything by itself. Agent prose, finding titles and descriptions all come from
 * text a target could have shaped. The app's own renderer already turns images into links
 * (frontend Markdown.tsx), but a downloaded report gets pasted into other renderers. Recorded output in
 * fenced or inline code is left exactly as it was - it's evidence, and code doesn't render anyway.
 */
export function neutralizeRemoteContent(markdown: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of markdown.split("\n")) {
    if (fence) {
      out.push(line);
      const closing = new RegExp(`^[ \\t]{0,3}${fence[0] === "`" ? "`" : "~"}{${fence.length},}[ \\t]*$`);
      if (closing.test(line)) fence = null;
      continue;
    }
    const open = line.match(FENCE_OPEN);
    if (open) {
      fence = open[1];
      out.push(line);
      continue;
    }
    let result = "";
    let last = 0;
    for (const code of line.matchAll(INLINE_CODE)) {
      result += neutralizeText(line.slice(last, code.index)) + code[0];
      last = code.index + code[0].length;
    }
    out.push(result + neutralizeText(line.slice(last)));
  }
  return out.join("\n");
}
