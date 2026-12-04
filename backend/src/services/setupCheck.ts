import { spawnSync } from "node:child_process";
import { env } from "../config/env.js";
import { listModels } from "./ollama.js";
import { loadAgents } from "./agentManager.js";
import { listExecToolsWithStatus } from "./toolManager.js";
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
  tools: SetupItem[];
  /** Each MCP tool server (not the knowledge base), and every enabled tool it lacks. */
  toolServers: SetupItem[];
  /** True when nothing is missing - the dashboard hides the checklist then. */
  ready: boolean;
}

/** How to install each tool the factory leans on. Go tools assume `go` and `~/go/bin` on PATH, which
 * is where toolManager.ts also looks. */
const INSTALL: Record<string, string> = {
  nmap: "sudo apt install nmap   # or: sudo pacman -S nmap / brew install nmap",
  httpx: "go install -v github.com/projectdiscovery/httpx/cmd/httpx@latest",
  ffuf: "go install github.com/ffuf/ffuf/v2@latest",
  katana: "CGO_ENABLED=1 go install github.com/projectdiscovery/katana/cmd/katana@latest",
  nuclei: "go install -v github.com/projectdiscovery/nuclei/v3/cmd/nuclei@latest",
  subfinder: "go install -v github.com/projectdiscovery/subfinder/v2/cmd/subfinder@latest",
  amass: "go install -v github.com/owasp-amass/amass/v4/...@master",
  whois: "sudo apt install whois   # or: sudo pacman -S whois / brew install whois",
  dig: "sudo apt install dnsutils   # or: sudo pacman -S bind / brew install bind",
  nslookup: "sudo apt install dnsutils   # or: sudo pacman -S bind / brew install bind",
  grep: "sudo apt install ripgrep   # or: sudo pacman -S ripgrep / brew install ripgrep",
};

/** How to install a tool on a Kali scanning host (mcp-servers/tools). Most are one apt package with the
 * tool's own name; these are the exceptions. */
const SCANNING_HOST_INSTALL: Record<string, string> = {
  gau: "sudo apt install getallurls && sudo ln -s /usr/bin/getallurls /usr/local/bin/gau",
  waybackurls: "go install github.com/tomnomnom/waybackurls@latest   # with ~/go/bin on PATH",
  httpx: "sudo apt install httpx-toolkit && sudo ln -s /usr/bin/httpx-toolkit /usr/local/bin/httpx",
};

function scanningHostInstall(tool: string): string {
  return SCANNING_HOST_INSTALL[tool] ?? `sudo apt install ${tool}`;
}

/** The enabled, installed tool of this name on an online tool server, if one runs it in place of a
 * local copy. */
function remoteCopy(servers: McpServerStatus[], name: string): McpServerStatus | undefined {
  return servers.find(
    (s) => s.state === "online" && s.tools.some((t) => t.name === name && t.enabled && t.installed !== false),
  );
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

/** Ollama answers to "llama3" for an installed "llama3:latest". */
function hasModel(installed: Set<string>, model: string): boolean {
  return installed.has(model) || (!model.includes(":") && installed.has(`${model}:latest`));
}

function onPath(executable: string): boolean {
  return spawnSync("which", [executable], { encoding: "utf-8" }).status === 0;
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

  const tools: SetupItem[] = listExecToolsWithStatus()
    .filter((tool) => tool.enabled && INSTALL[tool.id])
    .map((tool) => {
      if (tool.availability === "available") {
        return { id: `tool:${tool.id}`, label: tool.name, state: "ok", detail: tool.version ?? tool.resolvedPath };
      }
      // Agents get the tool server's copy instead (orchestrator.ts#buildToolsPreamble), so nothing fails.
      const remote = remoteCopy(servers, tool.id);
      if (remote) {
        return {
          id: `tool:${tool.id}`,
          label: tool.name,
          state: "ok",
          detail: `Not on this machine - agents run it on tool server "${remote.id}"`,
        };
      }
      // Something answers to the name but isn't the tool - the python `httpx` CLI is the usual one.
      const impostor = onPath(tool.executable);
      return {
        id: `tool:${tool.id}`,
        label: tool.name,
        state: "missing",
        detail: impostor
          ? `A different "${tool.executable}" is on PATH - install the real one and put it first.`
          : `"${tool.executable}" not found on PATH`,
        fix: INSTALL[tool.id],
      };
    });

  const toolServers = toolServerItems(servers);
  const ready = [ollama, ...models, ...tools, ...toolServers].every((item) => item.state !== "missing");
  return { ollama, models, tools, toolServers, ready };
}
