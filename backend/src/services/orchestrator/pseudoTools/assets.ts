/**
 * upsert_asset: record an asset with no finding to go with it (assetManager.ts).
 */
import type { Asset, AssetCreateInput, AssetType } from "../../../types/asset.js";
import { upsertAsset } from "../../assetManager.js";
import { UPSERT_ASSET_TOOL } from "../toolNames.js";
import {
  VALID_ASSET_STATUSES,
  VALID_ASSET_TYPES,
  copiedExamplePlaceholder,
  parseJsonObjectArg,
  pseudoToolResult,
} from "./common.js";

/** Parses/validates the upsert_asset pseudo-tool's single JSON-string argument, mirroring
 * parseCreateFindingArgs's shape/error-reporting convention exactly. */
export function parseUpsertAssetArgs(args: string[]): { input: AssetCreateInput } | { error: string } {
  const parsedArg = parseJsonObjectArg(UPSERT_ASSET_TOOL, args[0]);
  if ("error" in parsedArg) return parsedArg;
  const { obj } = parsedArg;

  const { type, value, status, metadata } = obj;

  if (typeof type !== "string" || !VALID_ASSET_TYPES.includes(type as AssetType)) {
    return {
      error:
        `"type" must be one of: ${VALID_ASSET_TYPES.join(", ")}. A path or file on a web server is a url with its full ` +
        "address as the value - and paths a scanner found are already recorded, so they don't need this call.",
    };
  }
  // Models routinely send a port as a bare number - the same unambiguous intent tryParseCandidate accepts.
  const assetValue = typeof value === "number" ? String(value) : value;
  if (typeof assetValue !== "string" || !assetValue.trim()) return { error: '"value" is required.' };
  if (status !== undefined && !VALID_ASSET_STATUSES.includes(status as Asset["status"])) {
    return { error: `"status" must be one of: ${VALID_ASSET_STATUSES.join(", ")}.` };
  }
  if (metadata !== undefined && (typeof metadata !== "object" || metadata === null || Array.isArray(metadata))) {
    return { error: '"metadata" must be an object.' };
  }

  return {
    input: {
      type: type as AssetType,
      value: assetValue,
      status: status as Asset["status"] | undefined,
      metadata: metadata as Record<string, unknown> | undefined,
    },
  };
}

/**
 * Runs the upsert_asset pseudo-tool - parses/validates the agent's JSON payload and records a real
 * Asset via assetManager.ts#upsertAsset, same tool-result envelope shape as every other pseudo-tool.
 */
export async function runUpsertAsset(missionId: string, agentId: string, args: string[]): Promise<string> {
  const copied = copiedExamplePlaceholder(UPSERT_ASSET_TOOL, args);
  if (copied) return copied;
  const parsed = parseUpsertAssetArgs(args);
  if ("error" in parsed) {
    return JSON.stringify({ tool: UPSERT_ASSET_TOOL, status: "failed", success: false, message: parsed.error });
  }

  try {
    const asset = await upsertAsset(missionId, { ...parsed.input, discoveredBy: agentId, source: "agent" });
    return pseudoToolResult(UPSERT_ASSET_TOOL, `Asset recorded: [${asset.type}] ${asset.value} (id: ${asset.id})`);
  } catch (err) {
    return JSON.stringify({
      tool: UPSERT_ASSET_TOOL,
      status: "failed",
      success: false,
      message: err instanceof Error ? err.message : "Failed to upsert asset",
    });
  }
}
