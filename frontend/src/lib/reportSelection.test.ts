import { describe, expect, it } from "vitest";
import { selectForReport } from "./reportSelection";
import type { Finding } from "../types/finding";

function finding(id: string, overrides: Partial<Finding> = {}): Finding {
  return { id, status: "confirmed", severity: "medium", createdAt: 0, backedByRun: true, sameLocationAs: [], ...overrides } as Finding;
}

describe("selectForReport", () => {
  it("takes backed confirmed findings, oldest first, and leaves out the rest", () => {
    const result = selectForReport([
      finding("later", { createdAt: 2 }),
      finding("earlier", { createdAt: 1 }),
      finding("claimed", { backedByRun: false }),
      finding("open", { status: "potential" }),
    ]);
    expect(result).toEqual({ ids: ["earlier", "later"], unbacked: 1, repeats: 0 });
  });

  it("leaves out a later finding at the same place with the same rating, as a likely repeat", () => {
    const ffuf = finding("ffuf", { createdAt: 1, sameLocationAs: ["agent"] });
    const agent = finding("agent", { createdAt: 2, sameLocationAs: ["ffuf"] });
    expect(selectForReport([agent, ffuf])).toEqual({ ids: ["ffuf"], unbacked: 0, repeats: 1 });
  });

  it("keeps a differently rated finding at the same place: likely a different issue", () => {
    const listing = finding("listing", { severity: "info", createdAt: 1, sameLocationAs: ["xss"] });
    const xss = finding("xss", { severity: "high", createdAt: 2, sameLocationAs: ["listing"] });
    expect(selectForReport([listing, xss]).ids).toEqual(["listing", "xss"]);
  });

  it("doesn't count a same-place finding that was left out itself", () => {
    const claimed = finding("claimed", { createdAt: 1, backedByRun: false, sameLocationAs: ["scanned"] });
    const scanned = finding("scanned", { createdAt: 2, sameLocationAs: ["claimed"] });
    expect(selectForReport([claimed, scanned])).toEqual({ ids: ["scanned"], unbacked: 1, repeats: 0 });
  });
});
