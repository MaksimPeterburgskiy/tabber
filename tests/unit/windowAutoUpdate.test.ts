import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("windowAutoUpdate diagnostics", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    const testGlobal = globalThis as typeof globalThis & {
      browser?: {
        runtime: {
          getURL: ReturnType<typeof vi.fn>;
        };
        tabs: {
          create: ReturnType<typeof vi.fn>;
          move: ReturnType<typeof vi.fn>;
          query: ReturnType<typeof vi.fn>;
          remove: ReturnType<typeof vi.fn>;
          update: ReturnType<typeof vi.fn>;
        };
      };
    };
    delete testGlobal.browser;
  });

  it("records factual apply-window counts for best-effort tab mutations", async () => {
    const profileEvents: Array<Record<string, unknown>> = [];
    const recordedEvents: Array<Record<string, unknown>> = [];

    const desiredEntries = [
      {
        id: "entry-1",
        url: "https://one-updated.test",
        pinned: false,
      },
      {
        id: "entry-2",
        url: "https://two.test",
        pinned: true,
      },
    ];
    const existingMappings = [
      {
        tabEntryId: "entry-1",
        browserTabId: 101,
        groupId: "group-1",
      },
      {
        tabEntryId: "old-entry",
        browserTabId: 102,
        groupId: "group-1",
      },
    ];

    const db = {
      tabMappings: {
        where: vi.fn(() => ({
          equals: vi.fn(() => ({
            toArray: vi.fn(async () => existingMappings),
          })),
        })),
        bulkPut: vi.fn(async () => undefined),
        bulkDelete: vi.fn(async () => undefined),
      },
      transaction: vi.fn(async (_mode: string, _table: unknown, run: () => Promise<void>) => run()),
    };

    vi.doMock("../../apps/extension/src/lib/browserTabs", () => ({
      getTabNavigationUrl: (tab: { url?: string; pendingUrl?: string }) => tab.url ?? tab.pendingUrl,
    }));
    vi.doMock("../../apps/extension/src/lib/db", () => ({
      db,
      getTabEntriesForGroup: vi.fn(async () => desiredEntries),
      getTabGroup: vi.fn(async () => ({
        id: "group-1",
        workspaceId: "workspace-1",
      })),
    }));
    vi.doMock("../../apps/extension/src/lib/diagnostics", () => ({
      profileExtensionDiagnosticStep: async (
        event: {
          onError?: (error: unknown) => Record<string, unknown>;
          onSuccess?: (result: unknown) => Record<string, unknown>;
        } & Record<string, unknown>,
        run: () => Promise<unknown>
      ) => {
        try {
          const result = await run();
          const successFields = event.onSuccess?.(result) ?? {};
          profileEvents.push({
            ...event,
            ...successFields,
            counts: {
              ...(event.counts as Record<string, number> | undefined),
              ...((successFields.counts as Record<string, number> | undefined) ?? {}),
            },
            status: "success",
          });
          return result;
        } catch (error) {
          const errorFields = event.onError?.(error) ?? {};
          profileEvents.push({
            ...event,
            ...errorFields,
            counts: {
              ...(event.counts as Record<string, number> | undefined),
              ...((errorFields.counts as Record<string, number> | undefined) ?? {}),
            },
            status: "error",
          });
          throw error;
        }
      },
      recordExtensionDiagnostic: vi.fn(async (event: Record<string, unknown>) => {
        recordedEvents.push(event);
      }),
    }));

    const testGlobal = globalThis as typeof globalThis & {
      browser: {
        runtime: {
          getURL: ReturnType<typeof vi.fn>;
        };
        tabs: {
          create: ReturnType<typeof vi.fn>;
          move: ReturnType<typeof vi.fn>;
          query: ReturnType<typeof vi.fn>;
          remove: ReturnType<typeof vi.fn>;
          update: ReturnType<typeof vi.fn>;
        };
      };
    };

    testGlobal.browser = {
      runtime: {
        getURL: vi.fn((path = "") => `chrome-extension://tabber/${path}`),
      },
      tabs: {
        create: vi.fn(async () => ({
          id: 201,
        })),
        move: vi.fn(async (tabIds: number[] | number) => {
          if (Array.isArray(tabIds)) {
            throw new Error("Batch move failed");
          }
          if (tabIds === 101) {
            throw new Error("Move blocked");
          }
          return {
            id: tabIds,
          };
        }),
        query: vi
          .fn()
          .mockResolvedValueOnce([
            {
              id: 101,
              index: 0,
              url: "https://one.test",
              pinned: false,
            },
            {
              id: 102,
              index: 1,
              url: "https://remove-a.test",
              pinned: false,
            },
            {
              id: 103,
              index: 2,
              url: "https://remove-b.test",
              pinned: false,
            },
          ])
          .mockResolvedValueOnce([
            {
              id: 101,
              index: 0,
              url: "https://one.test",
              pinned: false,
            },
            {
              id: 103,
              index: 1,
              url: "https://remove-b.test",
              pinned: false,
            },
            {
              id: 201,
              index: 2,
              url: "https://two.test",
              pinned: false,
            },
          ])
          .mockResolvedValueOnce([
            {
              id: 101,
              index: 0,
              url: "https://one.test",
              pinned: false,
            },
            {
              id: 103,
              index: 1,
              url: "https://remove-b.test",
              pinned: false,
            },
            {
              id: 201,
              index: 2,
              url: "https://two.test",
              pinned: true,
            },
          ]),
        remove: vi.fn(async (tabIds: number[] | number) => {
          if (Array.isArray(tabIds)) {
            throw new Error("Batch remove failed");
          }
          if (tabIds === 103) {
            throw new Error("Tab refused to close");
          }
        }),
        update: vi.fn(async (tabId: number, update: { url?: string; pinned?: boolean }) => {
          if (tabId === 101 && update.url !== undefined) {
            throw new Error("Navigation blocked");
          }
          return {
            id: tabId,
          };
        }),
      },
    };

    const { syncWindowFromTabGroup } = await import("../../apps/extension/src/lib/windowAutoUpdate");

    await syncWindowFromTabGroup(10, "group-1");

    const createEvent = profileEvents.find((event) => event.profileKey === "browser.tabs.create.apply-window");
    expect(createEvent?.counts).toEqual({
      requestedCreates: 1,
      createChunkSize: 20,
      createdTabs: 1,
      missingIds: 0,
      createChunks: 1,
      yieldedCreateChunks: 0,
    });

    const removeEvent = profileEvents.find((event) => event.profileKey === "browser.tabs.remove.apply-window");
    expect(removeEvent?.counts).toEqual({
      requestedRemovals: 2,
      removedTabs: 1,
      failedTabs: 1,
      fallbackRuns: 1,
    });

    const updateEvent = profileEvents.find((event) => event.profileKey === "browser.tabs.update.apply-window");
    expect(updateEvent?.counts).toEqual({
      requestedTabs: 2,
      requestedChanges: 2,
      updatedTabs: 1,
      partialTabs: 0,
      failedTabs: 1,
      appliedChanges: 1,
      failedChanges: 1,
    });

    const moveEvent = profileEvents.find((event) => event.profileKey === "browser.tabs.move.apply-window");
    expect(moveEvent?.counts).toEqual({
      requestedMoveBatches: 2,
      targetPinnedTabs: 1,
      targetUnpinnedTabs: 1,
      movedTabs: 1,
      failedTabs: 1,
      fallbackRuns: 2,
    });

    expect(recordedEvents).toContainEqual(
      expect.objectContaining({
        operation: "apply.sync-window",
        status: "success",
      })
    );
    expect(testGlobal.browser.tabs.query).toHaveBeenCalledTimes(1);
  });

  it("rejects an unsafe desired URL before mutating the browser window", async () => {
    const db = {
      tabMappings: {
        where: vi.fn(() => ({
          equals: vi.fn(() => ({
            toArray: vi.fn(async () => []),
          })),
        })),
      },
    };

    vi.doMock("../../apps/extension/src/lib/browserTabs", () => ({
      getTabNavigationUrl: (tab: { url?: string; pendingUrl?: string }) => tab.pendingUrl ?? tab.url,
    }));
    vi.doMock("../../apps/extension/src/lib/db", () => ({
      db,
      getTabEntriesForGroup: vi.fn(async () => [
        {
          id: "entry-unsafe",
          url: "data:text/html,<script>alert(1)</script>",
          pinned: false,
        },
      ]),
      getTabGroup: vi.fn(async () => ({
        id: "group-1",
        workspaceId: "workspace-1",
      })),
    }));
    vi.doMock("../../apps/extension/src/lib/diagnostics", () => ({
      profileExtensionDiagnosticStep: async (_event: Record<string, unknown>, run: () => Promise<unknown>) => run(),
      recordExtensionDiagnostic: vi.fn(async () => undefined),
    }));

    const testGlobal = globalThis as typeof globalThis & {
      browser: {
        runtime: {
          getURL: ReturnType<typeof vi.fn>;
        };
        tabs: {
          create: ReturnType<typeof vi.fn>;
          move: ReturnType<typeof vi.fn>;
          query: ReturnType<typeof vi.fn>;
          remove: ReturnType<typeof vi.fn>;
          update: ReturnType<typeof vi.fn>;
        };
      };
    };

    testGlobal.browser = {
      runtime: {
        getURL: vi.fn((path = "") => `chrome-extension://tabber/${path}`),
      },
      tabs: {
        create: vi.fn(async () => ({ id: 201 })),
        move: vi.fn(async () => undefined),
        query: vi.fn(async () => []),
        remove: vi.fn(async () => undefined),
        update: vi.fn(async () => ({ id: 101 })),
      },
    };

    const { syncWindowFromTabGroup } = await import("../../apps/extension/src/lib/windowAutoUpdate");

    await expect(syncWindowFromTabGroup(10, "group-1")).rejects.toThrow(
      "Refusing to apply a tab group containing a non-HTTP(S) URL"
    );

    expect(testGlobal.browser.tabs.query).not.toHaveBeenCalled();
    expect(testGlobal.browser.tabs.create).not.toHaveBeenCalled();
    expect(testGlobal.browser.tabs.update).not.toHaveBeenCalled();
    expect(testGlobal.browser.tabs.remove).not.toHaveBeenCalled();
    expect(testGlobal.browser.tabs.move).not.toHaveBeenCalled();
  });

  it("short-circuits a true no-op apply after planning", async () => {
    const recordedEvents: Array<Record<string, unknown>> = [];
    const desiredEntries = [
      {
        id: "entry-1",
        url: "https://one.test",
        pinned: false,
      },
    ];
    const existingMappings = [
      {
        tabEntryId: "entry-1",
        browserTabId: 101,
        groupId: "group-1",
      },
    ];

    const db = {
      tabMappings: {
        where: vi.fn(() => ({
          equals: vi.fn(() => ({
            toArray: vi.fn(async () => existingMappings),
          })),
        })),
        bulkPut: vi.fn(async () => undefined),
        bulkDelete: vi.fn(async () => undefined),
      },
      transaction: vi.fn(async (_mode: string, _table: unknown, run: () => Promise<void>) => run()),
    };

    vi.doMock("../../apps/extension/src/lib/browserTabs", () => ({
      getTabNavigationUrl: (tab: { url?: string; pendingUrl?: string }) => tab.url ?? tab.pendingUrl,
    }));
    vi.doMock("../../apps/extension/src/lib/db", () => ({
      db,
      getTabEntriesForGroup: vi.fn(async () => desiredEntries),
      getTabGroup: vi.fn(async () => ({
        id: "group-1",
        workspaceId: "workspace-1",
      })),
    }));
    vi.doMock("../../apps/extension/src/lib/diagnostics", () => ({
      profileExtensionDiagnosticStep: async (_event: Record<string, unknown>, run: () => Promise<unknown>) => run(),
      recordExtensionDiagnostic: vi.fn(async (event: Record<string, unknown>) => {
        recordedEvents.push(event);
      }),
    }));

    const testGlobal = globalThis as typeof globalThis & {
      browser: {
        runtime: {
          getURL: ReturnType<typeof vi.fn>;
        };
        tabs: {
          create: ReturnType<typeof vi.fn>;
          move: ReturnType<typeof vi.fn>;
          query: ReturnType<typeof vi.fn>;
          remove: ReturnType<typeof vi.fn>;
          update: ReturnType<typeof vi.fn>;
        };
      };
    };

    testGlobal.browser = {
      runtime: {
        getURL: vi.fn((path = "") => `chrome-extension://tabber/${path}`),
      },
      tabs: {
        create: vi.fn(async () => {
          throw new Error("Unexpected create");
        }),
        move: vi.fn(async () => undefined),
        query: vi.fn(async () => [
          {
            id: 101,
            index: 0,
            url: "https://one.test",
            pinned: false,
          },
        ]),
        remove: vi.fn(async () => undefined),
        update: vi.fn(async (tabId: number) => ({
          id: tabId,
        })),
      },
    };

    const { syncWindowFromTabGroup } = await import("../../apps/extension/src/lib/windowAutoUpdate");

    await syncWindowFromTabGroup(10, "group-1");

    expect(testGlobal.browser.tabs.query).toHaveBeenCalledTimes(1);
    expect(testGlobal.browser.tabs.create).not.toHaveBeenCalled();
    expect(testGlobal.browser.tabs.remove).not.toHaveBeenCalled();
    expect(testGlobal.browser.tabs.update).not.toHaveBeenCalled();
    expect(testGlobal.browser.tabs.move).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
    expect(recordedEvents).toContainEqual(
      expect.objectContaining({
        operation: "apply.sync-window",
        noOp: true,
      })
    );
  });

  it("does not count fulfilled move results that report no moved tabs", async () => {
    const profileEvents: Array<Record<string, unknown>> = [];

    const desiredEntries = [
      {
        id: "entry-1",
        url: "https://one.test",
        pinned: false,
      },
      {
        id: "entry-2",
        url: "https://two.test",
        pinned: false,
      },
    ];
    const existingMappings = [
      {
        tabEntryId: "entry-1",
        browserTabId: 101,
        groupId: "group-1",
      },
      {
        tabEntryId: "entry-2",
        browserTabId: 102,
        groupId: "group-1",
      },
    ];

    const db = {
      tabMappings: {
        where: vi.fn(() => ({
          equals: vi.fn(() => ({
            toArray: vi.fn(async () => existingMappings),
          })),
        })),
        bulkPut: vi.fn(async () => undefined),
        bulkDelete: vi.fn(async () => undefined),
      },
      transaction: vi.fn(async (_mode: string, _table: unknown, run: () => Promise<void>) => run()),
    };

    vi.doMock("../../apps/extension/src/lib/browserTabs", () => ({
      getTabNavigationUrl: (tab: { url?: string; pendingUrl?: string }) => tab.url ?? tab.pendingUrl,
    }));
    vi.doMock("../../apps/extension/src/lib/db", () => ({
      db,
      getTabEntriesForGroup: vi.fn(async () => desiredEntries),
      getTabGroup: vi.fn(async () => ({
        id: "group-1",
        workspaceId: "workspace-1",
      })),
    }));
    vi.doMock("../../apps/extension/src/lib/diagnostics", () => ({
      profileExtensionDiagnosticStep: async (
        event: {
          onError?: (error: unknown) => Record<string, unknown>;
          onSuccess?: (result: unknown) => Record<string, unknown>;
        } & Record<string, unknown>,
        run: () => Promise<unknown>
      ) => {
        try {
          const result = await run();
          const successFields = event.onSuccess?.(result) ?? {};
          profileEvents.push({
            ...event,
            ...successFields,
            counts: {
              ...(event.counts as Record<string, number> | undefined),
              ...((successFields.counts as Record<string, number> | undefined) ?? {}),
            },
            status: "success",
          });
          return result;
        } catch (error) {
          const errorFields = event.onError?.(error) ?? {};
          profileEvents.push({
            ...event,
            ...errorFields,
            counts: {
              ...(event.counts as Record<string, number> | undefined),
              ...((errorFields.counts as Record<string, number> | undefined) ?? {}),
            },
            status: "error",
          });
          throw error;
        }
      },
      recordExtensionDiagnostic: vi.fn(async () => undefined),
    }));

    const testGlobal = globalThis as typeof globalThis & {
      browser: {
        runtime: {
          getURL: ReturnType<typeof vi.fn>;
        };
        tabs: {
          create: ReturnType<typeof vi.fn>;
          move: ReturnType<typeof vi.fn>;
          query: ReturnType<typeof vi.fn>;
          remove: ReturnType<typeof vi.fn>;
          update: ReturnType<typeof vi.fn>;
        };
      };
    };

    testGlobal.browser = {
      runtime: {
        getURL: vi.fn((path = "") => `chrome-extension://tabber/${path}`),
      },
      tabs: {
        create: vi.fn(async () => {
          throw new Error("Unexpected create");
        }),
        move: vi.fn(async (tabIds: number[] | number) => {
          if (Array.isArray(tabIds)) {
            throw new Error("Batch move failed");
          }
          if (tabIds === 101) {
            return [];
          }
          return {
            id: tabIds,
          };
        }),
        query: vi
          .fn()
          .mockResolvedValueOnce([
            {
              id: 102,
              index: 0,
              url: "https://two.test",
              pinned: false,
            },
            {
              id: 101,
              index: 1,
              url: "https://one.test",
              pinned: false,
            },
          ])
          .mockResolvedValueOnce([
            {
              id: 102,
              index: 0,
              url: "https://two.test",
              pinned: false,
            },
            {
              id: 101,
              index: 1,
              url: "https://one.test",
              pinned: false,
            },
          ])
          .mockResolvedValueOnce([
            {
              id: 102,
              index: 0,
              url: "https://two.test",
              pinned: false,
            },
            {
              id: 101,
              index: 1,
              url: "https://one.test",
              pinned: false,
            },
          ]),
        remove: vi.fn(async () => undefined),
        update: vi.fn(async (tabId: number) => ({
          id: tabId,
        })),
      },
    };

    const { syncWindowFromTabGroup } = await import("../../apps/extension/src/lib/windowAutoUpdate");

    await syncWindowFromTabGroup(10, "group-1");

    const moveEvent = profileEvents.find((event) => event.profileKey === "browser.tabs.move.apply-window");
    expect(moveEvent?.counts).toEqual({
      requestedMoveBatches: 1,
      targetPinnedTabs: 0,
      targetUnpinnedTabs: 2,
      movedTabs: 1,
      failedTabs: 1,
      fallbackRuns: 1,
    });
  });

  it("preserves requested tab order when batch move falls back to single-tab moves", async () => {
    const desiredEntries = [
      {
        id: "entry-1",
        url: "https://one.test",
        pinned: false,
      },
      {
        id: "entry-2",
        url: "https://two.test",
        pinned: false,
      },
      {
        id: "entry-3",
        url: "https://three.test",
        pinned: false,
      },
    ];
    const existingMappings = [
      {
        tabEntryId: "entry-1",
        browserTabId: 101,
        groupId: "group-1",
      },
      {
        tabEntryId: "entry-2",
        browserTabId: 102,
        groupId: "group-1",
      },
      {
        tabEntryId: "entry-3",
        browserTabId: 103,
        groupId: "group-1",
      },
    ];

    const db = {
      tabMappings: {
        where: vi.fn(() => ({
          equals: vi.fn(() => ({
            toArray: vi.fn(async () => existingMappings),
          })),
        })),
        bulkPut: vi.fn(async () => undefined),
        bulkDelete: vi.fn(async () => undefined),
      },
      transaction: vi.fn(async (_mode: string, _table: unknown, run: () => Promise<void>) => run()),
    };

    vi.doMock("../../apps/extension/src/lib/browserTabs", () => ({
      getTabNavigationUrl: (tab: { url?: string; pendingUrl?: string }) => tab.url ?? tab.pendingUrl,
    }));
    vi.doMock("../../apps/extension/src/lib/db", () => ({
      db,
      getTabEntriesForGroup: vi.fn(async () => desiredEntries),
      getTabGroup: vi.fn(async () => ({
        id: "group-1",
        workspaceId: "workspace-1",
      })),
    }));
    vi.doMock("../../apps/extension/src/lib/diagnostics", () => ({
      profileExtensionDiagnosticStep: async (
        _event: Record<string, unknown>,
        run: () => Promise<unknown>
      ) => run(),
      recordExtensionDiagnostic: vi.fn(async () => undefined),
    }));

    let tabs = [
      {
        id: 103,
        index: 0,
        url: "https://three.test",
        pinned: false,
      },
      {
        id: 101,
        index: 1,
        url: "https://one.test",
        pinned: false,
      },
      {
        id: 102,
        index: 2,
        url: "https://two.test",
        pinned: false,
      },
    ];

    const normalizeTabs = () => {
      tabs = tabs.map((tab, nextIndex) => ({
        ...tab,
        index: nextIndex,
      }));
      return tabs.map((tab) => ({ ...tab }));
    };

    const moveMock = vi.fn(async (tabIds: number[] | number, moveProperties: { index: number }) => {
      if (Array.isArray(tabIds)) {
        throw new Error("Batch move failed");
      }

      const delayByTabId: Record<number, number> = {
        101: 0,
        102: 10,
        103: 20,
      };
      await new Promise((resolve) => setTimeout(resolve, delayByTabId[tabIds] ?? 0));

      const currentIndex = tabs.findIndex((tab) => tab.id === tabIds);
      const [tab] = tabs.splice(currentIndex, 1);
      tabs.splice(moveProperties.index, 0, tab);
      normalizeTabs();
      return { ...tab, index: moveProperties.index };
    });

    const testGlobal = globalThis as typeof globalThis & {
      browser: {
        runtime: {
          getURL: ReturnType<typeof vi.fn>;
        };
        tabs: {
          create: ReturnType<typeof vi.fn>;
          move: typeof moveMock;
          query: ReturnType<typeof vi.fn>;
          remove: ReturnType<typeof vi.fn>;
          update: ReturnType<typeof vi.fn>;
        };
      };
    };

    testGlobal.browser = {
      runtime: {
        getURL: vi.fn((path = "") => `chrome-extension://tabber/${path}`),
      },
      tabs: {
        create: vi.fn(async () => {
          throw new Error("Unexpected create");
        }),
        move: moveMock,
        query: vi.fn(async () => normalizeTabs()),
        remove: vi.fn(async () => undefined),
        update: vi.fn(async (tabId: number) => ({
          id: tabId,
        })),
      },
    };

    const { syncWindowFromTabGroup } = await import("../../apps/extension/src/lib/windowAutoUpdate");

    await syncWindowFromTabGroup(10, "group-1");

    expect(tabs.map((tab) => tab.id)).toEqual([101, 102, 103]);
    expect(
      moveMock.mock.calls
        .filter(([tabIds]) => !Array.isArray(tabIds))
        .map(([tabIds, moveProperties]) => [tabIds, moveProperties.index])
    ).toEqual([
      [101, 0],
      [102, 1],
      [103, 2],
    ]);
  });

  it("reuses a mapped blank replacement tab and updates it to the latest desired url", async () => {
    const desiredEntries = [
      {
        id: "entry-1",
        url: "https://one-updated.test",
        pinned: false,
      },
    ];
    const existingMappings = [
      {
        tabEntryId: "entry-1",
        browserTabId: 55,
        groupId: "group-1",
      },
    ];

    const db = {
      tabMappings: {
        where: vi.fn(() => ({
          equals: vi.fn(() => ({
            toArray: vi.fn(async () => existingMappings),
          })),
        })),
        bulkPut: vi.fn(async () => undefined),
        bulkDelete: vi.fn(async () => undefined),
      },
      transaction: vi.fn(async (_mode: string, _table: unknown, run: () => Promise<void>) => run()),
    };

    vi.doMock("../../apps/extension/src/lib/browserTabs", () => ({
      getTabNavigationUrl: (tab: { url?: string; pendingUrl?: string }) => tab.pendingUrl ?? tab.url,
    }));
    vi.doMock("../../apps/extension/src/lib/db", () => ({
      db,
      getTabEntriesForGroup: vi.fn(async () => desiredEntries),
      getTabGroup: vi.fn(async () => ({
        id: "group-1",
        workspaceId: "workspace-1",
      })),
    }));
    vi.doMock("../../apps/extension/src/lib/diagnostics", () => ({
      profileExtensionDiagnosticStep: async (
        _event: Record<string, unknown>,
        run: () => Promise<unknown>
      ) => run(),
      recordExtensionDiagnostic: vi.fn(async () => undefined),
    }));

    const testGlobal = globalThis as typeof globalThis & {
      browser: {
        runtime: {
          getURL: ReturnType<typeof vi.fn>;
        };
        tabs: {
          create: ReturnType<typeof vi.fn>;
          move: ReturnType<typeof vi.fn>;
          query: ReturnType<typeof vi.fn>;
          remove: ReturnType<typeof vi.fn>;
          update: ReturnType<typeof vi.fn>;
        };
      };
    };

    testGlobal.browser = {
      runtime: {
        getURL: vi.fn((path = "") => `chrome-extension://tabber/${path}`),
      },
      tabs: {
        create: vi.fn(async () => {
          throw new Error("Unexpected create");
        }),
        move: vi.fn(async () => undefined),
        query: vi
          .fn()
          .mockResolvedValueOnce([
            {
              id: 55,
              index: 0,
              url: "",
              pinned: false,
            },
          ])
          .mockResolvedValueOnce([
            {
              id: 55,
              index: 0,
              url: "",
              pinned: false,
            },
          ])
          .mockResolvedValueOnce([
            {
              id: 55,
              index: 0,
              url: "",
              pinned: false,
            },
          ]),
        remove: vi.fn(async () => undefined),
        update: vi.fn(async (tabId: number) => ({
          id: tabId,
        })),
      },
    };

    const { syncWindowFromTabGroup } = await import("../../apps/extension/src/lib/windowAutoUpdate");

    await syncWindowFromTabGroup(10, "group-1");

    expect(testGlobal.browser.tabs.create).not.toHaveBeenCalled();
    expect(testGlobal.browser.tabs.update).toHaveBeenCalledTimes(1);
    expect(testGlobal.browser.tabs.update).toHaveBeenCalledWith(55, {
      url: "https://one-updated.test",
    });
    expect(testGlobal.browser.tabs.move).not.toHaveBeenCalled();
    expect(db.tabMappings.bulkPut).not.toHaveBeenCalled();
  });

  it("moves a retained blank replacement tab into the desired order", async () => {
    const desiredEntries = [
      {
        id: "entry-replacement",
        url: "https://replacement.test",
        pinned: false,
      },
      {
        id: "entry-existing",
        url: "https://existing.test",
        pinned: false,
      },
    ];
    const existingMappings = [
      {
        tabEntryId: "entry-replacement",
        browserTabId: 55,
        groupId: "group-1",
      },
      {
        tabEntryId: "entry-existing",
        browserTabId: 77,
        groupId: "group-1",
      },
    ];

    const db = {
      tabMappings: {
        where: vi.fn(() => ({
          equals: vi.fn(() => ({
            toArray: vi.fn(async () => existingMappings),
          })),
        })),
        bulkPut: vi.fn(async () => undefined),
        bulkDelete: vi.fn(async () => undefined),
      },
      transaction: vi.fn(async (_mode: string, _table: unknown, run: () => Promise<void>) => run()),
    };

    vi.doMock("../../apps/extension/src/lib/browserTabs", () => ({
      getTabNavigationUrl: (tab: { url?: string; pendingUrl?: string }) => tab.pendingUrl ?? tab.url,
    }));
    vi.doMock("../../apps/extension/src/lib/db", () => ({
      db,
      getTabEntriesForGroup: vi.fn(async () => desiredEntries),
      getTabGroup: vi.fn(async () => ({
        id: "group-1",
        workspaceId: "workspace-1",
      })),
    }));
    vi.doMock("../../apps/extension/src/lib/diagnostics", () => ({
      profileExtensionDiagnosticStep: async (
        _event: Record<string, unknown>,
        run: () => Promise<unknown>
      ) => run(),
      recordExtensionDiagnostic: vi.fn(async () => undefined),
    }));

    const moveMock = vi.fn(async () => undefined);
    const testGlobal = globalThis as typeof globalThis & {
      browser: {
        runtime: {
          getURL: ReturnType<typeof vi.fn>;
        };
        tabs: {
          create: ReturnType<typeof vi.fn>;
          move: ReturnType<typeof moveMock>;
          query: ReturnType<typeof vi.fn>;
          remove: ReturnType<typeof vi.fn>;
          update: ReturnType<typeof vi.fn>;
        };
      };
    };

    testGlobal.browser = {
      runtime: {
        getURL: vi.fn((path = "") => `chrome-extension://tabber/${path}`),
      },
      tabs: {
        create: vi.fn(async () => {
          throw new Error("Unexpected create");
        }),
        move: moveMock,
        query: vi
          .fn()
          .mockResolvedValueOnce([
            {
              id: 77,
              index: 0,
              url: "https://existing.test",
              pinned: false,
            },
            {
              id: 55,
              index: 1,
              url: "",
              pinned: false,
            },
          ])
          .mockResolvedValueOnce([
            {
              id: 77,
              index: 0,
              url: "https://existing.test",
              pinned: false,
            },
            {
              id: 55,
              index: 1,
              url: "",
              pinned: false,
            },
          ])
          .mockResolvedValueOnce([
            {
              id: 77,
              index: 0,
              url: "https://existing.test",
              pinned: false,
            },
            {
              id: 55,
              index: 1,
              url: "",
              pinned: false,
            },
          ]),
        remove: vi.fn(async () => undefined),
        update: vi.fn(async (tabId: number) => ({
          id: tabId,
        })),
      },
    };

    const { syncWindowFromTabGroup } = await import("../../apps/extension/src/lib/windowAutoUpdate");

    await syncWindowFromTabGroup(10, "group-1");

    expect(testGlobal.browser.tabs.update).toHaveBeenCalledWith(55, {
      url: "https://replacement.test",
    });
    expect(moveMock).toHaveBeenCalledWith([55, 77], { index: 0 });
  });

  it("keeps url-only tab updates concurrent", async () => {
    const desiredEntries = [
      {
        id: "entry-1",
        url: "https://one-updated.test",
        pinned: false,
      },
      {
        id: "entry-2",
        url: "https://two-updated.test",
        pinned: false,
      },
    ];
    const existingMappings = [
      {
        tabEntryId: "entry-1",
        browserTabId: 101,
        groupId: "group-1",
      },
      {
        tabEntryId: "entry-2",
        browserTabId: 102,
        groupId: "group-1",
      },
    ];

    const db = {
      tabMappings: {
        where: vi.fn(() => ({
          equals: vi.fn(() => ({
            toArray: vi.fn(async () => existingMappings),
          })),
        })),
        bulkPut: vi.fn(async () => undefined),
        bulkDelete: vi.fn(async () => undefined),
      },
      transaction: vi.fn(async (_mode: string, _table: unknown, run: () => Promise<void>) => run()),
    };

    vi.doMock("../../apps/extension/src/lib/browserTabs", () => ({
      getTabNavigationUrl: (tab: { url?: string; pendingUrl?: string }) => tab.pendingUrl ?? tab.url,
    }));
    vi.doMock("../../apps/extension/src/lib/db", () => ({
      db,
      getTabEntriesForGroup: vi.fn(async () => desiredEntries),
      getTabGroup: vi.fn(async () => ({
        id: "group-1",
        workspaceId: "workspace-1",
      })),
    }));
    vi.doMock("../../apps/extension/src/lib/diagnostics", () => ({
      profileExtensionDiagnosticStep: async (_event: Record<string, unknown>, run: () => Promise<unknown>) => run(),
      recordExtensionDiagnostic: vi.fn(async () => undefined),
    }));

    let activeUrlUpdates = 0;
    let maxActiveUrlUpdates = 0;
    const testGlobal = globalThis as typeof globalThis & {
      browser: {
        runtime: {
          getURL: ReturnType<typeof vi.fn>;
        };
        tabs: {
          create: ReturnType<typeof vi.fn>;
          move: ReturnType<typeof vi.fn>;
          query: ReturnType<typeof vi.fn>;
          remove: ReturnType<typeof vi.fn>;
          update: ReturnType<typeof vi.fn>;
        };
      };
    };

    testGlobal.browser = {
      runtime: {
        getURL: vi.fn((path = "") => `chrome-extension://tabber/${path}`),
      },
      tabs: {
        create: vi.fn(async () => {
          throw new Error("Unexpected create");
        }),
        move: vi.fn(async () => undefined),
        query: vi.fn(async () => [
          {
            id: 101,
            index: 0,
            url: "https://one.test",
            pinned: false,
          },
          {
            id: 102,
            index: 1,
            url: "https://two.test",
            pinned: false,
          },
        ]),
        remove: vi.fn(async () => undefined),
        update: vi.fn(async (tabId: number, update: { url?: string; pinned?: boolean }) => {
          if (update.url !== undefined) {
            activeUrlUpdates += 1;
            maxActiveUrlUpdates = Math.max(maxActiveUrlUpdates, activeUrlUpdates);
            await new Promise((resolve) => setTimeout(resolve, 0));
            activeUrlUpdates -= 1;
          }
          return {
            id: tabId,
          };
        }),
      },
    };

    const { syncWindowFromTabGroup } = await import("../../apps/extension/src/lib/windowAutoUpdate");

    await syncWindowFromTabGroup(10, "group-1");

    expect(maxActiveUrlUpdates).toBe(2);
    expect(testGlobal.browser.tabs.update).toHaveBeenCalledTimes(2);
    expect(testGlobal.browser.tabs.update).toHaveBeenCalledWith(101, {
      url: "https://one-updated.test",
    });
    expect(testGlobal.browser.tabs.update).toHaveBeenCalledWith(102, {
      url: "https://two-updated.test",
    });
  });

  it("serializes and retries pinned tab updates before continuing the apply", async () => {
    const profileEvents: Array<Record<string, unknown>> = [];
    const recordedEvents: Array<Record<string, unknown>> = [];
    const desiredEntries = [
      {
        id: "entry-1",
        url: "https://one.test",
        pinned: true,
      },
      {
        id: "entry-2",
        url: "https://two.test",
        pinned: true,
      },
    ];
    const existingMappings = [
      {
        tabEntryId: "entry-1",
        browserTabId: 101,
        groupId: "group-1",
      },
      {
        tabEntryId: "entry-2",
        browserTabId: 102,
        groupId: "group-1",
      },
    ];

    const db = {
      tabMappings: {
        where: vi.fn(() => ({
          equals: vi.fn(() => ({
            toArray: vi.fn(async () => existingMappings),
          })),
        })),
        bulkPut: vi.fn(async () => undefined),
        bulkDelete: vi.fn(async () => undefined),
      },
      transaction: vi.fn(async (_mode: string, _table: unknown, run: () => Promise<void>) => run()),
    };

    vi.doMock("../../apps/extension/src/lib/browserTabs", () => ({
      getTabNavigationUrl: (tab: { url?: string; pendingUrl?: string }) => tab.pendingUrl ?? tab.url,
    }));
    vi.doMock("../../apps/extension/src/lib/db", () => ({
      db,
      getTabEntriesForGroup: vi.fn(async () => desiredEntries),
      getTabGroup: vi.fn(async () => ({
        id: "group-1",
        workspaceId: "workspace-1",
      })),
    }));
    vi.doMock("../../apps/extension/src/lib/diagnostics", () => ({
      profileExtensionDiagnosticStep: async (
        event: {
          onError?: (error: unknown) => Record<string, unknown>;
          onSuccess?: (result: unknown) => Record<string, unknown>;
        } & Record<string, unknown>,
        run: () => Promise<unknown>
      ) => {
        try {
          const result = await run();
          const successFields = event.onSuccess?.(result) ?? {};
          profileEvents.push({
            ...event,
            ...successFields,
            counts: {
              ...(event.counts as Record<string, number> | undefined),
              ...((successFields.counts as Record<string, number> | undefined) ?? {}),
            },
            status: "success",
          });
          return result;
        } catch (error) {
          const errorFields = event.onError?.(error) ?? {};
          profileEvents.push({
            ...event,
            ...errorFields,
            counts: {
              ...(event.counts as Record<string, number> | undefined),
              ...((errorFields.counts as Record<string, number> | undefined) ?? {}),
            },
            status: "error",
          });
          throw error;
        }
      },
      recordExtensionDiagnostic: vi.fn(async (event: Record<string, unknown>) => {
        recordedEvents.push(event);
      }),
    }));

    let activePinnedUpdates = 0;
    let maxActivePinnedUpdates = 0;
    let retriedTransientPinnedUpdate = false;
    const testGlobal = globalThis as typeof globalThis & {
      browser: {
        runtime: {
          getURL: ReturnType<typeof vi.fn>;
        };
        tabs: {
          create: ReturnType<typeof vi.fn>;
          move: ReturnType<typeof vi.fn>;
          query: ReturnType<typeof vi.fn>;
          remove: ReturnType<typeof vi.fn>;
          update: ReturnType<typeof vi.fn>;
        };
      };
    };

    testGlobal.browser = {
      runtime: {
        getURL: vi.fn((path = "") => `chrome-extension://tabber/${path}`),
      },
      tabs: {
        create: vi.fn(async () => {
          throw new Error("Unexpected create");
        }),
        move: vi.fn(async () => undefined),
        query: vi.fn(async () => [
          {
            id: 101,
            index: 0,
            url: "https://one.test",
            pinned: false,
          },
          {
            id: 102,
            index: 1,
            url: "https://two.test",
            pinned: false,
          },
        ]),
        remove: vi.fn(async () => undefined),
        update: vi.fn(async (tabId: number, update: { url?: string; pinned?: boolean }) => {
          if (update.pinned !== undefined) {
            activePinnedUpdates += 1;
            maxActivePinnedUpdates = Math.max(maxActivePinnedUpdates, activePinnedUpdates);
            if (activePinnedUpdates > 1) {
              activePinnedUpdates -= 1;
              throw new Error("Tabs cannot be edited right now (user may be dragging a tab).");
            }

            await Promise.resolve();
            activePinnedUpdates -= 1;
            if (tabId === 101 && !retriedTransientPinnedUpdate) {
              retriedTransientPinnedUpdate = true;
              throw new Error("Tabs cannot be edited right now (user may be dragging a tab).");
            }
          }

          return {
            id: tabId,
          };
        }),
      },
    };

    const { syncWindowFromTabGroup } = await import("../../apps/extension/src/lib/windowAutoUpdate");

    await syncWindowFromTabGroup(10, "group-1");

    expect(maxActivePinnedUpdates).toBe(1);
    expect(retriedTransientPinnedUpdate).toBe(true);
    expect(testGlobal.browser.tabs.update).toHaveBeenNthCalledWith(1, 101, {
      pinned: true,
    });
    expect(testGlobal.browser.tabs.update).toHaveBeenNthCalledWith(2, 101, {
      pinned: true,
    });
    expect(testGlobal.browser.tabs.update).toHaveBeenNthCalledWith(3, 102, {
      pinned: true,
    });
    expect(profileEvents.find((event) => event.profileKey === "browser.tabs.update.apply-window")?.counts).toEqual({
      requestedTabs: 2,
      requestedChanges: 2,
      updatedTabs: 2,
      partialTabs: 0,
      failedTabs: 0,
      appliedChanges: 2,
      failedChanges: 0,
    });
    expect(recordedEvents).toContainEqual(
      expect.objectContaining({
        operation: "apply.sync-window",
        status: "success",
      })
    );
  });
});
