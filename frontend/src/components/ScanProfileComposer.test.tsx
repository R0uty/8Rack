import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ScanProfileComposer } from "./ScanProfileComposer";
import { createScanProfile, fetchComposableTools, updateScanProfile } from "../services/scannersApi";
import type { ScanProfile } from "../types/scanner";

vi.mock("../services/scannersApi", () => ({
  fetchComposableTools: vi.fn(),
  createScanProfile: vi.fn(),
  updateScanProfile: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(fetchComposableTools).mockResolvedValue(["http_request", "nmap"]);
});

describe("ScanProfileComposer", () => {
  it("saves a new profile from its name and steps, splitting each step's arguments like a shell", async () => {
    const saved = { id: "custom-1", name: "Box recon", description: "", icon: "🧩", steps: [], builtin: false };
    vi.mocked(createScanProfile).mockResolvedValue(saved);
    const onSaved = vi.fn();
    render(<ScanProfileComposer onSaved={onSaved} onCancel={vi.fn()} />);
    const user = userEvent.setup();

    await user.type(screen.getByLabelText("Profile name"), "Box recon");
    await user.selectOptions(await screen.findByLabelText("Step 1 tool"), "nmap");
    await user.type(screen.getByLabelText("Step 1 arguments"), `-sV -p 80 -oN "out file" {{target}`);
    await user.click(screen.getByRole("button", { name: "Add step" }));
    await user.selectOptions(screen.getByLabelText("Step 2 tool"), "http_request");
    await user.type(screen.getByLabelText("Step 2 arguments"), "http://{{target}/");
    await user.click(screen.getByRole("button", { name: "Save profile" }));

    expect(createScanProfile).toHaveBeenCalledWith({
      name: "Box recon",
      description: "",
      steps: [
        { toolId: "nmap", arguments: ["-sV", "-p", "80", "-oN", "out file", "{target}"] },
        { toolId: "http_request", arguments: ["http://{target}/"] },
      ],
    });
    expect(onSaved).toHaveBeenCalledWith(saved);
  });

  it("edits an existing custom profile in place", async () => {
    const profile: ScanProfile = {
      id: "custom-1",
      name: "Box",
      description: "d",
      icon: "🧩",
      steps: [{ toolId: "nmap", arguments: ["-H", "Host: a", "{target}"] }],
      builtin: false,
    };
    vi.mocked(updateScanProfile).mockResolvedValue(profile);
    render(<ScanProfileComposer profile={profile} onSaved={vi.fn()} onCancel={vi.fn()} />);

    expect(screen.getByLabelText("Step 1 arguments")).toHaveValue("-H 'Host: a' {target}");
    await userEvent.setup().click(screen.getByRole("button", { name: "Save profile" }));

    expect(updateScanProfile).toHaveBeenCalledWith("custom-1", {
      name: "Box",
      description: "d",
      steps: [{ toolId: "nmap", arguments: ["-H", "Host: a", "{target}"] }],
    });
  });

  it("shows the server's reason when a profile is refused", async () => {
    vi.mocked(createScanProfile).mockRejectedValue(new Error("Step 1: name the target with {target}"));
    render(<ScanProfileComposer onSaved={vi.fn()} onCancel={vi.fn()} />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Profile name"), "x");
    await user.selectOptions(await screen.findByLabelText("Step 1 tool"), "nmap");
    await user.type(screen.getByLabelText("Step 1 arguments"), "-sV");
    await user.click(screen.getByRole("button", { name: "Save profile" }));

    expect(await screen.findByText("Step 1: name the target with {target}")).toBeInTheDocument();
  });
});
