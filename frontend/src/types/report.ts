/** Mirrors backend/src/types/report.ts. */

export interface ReportSection {
  heading: string;
  content: string;
}

export const REPORT_STATUSES = ["draft", "ai_generated", "human_review", "ready", "submitted"] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

export interface Report {
  id: string;
  missionId: string;
  title: string;
  findingIds: string[];
  agentId: string;
  model: string;
  markdown: string;
  sections: ReportSection[];
  status: ReportStatus;
  /** Statements the model wrote that the finding data doesn't support. Undefined on older reports. */
  proseIssues?: ProseIssue[];
  createdAt: number;
}

export const PROSE_ISSUE_KINDS = ["unknown_reference", "overstated_status", "claimed_evidence", "severity_mismatch"] as const;
export type ProseIssueKind = (typeof PROSE_ISSUE_KINDS)[number];

export interface ProseIssue {
  findingNumber?: number;
  kind: ProseIssueKind;
  sentence: string;
  detail: string;
}
