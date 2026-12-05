import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { deleteScanProfile } from "../services/scannersApi";
import { ScannerPanel } from "./ScannerPanel";
import { useScans } from "../hooks/useScans";

vi.mock("../hooks/useScans", () => ({ useScans: vi.fn() }));
vi.mock("../services/scannersApi", () => ({ deleteScanProfile: vi.fn(), fetchComposableTools: vi.fn(async () => []) }));

const mockUseScans = vi.mocked(useScans);

const builtin = { id: "quick-recon", name: "Quick Recon", description: "", icon: "x", steps: [], builtin: true };
const custom = { id: "custom-1", name: "Box recon", description: "", icon: "🧩", steps: [], builtin: false };

function setup(refresh = vi.fn()) {
  const reset = vi.fn();
  mockUseScans.mockReturnValue({
    profiles: [builtin, custom],
    scans: [],
    run: null,
    liveOutput: [],
    preview: null,
    loading: false,
    previewing: false,
    running: false,
    error: null,
    refresh,
    runPreview: vi.fn(),
    clearPreview: vi.fn(),
    runScan: vi.fn().mockResolvedValue(undefined),
    cancel: vi.fn(),
    reset,
  } as unknown as ReturnType<typeof useScans>);
  return reset;
}

describe("ScannerPanel", () => {
  it("clears any in-flight run/preview when the selected mission changes", () => {
    const reset = setup();
    const { rerender } = render(<ScannerPanel missionId="m1" />);
    expect(reset).toHaveBeenCalledTimes(1);

    rerender(<ScannerPanel missionId="m2" />);
    expect(reset).toHaveBeenCalledTimes(2);
  });

  it("does not stream output while no mission is selected", () => {
    setup();
    render(<ScannerPanel missionId={null} />);
    expect(mockUseScans).toHaveBeenCalledWith(null);
  });

  it("opens the composer for a new profile", async () => {
    setup();
    render(<ScannerPanel missionId="m1" />);
    await userEvent.setup().click(screen.getByRole("button", { name: "New profile" }));
    expect(screen.getByText("New scan profile")).toBeInTheDocument();
  });

  it("offers edit and delete only for a custom profile, and deletes after a confirm", async () => {
    const refresh = vi.fn();
    setup(refresh);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    vi.mocked(deleteScanProfile).mockResolvedValue(undefined);
    render(<ScannerPanel missionId="m1" />);
    const user = userEvent.setup();

    await user.selectOptions(screen.getByRole("combobox"), "quick-recon");
    expect(screen.queryByRole("button", { name: "Delete profile" })).toBeNull();

    await user.selectOptions(screen.getByRole("combobox"), "custom-1");
    await user.click(screen.getByRole("button", { name: "Delete profile" }));

    expect(window.confirm).toHaveBeenCalled();
    expect(deleteScanProfile).toHaveBeenCalledWith("custom-1");
    expect(refresh).toHaveBeenCalled();
  });
});
