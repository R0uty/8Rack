import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startTestServer, type TestServer } from "../test-utils/httpHarness.js";
import { createCustomProfile, deleteCustomProfile, updateCustomProfile } from "../services/scanProfileStore.js";
import { InvalidScanProfileError } from "../services/errors.js";

vi.mock("../services/scanProfileStore.js", () => ({
  COMPOSABLE_SCAN_TOOLS: ["http_request", "nmap"],
  createCustomProfile: vi.fn(),
  updateCustomProfile: vi.fn(),
  deleteCustomProfile: vi.fn(),
}));

const profile = { id: "custom-1", name: "Box", description: "", icon: "🧩", steps: [{ toolId: "nmap", arguments: ["{target}"] }], builtin: false };

let server: TestServer;
beforeAll(async () => (server = await startTestServer()));
afterAll(() => server.close());
beforeEach(() => vi.clearAllMocks());

describe("/api/scanners", () => {
  it("lists the profiles and the tools a profile can use", async () => {
    const res = await server.request("GET", "/api/scanners");
    expect(res.status).toBe(200);
    expect(res.body.tools).toEqual(["http_request", "nmap"]);
    expect(Array.isArray(res.body.profiles)).toBe(true);
  });

  it("creates, updates and deletes a custom profile", async () => {
    vi.mocked(createCustomProfile).mockResolvedValue(profile);
    vi.mocked(updateCustomProfile).mockResolvedValue({ ...profile, name: "Renamed" });
    vi.mocked(deleteCustomProfile).mockResolvedValue(undefined);
    const body = { name: "Box", steps: profile.steps };

    const created = await server.request("POST", "/api/scanners", body);
    expect(created.status).toBe(201);
    expect(created.body.profile).toEqual(profile);
    expect(createCustomProfile).toHaveBeenCalledWith(body);

    const updated = await server.request("PUT", "/api/scanners/custom-1", { ...body, name: "Renamed" });
    expect(updated.body.profile.name).toBe("Renamed");
    expect(updateCustomProfile).toHaveBeenCalledWith("custom-1", { ...body, name: "Renamed" });

    expect((await server.request("DELETE", "/api/scanners/custom-1")).status).toBe(204);
  });

  it("answers 400 with the reason for a profile that doesn't hold up", async () => {
    vi.mocked(createCustomProfile).mockRejectedValue(new InvalidScanProfileError("Step 1: name the target with {target}"));
    const res = await server.request("POST", "/api/scanners", { name: "x", steps: [] });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Step 1: name the target with {target}", code: "INVALID_SCAN_PROFILE" });
  });
});
