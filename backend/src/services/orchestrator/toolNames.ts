/**
 * The pseudo-tool names (tools that record or look something up in-process instead of running on a
 * tool server), the write_file id, and the placeholders the recording tools' examples use.
 */


/** A read-only pseudo-tool, not a registered ExecTool - it's an in-process vector search over the
 * knowledge base (see services/knowledgeBase.ts), not an OS command, so it doesn't go through
 * toolManager.ts/requestExecution and deliberately skips the human-confirmation gate every real
 * ExecTool requires (nothing runs, nothing touches the filesystem beyond the pre-built index). */
export const SEARCH_KNOWLEDGE_BASE_TOOL = "search_knowledge_base";

/** A second read-only pseudo-tool, same structural pattern as SEARCH_KNOWLEDGE_BASE_TOOL - lets an
 * agent pull already-known, structured findings for this mission (see services/findingsManager.ts)
 * instead of re-scanning or parsing raw tool output itself. */
export const QUERY_FINDINGS_TOOL = "query_findings";

/** A third pseudo-tool, same structural pattern - looks up known CVEs for a technology from the
 * public NVD database (see services/cveLookup.ts). Unlike the other two pseudo-tools this makes a
 * real, rate-limited network request (the only outbound internet call anywhere in 8Rack), so it's
 * genuinely async and can take a few seconds - still bypasses human confirmation since it's a
 * read-only public lookup, not a destructive local action. */
export const LOOKUP_CVES_TOOL = "lookup_cves";

/**
 * A real tool on the tool server (tee), not a pseudo-tool - still goes through the normal
 * requestExecution/confirm flow, approval and all. Called out separately because its argument *shape*
 * needs translation: the plain-text {"tool", "arguments"} convention every tool speaks has no `stdin`
 * field, but tee's actual content comes from stdin, not argv - the tools preamble
 * (buildToolsPreamble) tells the model to reply with `arguments: [path, content]`, and
 * orchestrator.ts#splitWriteFileContent is what turns that two-element convention into the real
 * ToolRequestBody shape (`arguments: [path], stdin: content`) right before requestExecution is
 * called. See toolManager.ts#requestExecution's resolvedCommand annotation for how the confirming
 * human still gets *some* visibility into a stdin-carrying execution without the content itself
 * being persisted into the (listable) execution history.
 */
export const WRITE_FILE_TOOL_ID = "write_file";

/** A fourth pseudo-tool - lets an agent record a structured Finding directly (see
 * services/findingsManager.ts#createAgentFinding) instead of only describing one in plain text,
 * the headline ask behind the Findings & Evidence System task. Same structural pattern as the
 * other three, but genuinely mutates mission state (it's not read-only) - still skips human
 * confirmation, same reasoning as a human being able to log a finding manually via
 * POST /api/missions/:id/findings with no gate: it records data, it doesn't run anything. Always
 * listed (no precondition like the other three, which only appear once there's something to
 * query/look up). */
export const CREATE_FINDING_TOOL = "create_finding";

/** A fifth pseudo-tool, same structural pattern as CREATE_FINDING_TOOL - lets an agent register or
 * update an Asset Inventory entry directly (see services/assetManager.ts#upsertAsset) for plain
 * recon with no accompanying finding to log (e.g. "found subdomain api.example.com, nothing
 * interesting there yet"). Findings that *do* correspond to an asset type (domain/subdomain/port/
 * service/technology/api) already mirror into the inventory automatically via
 * findingsManager.ts#mirrorAssetFromFinding - this tool is for the no-finding case only. */
export const UPSERT_ASSET_TOOL = "upsert_asset";

/** A sixth pseudo-tool, same structural pattern - the Finding Validation pipeline's terminal step
 * (see services/findingsManager.ts#validateFinding). Lets the Vulnerability Validator agent (or any
 * agent asked to review a finding) record a real verdict - confirmed/false_positive/duplicate - with
 * its reasoning captured as a traceable EvidenceItem, instead of only describing its assessment in
 * plain text. Never automatically applied to an agent's own create_finding output - a human/validator
 * action, matching the factory spec's "do not automatically mark AI-generated claims as confirmed". */
export const VALIDATE_FINDING_TOOL = "validate_finding";

export const RECORDING_TOOLS = new Set([CREATE_FINDING_TOOL, UPSERT_ASSET_TOOL, VALIDATE_FINDING_TOOL]);

/**
 * The placeholders in the recording tools' worked examples. The examples used to be concrete (a
 * reflected XSS on /search?q), and a 7b validator recorded that example's notes word for word as its
 * verdict on an exposed .env file. Placeholders show the format without content worth copying, and a
 * recording call that still carries one is refused (copiedExamplePlaceholder) - the compliance harness
 * counts the same strings (cli/compliance/harness.ts).
 */
export const EXAMPLE_PLACEHOLDERS = {
  title: "what the tool output shows, in a few words",
  description: "what you found and where",
  target: "the host or URL from the tool output",
  value: "the path, port or parameter it is about",
  evidence: "the lines of tool output that show it",
  assetValue: "the subdomain the tool output lists",
  notes: "the command you ran and what its output showed",
} as const;

/** The only agent offered validate_finding. Any agent could call it before, and the Web Analyzer
 * confirmed and re-rated findings on its own while enumerating. */
export const VALIDATOR_AGENT_ID = "vulnerability-validator";
