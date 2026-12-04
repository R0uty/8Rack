import { parseArchivedUrls } from "./archivedUrls.js";
import type { ParsedFinding } from "../types/finding.js";

/** gau: known URLs from web archives and crawl indexes - see archivedUrls.ts. */
export function parse(stdout: string, target: string): ParsedFinding[] {
  return parseArchivedUrls(stdout, "gau", target);
}
