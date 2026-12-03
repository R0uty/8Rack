/**
 * npm run compliance -- [--models a,b] [--samples N] [--scenarios id,id] [--json out.json] [--verbose]
 *
 * Runs the tool-call compliance harness (services/toolCallCompliance.ts) against the local Ollama and
 * prints one row per scenario and model. Only model replies are requested: no tool runs, nothing is
 * recorded, and no mission data is read or written. Needs Ollama running; the dev server doesn't.
 */
import { writeFile } from "node:fs/promises";
import { loadAgents } from "../services/agentManager.js";
import { loadToolOverridesFromDisk, registerExecTool } from "../services/toolManager.js";
import { loadMcpToolOverridesFromDisk, refreshServers as refreshMcpServers } from "../services/mcpClient.js";
import { builtinExecTools } from "../tools/exec/builtins.js";
import { formatSummaries, runCompliance, SCENARIOS, summarize } from "../services/toolCallCompliance.js";

function option(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function list(name: string): string[] | undefined {
  return option(name)
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

async function main(): Promise<void> {
  const samples = Number(option("samples") ?? 5);
  if (!Number.isInteger(samples) || samples < 1) throw new Error("--samples must be a positive whole number");
  const scenarioIds = list("scenarios");
  const unknown = scenarioIds?.filter((id) => !SCENARIOS.some((s) => s.id === id)) ?? [];
  if (unknown.length) throw new Error(`Unknown scenario(s): ${unknown.join(", ")}. Known: ${SCENARIOS.map((s) => s.id).join(", ")}`);
  const models = list("models") ?? [undefined];
  const verbose = process.argv.includes("--verbose");

  for (const tool of builtinExecTools) registerExecTool(tool);
  await loadAgents();
  await loadToolOverridesFromDisk();
  // The same MCP tools a work order would be offered. A server that's down just isn't listed.
  await loadMcpToolOverridesFromDisk();
  await refreshMcpServers().catch((err: unknown) => console.warn(`MCP servers unavailable: ${err instanceof Error ? err.message : err}`));

  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());

  const results = await runCompliance({
    models,
    samples,
    scenarioIds,
    signal: controller.signal,
    onSample: (s) => {
      const label = s.error
        ? `error: ${s.error}`
        : `${s.outcome}${s.tools.length ? ` (${s.tools.join(", ")})` : ""}${s.afterCorrection ? ` -> after note: ${s.afterCorrection}` : ""}`;
      console.log(`${s.scenarioId} · ${s.model} · #${s.sample}: ${label} [${(s.durationMs / 1000).toFixed(1)}s]`);
      if (verbose) console.log(`  ${s.reply.replace(/\n/g, "\n  ")}\n`);
      if (verbose && s.correctedReply !== undefined) console.log(`  after note:\n  ${s.correctedReply.replace(/\n/g, "\n  ")}\n`);
    },
  });

  console.log(`\n${formatSummaries(summarize(results))}`);
  const jsonPath = option("json");
  if (jsonPath) {
    await writeFile(jsonPath, JSON.stringify({ at: new Date().toISOString(), summaries: summarize(results), samples: results }, null, 2));
    console.log(`\nEvery reply written to ${jsonPath}`);
  }
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
