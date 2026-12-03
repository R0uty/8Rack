import { useState } from "react";
import { Download, FileText, Trash2 } from "lucide-react";
import { Markdown } from "./Markdown";
import { Button, EmptyState, GlassPanel, IconButton, SELECT_CLASS, Sheet, Skeleton, Notice, StatusPill } from "./ui";
import { relativeTime } from "../lib/relativeTime";
import { useAppNav } from "../lib/appNav";
import { REPORT_STATUSES } from "../types/report";
import type { Report, ReportStatus } from "../types/report";

interface ReportsPanelProps {
  reports: Report[];
  loading: boolean;
  error: string | null;
  onDelete: (id: string) => void;
  /** Omit to render the status pill read-only (e.g. embedded read-only contexts) - present in
   * every real caller today. */
  onChangeStatus?: (id: string, status: ReportStatus) => void;
}

function proseIssuesLabel(count: number): string {
  return `${count} unsupported statement${count === 1 ? "" : "s"}`;
}

function exportMarkdown(report: Report): void {
  const blob = new Blob([report.markdown], { type: "text/markdown" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${report.title.replace(/[^a-z0-9]+/gi, "-").toLowerCase() || "report"}.md`;
  a.click();
  URL.revokeObjectURL(url);
}

/**
 * Report history for a mission - list, full-document viewer, export, delete. Generation itself
 * happens from FindingsView's "Generate Report" bar (select findings there first);
 * this component is purely presentational, taking already-loaded state as props the same way
 * ToolRegistry/ExecutionHistoryPanel take `tools`/`executions` from ToolsView's single owned
 * `useTools()` call, rather than each fetching its own copy.
 */
export function ReportsPanel({ reports, loading, error, onDelete, onChangeStatus }: ReportsPanelProps) {
  const { openView } = useAppNav();
  const [openReport, setOpenReport] = useState<Report | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  if (loading && reports.length === 0) return <Skeleton className="h-24 w-full" />;
  if (error) return <Notice>{error}</Notice>;
  if (reports.length === 0) {
    return (
      <EmptyState icon={FileText} title="No reports yet" action={{ label: "Open Findings", onClick: openView && (() => openView("findings")) }}>
        A report is written from confirmed findings. Select them on the Findings page and choose Generate report.
      </EmptyState>
    );
  }

  return (
    <>
      <div className="flex flex-col gap-2">
        {reports.map((r) => (
          <GlassPanel key={r.id} padding="md" className="flex items-center justify-between gap-3">
            <button type="button" onClick={() => setOpenReport(r)} className="min-w-0 flex-1 text-left">
              <div className="flex items-center gap-2 text-sm font-medium text-text">
                <FileText size={13} className="shrink-0 text-muted" />
                <span className="truncate">{r.title}</span>
              </div>
              <p className="mt-1 flex items-center gap-2 text-[11px] text-muted">
                <span>
                  {r.findingIds.length} finding{r.findingIds.length === 1 ? "" : "s"} · {relativeTime(r.createdAt)}
                </span>
                {(r.proseIssues?.length ?? 0) > 0 && (
                  <span title="Statements the model wrote that the finding data doesn't support">
                    <StatusPill tone="warning" dot={false} className="px-1.5 py-0 text-[10px]">
                      {proseIssuesLabel(r.proseIssues!.length)}
                    </StatusPill>
                  </span>
                )}
              </p>
            </button>
            {onChangeStatus && (
              <select
                value={r.status}
                onChange={(e) => onChangeStatus(r.id, e.target.value as ReportStatus)}
                onClick={(e) => e.stopPropagation()}
                className={`${SELECT_CLASS} shrink-0`}
              >
                {REPORT_STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {s.replace(/_/g, " ")}
                  </option>
                ))}
              </select>
            )}
            {confirmDeleteId === r.id ? (
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  variant="danger"
                  size="sm"
                  onClick={() => {
                    onDelete(r.id);
                    setConfirmDeleteId(null);
                  }}
                >
                  Delete
                </Button>
                <Button variant="secondary" size="sm" onClick={() => setConfirmDeleteId(null)}>
                  Cancel
                </Button>
              </div>
            ) : (
              <div className="flex shrink-0 items-center gap-1">
                <IconButton icon={Download} label="Export as Markdown" size="sm" onClick={() => exportMarkdown(r)} />
                <IconButton icon={Trash2} label="Delete report" size="sm" onClick={() => setConfirmDeleteId(r.id)} />
              </div>
            )}
          </GlassPanel>
        ))}
      </div>

      <Sheet
        open={openReport !== null}
        onClose={() => setOpenReport(null)}
        title={openReport?.title ?? "Report"}
        width="max-w-3xl"
      >
        {openReport && (
          <>
            <p className="mb-4 text-xs text-muted">
              Generated {relativeTime(openReport.createdAt)} by {openReport.agentId} ({openReport.model}) from{" "}
              {openReport.findingIds.length} finding{openReport.findingIds.length === 1 ? "" : "s"}.
            </p>
            {(openReport.proseIssues?.length ?? 0) > 0 && (
              <Notice tone="warning" className="mb-4">
                {proseIssuesLabel(openReport.proseIssues!.length)}: the model wrote statements the finding data doesn't
                support. They're listed under Prose Check. Correct or remove them before submitting.
              </Notice>
            )}
            <Markdown content={openReport.markdown} />
            <div className="mt-4">
              <Button variant="secondary" size="sm" icon={Download} onClick={() => exportMarkdown(openReport)}>
                Export as Markdown
              </Button>
            </div>
          </>
        )}
      </Sheet>
    </>
  );
}
