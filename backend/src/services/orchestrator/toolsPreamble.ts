/**
 * The tools preamble: the system text that tells an agent which tools it may call and how.
 */
import type { AgentWithStatus } from "../../types/agent.js";
import type { Asset } from "../../types/asset.js";
import type { Mission } from "../../types/mission.js";
import { getMissionFindings, getTechnologies } from "../findingsManager.js";
import { getStatus as getRagStatus } from "../knowledgeBase.js";
import { listMcpTools } from "../mcpClient.js";
import { getMission } from "../missionManager.js";
import { VALID_ASSET_TYPES, VALID_FINDING_TYPES, VALID_SEVERITIES } from "./pseudoTools/common.js";
import {
  CREATE_FINDING_TOOL,
  EXAMPLE_PLACEHOLDERS,
  LOOKUP_CVES_TOOL,
  QUERY_FINDINGS_TOOL,
  SEARCH_KNOWLEDGE_BASE_TOOL,
  UPSERT_ASSET_TOOL,
  VALIDATE_FINDING_TOOL,
  VALIDATOR_AGENT_ID,
  WRITE_FILE_TOOL_ID,
} from "./toolNames.js";

/** Prepended to the preamble when the mission has any mission fields set (see types/mission.ts) -
 * omitted entirely for a plain mission with none configured, to avoid noise on the common case.
 * Explicitly tells the agent that scope is enforced, not just advisory - see
 * toolManager.ts#requestExecution/scopeMatcher.ts, which is what actually blocks a violation;
 * this text alone is not the enforcement mechanism, just makes the agent aware of it upfront. */
export function buildMissionContextLines(mission: Mission | undefined): string[] {
  if (!mission) return [];
  const hasContext =
    !!mission.description || !!mission.status || !!mission.scope?.length || !!mission.outOfScope?.length || !!mission.rules;
  if (!hasContext) return [];

  const lines = [`Mission: ${mission.name}${mission.status ? ` (status: ${mission.status})` : ""}`];
  if (mission.description) lines.push(`Description: ${mission.description}`);
  if (mission.scope?.length) lines.push(`Scope (authorized targets): ${mission.scope.join(", ")}`);
  if (mission.outOfScope?.length) lines.push(`Out of scope (never target these): ${mission.outOfScope.join(", ")}`);
  if (mission.rules) lines.push(`Rules of engagement: ${mission.rules}`);
  lines.push("Tool executions against a target outside this scope are automatically blocked.");
  return lines;
}

/** What the preamble normally reads from the mission's live state. The tool-call compliance harness
 * (cli/compliance/harness.ts) passes it instead, so it sees the same catalog a real order would without a
 * mission on disk. */
export interface PreambleContext {
  mission?: Mission;
  hasFindings: boolean;
  hasTechnologies: boolean;
}

