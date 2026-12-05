import { useEffect, useState } from "react";
import { Plus, Save, Trash2 } from "lucide-react";
import { Button, GlassPanel, IconButton, Notice, SELECT_CLASS } from "./ui";
import { createScanProfile, fetchComposableTools, updateScanProfile } from "../services/scannersApi";
import { joinArgs, splitArgs } from "../lib/shellArgs";
import type { ScanProfile, ScanProfileInput } from "../types/scanner";

const INPUT_CLASS =
  "w-full rounded-lg border border-border bg-surface-2 px-2.5 py-1.5 text-xs text-text outline-none placeholder:text-muted focus:border-primary/60 focus-visible:ring-2 focus-visible:ring-primary/60";

interface StepDraft {
  key: number;
  toolId: string;
  args: string;
  label: string;
}

let nextKey = 0;
const blankStep = (): StepDraft => ({ key: nextKey++, toolId: "", args: "", label: "" });

interface ScanProfileComposerProps {
  /** A custom profile to edit; a new one when absent. */
  profile?: ScanProfile;
  onSaved: (profile: ScanProfile) => void;
  onCancel: () => void;
}

/**
 * Compose a custom Scan Profile: a name and a chain of tool-server tools, each with its arguments on one
 * line (split like a shell, never run through one) and "{target}" where the run's target goes. The
 * backend checks the rest (services/scanProfileStore.ts): only tools that reach a target, at most 10
 * steps, {target} in every step.
 */
export function ScanProfileComposer({ profile, onSaved, onCancel }: ScanProfileComposerProps) {
  const [tools, setTools] = useState<string[]>([]);
  const [name, setName] = useState(profile?.name ?? "");
  const [description, setDescription] = useState(profile?.description ?? "");
  const [steps, setSteps] = useState<StepDraft[]>(() =>
    profile?.steps.length
      ? profile.steps.map((s) => ({ key: nextKey++, toolId: s.toolId, args: joinArgs(s.arguments), label: s.label ?? "" }))
      : [blankStep()],
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchComposableTools()
      .then((list) => !cancelled && setTools(list))
      .catch((err: unknown) => !cancelled && setError(err instanceof Error ? err.message : "Couldn't load the tool list"));
    return () => {
      cancelled = true;
    };
  }, []);

  const updateStep = (key: number, patch: Partial<StepDraft>) => setSteps((prev) => prev.map((s) => (s.key === key ? { ...s, ...patch } : s)));

  const handleSave = async () => {
    const input: ScanProfileInput = {
      name: name.trim(),
      description: description.trim(),
      steps: steps.map((s) => ({ toolId: s.toolId, arguments: splitArgs(s.args), ...(s.label.trim() ? { label: s.label.trim() } : {}) })),
    };
    setSaving(true);
    setError(null);
    try {
      onSaved(profile ? await updateScanProfile(profile.id, input) : await createScanProfile(input));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save the profile");
    } finally {
      setSaving(false);
    }
  };

  // Tools the step already uses stay selectable even if the list doesn't offer them (yet).
  const optionsFor = (toolId: string) => (toolId && !tools.includes(toolId) ? [toolId, ...tools] : tools);

  return (
    <GlassPanel padding="lg" className="flex flex-col gap-3">
      <p className="text-sm font-semibold text-text">{profile ? `Edit ${profile.name}` : "New scan profile"}</p>
      <input aria-label="Profile name" className={INPUT_CLASS} placeholder="Name, e.g. HTB first look" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
      <input
        aria-label="Profile description"
        className={INPUT_CLASS}
        placeholder="What it's for (optional)"
        value={description}
        maxLength={500}
        onChange={(e) => setDescription(e.target.value)}
      />
      <p className="text-[11px] text-muted">
        Each step runs one tool, in order. Write its arguments as on a command line, with <code className="font-mono">{"{target}"}</code> where
        the target goes. Every step is scope-checked, and a run asks for one approval for the whole chain.
      </p>
      <ol className="flex flex-col gap-2">
        {steps.map((step, i) => (
          <li key={step.key} className="flex flex-col gap-1.5 rounded-lg border border-border bg-surface-2 p-2.5">
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-muted">{i + 1}.</span>
              <select aria-label={`Step ${i + 1} tool`} className={SELECT_CLASS} value={step.toolId} onChange={(e) => updateStep(step.key, { toolId: e.target.value })}>
                <option value="">Tool…</option>
                {optionsFor(step.toolId).map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
              <input
                aria-label={`Step ${i + 1} label`}
                className={INPUT_CLASS}
                placeholder="Label (optional)"
                value={step.label}
                maxLength={80}
                onChange={(e) => updateStep(step.key, { label: e.target.value })}
              />
              <IconButton
                icon={Trash2}
                label={`Remove step ${i + 1}`}
                size="sm"
                disabled={steps.length === 1}
                onClick={() => setSteps((prev) => prev.filter((s) => s.key !== step.key))}
              />
            </div>
            <input
              aria-label={`Step ${i + 1} arguments`}
              className={`${INPUT_CLASS} font-mono`}
              placeholder="-sV -p 80,443 {target}"
              value={step.args}
              onChange={(e) => updateStep(step.key, { args: e.target.value })}
            />
          </li>
        ))}
      </ol>
      {error && <Notice>{error}</Notice>}
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" size="sm" icon={Plus} onClick={() => setSteps((prev) => [...prev, blankStep()])} disabled={steps.length >= 10}>
          Add step
        </Button>
        <span className="flex-1" />
        <Button variant="ghost" size="sm" onClick={onCancel} disabled={saving}>
          Cancel
        </Button>
        <Button variant="primary" size="sm" icon={Save} onClick={() => void handleSave()} disabled={saving || !name.trim()}>
          Save profile
        </Button>
      </div>
    </GlassPanel>
  );
}
