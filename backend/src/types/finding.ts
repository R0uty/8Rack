/** The lists below are the one source for these vocabularies: routes, the Orchestrator's pseudo-tools
 * and the parsers all validate against them. frontend/src/types/finding.ts mirrors them, and
 * frontend/src/types/backendMirror.test.ts fails if the two drift. */
export const FINDING_TYPES = [
  "port",
  "service",
  "technology",
  "domain",
  "subdomain",
  "directory",
  "endpoint",
  "credential",
  "cookie",
  "api",
  "header",
  "interesting_file",
  "potential_vulnerability",
  "confirmed_vulnerability",
  "information",
  "cve",
] as const;
export type FindingType = (typeof FINDING_TYPES)[number];

export const FINDING_SEVERITIES = ["info", "low", "medium", "high", "critical"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

/**
 * A standard bug-bounty triage vocabulary. Renamed wholesale from an earlier, more mechanical set
 * (discovered/updated/verified/dismissed) - see findingsManager.ts's status-migration logic for
 * the old->new mapping applied to every finding loaded from disk, so existing mission data keeps
 * working without a manual migration step.
 */
export const FINDING_STATUSES = ["potential", "investigating", "confirmed", "false_positive", "reported", "duplicate"] as const;
export type FindingStatus = (typeof FINDING_STATUSES)[number];

export interface FindingHistoryEntry {
  status: FindingStatus;
  at: number;
}

export type EvidenceType =
  | "http_request"
  | "http_response"
  | "terminal_output"
  | "tool_result"
  | "agent_reasoning"
  | "note"
  | "screenshot";

/** An image attached to a finding by a human (services/findingEvidence.ts). The bytes are in the
 * mission's evidence/ folder as `<evidence id>.<ext>`; GET /api/findings/:id/evidence/:evidenceId/file
 * serves them. */
/** The extension a stored screenshot gets: `evidence/<evidence id>.<ext>` in the mission's folder. */
export const SCREENSHOT_EXTENSIONS = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
} as const;

export interface EvidenceFile {
  /** The uploaded file's base name, for display and download. */
  name: string;
  contentType: keyof typeof SCREENSHOT_EXTENSIONS;
  size: number;
}

export interface EvidenceItem {
  id: string;
  type: EvidenceType;
  content: string;
  createdAt: number;
  /** The agent that produced this evidence item, if any (e.g. a validator's reasoning) - part of
   * the Finding -> Evidence -> Agent -> Mission trace the factory spec asks for. */
  agentId?: string;
  /** The ExecutionRecord this evidence item came from, if any (e.g. raw tool output) - completes
   * the same trace's Evidence -> ToolExecution link. */
  executionId?: string;
  /** Set on a "screenshot" item: the stored image. `content` is its caption (or the file name). */
  file?: EvidenceFile;
}

export interface Finding {
  id: string;
  missionId: string;
  type: FindingType;
  severity: FindingSeverity;
  title: string;
  description: string;
  /** Who/what produced this finding. */
  source: "scanner" | "agent" | "manual";
  /** Tool id (e.g. "nmap"), agent id, or "manual". */
  tool: string;
  /** 0-1 */
  confidence: number;
  /** Host/domain/IP/URL this finding is about. */
  target: string;
  /** Canonical dedupe value, e.g. "80/tcp", "nginx", "admin.example.com" - set by each parser. */
  value: string;
  /** The vulnerable query/form/header parameter, if applicable (e.g. "id", "redirect_url"). */
  parameter?: string;
  /** What happens if this is exploited - kept distinct from `description` (what it is). */
  impact?: string;
  /** How to reproduce it, step by step. */
  reproductionSteps?: string;
  metadata: Record<string, unknown>;
  /** Structured evidence items, oldest first - HTTP requests/responses, terminal output, tool
   * results, agent reasoning summaries, a free-text note, or a screenshot a human attached. */
  evidence: EvidenceItem[];
  tags: string[];
  status: FindingStatus;
  /** Every status transition, oldest first - powers the Timeline UI. */
  history: FindingHistoryEntry[];
  /** Dedup counter - how many times this finding has been independently (re-)observed. */
  sourceCount: number;
  /** ExecutionRecord ids that produced or re-observed this finding, oldest first. */
  executionIds: string[];
  /** Agent ids that created or touched this finding, oldest first. */
  relatedAgents: string[];
  /** The agent id that most recently validated this finding (see orchestrator.ts's validate_finding
   * pseudo-tool) - undefined until a validator has actually reviewed it. */
  validatedBy?: string;
  /** The completed tool runs in the task that gave the agent's verdict. Empty means the agent decided
   * without running anything; undefined means no agent verdict (or one recorded before this existed). */
  validationExecutionIds?: string[];
  /** For a finding a validator marked "duplicate": the earlier finding in the same mission it repeats. */
  duplicateOf?: string;
  firstSeenAt: number;
  lastSeenAt: number;
  createdAt: number;
  updatedAt: number;
}

/** A finding as the API returns it: `backedByRun` is worked out per response from the mission's
 * recorded runs (reportEvidence.ts#isBackedByRun), never stored. */
export interface FindingView extends Finding {
  backedByRun: boolean;
  /** Other findings in the mission at the same location (findingLocation.ts) - possible duplicates for a
   * human to compare. Ids, oldest first; never stored. */
  sameLocationAs: string[];
}

/** What a parser returns - findingsManager fills in id/missionId/status/history/timestamps/sourceCount
 * on ingest, and wraps a raw `evidence` string into a single EvidenceItem. Parsers must never produce
 * type "confirmed_vulnerability" - only "potential_vulnerability"; promotion to confirmed is a
 * human/agent action via PATCH /api/findings/:id. */
export type ParsedFinding = Pick<
  Finding,
  "type" | "severity" | "title" | "description" | "tool" | "confidence" | "target" | "value"
> &
  Partial<Pick<Finding, "metadata" | "tags" | "parameter" | "impact" | "reproductionSteps">> & { evidence?: string };

/** Manual finding creation via POST /api/missions/:id/findings, or an agent's create_finding
 * pseudo-tool (see orchestrator.ts) - source is forced to "manual"/"agent" respectively by the
 * service, `evidence` (if given) becomes this finding's first EvidenceItem. */
export type FindingCreateInput = Pick<Finding, "type" | "severity" | "title" | "description" | "target" | "value"> &
  Partial<Pick<Finding, "tool" | "confidence" | "metadata" | "tags" | "parameter" | "impact" | "reproductionSteps">> & {
    evidence?: string;
  };

export type FindingPatchInput = Partial<
  Pick<
    Finding,
    | "severity"
    | "status"
    | "tags"
    | "description"
    | "title"
    | "confidence"
    | "parameter"
    | "impact"
    | "reproductionSteps"
    | "validatedBy"
  >
>;

export interface FindingFilters {
  type?: FindingType;
  severity?: FindingSeverity;
  tool?: string;
  target?: string;
  tag?: string;
  /** Matches findings whose confidence is >= this threshold (0-1). */
  minConfidence?: number;
  /** Matches `tool` when the finding is agent-sourced, or `relatedAgents` containing this id. */
  agent?: string;
}
