import { env } from "../config/env.js";
import { listModels } from "./ollama.js";
import { loadAgents } from "./agentManager.js";
import { listScanProfiles } from "../extensions/scannerRegistry.js";
import { refreshServers } from "./mcpClient.js";
import type { McpServerStatus } from "../types/mcp.js";

export type SetupItemState = "ok" | "missing" | "warning";

export interface SetupItem {
  id: string;
  label: string;
  state: SetupItemState;
  detail?: string;
  /** A command that fixes it, when there is one. */
  fix?: string;
}

export interface SetupStatus {
  ollama: SetupItem;
  models: SetupItem[];
  /** Each MCP tool server (not the knowledge base), every enabled tool it lacks, and every tool the
   * scan profiles or the Factory Director need that no online server runs. */
  toolServers: SetupItem[];
  /** True when nothing is missing - the dashboard hides the checklist then. */
  ready: boolean;
}

/** How to install a tool on a Kali scanning host (mcp-servers/tools). Most are one apt package with the
 * tool's own name; these are the exceptions. */
const SCANNING_HOST_INSTALL: Record<string, string> = {
  gau: "sudo apt install getallurls && sudo ln -s /usr/bin/getallurls /usr/local/bin/gau",
  waybackurls: "go install github.com/tomnomnom/waybackurls@latest   # with ~/go/bin on PATH",
  httpx: "sudo apt install httpx-toolkit && sudo ln -s /usr/bin/httpx-toolkit /usr/local/bin/httpx",
  http_request: "sudo apt install curl",
  dig: "sudo apt install dnsutils",
  nslookup: "sudo apt install dnsutils",
};

/** Tools the Factory Director's seeded objectives tell agents to use (factoryDirector.ts), beside
 * the ones the scan profiles run. */
const DIRECTOR_TOOLS = ["nmap", "http_request"];

function scanningHostInstall(tool: string): string {
  return SCANNING_HOST_INSTALL[tool] ?? `sudo apt install ${tool}`;
}

/** One item per tool server, plus one per enabled tool it doesn't have installed. A disabled tool is
 * left out: no agent is offered it, so it can't fail a work order. */
function toolServerItems(servers: McpServerStatus[]): SetupItem[] {
  const items: SetupItem[] = [];
  for (const server of servers) {
    const id = `mcp:${server.id}`;
    const label = `Tool server "${server.id}"`;
    if (server.state !== "online") {
      items.push({
        id,
        label,
        state: server.state === "checking" ? "warning" : "missing",
        detail: server.error ?? (server.state === "checking" ? "Not checked yet" : `State: ${server.state}`),
      });
      continue;
    }
    const enabled = server.tools.filter((t) => t.enabled);
    const lacking = enabled.filter((t) => t.installed === false);
    const unknown = enabled.some((t) => t.installed === undefined);
    items.push({
      id,
      label,
      state: "ok",
      detail: unknown
        ? `Online, ${enabled.length} tools enabled (this server doesn't say which are installed)`
        : `Online, ${enabled.length - lacking.length} of ${enabled.length} enabled tools installed`,
    });
    for (const tool of lacking) {
      items.push({
        id: `mcp-tool:${tool.id}`,
        label: tool.id,
        state: "missing",
        detail: `"${tool.name}" isn't installed on the scanning host`,
        fix: scanningHostInstall(tool.name),
      });
    }
  }
  return items;
}

/** One item per tool the factory needs that no online tool server runs (listed, enabled, installed).
 * Left out while no tool server is online: that server's own item already says why. */
function neededToolItems(servers: McpServerStatus[]): SetupItem[] {
  const online = servers.filter((s) => s.state === "online");
  if (online.length === 0) return [];
  const users = new Map<string, string[]>();
  for (const profile of listScanProfiles()) {
    for (const step of profile.steps) {
      const names = users.get(step.toolId) ?? [];
      if (!names.includes(profile.name)) users.set(step.toolId, [...names, profile.name]);
    }
  }
  for (const name of DIRECTOR_TOOLS) users.set(name, [...(users.get(name) ?? []), "the Factory Director"]);

  const items: SetupItem[] = [];
  for (const [name, neededBy] of users) {
    const copies = online.flatMap((s) => s.tools.filter((t) => t.name === name));
    // An enabled copy that isn't installed already has its own item from toolServerItems.
    if (copies.some((t) => t.enabled)) continue;
    const listed = copies.find((t) => t.installed !== false);
    items.push({
      id: `needed:${name}`,
      label: name,
      state: "missing",
      detail: listed
        ? `Needed by ${neededBy.join(", ")} - enable it in Tools → MCP servers`
        : `Needed by ${neededBy.join(", ")} - not installed on the scanning host`,
      fix: listed ? undefined : scanningHostInstall(name),
    });
  }
  return items;
}

/** Ollama answers to "llama3" for an installed "llama3:latest". */
function hasModel(installed: Set<string>, model: string): boolean {
  return installed.has(model) || (!model.includes(":") && installed.has(`${model}:latest`));
}

/** Everything a first run needs, checked fresh. Before this, each gap only showed up later as a
 * failed work order. */
export async function getSetupStatus(): Promise<SetupStatus> {
  let installed: Set<string> | null = null;
  let ollama: SetupItem;
  try {
    installed = new Set((await listModels()).map((m) => m.name));
    ollama = { id: "ollama", label: "Ollama", state: "ok", detail: `Reachable at ${env.ollamaBaseUrl}` };
  } catch (err) {
    ollama = {
      id: "ollama",
      label: "Ollama",
      state: "missing",
      detail: `Not reachable at ${env.ollamaBaseUrl}: ${err instanceof Error ? err.message : String(err)}`,
      fix: "ollama serve",
    };
  }

  const models: SetupItem[] = [];
  if (installed) {
    const byModel = new Map<string, string[]>();
    for (const agent of await loadAgents()) {
      if (!agent.enabled) continue;
      byModel.set(agent.model, [...(byModel.get(agent.model) ?? []), agent.name]);
    }
    for (const [model, agentNames] of byModel) {
      const ok = hasModel(installed, model);
      models.push({
        id: `model:${model}`,
        label: model,
        state: ok ? "ok" : "missing",
        detail: `Used by ${agentNames.join(", ")}`,
        fix: ok ? undefined : `ollama pull ${model}`,
      });
    }
    // The embedding model only matters while the built-in index serves the knowledge base.
    if (!env.mcpRagServer) {
      const ok = hasModel(installed, env.embeddingModel);
      models.push({
        id: "embedding",
        label: env.embeddingModel,
        state: ok ? "ok" : "warning",
        detail: "Embedding model for the knowledge base",
        fix: ok ? undefined : `ollama pull ${env.embeddingModel}`,
      });
    }
  }

  // Checked fresh too: a tool installed on the scanning host shows up without a restart.
  const servers = (await refreshServers()).filter((s) => !s.knowledgeBase);

  const toolServers =
    servers.length === 0
      ? [
          {
            id: "mcp:none",
            label: "Tool server",
            state: "missing" as const,
            detail: "No tool server in MCP_SERVERS (backend/.env) - every tool runs on one. See mcp-servers/tools/README.md.",
          },
        ]
      : [...toolServerItems(servers), ...neededToolItems(servers)];
  const ready = [ollama, ...models, ...toolServers].every((item) => item.state !== "missing");
  return { ollama, models, toolServers, ready };
}
