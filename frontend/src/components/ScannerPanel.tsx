import { useEffect, useState } from "react";
import { Pencil, Play, Plus, Radar, Square, Trash2, X } from "lucide-react";
import { useScans } from "../hooks/useScans";
import { Button, GlassPanel, ProgressRing, Skeleton, StatusPill, type Tone, Notice } from "./ui";
import { relativeTime } from "../lib/relativeTime";
import { ScanProfileComposer } from "./ScanProfileComposer";
import { deleteScanProfile } from "../services/scannersApi";
import type { ScanProfile, ScanRunStatus, ScanStepStatus } from "../types/scanner";

interface ScannerPanelProps {
  missionId: string | null;
  /** A target another view asked to scan (Assets → Scan). */
  prefill?: { target: string; at: number } | null;
}

const STEP_STATUS_LABEL: Record<ScanStepStatus, string> = {
  pending: "Pending",
  running: "Running…",
  completed: "Completed",
  failed: "Failed",
  skipped: "Skipped",
};

const STEP_STATUS_TONE: Record<ScanStepStatus, Tone> = {
  pending: "neutral",
  running: "info",
  completed: "primary",
  failed: "critical",
  skipped: "neutral",
};

const RUN_STATUS_TONE: Record<ScanRunStatus, Tone> = {
  running: "info",
  completed: "primary",
  cancelled: "neutral",
};

/**
 * Scan Profiles: pick a target + a preset chain of exec-tools (see backend/src/scanners/
 * builtins.ts), review the resolved commands once, then run the whole chain with no further
 * per-step approval — deterministic, no agent/LLM in the loop. See backend/src/services/
 * scanRunner.ts and DEVELOPMENT.md's "Safety model" for why this differs from the
 * Orchestrator's per-tool-call confirmation.
 */
