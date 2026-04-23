import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const STORAGE_KEY = "tabber:recent-tab-replacements";

type StorageState = Record<string, unknown>;

function createStorageArea(state: StorageState) {
  return {
    get: vi.fn(async (key?: string | string[] | Record<string, unknown> | null) => {
      if (typeof key === "string") {
        return key in state ? { [key]: structuredClone(state[key]) } : {};
      }

      if (Array.isArray(key)) {
        return Object.fromEntries(
          key
            .filter((entryKey) => entryKey in state)
            .map((entryKey) => [entryKey, structuredClone(state[entryKey])])
        );
      }

      if (!key || typeof key !== "object") {
        return structuredClone(state);
      }

      return Object.fromEntries(
        Object.entries(key).map(([entryKey, fallback]) => [
          entryKey,
          entryKey in state ? structuredClone(state[entryKey]) : fallback,
        ])
      );
    }),
    set: vi.fn(async (value: Record<string, unknown>) => {
      for (const [key, entry] of Object.entries(value)) {
        state[key] = structuredClone(entry);
      }
    }),
    remove: vi.fn(async (key: string | string[]) => {
      const keys = Array.isArray(key) ? key : [key];
      for (const entryKey of keys) {
        delete state[entryKey];
      }
    }),
  };
}

async function importTabReplacementsModule() {
  return import("../../apps/extension/src/lib/tabReplacements");
}

describe("tab replacement persistence", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    delete (globalThis as typeof globalThis & { browser?: unknown }).browser;
  });

  it("restores replacement chains from storage across module reloads", async () => {
    const sessionState: StorageState = {};
    const sessionArea = createStorageArea(sessionState);
    const localArea = createStorageArea({});
    (globalThis as typeof globalThis & { browser: Browser }).browser = {
      storage: {
        session: sessionArea,
        local: localArea,
      },
    } as Browser;

    const firstLoad = await importTabReplacementsModule();
    await firstLoad.resetRecentTabReplacementStateForTests();
    await firstLoad.recordRecentTabReplacement(55, 44);
    await firstLoad.recordRecentTabReplacement(66, 55);

    vi.resetModules();
    (globalThis as typeof globalThis & { browser: Browser }).browser = {
      storage: {
        session: sessionArea,
        local: localArea,
      },
    } as Browser;

    const secondLoad = await importTabReplacementsModule();
    const replacements = await secondLoad.getReplacementBrowserTabIdsByOriginalId([44, 55, 999]);

    expect(Array.from(replacements.entries())).toEqual([
      [44, 66],
      [55, 66],
    ]);
  });

  it("prunes expired persisted replacements when loading restored state", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-22T12:00:00.000Z"));

    const now = Date.now();
    const sessionState: StorageState = {
      [STORAGE_KEY]: [
        [44, { addedTabId: 55, recordedAt: now - 60_001 }],
        [77, { addedTabId: 88, recordedAt: now }],
      ],
    };
    const sessionArea = createStorageArea(sessionState);
    const localArea = createStorageArea({});
    (globalThis as typeof globalThis & { browser: Browser }).browser = {
      storage: {
        session: sessionArea,
        local: localArea,
      },
    } as Browser;

    const tabReplacements = await importTabReplacementsModule();
    const replacements = await tabReplacements.getReplacementBrowserTabIdsByOriginalId([44, 77]);

    expect(Array.from(replacements.entries())).toEqual([[77, 88]]);
    expect(sessionArea.set).toHaveBeenCalledWith({
      [STORAGE_KEY]: [[77, { addedTabId: 88, recordedAt: now }]],
    });
  });
});
