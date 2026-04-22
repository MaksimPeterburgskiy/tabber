import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildDiagnosticProfiles } from "../../packages/shared/src/diagnosticProfiles";
import type { TabberDiagnosticsEventFields, TabberDiagnosticsSnapshot } from "@tabber/shared";

interface MockBrowser {
  runtime: {
    sendMessage: ReturnType<typeof vi.fn>;
  };
  storage: {
    local: {
      get: ReturnType<typeof vi.fn>;
      set: ReturnType<typeof vi.fn>;
    };
  };
}

interface MockLockManager {
  request: ReturnType<typeof vi.fn>;
}

function createMockBrowser(): MockBrowser {
  return {
    runtime: {
      sendMessage: vi.fn(async () => {
        throw new Error("No receiving end");
      }),
    },
    storage: {
      local: {
        get: vi.fn(async () => ({})),
        set: vi.fn(async () => {
          throw new Error("Storage write failed");
        }),
      },
    },
  };
}

function createExclusiveLockManager(): MockLockManager {
  let tail = Promise.resolve();

  return {
    request: vi.fn(async (_name: string, callback: () => Promise<unknown> | unknown) => {
      const resultPromise = tail.then(() => callback());
      tail = resultPromise.then(
        () => undefined,
        () => undefined
      );
      return resultPromise;
    }),
  };
}

function createPersistedEvent(
  overrides: Partial<TabberDiagnosticsEventFields> = {}
): TabberDiagnosticsEventFields {
  return {
    runId: "run-1",
    timestamp: 1_000,
    component: "extension",
    operation: "sync.bootstrap",
    status: "success",
    durationMs: 12,
    ...overrides,
  };
}

