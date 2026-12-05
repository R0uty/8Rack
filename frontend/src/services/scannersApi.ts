import type { ScanPreview, ScanProfile, ScanProfileInput, ScanRun } from "../types/scanner";
import { ApiError, apiFetch, readNdjsonStream, throwForErrorResponse } from "./httpClient";

export async function fetchScanProfiles(): Promise<ScanProfile[]> {
  const res = await apiFetch("/api/scanners");
  if (!res.ok) await throwForErrorResponse(res);
  const data = (await res.json().catch(() => null)) as { profiles?: ScanProfile[] } | null;
  if (!data?.profiles) throw new ApiError("Received an invalid response from the server", 502);
  return data.profiles;
}

export async function fetchScans(missionId: string): Promise<ScanRun[]> {
  const res = await apiFetch(`/api/missions/${encodeURIComponent(missionId)}/scans`);
  if (!res.ok) await throwForErrorResponse(res);
  const data = (await res.json().catch(() => null)) as { scans?: ScanRun[] } | null;
  if (!data?.scans) throw new ApiError("Received an invalid response from the server", 502);
  return data.scans;
}

export async function previewScan(missionId: string, profileId: string, target: string): Promise<ScanPreview> {
  const res = await apiFetch(`/api/missions/${encodeURIComponent(missionId)}/scans/preview`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ profileId, target }),
  });
  if (!res.ok) await throwForErrorResponse(res);
  const data = (await res.json().catch(() => null)) as { preview?: ScanPreview } | null;
  if (!data?.preview) throw new ApiError("Received an invalid response from the server", 502);
  return data.preview;
}

interface ScanStreamLine {
  type: "scan" | "step" | "done" | "error";
  scan?: ScanRun;
  scanId?: string;
  step?: ScanRun["steps"][number];
  error?: string;
}

export type ScanStreamEvent =
  | { type: "scan"; scan: ScanRun }
  | { type: "step"; step: ScanRun["steps"][number] };

/** Starts a scan run and streams live progress (scan/step events), resolving with the final
 * ScanRun once every step has settled or the run was cancelled. */
export async function createScan(
  missionId: string,
  profileId: string,
  target: string,
  onEvent: (event: ScanStreamEvent) => void,
  signal?: AbortSignal,
): Promise<ScanRun> {
  const res = await apiFetch(`/api/missions/${encodeURIComponent(missionId)}/scans`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ profileId, target }),
    signal,
  });
  if (!res.ok) await throwForErrorResponse(res);

  let result: ScanRun | undefined;
  await readNdjsonStream(res, (line) => {
    let parsed: ScanStreamLine;
    try {
      parsed = JSON.parse(line) as ScanStreamLine;
    } catch {
      throw new ApiError("Received an invalid response from the server", 502);
    }
    if (parsed.type === "error") throw new ApiError(parsed.error ?? "Scan failed", 502);
    if (parsed.type === "done" && parsed.scan) {
      result = parsed.scan;
      return;
    }
    if (parsed.type === "scan" && parsed.scan) {
      onEvent({ type: "scan", scan: parsed.scan });
      return;
    }
    if (parsed.type === "step" && parsed.step) {
      onEvent({ type: "step", step: parsed.step });
    }
  });

  if (!result) throw new ApiError("Scan stream ended without a result", 502);
  return result;
}

export async function cancelScan(missionId: string, scanId: string): Promise<ScanRun> {
  const res = await apiFetch(
    `/api/missions/${encodeURIComponent(missionId)}/scans/${encodeURIComponent(scanId)}/cancel`,
    { method: "POST" },
  );
  if (!res.ok) await throwForErrorResponse(res);
  const data = (await res.json().catch(() => null)) as { scan?: ScanRun } | null;
  if (!data?.scan) throw new ApiError("Received an invalid response from the server", 502);
  return data.scan;
}

/** The tool names a custom profile's step can use (GET /api/scanners' `tools`). */
export async function fetchComposableTools(): Promise<string[]> {
  const res = await apiFetch("/api/scanners");
  if (!res.ok) await throwForErrorResponse(res);
  const data = (await res.json().catch(() => null)) as { tools?: string[] } | null;
  if (!data?.tools) throw new ApiError("Received an invalid response from the server", 502);
  return data.tools;
}

async function unwrapProfile(res: Response): Promise<ScanProfile> {
  if (!res.ok) await throwForErrorResponse(res);
  const data = (await res.json().catch(() => null)) as { profile?: ScanProfile } | null;
  if (!data?.profile) throw new ApiError("Received an invalid response from the server", 502);
  return data.profile;
}

export async function createScanProfile(input: ScanProfileInput): Promise<ScanProfile> {
  return unwrapProfile(
    await apiFetch("/api/scanners", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) }),
  );
}

export async function updateScanProfile(id: string, input: ScanProfileInput): Promise<ScanProfile> {
  return unwrapProfile(
    await apiFetch(`/api/scanners/${encodeURIComponent(id)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    }),
  );
}

export async function deleteScanProfile(id: string): Promise<void> {
  const res = await apiFetch(`/api/scanners/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!res.ok) await throwForErrorResponse(res);
}