export async function buildToolsPreamble(
  agentId: string,
  agent: AgentWithStatus | undefined,
  missionId: string,
  context?: PreambleContext,
): Promise<string> {
  const allowed = agent?.execTools;
  // Every real tool runs on a tool server (services/mcpClient.ts) through the request -> approval ->
  // scope-checked path in toolManager.ts. A discovered tool stays off this list until a human enables
  // it, and the execTools allowlist names the "<server>.<tool>" ids.
  const mcpLines = listMcpTools()
    // Only what can really run: a local model offered a tool that isn't installed will pick it, and the
    // failed request pauses the whole task for a human.
    .filter((t) => t.enabled && t.installed !== false)
    .filter((t) => allowed === undefined || allowed.includes(t.id))
    .map((t) => {
      const head = `- ${t.id}: ${t.description} Runs on a scanning host${t.requiresApproval ? " and needs human approval" : ""}; `;
      // write_file's content goes on stdin, which this convention has no field for: splitWriteFileContent
      // takes it from the second argument, so the model has to be told that shape.
      if (t.toolName === WRITE_FILE_TOOL_ID) {
        return `${head}arguments is the path and then the whole content, e.g. {"tool": "${t.id}", "arguments": ["<path>", "<content>"]}.`;
      }
      return (
        `${head}its target must be in mission scope. arguments is the argv to pass, e.g. ` +
        `{"tool": "${t.id}", "arguments": ["<arg1>", "<arg2>"]}.`
      );
    });
  // A tool server runs in its own workspace folder and refuses any path outside it. Agents told about a
  // missing file used to guess absolute paths (/workspace/wordlists/...), so say it once for all of them.
  // 8Rack doesn't know the folder's absolute path, and doesn't need to: relative paths resolve in it.
  if (mcpLines.length) {
    mcpLines.push(
      "  (File paths in arguments to the <server>.<tool> tools above are on that scanning host, not this " +
        "machine: give them relative to its workspace folder, e.g. wordlists/common.txt. Absolute paths and " +
        "paths outside that folder are refused, and a file in this machine's workspace may not exist there.)",
    );
  }

  const ragStatus = getRagStatus();
  const knowledgeBaseLine =
    ragStatus.chunkCount > 0
      ? `- ${SEARCH_KNOWLEDGE_BASE_TOOL}: Semantic search over the indexed workspace codebase - ` +
        'arguments should be a single-element array containing your search query, e.g. ' +
        `{"tool": "${SEARCH_KNOWLEDGE_BASE_TOOL}", "arguments": ["how is authentication handled"]}. ` +
        "Returns the most relevant code snippets. Read-only and does not require approval - prefer " +
        "this over grep/read_file when you're not sure which file to look in."
      : undefined;

  const findingsLine =
    (context ? context.hasFindings : getMissionFindings(missionId).length > 0)
      ? `- ${QUERY_FINDINGS_TOOL}: Query structured findings already discovered for this mission ` +
        "(ports, technologies, domains, vulnerabilities, etc.) instead of re-scanning or parsing raw " +
        'tool output yourself. Arguments: [] for every finding, a single-element array with a type ' +
        'to filter, e.g. {"tool": "' +
        QUERY_FINDINGS_TOOL +
        '", "arguments": ["port"]}, or a finding id for its full description and evidence. Read-only and ' +
        "does not require approval - prefer this over rerunning a scan you've already run."
      : undefined;

  const cveLine =
    (context ? context.hasTechnologies : getTechnologies(missionId).length > 0)
      ? `- ${LOOKUP_CVES_TOOL}: Look up known CVEs for a technology/product from the public NVD ` +
        'database - arguments should be a single-element array with the product name, e.g. ' +
        `{"tool": "${LOOKUP_CVES_TOOL}", "arguments": ["nginx"]}. This makes a real network request ` +
        "to nvd.nist.gov and can take a few seconds. Read-only and does not require approval."
      : undefined;

  const createFindingLine =
    `- ${CREATE_FINDING_TOOL}: Record a structured finding for this mission instead of only ` +
    "describing one in your reply. Arguments should be a single-element array containing one JSON " +
    'object encoded as a string, e.g. {"tool": "' +
    CREATE_FINDING_TOOL +
    `", "arguments": ["{\\"type\\":\\"potential_vulnerability\\",\\"severity\\":\\"<severity>\\",` +
    `\\"title\\":\\"<${EXAMPLE_PLACEHOLDERS.title}>\\",\\"description\\":\\"<${EXAMPLE_PLACEHOLDERS.description}>\\",` +
    `\\"target\\":\\"<${EXAMPLE_PLACEHOLDERS.target}>\\",\\"value\\":\\"<${EXAMPLE_PLACEHOLDERS.value}>\\",` +
    `\\"evidence\\":\\"<${EXAMPLE_PLACEHOLDERS.evidence}>\\"}"]} - replace every <...> with what this task's ` +
    "tool output actually shows. Required: type, severity, title, " +
    "description, target, value, and evidence - the exact lines of a tool run's output in this mission that " +
    "show it, copied character for character; a finding whose evidence no tool output contains is refused. " +
    `Valid types: ${VALID_FINDING_TYPES.join(", ")}. Valid severities: ` +
    `${VALID_SEVERITIES.join(", ")}. Optional: parameter, impact, reproductionSteps, ` +
    "confidence (0-1), tags (array of strings). Never use type \"confirmed_vulnerability\" yourself - " +
    'always "potential_vulnerability", a human/validator promotes it. Does not require approval - ' +
    "it records data, it doesn't execute anything.";

  const upsertAssetLine =
    `- ${UPSERT_ASSET_TOOL}: Register or update an entry in the mission's Asset Inventory - use this ` +
    "when you discover a domain/subdomain/URL/IP/port/service/API/technology with no accompanying " +
    "finding to log (plain recon, nothing interesting yet). Arguments should be a single-element " +
    'array containing one JSON object encoded as a string, e.g. {"tool": "' +
    UPSERT_ASSET_TOOL +
    `", "arguments": ["{\\"type\\":\\"subdomain\\",\\"value\\":\\"<${EXAMPLE_PLACEHOLDERS.assetValue}>\\"}"]}. Required: ` +
    `type, value. Valid types: ${VALID_ASSET_TYPES.join(", ")} - a path or file on a web server is a ` +
    'url, e.g. "http://example.com/admin". Optional: status ("active"|"inactive"|' +
    '"unverified", defaults to "active"), metadata (object). Re-registering the same (type, value) ' +
    "updates the existing asset instead of duplicating it. Does not require approval - it records " +
    "data, it doesn't execute anything.";

  const validateFindingLine =
    `- ${VALIDATE_FINDING_TOOL}: Record your verdict on a finding you've been asked to review - is it ` +
    "reproducible, is the target actually in scope, is the evidence sufficient, is the impact " +
    "realistic, is it likely a duplicate, and what severity fits. Arguments should be a single-element " +
    'array containing one JSON object encoded as a string, e.g. {"tool": "' +
    VALIDATE_FINDING_TOOL +
    `", "arguments": ["{\\"findingId\\":\\"<the finding's id>\\",\\"verdict\\":\\"<verdict>\\",` +
    `\\"notes\\":\\"<${EXAMPLE_PLACEHOLDERS.notes}>\\"}"]} - write the notes from this task's own tool output. ` +
    'Required: findingId, verdict (one of "confirmed", "false_positive", "duplicate"), notes (your ' +
    'reasoning - always required, even for a false_positive/duplicate verdict). A "duplicate" also needs ' +
    '"duplicateOf": the id of the earlier finding in this mission it repeats, from query_findings - with no ' +
    "such finding it isn't a duplicate. Optional: severity " +
    `(one of ${VALID_SEVERITIES.join(", ")}) if your review changes it. Reproduce the finding with a real ` +
    "tool before confirming it - \"confirmed\" is refused until this task has a completed tool run, and " +
    "any other verdict given without one is shown to the human as unverified. Does not require approval - it records data, it doesn't execute anything.";

  let mission: Mission | undefined = context?.mission;
  if (!context) {
    try {
      mission = await getMission(missionId);
    } catch (err) {
      console.error(`[orchestrator] failed to load mission "${missionId}" for mission context:`, err);
    }
  }
  const missionLines = buildMissionContextLines(mission);

  return [
    ...(missionLines.length ? [...missionLines, ""] : []),
    "You have access to the following tools. To use one, respond with ONLY a single JSON object",
    'of the exact form {"tool": "<tool id>", "arguments": ["<arg1>", "<arg2>", ...]} and nothing',
    "else - no explanation, no markdown code fences, no extra text before or after it.",
    "Results come back to you in the next message - never write a tool's result yourself.",
    "Ports, services and paths a scanner reports are recorded as findings and assets automatically, so",
    "don't record those again - use the recording tools for what you work out yourself.",
    "Every tool execution requires human approval before it runs, so only request a tool when you",
    "actually need its output to proceed.",
    "If you don't need a tool, respond normally in plain text with your answer - that ends the task.",
    "",
    "Available tools:",
    ...mcpLines,
    ...(knowledgeBaseLine ? [knowledgeBaseLine] : []),
    ...(findingsLine ? [findingsLine] : []),
    ...(cveLine ? [cveLine] : []),
    createFindingLine,
    upsertAssetLine,
    ...(agentId === VALIDATOR_AGENT_ID ? [validateFindingLine] : []),
  ].join("\n");
}