describe("extension diagnostics", () => {
  let navigatorDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    vi.resetModules();
    vi.stubEnv("VITE_TABBER_ENABLE_TEST_HOOKS", "1");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    const testGlobal = globalThis as typeof globalThis & {
      browser?: MockBrowser;
      window?: object;
      document?: object;
    };
    if (navigatorDescriptor) {
      Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "navigator");
    }
    delete testGlobal.browser;
    delete testGlobal.window;
    delete testGlobal.document;
  });

  it("keeps direct diagnostic recording best-effort when messaging and storage fail", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const testGlobal = globalThis as typeof globalThis & {
      browser: MockBrowser;
      window: object;
      document: object;
    };

    testGlobal.browser = createMockBrowser();
    testGlobal.window = {};
    testGlobal.document = {};

    const { recordExtensionDiagnostic } = await import("../../apps/extension/src/lib/diagnostics");

    await expect(
      recordExtensionDiagnostic({
        operation: "test.record",
        status: "success",
      })
    ).resolves.toBeUndefined();

    expect(testGlobal.browser.runtime.sendMessage).toHaveBeenCalledOnce();
    expect(testGlobal.browser.storage.local.set).toHaveBeenCalledOnce();
    expect(warnSpy).toHaveBeenCalled();
  });

  it("does not try to route diagnostics in builds without test hooks", async () => {
    vi.stubEnv("VITE_TABBER_ENABLE_TEST_HOOKS", "0");
    vi.resetModules();

    const testGlobal = globalThis as typeof globalThis & {
      browser: MockBrowser;
      window: object;
      document: object;
    };

    testGlobal.browser = createMockBrowser();
    testGlobal.window = {};
    testGlobal.document = {};

    const { recordExtensionDiagnostic } = await import("../../apps/extension/src/lib/diagnostics");

    await expect(
      recordExtensionDiagnostic({
        operation: "test.record",
        status: "success",
      })
    ).resolves.toBeUndefined();

    expect(testGlobal.browser.runtime.sendMessage).not.toHaveBeenCalled();
    expect(testGlobal.browser.storage.local.set).not.toHaveBeenCalled();
  });

  it("preserves profile helper behavior when diagnostic writes fail", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const testGlobal = globalThis as typeof globalThis & {
      browser: MockBrowser;
      window: object;
      document: object;
    };

    testGlobal.browser = createMockBrowser();
    testGlobal.window = {};
    testGlobal.document = {};

    const { profileExtensionDiagnosticStep } = await import("../../apps/extension/src/lib/diagnostics");

    await expect(
      profileExtensionDiagnosticStep(
        {
          operation: "test.profile",
        },
        async () => "ok"
      )
    ).resolves.toBe("ok");

    await expect(
      profileExtensionDiagnosticStep(
        {
          operation: "test.profile",
        },
        () => {
          throw new Error("boom");
        }
      )
    ).rejects.toThrow("boom");
  });

  it("rehydrates legacy stored profiles from events instead of trusting stale aggregates", async () => {
    const testGlobal = globalThis as typeof globalThis & {
      browser: MockBrowser;
    };
    const browser = createMockBrowser();
    browser.storage.local.get = vi.fn(async () => ({
      "tabber:diagnostics": {
        enabled: true,
        runId: "run-1",
        updatedAt: 2_000,
        droppedEvents: 0,
        counters: {},
        events: [
          {
            runId: "run-1",
            timestamp: 2_000,
            component: "extension",
            operation: "sync.bootstrap",
            status: "success",
            durationMs: 12,
          },
        ],
        profiles: {
          "sync.bootstrap": {
            profileKey: "sync.bootstrap",
            operation: "sync.bootstrap",
            samples: 44,
            noOpCount: 9,
            lastTimestamp: 1_000,
            statuses: { error: 44 },
          },
          "stale.only": {
            profileKey: "stale.only",
            operation: "stale.only",
            samples: 1,
            noOpCount: 0,
            lastTimestamp: 500,
            statuses: { success: 1 },
          },
        },
      },
    }));
    browser.storage.local.set = vi.fn(async () => undefined);
    testGlobal.browser = browser;

    const { exportExtensionDiagnostics } = await import("../../apps/extension/src/lib/diagnostics");

    const snapshot = await exportExtensionDiagnostics();

    expect(snapshot.profileVersion).toBe(1);
    expect(snapshot.profiles["sync.bootstrap"]?.samples).toBe(1);
    expect(snapshot.profiles["sync.bootstrap"]?.statuses).toEqual({ success: 1 });
    expect(snapshot.profiles["sync.bootstrap"]?.durationMs?.average).toBe(12);
    expect(snapshot.profiles["stale.only"]).toBeUndefined();
  });

  it("preserves cumulative legacy profile history when old events were already dropped", async () => {
    const testGlobal = globalThis as typeof globalThis & {
      browser: MockBrowser;
    };
    const browser = createMockBrowser();
    browser.storage.local.get = vi.fn(async () => ({
      "tabber:diagnostics": {
        enabled: true,
        runId: "run-1",
        updatedAt: 2_000,
        droppedEvents: 5,
        counters: {},
        events: [
          {
            runId: "run-1",
            timestamp: 1_950,
            component: "extension",
            operation: "sync.bootstrap",
            status: "success",
            durationMs: 18,
          },
          {
            runId: "run-1",
            timestamp: 2_000,
            component: "extension",
            operation: "sync.bootstrap",
            status: "success",
            durationMs: 12,
          },
        ],
        profiles: {
          "sync.bootstrap": {
            profileKey: "sync.bootstrap",
            operation: "sync.bootstrap",
            samples: 40,
            noOpCount: 3,
            lastTimestamp: 1_950,
            statuses: { success: 39, error: 1 },
            durationMs: {
              count: 40,
              total: 720,
              min: 10,
              max: 30,
              last: 18,
              average: 18,
            },
          },
        },
      },
    }));
    browser.storage.local.set = vi.fn(async () => undefined);
    testGlobal.browser = browser;

    const { exportExtensionDiagnostics } = await import("../../apps/extension/src/lib/diagnostics");

    const snapshot = await exportExtensionDiagnostics();

    expect(snapshot.profileVersion).toBe(1);
    expect(snapshot.profiles["sync.bootstrap"]).toEqual({
      profileKey: "sync.bootstrap",
      operation: "sync.bootstrap",
      samples: 41,
      noOpCount: 3,
      lastTimestamp: 2_000,
      statuses: { success: 40, error: 1 },
      durationMs: {
        count: 41,
        total: 732,
        min: 10,
        max: 30,
        last: 12,
        average: 732 / 41,
      },
    });
  });

  it("keeps current-version local appends incremental against stored profiles", async () => {
    const testGlobal = globalThis as typeof globalThis & {
      browser: MockBrowser;
    };
    const browser = createMockBrowser();
    browser.storage.local.get = vi.fn(async () => ({
      "tabber:diagnostics": {
        enabled: true,
        runId: "run-1",
        updatedAt: 2_000,
        droppedEvents: 5,
        counters: {},
        events: [
          {
            runId: "run-1",
            timestamp: 2_000,
            component: "extension",
            operation: "sync.bootstrap",
            status: "success",
            durationMs: 18,
          },
        ],
        profileVersion: 1,
        profiles: {
          "sync.bootstrap": {
            profileKey: "sync.bootstrap",
            operation: "sync.bootstrap",
            samples: 40,
            noOpCount: 3,
            lastTimestamp: 2_000,
            statuses: { success: 39, error: 1 },
            durationMs: {
              count: 40,
              total: 720,
              min: 10,
              max: 30,
              last: 18,
              average: 18,
            },
          },
        },
      },
    }));
    let writtenSnapshot: Record<string, unknown> | undefined;
    browser.storage.local.set = vi.fn(async (value) => {
      writtenSnapshot = value;
    });
    testGlobal.browser = browser;

    const { recordExtensionDiagnosticLocally } = await import("../../apps/extension/src/lib/diagnostics");

    await recordExtensionDiagnosticLocally({
      operation: "sync.bootstrap",
      status: "success",
      durationMs: 12,
    });

    expect(browser.storage.local.set).toHaveBeenCalledOnce();
    const snapshot = writtenSnapshot?.["tabber:diagnostics"] as {
      profileVersion: number;
      profiles: Record<string, { samples: number; statuses: Record<string, number>; durationMs?: { count: number } }>;
    };
    expect(snapshot.profileVersion).toBe(1);
    expect(snapshot.profiles["sync.bootstrap"]?.samples).toBe(41);
    expect(snapshot.profiles["sync.bootstrap"]?.statuses).toEqual({ success: 40, error: 1 });
    expect(snapshot.profiles["sync.bootstrap"]?.durationMs?.count).toBe(41);
  });

  it("reuses certified current-version profiles for local appends without replaying the full retained window", async () => {
    const testGlobal = globalThis as typeof globalThis & {
      browser: MockBrowser;
    };
    const browser = createMockBrowser();
    browser.storage.local.get = vi.fn(async () => ({
      "tabber:diagnostics": {
        enabled: true,
        runId: "run-1",
        updatedAt: 2_000,
        droppedEvents: 0,
        counters: {},
        events: [
          {
            runId: "run-1",
            timestamp: 2_000,
            component: "extension",
            operation: "sync.bootstrap",
            status: "success",
            durationMs: 18,
          },
        ],
        profileVersion: 1,
        profileStateVersion: 1,
        profiles: {
          "sync.bootstrap": {
            profileKey: "sync.bootstrap",
            operation: "sync.bootstrap",
            samples: 40,
            noOpCount: 3,
            lastTimestamp: 2_000,
            statuses: { success: 39, error: 1 },
            durationMs: {
              count: 40,
              total: 720,
              min: 10,
              max: 30,
              last: 18,
              average: 18,
            },
          },
        },
      },
    }));
    let writtenSnapshot: Record<string, unknown> | undefined;
    browser.storage.local.set = vi.fn(async (value) => {
      writtenSnapshot = value;
    });
    testGlobal.browser = browser;

    const { recordExtensionDiagnosticLocally } = await import("../../apps/extension/src/lib/diagnostics");

    await recordExtensionDiagnosticLocally({
      operation: "sync.bootstrap",
      status: "success",
      durationMs: 12,
    });

    expect(browser.storage.local.set).toHaveBeenCalledOnce();
    const snapshot = writtenSnapshot?.["tabber:diagnostics"] as {
      profileVersion: number;
      profileStateVersion: number;
      profiles: Record<string, { samples: number; statuses: Record<string, number>; durationMs?: { count: number } }>;
    };
    expect(snapshot.profileVersion).toBe(1);
    expect(snapshot.profileStateVersion).toBe(1);
    expect(snapshot.profiles["sync.bootstrap"]?.samples).toBe(41);
    expect(snapshot.profiles["sync.bootstrap"]?.statuses).toEqual({ success: 40, error: 1 });
    expect(snapshot.profiles["sync.bootstrap"]?.durationMs?.count).toBe(41);
  });

  it("serializes local fallback writes across independent extension contexts", async () => {
    const testGlobal = globalThis as typeof globalThis & {
      browser: MockBrowser;
    };
    const browser = createMockBrowser();
    const sharedStorage: Record<string, unknown> = {};
    const lockManager = createExclusiveLockManager();

    browser.storage.local.get = vi.fn(async () => structuredClone(sharedStorage));
    browser.storage.local.set = vi.fn(async (value) => {
      await Promise.resolve();
      Object.assign(sharedStorage, structuredClone(value));
    });
    testGlobal.browser = browser;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        locks: lockManager,
      },
    });

    const firstContext = await import("../../apps/extension/src/lib/diagnostics");
    vi.resetModules();
    const secondContext = await import("../../apps/extension/src/lib/diagnostics");

    await Promise.all([
      firstContext.recordExtensionDiagnosticLocally({
        operation: "sync.bootstrap",
        status: "success",
        durationMs: 18,
        timestamp: 2_000,
      }),
      secondContext.recordExtensionDiagnosticLocally({
        operation: "sync.bootstrap",
        status: "error",
        durationMs: 12,
        timestamp: 2_100,
      }),
    ]);

    const snapshot = sharedStorage["tabber:diagnostics"] as {
      events: Array<{ status: string; timestamp: number }>;
      profiles: Record<
        string,
        {
          samples: number;
          statuses: Record<string, number>;
          lastTimestamp: number;
        }
      >;
    };
    expect(lockManager.request).toHaveBeenCalledTimes(2);
    expect(snapshot.events).toEqual([
      expect.objectContaining({ status: "success", timestamp: 2_000 }),
      expect.objectContaining({ status: "error", timestamp: 2_100 }),
    ]);
    expect(snapshot.profiles["sync.bootstrap"]).toEqual({
      profileKey: "sync.bootstrap",
      operation: "sync.bootstrap",
      samples: 2,
      noOpCount: 0,
      lastTimestamp: 2_100,
      statuses: { success: 1, error: 1 },
      durationMs: {
        count: 2,
        total: 30,
        min: 12,
        max: 18,
        last: 12,
        average: 15,
      },
    });
  });

  it("rebuilds retained current-version profiles before local appends rewrite storage", async () => {
    const testGlobal = globalThis as typeof globalThis & {
      browser: MockBrowser;
    };
    const browser = createMockBrowser();
    browser.storage.local.get = vi.fn(async () => ({
      "tabber:diagnostics": {
        enabled: true,
        runId: "run-1",
        updatedAt: 2_000,
        droppedEvents: 5,
        counters: {},
        events: [
          {
            runId: "run-1",
            timestamp: 2_000,
            component: "extension",
            operation: "sync.bootstrap",
            status: "success",
            durationMs: 18,
          },
        ],
        profileVersion: 1,
        profiles: {
          "sync.bootstrap": {
            profileKey: "sync.bootstrap",
            operation: "sync.bootstrap",
            samples: 40,
            noOpCount: 3,
            lastTimestamp: 2_000,
            statuses: "broken",
          },
          "persist.flush": {
            profileKey: "persist.flush",
            operation: "persist.flush",
            samples: 3,
            noOpCount: 0,
            lastTimestamp: 1_500,
            statuses: { success: 3 },
          },
        },
      },
    }));
    let writtenSnapshot: Record<string, unknown> | undefined;
    browser.storage.local.set = vi.fn(async (value) => {
      writtenSnapshot = value;
    });
    testGlobal.browser = browser;

    const { recordExtensionDiagnosticLocally } = await import("../../apps/extension/src/lib/diagnostics");

    await recordExtensionDiagnosticLocally({
      operation: "persist.flush",
      status: "success",
      durationMs: 12,
    });

    expect(browser.storage.local.set).toHaveBeenCalledOnce();
    const snapshot = writtenSnapshot?.["tabber:diagnostics"] as {
      profileVersion: number;
      profiles: Record<
        string,
        {
          samples: number;
          statuses: Record<string, number>;
          durationMs?: { count: number; total: number; average: number };
        }
      >;
    };
    expect(snapshot.profileVersion).toBe(1);
    expect(snapshot.profiles["sync.bootstrap"]).toEqual({
      profileKey: "sync.bootstrap",
      operation: "sync.bootstrap",
      samples: 1,
      noOpCount: 0,
      lastTimestamp: 2_000,
      statuses: { success: 1 },
      durationMs: {
        count: 1,
        total: 18,
        min: 18,
        max: 18,
        last: 18,
        average: 18,
      },
    });
    expect(snapshot.profiles["persist.flush"]).toEqual({
      profileKey: "persist.flush",
      operation: "persist.flush",
      samples: 4,
      noOpCount: 0,
      lastTimestamp: expect.any(Number),
      statuses: { success: 4 },
      durationMs: {
        count: 1,
        total: 12,
        min: 12,
        max: 12,
        last: 12,
        average: 12,
      },
    });
  });

  it("drops phantom current-version stored-only profiles when export has the full retained window", async () => {
    const testGlobal = globalThis as typeof globalThis & {
      browser: MockBrowser;
    };
    const browser = createMockBrowser();
    browser.storage.local.get = vi.fn(async () => ({
      "tabber:diagnostics": {
        enabled: true,
        runId: "run-1",
        updatedAt: 2_000,
        droppedEvents: 0,
        counters: {},
        events: [
          {
            runId: "run-1",
            timestamp: 2_000,
            component: "extension",
            operation: "sync.bootstrap",
            status: "success",
            durationMs: 12,
          },
        ],
        profileVersion: 1,
        profiles: {
          "sync.bootstrap": {
            profileKey: "sync.bootstrap",
            operation: "sync.bootstrap",
            samples: 40,
            noOpCount: 3,
            lastTimestamp: 1_950,
            statuses: { success: 39, error: 1 },
          },
          "persist.flush": {
            profileKey: "persist.flush",
            operation: "persist.flush",
            samples: 3,
            noOpCount: 0,
            lastTimestamp: 1_500,
            statuses: { success: 3 },
          },
        },
      },
    }));
    let writtenSnapshot: Record<string, unknown> | undefined;
    browser.storage.local.set = vi.fn(async (value) => {
      writtenSnapshot = value;
    });
    testGlobal.browser = browser;

    const { exportExtensionDiagnostics } = await import("../../apps/extension/src/lib/diagnostics");

    const snapshot = await exportExtensionDiagnostics();
    const repairedSnapshot = writtenSnapshot?.["tabber:diagnostics"] as
      | {
          profiles: Record<string, unknown>;
        }
      | undefined;

    expect(snapshot.profileVersion).toBe(1);
    expect(snapshot.profiles).toEqual({
      "sync.bootstrap": {
        profileKey: "sync.bootstrap",
        operation: "sync.bootstrap",
        samples: 1,
        noOpCount: 0,
        lastTimestamp: 2_000,
        statuses: { success: 1 },
        durationMs: {
          count: 1,
          total: 12,
          min: 12,
          max: 12,
          last: 12,
          average: 12,
        },
      },
    });
    expect(browser.storage.local.set).toHaveBeenCalledOnce();
    expect(repairedSnapshot?.profiles).toEqual(snapshot.profiles);
  });

  it("sanitizes persisted retained events before rebuilding exported profiles", async () => {
    const testGlobal = globalThis as typeof globalThis & {
      browser: MockBrowser;
    };
    const browser = createMockBrowser();
    browser.storage.local.get = vi.fn(async () => ({
      "tabber:diagnostics": {
        enabled: true,
        runId: "run-1",
        updatedAt: 2_000,
        droppedEvents: 0,
        counters: {},
        events: [
          {
            runId: "run-1",
            timestamp: 2_000,
            component: "extension",
            operation: "sync.bootstrap",
            status: "success",
            durationMs: 12,
            counts: { tabsScanned: 3 },
          },
          {
            runId: "run-1",
            timestamp: 2_050,
            component: "extension",
            operation: "sync.bootstrap",
            status: "success",
            durationMs: -10,
            counts: { tabsScanned: -4, tabsOpened: 2 },
            bytes: { payload: Number.POSITIVE_INFINITY },
            noOp: "yes",
          },
          {
            runId: "run-1",
            timestamp: 2_100,
            component: "extension",
            operation: "sync.bootstrap",
            status: "broken",
            durationMs: 30,
          },
        ],
        profileVersion: 1,
        profiles: {
          "sync.bootstrap": {
            profileKey: "sync.bootstrap",
            operation: "sync.bootstrap",
            samples: 99,
            noOpCount: 99,
            lastTimestamp: 2_100,
            statuses: { success: 99 },
          },
        },
      },
    }));
    browser.storage.local.set = vi.fn(async () => undefined);
    testGlobal.browser = browser;

    const { exportExtensionDiagnostics } = await import("../../apps/extension/src/lib/diagnostics");

    const snapshot = await exportExtensionDiagnostics();
    const expectedEvents = [
      {
        runId: "run-1",
        timestamp: 2_000,
        component: "extension",
        operation: "sync.bootstrap",
        status: "success",
        durationMs: 12,
        counts: { tabsScanned: 3 },
      },
      {
        runId: "run-1",
        timestamp: 2_050,
        component: "extension",
        operation: "sync.bootstrap",
        status: "success",
        counts: { tabsOpened: 2 },
      },
    ];

    expect(snapshot.events).toEqual(expectedEvents);
    expect(snapshot.profiles).toEqual(buildDiagnosticProfiles(expectedEvents));
  });

  it("persists same-length export repairs for events, counters, and rebuilt profiles", async () => {
    const testGlobal = globalThis as typeof globalThis & {
      browser: MockBrowser;
    };
    const browser = createMockBrowser();
    browser.storage.local.get = vi.fn(async () => ({
      "tabber:diagnostics": {
        enabled: true,
        runId: "run-1",
        updatedAt: 2_000,
        droppedEvents: 0,
        counters: {
          "sync.bootstrap:success": 2,
          "sync.bootstrap:error": "3",
        },
        events: [
          {
            runId: "run-1",
            timestamp: 2_050,
            component: "extension",
            operation: "sync.bootstrap",
            status: "success",
            durationMs: -10,
            counts: { tabsScanned: -4, tabsOpened: 2 },
            bytes: { payload: Number.POSITIVE_INFINITY },
            noOp: "yes",
          },
        ],
        profileVersion: 1,
        profileStateVersion: 1,
        profiles: {
          "sync.bootstrap": {
            profileKey: "sync.bootstrap",
            operation: "sync.bootstrap",
            samples: 99,
            noOpCount: 99,
            lastTimestamp: 2_050,
            statuses: { success: 99 },
          },
        },
      },
    }));
    let writtenSnapshot: Record<string, unknown> | undefined;
    browser.storage.local.set = vi.fn(async (value) => {
      writtenSnapshot = value;
    });
    testGlobal.browser = browser;

    const { exportExtensionDiagnostics } = await import("../../apps/extension/src/lib/diagnostics");

    const snapshot = await exportExtensionDiagnostics();
    const repairedSnapshot = writtenSnapshot?.["tabber:diagnostics"] as
      | {
          counters: Record<string, number>;
          events: TabberDiagnosticsEventFields[];
          profiles: Record<string, unknown>;
        }
      | undefined;
    const expectedEvents = [
      {
        runId: "run-1",
        timestamp: 2_050,
        component: "extension",
        operation: "sync.bootstrap",
        status: "success",
        counts: { tabsOpened: 2 },
      },
    ] satisfies TabberDiagnosticsEventFields[];

    expect(snapshot.counters).toEqual({
      "sync.bootstrap:success": 2,
    });
    expect(snapshot.events).toEqual(expectedEvents);
    expect(snapshot.profiles).toEqual(buildDiagnosticProfiles(expectedEvents));
    expect(browser.storage.local.set).toHaveBeenCalledOnce();
    expect(repairedSnapshot?.counters).toEqual(snapshot.counters);
    expect(repairedSnapshot?.events).toEqual(expectedEvents);
    expect(repairedSnapshot?.profiles).toEqual(snapshot.profiles);
  });

  it("sanitizes malformed persisted counters before export and local append rewrites", async () => {
    const testGlobal = globalThis as typeof globalThis & {
      browser: MockBrowser;
    };
    const browser = createMockBrowser();
    browser.storage.local.get = vi.fn(async () => ({
      "tabber:diagnostics": {
        enabled: true,
        runId: "run-1",
        updatedAt: 2_000,
        droppedEvents: 0,
        counters: {
          "sync.bootstrap:success": 2,
          "sync.bootstrap:error": "3",
          "sync.bootstrap:no-op": -1,
          "persist.flush:success": Number.NaN,
          "persist.flush:error": 1.5,
        },
        events: [
          {
            runId: "run-1",
            timestamp: 2_000,
            component: "extension",
            operation: "sync.bootstrap",
            status: "success",
            durationMs: 12,
          },
        ],
        profileVersion: 1,
        profileStateVersion: 1,
        profiles: {
          "sync.bootstrap": {
            profileKey: "sync.bootstrap",
            operation: "sync.bootstrap",
            samples: 1,
            noOpCount: 0,
            lastTimestamp: 2_000,
            statuses: { success: 1 },
            durationMs: {
              count: 1,
              total: 12,
              min: 12,
              max: 12,
              last: 12,
              average: 12,
            },
          },
        },
      },
    }));
    let writtenSnapshot: Record<string, unknown> | undefined;
    browser.storage.local.set = vi.fn(async (value) => {
      writtenSnapshot = value;
    });
    testGlobal.browser = browser;

    const { exportExtensionDiagnostics, recordExtensionDiagnosticLocally } = await import(
      "../../apps/extension/src/lib/diagnostics"
    );

    const exportedSnapshot = await exportExtensionDiagnostics();
    expect(exportedSnapshot.counters).toEqual({
      "sync.bootstrap:success": 2,
    });

    await recordExtensionDiagnosticLocally({
      operation: "sync.bootstrap",
      status: "success",
      durationMs: 10,
      noOp: true,
    });

    const snapshot = writtenSnapshot?.["tabber:diagnostics"] as {
      counters: Record<string, number>;
    };
    expect(snapshot.counters).toEqual({
      "sync.bootstrap:success": 3,
      "sync.bootstrap:no-op": 1,
    });
  });

  it("self-heals malformed persisted droppedEvents during export", async () => {
    const testGlobal = globalThis as typeof globalThis & {
      browser: MockBrowser;
    };
    const browser = createMockBrowser();
    browser.storage.local.get = vi.fn(async () => ({
      "tabber:diagnostics": {
        enabled: true,
        runId: "run-1",
        updatedAt: 2_000,
        droppedEvents: Number.NaN,
        counters: {},
        events: [
          createPersistedEvent({
            timestamp: 2_000,
          }),
        ],
        profileVersion: 1,
        profileStateVersion: 1,
        profiles: buildDiagnosticProfiles([
          createPersistedEvent({
            timestamp: 2_000,
          }),
        ]),
      },
    }));
    let writtenSnapshot: Record<string, unknown> | undefined;
    browser.storage.local.set = vi.fn(async (value) => {
      writtenSnapshot = value;
    });
    testGlobal.browser = browser;

    const { exportExtensionDiagnostics } = await import("../../apps/extension/src/lib/diagnostics");

    const snapshot = await exportExtensionDiagnostics();
    const repairedSnapshot = writtenSnapshot?.["tabber:diagnostics"] as
      | {
          droppedEvents: number;
        }
      | undefined;

    expect(snapshot.droppedEvents).toBe(0);
    expect(browser.storage.local.set).toHaveBeenCalledOnce();
    expect(repairedSnapshot).toBeDefined();
    expect(repairedSnapshot?.droppedEvents).toBe(0);
  });

  it("shrinks oversized persisted event windows back to the cap on the next append", async () => {
    const testGlobal = globalThis as typeof globalThis & {
      browser: MockBrowser;
    };
    const browser = createMockBrowser();
    const oversizedEvents = Array.from({ length: 405 }, (_, index) =>
      createPersistedEvent({
        timestamp: 1_000 + index,
        durationMs: index + 1,
      })
    );
    browser.storage.local.get = vi.fn(async () => ({
      "tabber:diagnostics": {
        enabled: true,
        runId: "run-1",
        updatedAt: 2_000,
        droppedEvents: 2,
        counters: {},
        events: oversizedEvents,
        profileVersion: 1,
        profileStateVersion: 1,
        profiles: buildDiagnosticProfiles(oversizedEvents),
      },
    }));
    let writtenSnapshot: Record<string, unknown> | undefined;
    browser.storage.local.set = vi.fn(async (value) => {
      writtenSnapshot = value;
    });
    testGlobal.browser = browser;

    const { recordExtensionDiagnosticLocally } = await import("../../apps/extension/src/lib/diagnostics");

    await recordExtensionDiagnosticLocally(
      createPersistedEvent({
        timestamp: 2_000,
        durationMs: 999,
      })
    );

    const snapshot = writtenSnapshot?.["tabber:diagnostics"] as {
      droppedEvents: number;
      events: TabberDiagnosticsEventFields[];
    };
    expect(snapshot.droppedEvents).toBe(8);
    expect(snapshot.events).toHaveLength(400);
    expect(snapshot.events[0]?.timestamp).toBe(1_006);
    expect(snapshot.events.at(-1)?.timestamp).toBe(2_000);
  });

  it("counts malformed persisted events as dropped history during export repair", async () => {
    const testGlobal = globalThis as typeof globalThis & {
      browser: MockBrowser;
    };
    const browser = createMockBrowser();
    browser.storage.local.get = vi.fn(async () => ({
      "tabber:diagnostics": {
        enabled: true,
        runId: "run-1",
        updatedAt: 2_000,
        droppedEvents: 0,
        counters: {},
        events: [
          {
            broken: true,
          },
          createPersistedEvent({
            timestamp: 2_000,
            durationMs: 12,
          }),
        ],
        profileVersion: 1,
        profileStateVersion: 1,
        profiles: {
          "sync.bootstrap": {
            profileKey: "sync.bootstrap",
            operation: "sync.bootstrap",
            samples: 40,
            noOpCount: 3,
            lastTimestamp: 2_000,
            statuses: { success: 40 },
            durationMs: {
              count: 40,
              total: 480,
              min: 12,
              max: 12,
              last: 12,
              average: 12,
            },
          },
        },
      },
    }));
    let writtenSnapshot: Record<string, unknown> | undefined;
    browser.storage.local.set = vi.fn(async (value) => {
      writtenSnapshot = value;
    });
    testGlobal.browser = browser;

    const { exportExtensionDiagnostics } = await import("../../apps/extension/src/lib/diagnostics");

    const snapshot = await exportExtensionDiagnostics();
    const repairedSnapshot = writtenSnapshot?.["tabber:diagnostics"] as
      | {
          droppedEvents: number;
          profiles: Record<string, unknown>;
        }
      | undefined;

    expect(snapshot.droppedEvents).toBe(1);
    expect(snapshot.profiles["sync.bootstrap"]).toEqual({
      profileKey: "sync.bootstrap",
      operation: "sync.bootstrap",
      samples: 40,
      noOpCount: 3,
      lastTimestamp: 2_000,
      statuses: { success: 40 },
      durationMs: {
        count: 40,
        total: 480,
        min: 12,
        max: 12,
        last: 12,
        average: 12,
      },
    });
    expect(repairedSnapshot?.droppedEvents).toBe(1);
    expect(repairedSnapshot?.profiles).toEqual(snapshot.profiles);
  });

  it("repairs corrupted non-object snapshots during export", async () => {
    const fixedNow = 4_242;
    vi.spyOn(Date, "now").mockReturnValue(fixedNow);

    const testGlobal = globalThis as typeof globalThis & {
      browser: MockBrowser;
    };
    const browser = createMockBrowser();
    browser.storage.local.get = vi.fn(async () => ({
      "tabber:diagnostics": "corrupted",
    }));
    let writtenSnapshot: Record<string, unknown> | undefined;
    browser.storage.local.set = vi.fn(async (value) => {
      writtenSnapshot = value;
    });
    testGlobal.browser = browser;

    const { exportExtensionDiagnostics } = await import("../../apps/extension/src/lib/diagnostics");

    const snapshot = await exportExtensionDiagnostics();
    const repairedSnapshot = writtenSnapshot?.["tabber:diagnostics"] as TabberDiagnosticsSnapshot | undefined;

    expect(snapshot).toEqual({
      enabled: true,
      runId: null,
      updatedAt: fixedNow,
      droppedEvents: 0,
      counters: {},
      events: [],
      profileVersion: 1,
      profileStateVersion: 1,
      profiles: {},
    });
    expect(browser.storage.local.set).toHaveBeenCalledOnce();
    expect(repairedSnapshot).toEqual(snapshot);
  });

  it("repairs non-finite updatedAt values during export", async () => {
    const fixedNow = 5_151;
    vi.spyOn(Date, "now").mockReturnValue(fixedNow);

    const testGlobal = globalThis as typeof globalThis & {
      browser: MockBrowser;
    };
    const browser = createMockBrowser();
    browser.storage.local.get = vi.fn(async () => ({
      "tabber:diagnostics": {
        enabled: true,
        runId: "run-1",
        updatedAt: Number.POSITIVE_INFINITY,
        droppedEvents: 0,
        counters: {},
        events: [
          createPersistedEvent({
            timestamp: 2_000,
          }),
        ],
        profileVersion: 1,
        profileStateVersion: 1,
        profiles: buildDiagnosticProfiles([
          createPersistedEvent({
            timestamp: 2_000,
          }),
        ]),
      },
    }));
    let writtenSnapshot: Record<string, unknown> | undefined;
    browser.storage.local.set = vi.fn(async (value) => {
      writtenSnapshot = value;
    });
    testGlobal.browser = browser;

    const { exportExtensionDiagnostics } = await import("../../apps/extension/src/lib/diagnostics");

    const snapshot = await exportExtensionDiagnostics();
    const repairedSnapshot = writtenSnapshot?.["tabber:diagnostics"] as
      | {
          updatedAt: number;
        }
      | undefined;

    expect(snapshot.updatedAt).toBe(fixedNow);
    expect(browser.storage.local.set).toHaveBeenCalledOnce();
    expect(repairedSnapshot?.updatedAt).toBe(fixedNow);
  });
});
