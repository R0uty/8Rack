import { parseArchivedUrls } from "./archivedUrls.js";
import type { ParsedFinding } from "../types/finding.js";

/** waybackurls: known URLs from the Wayback Machine - see archivedUrls.ts. */
export function parse(stdout: string, target: string): ParsedFinding[] {
  return parseArchivedUrls(stdout, "waybackurls", target);
}
