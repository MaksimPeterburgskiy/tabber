import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("elapsedHighResMs", () => {
  const originalPerformance = globalThis.performance;

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(globalThis, "performance", {
      configurable: true,
      value: originalPerformance,
    });
  });

  it("uses the high-resolution clock for elapsed durations instead of wall-clock time", async () => {
    Object.defineProperty(globalThis, "performance", {
      configurable: true,
      value: {
        now: vi.fn(() => 125),
      },
    });
    vi.spyOn(Date, "now")
      .mockReturnValueOnce(2_000)
      .mockReturnValueOnce(1_000);

    const { elapsedHighResMs } = await import("../../packages/shared/src/utils");

    expect(elapsedHighResMs(100)).toBe(25);
    expect(Date.now()).toBe(2_000);
    expect(Date.now()).toBe(1_000);
  });

  it("clamps negative elapsed values to zero for queue-time style diagnostics", async () => {
    const { elapsedHighResMs } = await import("../../packages/shared/src/utils");

    expect(elapsedHighResMs(50, 40)).toBe(0);
  });
});
