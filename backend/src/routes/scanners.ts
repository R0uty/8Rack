import { Router } from "express";
import { listScanProfiles } from "../extensions/scannerRegistry.js";
import { abortOnClientDisconnect } from "./streamUtils.js";
import { cancelScanRun, createScanRun, getScan, listScans, previewScan } from "../services/scanRunner.js";
import type { ScanEvent } from "../services/scanRunner.js";
import { ScanRunNotFoundError } from "../services/errors.js";
import { COMPOSABLE_SCAN_TOOLS, createCustomProfile, deleteCustomProfile, updateCustomProfile } from "../services/scanProfileStore.js";
import type { CustomProfileInput } from "../services/scanProfileStore.js";

/** Flat, unscoped route - the profile roster isn't per-mission. GET /api/scanners. */
export const scannersRouter = Router();

/** The profiles (built-in first, then custom) and `tools`: the tool names a custom profile's step can use. */
scannersRouter.get("/", (_req, res) => {
  res.json({ profiles: listScanProfiles(), tools: COMPOSABLE_SCAN_TOOLS });
});

/** Custom profiles (services/scanProfileStore.ts) - {name, description?, icon?, steps: [{toolId,
 * arguments, label?}]}. The service validates; a bad profile is a 400 with the reason. Built-ins can't
 * be changed. */
scannersRouter.post("/", async (req, res, next) => {
  try {
    res.status(201).json({ profile: await createCustomProfile(req.body as CustomProfileInput) });
  } catch (err) {
    next(err);
  }
});

scannersRouter.put("/:id", async (req, res, next) => {
  try {
    res.json({ profile: await updateCustomProfile(req.params.id, req.body as CustomProfileInput) });
  } catch (err) {
    next(err);
  }
});

scannersRouter.delete("/:id", async (req, res, next) => {
  try {
    await deleteCustomProfile(req.params.id);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

/** Mission-scoped scan routes - GET/POST /api/missions/:missionId/scans[...]. MUST be created with
 * { mergeParams: true } or req.params.missionId is undefined once mounted under a parent router's
 * :missionId segment (backend/src/index.ts) - see routes/findings.ts for the same requirement. */
export const missionScansRouter = Router({ mergeParams: true });

function missionIdOf(req: { params: Record<string, string> }): string {
  return req.params.missionId;
}

// A scan id is only valid under its own mission's path - see routes/workOrders.ts for the same check.
missionScansRouter.param("id", (req, _res, next, id: string) => {
  const scan = getScan(id);
  next(scan && scan.missionId === req.params.missionId ? undefined : new ScanRunNotFoundError(id));
});

interface ScanRequestBody {
  profileId?: unknown;
  target?: unknown;
}

function isValidScanRequest(body: ScanRequestBody): body is { profileId: string; target: string } {
  return (
    typeof body.profileId === "string" &&
    body.profileId.trim().length > 0 &&
    typeof body.target === "string" &&
    body.target.trim().length > 0
  );
}

missionScansRouter.get("/", (req, res) => {
  res.json({ scans: listScans(missionIdOf(req)) });
});

missionScansRouter.get("/:id", (req, res) => {
  res.json({ scan: getScan(req.params.id) });
});

missionScansRouter.post("/preview", (req, res, next) => {
  const body = req.body as ScanRequestBody;
  if (!isValidScanRequest(body)) {
    res
      .status(400)
      .json({ error: 'Request must be {"profileId": string, "target": string}', code: "INVALID_REQUEST" });
    return;
  }
  try {
    res.json({ preview: previewScan(body.profileId, body.target) });
  } catch (err) {
    next(err);
  }
});

/**
 * Starts a scan run and streams NDJSON progress ({type:"scan"|"step"|"output"}) as each chained
 * step executes, one request for the whole profile - mirrors routes/orchestrator.ts's
 * runAndStreamTask/routes/tools.ts's confirm-execution stream. A client disconnect cancels the
 * scan the same way it cancels a single tool execution or an orchestrator task.
 */
missionScansRouter.post("/", async (req, res, next) => {
  const body = req.body as ScanRequestBody;
  if (!isValidScanRequest(body)) {
    res
      .status(400)
      .json({ error: 'Request must be {"profileId": string, "target": string}', code: "INVALID_REQUEST" });
    return;
  }

  let scanId: string | undefined;
  const controller = abortOnClientDisconnect(res);
  controller.signal.addEventListener("abort", () => {
    if (!scanId) return;
    try {
      cancelScanRun(scanId);
    } catch {
      // Already finished before the disconnect was noticed.
    }
  });

  res.setHeader("Content-Type", "application/x-ndjson");
  res.setHeader("Cache-Control", "no-cache");

  try {
    const scan = await createScanRun(missionIdOf(req), body.profileId, body.target, (event: ScanEvent) => {
      if (event.type === "scan") scanId = event.scan.id;
      res.write(`${JSON.stringify(event)}\n`);
    });
    res.write(`${JSON.stringify({ type: "done", scan })}\n`);
    res.end();
  } catch (err) {
    if (!res.headersSent) {
      next(err);
      return;
    }
    const message = err instanceof Error ? err.message : "Unknown error";
    res.write(`${JSON.stringify({ type: "error", error: message })}\n`);
    res.end();
  }
});

missionScansRouter.post("/:id/cancel", (req, res, next) => {
  try {
    res.json({ scan: cancelScanRun(req.params.id) });
  } catch (err) {
    next(err);
  }
});
