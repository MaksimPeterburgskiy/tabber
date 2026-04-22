import { describe, expect, it, vi } from "vitest";
import { handleTabReplaced } from "../../apps/extension/src/lib/tabReplacementHandler";

describe("handleTabReplaced", () => {
  it("schedules reconcile even when replacement persistence fails", async () => {
    const scheduleReconcile = vi.fn();
    const warn = vi.fn();

    await handleTabReplaced(55, 44, {
      scheduleReconcile,
      recordReplacement: vi.fn(async () => {
        throw new Error("storage write failed");
      }),
      getTab: vi.fn(async () => ({
        windowId: 9,
      })),
      warn,
    });

    expect(scheduleReconcile).toHaveBeenCalledWith(9, "tab-replaced");
    expect(warn).toHaveBeenCalledWith(
      "[Tabber] Failed to persist recent tab replacement:",
      expect.any(Error),
    );
  });

  it("does not schedule reconcile when the replacement tab lookup has no window id", async () => {
    const scheduleReconcile = vi.fn();
    const warn = vi.fn();

    await handleTabReplaced(55, 44, {
      scheduleReconcile,
      recordReplacement: vi.fn(async () => undefined),
      getTab: vi.fn(async () => ({})),
      warn,
    });

    expect(scheduleReconcile).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});
