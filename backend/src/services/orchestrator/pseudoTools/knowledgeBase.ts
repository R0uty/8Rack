/**
 * search_knowledge_base: a read-only search of the knowledge base (knowledgeBase.ts).
 */
import type { RagSearchResult } from "../../../types/rag.js";
import { getStatus as getRagStatus, search as searchKnowledgeBase } from "../../knowledgeBase.js";
import { SEARCH_KNOWLEDGE_BASE_TOOL } from "../toolNames.js";
import { pseudoToolResult } from "./common.js";

export function formatKnowledgeBaseResults(results: RagSearchResult[]): string {
  if (results.length === 0) return "(no relevant chunks found)";
  return results
    .map((r) => `${r.filePath}:${r.startLine}-${r.endLine} (score ${r.score.toFixed(3)})\n${r.text}`)
    .join("\n\n---\n\n");
}

/**
 * Runs the search_knowledge_base pseudo-tool and returns a tool-result message body shaped like
 * every other tool result (see orchestrator.ts#resumeTask) - {tool, status, success, exitCode, stdout,
 * parsedOutput} - purely so OrchestratorTaskView's existing generic tool-result rendering handles
 * it with zero frontend changes, even though there's no real exit code/stdout involved.
 */
export async function runKnowledgeBaseSearch(args: string[]): Promise<string> {
  const query = args.join(" ").trim();

  if (getRagStatus().chunkCount === 0) {
    return JSON.stringify({
      tool: SEARCH_KNOWLEDGE_BASE_TOOL,
      status: "failed",
      success: false,
      message: "The knowledge base hasn't been indexed yet - reindex it from the Tools view first.",
    });
  }
  if (!query) {
    return JSON.stringify({
      tool: SEARCH_KNOWLEDGE_BASE_TOOL,
      status: "failed",
      success: false,
      message: "search_knowledge_base requires a non-empty query in arguments.",
    });
  }

  try {
    const results = await searchKnowledgeBase(query);
    return pseudoToolResult(SEARCH_KNOWLEDGE_BASE_TOOL, formatKnowledgeBaseResults(results));
  } catch (err) {
    return JSON.stringify({
      tool: SEARCH_KNOWLEDGE_BASE_TOOL,
      status: "failed",
      success: false,
      message: err instanceof Error ? err.message : "Knowledge base search failed",
    });
  }
}
