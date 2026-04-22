import { describe, expect, it, vi } from "vitest";
import { registerTabReplacementListener } from "../../apps/extension/src/lib/tabReplacementListener";

describe("registerTabReplacementListener", () => {
  it("skips registration when tabs.onReplaced is unavailable", () => {
    const scheduleReconcile = vi.fn();

    expect(
      registerTabReplacementListener({
        onReplaced: undefined,
        scheduleReconcile,
      })
    ).toBe(false);
  });

  it("registers a listener that forwards replacement events to the handler", async () => {
    const scheduleReconcile = vi.fn();
    const handleReplacement = vi.fn(async () => undefined);
    let listener: ((addedTabId: number, removedTabId: number) => void) | undefined;

    expect(
      registerTabReplacementListener({
        onReplaced: {
          addListener(callback) {
            listener = callback;
          },
        },
        scheduleReconcile,
        handleReplacement,
      })
    ).toBe(true);

    expect(listener).toBeTypeOf("function");
    listener?.(55, 44);
    await Promise.resolve();

    expect(handleReplacement).toHaveBeenCalledWith(55, 44, {
      scheduleReconcile,
    });
  });
});
