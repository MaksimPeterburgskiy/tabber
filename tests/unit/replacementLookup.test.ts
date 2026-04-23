import { afterEach, describe, expect, it, vi } from "vitest";

describe("getReplacementBrowserTabIdsByOriginalIdBestEffort", () => {
  afterEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("returns the stored replacement mapping when lookup succeeds", async () => {
    vi.doMock("../../apps/extension/src/lib/tabReplacements", () => ({
      getReplacementBrowserTabIdsByOriginalId: vi.fn(async () => new Map([[44, 55]])),
    }));

    const { getReplacementBrowserTabIdsByOriginalIdBestEffort } = await import(
      "../../apps/extension/src/lib/replacementLookup"
    );

    await expect(getReplacementBrowserTabIdsByOriginalIdBestEffort([44])).resolves.toEqual(new Map([[44, 55]]));
  });

  it("falls back to an empty map when replacement lookup storage fails", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const storageError = new Error("storage unavailable");

    vi.doMock("../../apps/extension/src/lib/tabReplacements", () => ({
      getReplacementBrowserTabIdsByOriginalId: vi.fn(async () => {
        throw storageError;
      }),
    }));

    const { getReplacementBrowserTabIdsByOriginalIdBestEffort } = await import(
      "../../apps/extension/src/lib/replacementLookup"
    );

    await expect(getReplacementBrowserTabIdsByOriginalIdBestEffort([44])).resolves.toEqual(new Map());
    expect(warnSpy).toHaveBeenCalledWith("[Tabber] Failed to load recent tab replacements:", storageError);
  });
});
