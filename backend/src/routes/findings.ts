import express, { Router } from "express";
import {
  createFinding,
  deleteFinding,
  getFinding,
  listFindings,
  lookupCvesForFinding,
  searchFindings,
  updateFinding,
} from "../services/findingsManager.js";
import { addScreenshot, MAX_SCREENSHOT_BYTES, readScreenshot, removeScreenshot, removeScreenshotFiles } from "../services/findingEvidence.js";
import { isBackedByRun } from "../services/reportEvidence.js";
import { sameLocationFindings } from "../services/findingLocation.js";
import { listExecutions } from "../services/toolManager.js";
import { FINDING_SEVERITIES, FINDING_STATUSES, FINDING_TYPES } from "../types/finding.js";
import type { Finding, FindingCreateInput, FindingFilters, FindingPatchInput, FindingView } from "../types/finding.js";
import { isOneOf } from "./validate.js";

function parseFiltersFromQuery(query: Record<string, unknown>): FindingFilters {
  const filters: FindingFilters = {};
  if (isOneOf(query.type, FINDING_TYPES)) filters.type = query.type;
  if (isOneOf(query.severity, FINDING_SEVERITIES)) filters.severity = query.severity;
  if (typeof query.tool === "string" && query.tool.trim()) filters.tool = query.tool;
  if (typeof query.target === "string" && query.target.trim()) filters.target = query.target;
  if (typeof query.tag === "string" && query.tag.trim()) filters.tag = query.tag;
  if (typeof query.agent === "string" && query.agent.trim()) filters.agent = query.agent;
  if (typeof query.minConfidence === "string" && query.minConfidence.trim()) {
    const parsed = Number(query.minConfidence);
    if (!Number.isNaN(parsed)) filters.minConfidence = parsed;
  }
  return filters;
}

/** Adds the fields worked out per response to every finding a route returns: `backedByRun`, so the UI
 * can label the ones nothing ran for and keep them out of a report it builds on its own, and
 * `sameLocationAs`, so a human sees possible duplicates side by side. A copy: the stored finding never
 * carries either. */
function withViewFields(findings: Finding[]): FindingView[] {
  const executionsByMission = new Map<string, ReturnType<typeof listExecutions>>();
  const findingsByMission = new Map<string, Finding[]>();
  return findings.map((f) => {
    let executions = executionsByMission.get(f.missionId);
    if (!executions) {
      executions = listExecutions(f.missionId);
      executionsByMission.set(f.missionId, executions);
    }
    let missionFindings = findingsByMission.get(f.missionId);
    if (!missionFindings) {
      missionFindings = listFindings(f.missionId);
      findingsByMission.set(f.missionId, missionFindings);
    }
    return {
      ...f,
      backedByRun: isBackedByRun(f, executions),
      sameLocationAs: sameLocationFindings(f, missionFindings).map((other) => other.id),
    };
  });
}

interface CreateFindingBody {
  type?: unknown;
  severity?: unknown;
  title?: unknown;
  description?: unknown;
  target?: unknown;
  value?: unknown;
  tool?: unknown;
  confidence?: unknown;
  parameter?: unknown;
  impact?: unknown;
  reproductionSteps?: unknown;
  metadata?: unknown;
  evidence?: unknown;
  tags?: unknown;
}

function isValidCreateBody(body: CreateFindingBody): body is CreateFindingBody & FindingCreateInput {
  return (
    typeof body.type === "string" &&
    isOneOf(body.type, FINDING_TYPES) &&
    typeof body.severity === "string" &&
    isOneOf(body.severity, FINDING_SEVERITIES) &&
    typeof body.title === "string" &&
    body.title.trim().length > 0 &&
    typeof body.description === "string" &&
    typeof body.target === "string" &&
    body.target.trim().length > 0 &&
    typeof body.value === "string" &&
    body.value.trim().length > 0 &&
    (body.tool === undefined || typeof body.tool === "string") &&
    (body.confidence === undefined || typeof body.confidence === "number") &&
    (body.parameter === undefined || typeof body.parameter === "string") &&
    (body.impact === undefined || typeof body.impact === "string") &&
    (body.reproductionSteps === undefined || typeof body.reproductionSteps === "string") &&
    (body.evidence === undefined || typeof body.evidence === "string") &&
    (body.tags === undefined || (Array.isArray(body.tags) && body.tags.every((t) => typeof t === "string")))
  );
}

interface PatchFindingBody {
  severity?: unknown;
  status?: unknown;
  tags?: unknown;
  description?: unknown;
  title?: unknown;
  confidence?: unknown;
  parameter?: unknown;
  impact?: unknown;
  reproductionSteps?: unknown;
}

