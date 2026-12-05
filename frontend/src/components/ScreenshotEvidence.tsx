import { useEffect, useState } from "react";
import { ImagePlus, Trash2 } from "lucide-react";
import { IconButton, Notice } from "./ui";
import { fetchScreenshot, removeScreenshot, uploadScreenshot } from "../services/findingsApi";
import type { EvidenceItem } from "../types/finding";

const INPUT_CLASS =
  "w-full rounded-lg border border-border bg-surface-2 px-2.5 py-1.5 text-xs text-text outline-none placeholder:text-muted focus:border-primary/60 focus-visible:ring-2 focus-visible:ring-primary/60";

function formatSize(bytes: number): string {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** One stored screenshot: the image (fetched with the access token, shown from an object URL), its
 * caption, and a remove button. */
export function ScreenshotItem({ findingId, item, onChanged }: { findingId: string; item: EvidenceItem; onChanged: () => Promise<void> }) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);

  useEffect(() => {
    let objectUrl: string | null = null;
    let cancelled = false;
    setError(null);
    fetchScreenshot(findingId, item.id)
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      })
      .catch((err: unknown) => !cancelled && setError(err instanceof Error ? err.message : "Couldn't load the screenshot"));
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [findingId, item.id]);

  const handleRemove = async () => {
    setRemoving(true);
    setError(null);
    try {
      await removeScreenshot(findingId, item.id);
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't remove the screenshot");
    } finally {
      setRemoving(false);
    }
  };

  const name = item.file?.name ?? "screenshot";
  return (
    <div className="flex flex-col gap-1.5">
      {url ? (
        <a href={url} target="_blank" rel="noreferrer" className="block overflow-hidden rounded border border-border">
          <img src={url} alt={item.content} className="max-h-80 w-full bg-surface object-contain" />
        </a>
      ) : (
        !error && <div className="h-24 animate-pulse rounded bg-surface" aria-hidden />
      )}
      {error && <Notice tone="critical">{error}</Notice>}
      <div className="flex items-center justify-between gap-2">
        <p className="min-w-0 truncate text-[11px] text-text">
          {item.content !== name && <span>{item.content} · </span>}
          <span className="text-muted">
            {name}
            {item.file ? `, ${formatSize(item.file.size)}` : ""}
          </span>
        </p>
        <IconButton icon={Trash2} label={`Remove screenshot ${name}`} size="sm" onClick={() => void handleRemove()} disabled={removing} />
      </div>
    </div>
  );
}

/** Choose an image file to attach to the finding, with an optional caption. */
export function AttachScreenshot({ findingId, onChanged }: { findingId: string; onChanged: () => Promise<void> }) {
  const [caption, setCaption] = useState("");
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setCaption("");
    setError(null);
  }, [findingId]);

  const handleFile = async (input: HTMLInputElement) => {
    const file = input.files?.[0];
    if (!file) return;
    setUploading(true);
    setError(null);
    try {
      await uploadScreenshot(findingId, file, caption);
      setCaption("");
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't attach the screenshot");
    } finally {
      setUploading(false);
      input.value = "";
    }
  };

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2">
        <input
          aria-label="Screenshot caption"
          className={INPUT_CLASS}
          placeholder="Caption (optional) - what the screenshot shows"
          value={caption}
          maxLength={500}
          onChange={(e) => setCaption(e.target.value)}
        />
        <label
          className={`inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-surface-2 px-2.5 py-1.5 text-xs text-text hover:border-primary/60 focus-within:ring-2 focus-within:ring-primary/60 ${uploading ? "pointer-events-none opacity-40" : ""}`}
        >
          <ImagePlus size={13} aria-hidden />
          {uploading ? "Attaching..." : "Attach screenshot"}
          <input
            type="file"
            aria-label="Attach a screenshot"
            accept="image/png,image/jpeg,image/gif,image/webp"
            className="sr-only"
            disabled={uploading}
            onChange={(e) => void handleFile(e.currentTarget)}
          />
        </label>
      </div>
      <p className="text-[11px] text-muted">PNG, JPEG, GIF or WebP, up to 10 MB. Included in the mission export.</p>
      {error && <Notice tone="critical">{error}</Notice>}
    </div>
  );
}