export function ScannerPanel({ missionId, prefill }: ScannerPanelProps) {
  const {
    profiles,
    scans,
    run,
    preview,
    loading,
    previewing,
    running,
    error,
    refresh,
    runPreview,
    clearPreview,
    runScan,
    cancel,
    reset,
  } = useScans(missionId);

  const [profileId, setProfileId] = useState("");
  /** The composer: "new", a custom profile being edited, or closed. */
  const [composing, setComposing] = useState<"new" | ScanProfile | null>(null);
  const [profileError, setProfileError] = useState<string | null>(null);
  const selected = profiles.find((p) => p.id === profileId);
  const [target, setTarget] = useState(prefill?.target ?? "");
  useEffect(() => {
    if (prefill) setTarget(prefill.target);
  }, [prefill]);

  // The hook's run/preview are keyed to whatever missionId it was constructed with; when the
  // selected mission changes (a scan for the old mission may still be settling server-side), drop
  // the now-stale run/preview so the panel doesn't keep showing the old mission's scan. The A1
  // stream guards in useScans keep the old run's late events out of the new mission's data either
  // way; this just keeps the live view coherent.
  useEffect(() => {
    reset();
  }, [missionId, reset]);

  const handlePreview = () => {
    if (!profileId || !target.trim()) return;
    runPreview(profileId, target.trim());
  };

  const handleConfirm = () => {
    void runScan();
    setProfileId("");
    setTarget("");
  };

  const handleDeleteProfile = async (profile: ScanProfile) => {
    if (!window.confirm(`Delete the scan profile "${profile.name}"? This can't be undone. Past scans keep their record.`)) return;
    setProfileError(null);
    try {
      await deleteScanProfile(profile.id);
      setProfileId("");
      await refresh();
    } catch (err) {
      setProfileError(err instanceof Error ? err.message : "Couldn't delete the profile");
    }
  };

  const handleProfileSaved = async (profile: ScanProfile) => {
    setComposing(null);
    await refresh();
    setProfileId(profile.id);
  };

  const showForm = !preview && !running && !run && !composing;

  return (
    <section>
      {!missionId && <p className="mb-2 text-xs text-muted">Select or create a mission above to run a scan.</p>}
      {error && <Notice className="mb-2">{error}</Notice>}

      {loading && profiles.length === 0 && <Skeleton className="h-24 w-full" />}

      {missionId && showForm && (
        <GlassPanel padding="lg" className="flex flex-col gap-3">
          <select
            value={profileId}
            onChange={(e) => setProfileId(e.target.value)}
            className="rounded-lg border border-border bg-surface-2 px-3 py-2 text-sm text-text outline-none focus:border-primary/60 focus-visible:ring-2 focus-visible:ring-primary/60"
          >
            <option value="">Select a scan profile…</option>
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.icon} {p.name}
              </option>
            ))}
          </select>
          {selected && <p className="text-xs text-muted">{selected.description}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="ghost" size="sm" icon={Plus} onClick={() => setComposing("new")}>
              New profile
            </Button>
            {selected && !selected.builtin && (
              <>
                <Button variant="ghost" size="sm" icon={Pencil} onClick={() => setComposing(selected)}>
                  Edit profile
                </Button>
                <Button variant="ghost" size="sm" icon={Trash2} onClick={() => void handleDeleteProfile(selected)}>
                  Delete profile
                </Button>
              </>
            )}
          </div>
          {profileError && <Notice>{profileError}</Notice>}
          <input
            type="text"
            placeholder="Target, e.g. example.com"
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            className="rounded-lg border border-border bg-surface-2 px-3 py-2 text-sm text-text outline-none placeholder:text-muted focus:border-primary/60 focus-visible:ring-2 focus-visible:ring-primary/60"
          />
          <Button
            variant="primary"
            icon={Radar}
            onClick={handlePreview}
            disabled={!profileId || !target.trim() || previewing}
            className="self-start"
          >
            {previewing ? "Resolving…" : "Preview Scan"}
          </Button>
        </GlassPanel>
      )}

      {missionId && composing && !preview && !running && !run && (
        <ScanProfileComposer
          profile={composing === "new" ? undefined : composing}
          onSaved={(p) => void handleProfileSaved(p)}
          onCancel={() => setComposing(null)}
        />
      )}

      {preview && (
        <GlassPanel padding="lg" className="flex flex-col gap-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-text">
            <span>{preview.profile.icon}</span>
            {preview.profile.name}
            <span className="font-mono text-xs font-normal text-muted">→ {preview.target}</span>
          </div>
          <ol className="flex flex-col gap-2">
            {preview.steps.map((step, i) => (
              <li key={i} className="flex flex-col gap-0.5 rounded-lg border border-border bg-surface-2 px-3 py-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-text">
                    {i + 1}. {step.label}
                  </span>
                  {!step.available && <StatusPill tone="warning">unavailable</StatusPill>}
                </div>
                <code className="truncate font-mono text-[11px] text-info" title={step.resolvedCommand}>
                  $ {step.resolvedCommand}
                </code>
              </li>
            ))}
          </ol>
          <div className="flex gap-2">
            <Button variant="primary" icon={Play} onClick={handleConfirm}>
              Confirm & Run All
            </Button>
            <Button variant="ghost" icon={X} onClick={clearPreview}>
              Cancel
            </Button>
          </div>
        </GlassPanel>
      )}

      {run && (
        <GlassPanel padding="lg" className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <div className="text-sm font-semibold text-text">
              {run.profileName} <span className="font-mono text-xs font-normal text-muted">→ {run.target}</span>
            </div>
            <div className="flex items-center gap-2">
              <StatusPill tone={RUN_STATUS_TONE[run.status]} pulse={run.status === "running"}>
                {run.status}
              </StatusPill>
              {run.status === "running" ? (
                <Button variant="danger" size="sm" icon={Square} onClick={cancel}>
                  Cancel
                </Button>
              ) : (
                <Button variant="secondary" size="sm" onClick={reset}>
                  New Scan
                </Button>
              )}
            </div>
          </div>

          <ol className="flex flex-col gap-2">
            {run.steps.map((step, i) => (
              <li key={i} className="flex flex-col gap-0.5 rounded-lg border border-border bg-surface-2 px-3 py-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-text">
                    {i + 1}. {step.label}
                  </span>
                  <StatusPill tone={STEP_STATUS_TONE[step.status]} pulse={step.status === "running"}>
                    {step.status === "running" && <ProgressRing size={11} />}
                    {STEP_STATUS_LABEL[step.status]}
                  </StatusPill>
                </div>
                {step.resolvedCommand && (
                  <code className="truncate font-mono text-[11px] text-info" title={step.resolvedCommand}>
                    $ {step.resolvedCommand}
                  </code>
                )}
                {step.error && <p className="text-[11px] text-critical">{step.error}</p>}
              </li>
            ))}
          </ol>

        </GlassPanel>
      )}

      {scans.length > 0 && (
        <div className="mt-3 flex flex-col gap-1.5">
          <h3 className="text-[11px] font-medium uppercase tracking-wide text-muted">Recent Scans</h3>
          {scans.slice(0, 5).map((s) => (
            <div
              key={s.id}
              className="flex items-center justify-between gap-2 rounded-lg border border-border bg-surface-2 px-3 py-2 text-xs"
            >
              <span className="truncate text-text">
                {s.profileName} <span className="font-mono text-muted">→ {s.target}</span>
              </span>
              <div className="flex shrink-0 items-center gap-2">
                <StatusPill tone={RUN_STATUS_TONE[s.status]}>{s.status}</StatusPill>
                <span className="text-muted">{relativeTime(s.createdAt)}</span>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