function isValidPatchBody(body: PatchFindingBody): body is PatchFindingBody & FindingPatchInput {
  return (
    (body.severity === undefined || isOneOf(body.severity, FINDING_SEVERITIES)) &&
    (body.status === undefined || isOneOf(body.status, FINDING_STATUSES)) &&
    (body.tags === undefined || (Array.isArray(body.tags) && body.tags.every((t) => typeof t === "string"))) &&
    (body.description === undefined || typeof body.description === "string") &&
    (body.title === undefined || typeof body.title === "string") &&
    (body.confidence === undefined || typeof body.confidence === "number") &&
    (body.parameter === undefined || typeof body.parameter === "string") &&
    (body.impact === undefined || typeof body.impact === "string") &&
    (body.reproductionSteps === undefined || typeof body.reproductionSteps === "string")
  );
}

/** Mission-scoped findings routes - GET /api/missions/:missionId/findings[...]. MUST be created
 * with { mergeParams: true } or req.params.missionId is undefined once mounted under a parent
 * router's :missionId segment (backend/src/index.ts). */
export const missionFindingsRouter = Router({ mergeParams: true });

function missionIdOf(req: { params: Record<string, string> }): string {
  return req.params.missionId;
}

missionFindingsRouter.get("/", (req, res) => {
  res.json({ findings: withViewFields(listFindings(missionIdOf(req), parseFiltersFromQuery(req.query as Record<string, unknown>))) });
});

missionFindingsRouter.get("/search", (req, res) => {
  const { q } = req.query;
  if (typeof q !== "string" || !q.trim()) {
    res.status(400).json({ error: "q query parameter is required", code: "INVALID_REQUEST" });
    return;
  }
  res.json({ findings: withViewFields(searchFindings(missionIdOf(req), q)) });
});

missionFindingsRouter.post("/", async (req, res, next) => {
  const body = req.body as CreateFindingBody;
  if (!isValidCreateBody(body)) {
    res.status(400).json({
      error: "Request must include type, severity, title, description, target, and value",
      code: "INVALID_REQUEST",
    });
    return;
  }
  try {
    const finding = await createFinding(missionIdOf(req), body);
    res.status(201).json({ finding: withViewFields([finding])[0] });
  } catch (err) {
    next(err);
  }
});

/** Flat, id-scoped findings routes - GET/PATCH/DELETE /api/findings/:id. */
export const findingsRouter = Router();

findingsRouter.patch("/:id", async (req, res, next) => {
  const body = req.body as PatchFindingBody;
  if (!isValidPatchBody(body)) {
    res.status(400).json({
      error:
        "Invalid patch body - severity/status/tags/description/title/confidence/parameter/impact/reproductionSteps must be well-formed if present",
      code: "INVALID_REQUEST",
    });
    return;
  }
  try {
    const finding = await updateFinding(req.params.id, body);
    res.json({ finding: withViewFields([finding])[0] });
  } catch (err) {
    next(err);
  }
});

findingsRouter.delete("/:id", async (req, res, next) => {
  try {
    const finding = getFinding(req.params.id);
    await deleteFinding(req.params.id);
    if (finding) await removeScreenshotFiles(finding).catch((err) => console.error("Couldn't remove a deleted finding's screenshots:", err));
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

/** Queries the public NVD database (see services/cveLookup.ts) for CVEs matching this finding's
 * title, creating a linked "cve" finding for each result. The only route in the app that triggers
 * an outbound internet call - always explicit (a user click or an agent tool call), never automatic. */
findingsRouter.post("/:id/cve-lookup", async (req, res, next) => {
  try {
    const findings = await lookupCvesForFinding(req.params.id);
    res.json({ findings: withViewFields(findings) });
  } catch (err) {
    next(err);
  }
});

/** Attaches a screenshot (services/findingEvidence.ts). The body is the image itself, of any declared
 * type - the service decides from its bytes and takes only PNG, JPEG, GIF and WebP. `name` is the file's
 * name, `caption` an optional description, both in the query. Over the size limit: 413. */
findingsRouter.post(
  "/:id/evidence",
  express.raw({ type: () => true, limit: MAX_SCREENSHOT_BYTES }),
  async (req, res, next) => {
    const name = typeof req.query.name === "string" ? req.query.name : "";
    const caption = typeof req.query.caption === "string" ? req.query.caption : undefined;
    const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    try {
      const finding = await addScreenshot(req.params.id, { data, name, caption });
      res.status(201).json({ finding: withViewFields([finding])[0] });
    } catch (err) {
      next(err);
    }
  },
);

/** A stored screenshot's bytes. Served with nosniff and a sandboxing CSP, so even opened on its own the
 * response can only ever be shown as an image. */
findingsRouter.get("/:id/evidence/:evidenceId/file", async (req, res, next) => {
  try {
    const { data, contentType } = await readScreenshot(req.params.id, req.params.evidenceId);
    res.setHeader("Content-Type", contentType);
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    res.setHeader("Cache-Control", "private, no-store");
    res.send(data);
  } catch (err) {
    next(err);
  }
});

findingsRouter.delete("/:id/evidence/:evidenceId", async (req, res, next) => {
  try {
    const finding = await removeScreenshot(req.params.id, req.params.evidenceId);
    res.json({ finding: withViewFields([finding])[0] });
  } catch (err) {
    next(err);
  }
});
