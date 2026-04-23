import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { rebaseReconcileOrderStateForTarget } from "../../apps/extension/src/lib/reconcileOrder";
import { planTabGroupReconcile } from "../../apps/extension/src/lib/reconcilePlan";
import {
  finalizeRevalidatedReconcilePlan,
  getReconcileLiveBrowserTabSnapshot,
  planRevalidatedMappingMutations,
  revalidatePlannedTabUpserts,
} from "../../apps/extension/src/lib/reconcileUpserts";

describe("getReconcileLiveBrowserTabSnapshot", () => {
  it("prefers a pending navigation url when revalidating a live browser tab", () => {
    expect(
      getReconcileLiveBrowserTabSnapshot({
        id: 7,
        windowId: 5,
        index: 3,
        url: "https://example.com/committed",
        pendingUrl: "https://example.com/pending",
        title: "Pending",
        pinned: true,
      } as Browser.tabs.Tab)
    ).toEqual({
      browserTabId: 7,
      windowId: 5,
      index: 3,
      url: "https://example.com/pending",
      title: "Pending",
      pinned: true,
      favicon: undefined,
    });
  });
});

describe("revalidatePlannedTabUpserts", () => {
  it("replaces stale planned fields with the latest live browser tab state", () => {
    const revalidated = revalidatePlannedTabUpserts({
      plannedTabUpserts: [
        {
          browserTabId: 11,
          entryId: "entry-1",
          url: "https://example.com/before",
          title: "Before",
          favicon: "before.ico",
          pinned: false,
          createdAt: 1,
          needsUpsert: true,
        },
      ],
      previousOrder: ["entry-1"],
      previousEntriesById: new Map([
        [
          "entry-1",
          {
            id: "entry-1",
            groupId: "group-1",
            url: "https://example.com/original",
            title: "Original",
            favicon: "original.ico",
            pinned: false,
            createdAt: 1,
          },
        ],
      ]),
      existingMappings: [{ tabEntryId: "entry-1", browserTabId: 11, groupId: "group-1" }],
      groupId: "group-1",
      expectedWindowId: 9,
      liveBrowserTabsById: new Map([
        [
          11,
          {
            browserTabId: 11,
            windowId: 9,
            index: 0,
            url: "https://example.com/after",
            title: "After",
            favicon: "after.ico",
            pinned: true,
          },
        ],
      ]),
      timestamp: 1,
      generateId: () => "generated-entry-1",
    });

    expect(revalidated).toEqual([
      {
        browserTabId: 11,
        entryId: "entry-1",
        url: "https://example.com/after",
        title: "After",
        favicon: "after.ico",
        pinned: true,
        createdAt: 1,
        needsUpsert: true,
      },
    ]);
  });

  it("drops a stale upsert when the live tab still matches the existing Yjs entry", () => {
    const revalidated = revalidatePlannedTabUpserts({
      plannedTabUpserts: [
        {
          browserTabId: 22,
          entryId: "entry-2",
          url: "https://example.com/stale",
          title: "Stale",
          favicon: "stale.ico",
          pinned: false,
          createdAt: 1,
          needsUpsert: true,
        },
      ],
      previousOrder: ["entry-2"],
      previousEntriesById: new Map([
        [
          "entry-2",
          {
            id: "entry-2",
            groupId: "group-1",
            url: "https://example.com/live",
            title: "Live",
            favicon: "live.ico",
            pinned: true,
            createdAt: 1,
          },
        ],
      ]),
      existingMappings: [],
      groupId: "group-1",
      expectedWindowId: 9,
      liveBrowserTabsById: new Map([
        [
          22,
          {
            browserTabId: 22,
            windowId: 9,
            index: 0,
            url: "https://example.com/live",
            title: "Live",
            favicon: "live.ico",
            pinned: true,
          },
        ],
      ]),
      timestamp: 1,
      generateId: () => "generated-entry-2",
    });

    expect(revalidated[0]).toEqual({
      browserTabId: 22,
      entryId: "entry-2",
      url: "https://example.com/live",
      title: "Live",
      favicon: "live.ico",
      pinned: true,
      createdAt: 1,
      needsUpsert: false,
    });
  });

  it("drops a planned upsert when live revalidation can no longer confirm the tab", () => {
    const revalidated = revalidatePlannedTabUpserts({
      plannedTabUpserts: [
        {
          browserTabId: 44,
          entryId: "entry-4",
          url: "https://example.com/stale",
          title: "Stale",
          favicon: "stale.ico",
          pinned: false,
          createdAt: 1,
          needsUpsert: true,
        },
      ],
      previousOrder: [],
      previousEntriesById: new Map(),
      existingMappings: [],
      groupId: "group-1",
      expectedWindowId: 9,
      liveBrowserTabsById: new Map(),
      timestamp: 1,
      generateId: () => "generated-entry-4",
    });

    expect(revalidated).toEqual([]);
  });

  it("remaps a replaced tab to the live replacement id instead of dropping the entry", () => {
    const previousEntriesById = new Map([
      [
        "entry-replaced",
        {
          id: "entry-replaced",
          groupId: "group-1",
          url: "https://example.com/before",
          title: "Before",
          pinned: false,
          createdAt: 1,
        },
      ],
    ]);

    const revalidated = revalidatePlannedTabUpserts({
      plannedTabUpserts: [
        {
          browserTabId: 44,
          entryId: "entry-replaced",
          url: "https://example.com/before",
          title: "Before",
          pinned: false,
          createdAt: 1,
          needsUpsert: false,
        },
      ],
      previousOrder: ["entry-replaced"],
      previousEntriesById,
      existingMappings: [{ tabEntryId: "entry-replaced", browserTabId: 44, groupId: "group-1" }],
      groupId: "group-1",
      expectedWindowId: 9,
      liveBrowserTabsById: new Map([
        [
          55,
          {
            browserTabId: 55,
            windowId: 9,
            index: 0,
            url: "https://example.com/after",
            title: "After",
            pinned: true,
          },
        ],
      ]),
      replacementBrowserTabIdsByOriginalId: new Map([[44, 55]]),
      timestamp: 10,
      generateId: () => "generated-entry-replaced",
    });

    expect(revalidated).toEqual([
      {
        browserTabId: 55,
        entryId: "entry-replaced",
        url: "https://example.com/after",
        title: "After",
        favicon: undefined,
        pinned: true,
        createdAt: 1,
        needsUpsert: true,
      },
    ]);

    const finalizedPlan = finalizeRevalidatedReconcilePlan({
      initialTabsScanned: 1,
      groupId: "group-1",
      previousOrder: ["entry-replaced"],
      previousEntriesById,
      existingMappings: [{ tabEntryId: "entry-replaced", browserTabId: 44, groupId: "group-1" }],
      plannedTabUpserts: revalidated,
    });

    expect(finalizedPlan.nextOrder).toEqual(["entry-replaced"]);
    expect(finalizedPlan.closedEntryIds).toEqual([]);
    expect(finalizedPlan.mappingPuts).toEqual([
      { tabEntryId: "entry-replaced", browserTabId: 55, groupId: "group-1" },
    ]);
    expect(finalizedPlan.removedEntryIds).toEqual([]);
  });

  it("keeps a replaced mapped entry alive when the replacement tab has no syncable url yet", () => {
    const previousEntriesById = new Map([
      [
        "entry-replaced",
        {
          id: "entry-replaced",
          groupId: "group-1",
          url: "https://example.com/before",
          title: "Before",
          pinned: false,
          createdAt: 1,
        },
      ],
    ]);

    const revalidated = revalidatePlannedTabUpserts({
      plannedTabUpserts: [
        {
          browserTabId: 44,
          entryId: "entry-replaced",
          url: "https://example.com/before",
          title: "Before",
          pinned: false,
          createdAt: 1,
          needsUpsert: false,
        },
      ],
      previousOrder: ["entry-replaced"],
      previousEntriesById,
      existingMappings: [{ tabEntryId: "entry-replaced", browserTabId: 44, groupId: "group-1" }],
      groupId: "group-1",
      expectedWindowId: 9,
      liveBrowserTabsById: new Map(),
      replacementBrowserTabIdsByOriginalId: new Map([[44, 55]]),
      replacementBrowserTabsById: new Map([[
        55,
        {
          browserTabId: 55,
          windowId: 9,
          index: 0,
          url: undefined,
          title: "Before",
          favicon: undefined,
          pinned: false,
          hasSyncableUrl: false,
        },
      ]]),
      timestamp: 10,
      generateId: () => "generated-entry-replaced",
    });

    expect(revalidated).toEqual([
      {
        browserTabId: 55,
        entryId: "entry-replaced",
        url: "https://example.com/before",
        title: "Before",
        favicon: undefined,
        pinned: false,
        createdAt: 1,
        needsUpsert: false,
      },
    ]);

    const finalizedPlan = finalizeRevalidatedReconcilePlan({
      initialTabsScanned: 1,
      groupId: "group-1",
      previousOrder: ["entry-replaced"],
      previousEntriesById,
      existingMappings: [{ tabEntryId: "entry-replaced", browserTabId: 44, groupId: "group-1" }],
      plannedTabUpserts: revalidated,
    });

    expect(finalizedPlan.nextOrder).toEqual(["entry-replaced"]);
    expect(finalizedPlan.closedEntryIds).toEqual([]);
    expect(finalizedPlan.mappingPuts).toEqual([
      { tabEntryId: "entry-replaced", browserTabId: 55, groupId: "group-1" },
    ]);
    expect(finalizedPlan.removedEntryIds).toEqual([]);
  });

  it("treats a blank replacement url as the same no-navigation window Chrome reports before commit", () => {
    const previousEntriesById = new Map([
      [
        "entry-replaced",
        {
          id: "entry-replaced",
          groupId: "group-1",
          url: "https://example.com/before",
          title: "Before",
          pinned: false,
          createdAt: 1,
        },
      ],
    ]);

    const revalidated = revalidatePlannedTabUpserts({
      plannedTabUpserts: [
        {
          browserTabId: 44,
          entryId: "entry-replaced",
          url: "https://example.com/before",
          title: "Before",
          pinned: false,
          createdAt: 1,
          needsUpsert: false,
        },
      ],
      previousOrder: ["entry-replaced"],
      previousEntriesById,
      existingMappings: [{ tabEntryId: "entry-replaced", browserTabId: 44, groupId: "group-1" }],
      groupId: "group-1",
      expectedWindowId: 9,
      liveBrowserTabsById: new Map(),
      replacementBrowserTabIdsByOriginalId: new Map([[44, 55]]),
      replacementBrowserTabsById: new Map([[
        55,
        {
          browserTabId: 55,
          windowId: 9,
          index: 0,
          url: "",
          title: "Before",
          favicon: undefined,
          pinned: false,
          hasSyncableUrl: false,
        },
      ]]),
      timestamp: 10,
      generateId: () => "generated-entry-replaced",
    });

    expect(revalidated).toEqual([
      {
        browserTabId: 55,
        entryId: "entry-replaced",
        url: "https://example.com/before",
        title: "Before",
        favicon: undefined,
        pinned: false,
        createdAt: 1,
        needsUpsert: false,
      },
    ]);
  });

  it("drops a replaced mapped entry when the replacement tab is already gone", () => {
    const previousEntriesById = new Map([
      [
        "entry-replaced",
        {
          id: "entry-replaced",
          groupId: "group-1",
          url: "https://example.com/before",
          title: "Before",
          pinned: false,
          createdAt: 1,
        },
      ],
    ]);

    const revalidated = revalidatePlannedTabUpserts({
      plannedTabUpserts: [
        {
          browserTabId: 44,
          entryId: "entry-replaced",
          url: "https://example.com/before",
          title: "Before",
          pinned: false,
          createdAt: 1,
          needsUpsert: false,
        },
      ],
      previousOrder: ["entry-replaced"],
      previousEntriesById,
      existingMappings: [{ tabEntryId: "entry-replaced", browserTabId: 44, groupId: "group-1" }],
      groupId: "group-1",
      expectedWindowId: 9,
      liveBrowserTabsById: new Map(),
      replacementBrowserTabIdsByOriginalId: new Map([[44, 55]]),
      timestamp: 10,
      generateId: () => "generated-entry-replaced",
    });

    expect(revalidated).toEqual([]);
  });

  it("drops a replaced mapped entry when the replacement tab moved to another window", () => {
    const previousEntriesById = new Map([
      [
        "entry-replaced",
        {
          id: "entry-replaced",
          groupId: "group-1",
          url: "https://example.com/before",
          title: "Before",
          pinned: false,
          createdAt: 1,
        },
      ],
    ]);

    const revalidated = revalidatePlannedTabUpserts({
      plannedTabUpserts: [
        {
          browserTabId: 44,
          entryId: "entry-replaced",
          url: "https://example.com/before",
          title: "Before",
          pinned: false,
          createdAt: 1,
          needsUpsert: false,
        },
      ],
      previousOrder: ["entry-replaced"],
      previousEntriesById,
      existingMappings: [{ tabEntryId: "entry-replaced", browserTabId: 44, groupId: "group-1" }],
      groupId: "group-1",
      expectedWindowId: 9,
      liveBrowserTabsById: new Map(),
      replacementBrowserTabIdsByOriginalId: new Map([[44, 55]]),
      replacementBrowserTabsById: new Map([[
        55,
        {
          browserTabId: 55,
          windowId: 12,
          index: 0,
          url: undefined,
          title: "Before",
          favicon: undefined,
          pinned: false,
          hasSyncableUrl: false,
        },
      ]]),
      timestamp: 10,
      generateId: () => "generated-entry-replaced",
    });

    expect(revalidated).toEqual([]);
  });

  it("picks up a newly changed live tab even when the original plan thought it was stable", () => {
    const revalidated = revalidatePlannedTabUpserts({
      plannedTabUpserts: [
        {
          browserTabId: 33,
          entryId: "entry-3",
          url: "https://example.com/original",
          title: "Original",
          favicon: "original.ico",
          pinned: false,
          createdAt: 1,
          needsUpsert: false,
        },
      ],
      previousOrder: ["entry-3"],
      previousEntriesById: new Map([
        [
          "entry-3",
          {
            id: "entry-3",
            groupId: "group-1",
            url: "https://example.com/original",
            title: "Original",
            favicon: "original.ico",
            pinned: false,
            createdAt: 1,
          },
        ],
      ]),
      existingMappings: [{ tabEntryId: "entry-3", browserTabId: 33, groupId: "group-1" }],
      groupId: "group-1",
      expectedWindowId: 9,
      liveBrowserTabsById: new Map([
        [
          33,
          {
            browserTabId: 33,
            windowId: 9,
            index: 0,
            url: "https://example.com/updated",
            title: "Updated",
            favicon: "updated.ico",
            pinned: true,
          },
        ],
      ]),
      timestamp: 1,
      generateId: () => "generated-entry-3",
    });

    expect(revalidated[0]).toEqual({
      browserTabId: 33,
      entryId: "entry-3",
      url: "https://example.com/updated",
      title: "Updated",
      favicon: "updated.ico",
      pinned: true,
      createdAt: 1,
      needsUpsert: true,
    });
  });

  it("recomputes the entry id from the live url when the initial snapshot picked a stale url match", () => {
    const previousEntriesById = new Map([
      [
        "entry-before",
        {
          id: "entry-before",
          groupId: "group-1",
          url: "https://example.com/before",
          title: "Before",
          pinned: false,
          createdAt: 1,
        },
      ],
      [
        "entry-after",
        {
          id: "entry-after",
          groupId: "group-1",
          url: "https://example.com/after",
          title: "After",
          pinned: true,
          createdAt: 2,
        },
      ],
    ]);

    const initialPlan = planTabGroupReconcile({
      browserTabs: [
        {
          browserTabId: 66,
          url: "https://example.com/before",
          title: "Before",
          pinned: false,
        },
      ],
      previousOrder: ["entry-before", "entry-after"],
      previousEntriesById: new Map(previousEntriesById),
      existingMappings: [],
      groupId: "group-1",
      timestamp: 10,
      generateId: () => "generated-entry-6",
    });

    expect(initialPlan.plannedTabUpserts[0]?.entryId).toBe("entry-before");

    const revalidated = revalidatePlannedTabUpserts({
      plannedTabUpserts: initialPlan.plannedTabUpserts,
      previousOrder: ["entry-before", "entry-after"],
      previousEntriesById,
      existingMappings: [],
      groupId: "group-1",
      expectedWindowId: 9,
      liveBrowserTabsById: new Map([
        [
          66,
          {
            browserTabId: 66,
            windowId: 9,
            index: 0,
            url: "https://example.com/after",
            title: "After",
            pinned: true,
          },
        ],
      ]),
      timestamp: 10,
      generateId: () => "generated-entry-6",
    });

    expect(revalidated).toEqual([
      {
        browserTabId: 66,
        entryId: "entry-after",
        url: "https://example.com/after",
        title: "After",
        favicon: undefined,
        pinned: true,
        createdAt: 2,
        needsUpsert: false,
      },
    ]);

    const finalizedPlan = finalizeRevalidatedReconcilePlan({
      initialTabsScanned: 1,
      groupId: "group-1",
      previousOrder: ["entry-before", "entry-after"],
      previousEntriesById,
      existingMappings: [],
      plannedTabUpserts: revalidated,
    });

    expect(finalizedPlan.nextOrder).toEqual(["entry-after", "entry-before"]);
    expect(finalizedPlan.removedEntryIds).toEqual([]);
  });

  it("does not lock in a freshly generated id when live revalidation matches an existing saved entry", () => {
    const previousEntriesById = new Map([
      [
        "entry-existing",
        {
          id: "entry-existing",
          groupId: "group-1",
          url: "https://example.com/stable",
          title: "Stable",
          pinned: true,
          createdAt: 2,
        },
      ],
    ]);

    const revalidated = revalidatePlannedTabUpserts({
      plannedTabUpserts: [
        {
          browserTabId: 77,
          entryId: "generated-entry-7",
          url: "https://example.com/transient",
          title: "Transient",
          pinned: false,
          createdAt: 10,
          needsUpsert: true,
        },
      ],
      previousOrder: ["entry-existing"],
      previousEntriesById,
      existingMappings: [],
      groupId: "group-1",
      expectedWindowId: 9,
      liveBrowserTabsById: new Map([
        [
          77,
          {
            browserTabId: 77,
            windowId: 9,
            index: 0,
            url: "https://example.com/stable",
            title: "Stable",
            pinned: true,
          },
        ],
      ]),
      timestamp: 10,
      generateId: () => "generated-entry-8",
    });

    expect(revalidated).toEqual([
      {
        browserTabId: 77,
        entryId: "entry-existing",
        url: "https://example.com/stable",
        title: "Stable",
        favicon: undefined,
        pinned: true,
        createdAt: 2,
        needsUpsert: false,
      },
    ]);
  });

  it("reserves retained replacement entry ids before revalidating the remaining live tabs", () => {
    const previousEntriesById = new Map([
      [
        "entry-replaced",
        {
          id: "entry-replaced",
          groupId: "group-1",
          url: "https://example.com/shared",
          title: "Shared",
          pinned: false,
          createdAt: 1,
        },
      ],
    ]);

    const revalidated = revalidatePlannedTabUpserts({
      plannedTabUpserts: [
        {
          browserTabId: 44,
          entryId: "entry-replaced",
          url: "https://example.com/shared",
          title: "Shared",
          pinned: false,
          createdAt: 1,
          needsUpsert: false,
        },
        {
          browserTabId: 66,
          entryId: "generated-entry-stale",
          url: "https://example.com/stale",
          title: "Stale",
          pinned: false,
          createdAt: 10,
          needsUpsert: true,
        },
      ],
      previousOrder: ["entry-replaced"],
      previousEntriesById,
      existingMappings: [{ tabEntryId: "entry-replaced", browserTabId: 44, groupId: "group-1" }],
      groupId: "group-1",
      expectedWindowId: 9,
      liveBrowserTabsById: new Map([
        [
          66,
          {
            browserTabId: 66,
            windowId: 9,
            index: 1,
            url: "https://example.com/shared",
            title: "Shared",
            pinned: false,
          },
        ],
      ]),
      replacementBrowserTabIdsByOriginalId: new Map([[44, 55]]),
      replacementBrowserTabsById: new Map([[
        55,
        {
          browserTabId: 55,
          windowId: 9,
          index: 0,
          url: undefined,
          title: "Before",
          favicon: undefined,
          pinned: false,
          hasSyncableUrl: false,
        },
      ]]),
      timestamp: 10,
      generateId: () => "generated-entry-live",
    });

    expect(revalidated.map((entry) => entry.entryId)).toEqual(["entry-replaced", "generated-entry-live"]);
    expect(new Set(revalidated.map((entry) => entry.entryId)).size).toBe(revalidated.length);

    const finalizedPlan = finalizeRevalidatedReconcilePlan({
      initialTabsScanned: 2,
      groupId: "group-1",
      previousOrder: ["entry-replaced"],
      previousEntriesById,
      existingMappings: [{ tabEntryId: "entry-replaced", browserTabId: 44, groupId: "group-1" }],
      plannedTabUpserts: revalidated,
    });

    expect(finalizedPlan.mappingPuts).toEqual([
      { tabEntryId: "entry-replaced", browserTabId: 55, groupId: "group-1" },
      { tabEntryId: "generated-entry-live", browserTabId: 66, groupId: "group-1" },
    ]);
  });

  it("keeps a live replacement tab on its original stable entry id when another live tab shares the same url", () => {
    const previousEntriesById = new Map([
      [
        "entry-replaced",
        {
          id: "entry-replaced",
          groupId: "group-1",
          url: "https://example.com/shared",
          title: "Shared",
          pinned: false,
          createdAt: 1,
        },
      ],
    ]);

    const revalidated = revalidatePlannedTabUpserts({
      plannedTabUpserts: [
        {
          browserTabId: 44,
          entryId: "entry-replaced",
          url: "https://example.com/shared",
          title: "Shared",
          pinned: false,
          createdAt: 1,
          needsUpsert: false,
        },
        {
          browserTabId: 66,
          entryId: "generated-entry-stale",
          url: "https://example.com/old",
          title: "Old",
          pinned: false,
          createdAt: 10,
          needsUpsert: true,
        },
      ],
      previousOrder: ["entry-replaced"],
      previousEntriesById,
      existingMappings: [{ tabEntryId: "entry-replaced", browserTabId: 44, groupId: "group-1" }],
      groupId: "group-1",
      expectedWindowId: 9,
      liveBrowserTabsById: new Map([
        [
          55,
          {
            browserTabId: 55,
            windowId: 9,
            index: 1,
            url: "https://example.com/shared",
            title: "Shared",
            pinned: false,
          },
        ],
        [
          66,
          {
            browserTabId: 66,
            windowId: 9,
            index: 0,
            url: "https://example.com/shared",
            title: "Shared clone",
            pinned: true,
          },
        ],
      ]),
      replacementBrowserTabIdsByOriginalId: new Map([[44, 55]]),
      timestamp: 10,
      generateId: () => "generated-entry-live",
    });

    expect(revalidated).toEqual([
      {
        browserTabId: 66,
        entryId: "generated-entry-live",
        url: "https://example.com/shared",
        title: "Shared clone",
        favicon: undefined,
        pinned: true,
        createdAt: 10,
        needsUpsert: true,
      },
      {
        browserTabId: 55,
        entryId: "entry-replaced",
        url: "https://example.com/shared",
        title: "Shared",
        favicon: undefined,
        pinned: false,
        createdAt: 1,
        needsUpsert: false,
      },
    ]);
  });

  it("preserves a stable entry id when the replacement already became the live snapshot tab", () => {
    const previousEntriesById = new Map([
      [
        "entry-replaced",
        {
          id: "entry-replaced",
          groupId: "group-1",
          url: "https://example.com/before",
          title: "Before",
          pinned: false,
          createdAt: 1,
        },
      ],
    ]);

    const revalidated = revalidatePlannedTabUpserts({
      plannedTabUpserts: [
        {
          browserTabId: 55,
          entryId: "generated-entry-stale",
          url: "https://example.com/after",
          title: "After",
          pinned: true,
          createdAt: 10,
          needsUpsert: true,
        },
      ],
      previousOrder: ["entry-replaced"],
      previousEntriesById,
      existingMappings: [{ tabEntryId: "entry-replaced", browserTabId: 44, groupId: "group-1" }],
      groupId: "group-1",
      expectedWindowId: 9,
      liveBrowserTabsById: new Map([
        [
          55,
          {
            browserTabId: 55,
            windowId: 9,
            index: 0,
            url: "https://example.com/after",
            title: "After",
            pinned: true,
          },
        ],
      ]),
      replacementBrowserTabIdsByOriginalId: new Map([[44, 55]]),
      timestamp: 10,
      generateId: () => "generated-entry-live",
    });

    expect(revalidated).toEqual([
      {
        browserTabId: 55,
        entryId: "entry-replaced",
        url: "https://example.com/after",
        title: "After",
        favicon: undefined,
        pinned: true,
        createdAt: 1,
        needsUpsert: true,
      },
    ]);
  });

  it("drops a confirmed non-syncable replacement when the removed tab never appears in the planned snapshot", () => {
    const previousEntriesById = new Map([
      [
        "entry-replaced",
        {
          id: "entry-replaced",
          groupId: "group-1",
          url: "https://example.com/before",
          title: "Before",
          pinned: false,
          createdAt: 1,
        },
      ],
    ]);

    const revalidated = revalidatePlannedTabUpserts({
      plannedTabUpserts: [],
      previousOrder: ["entry-replaced"],
      previousEntriesById,
      existingMappings: [{ tabEntryId: "entry-replaced", browserTabId: 44, groupId: "group-1" }],
      groupId: "group-1",
      expectedWindowId: 9,
      liveBrowserTabsById: new Map(),
      replacementBrowserTabIdsByOriginalId: new Map([[44, 55]]),
      replacementBrowserTabsById: new Map([[
        55,
        {
          browserTabId: 55,
          windowId: 9,
          index: 0,
          url: "chrome://newtab/",
          title: "New Tab",
          favicon: undefined,
          pinned: false,
          hasSyncableUrl: false,
        },
      ]]),
      timestamp: 10,
      generateId: () => "generated-entry-live",
    });

    expect(revalidated).toEqual([]);

    const finalizedPlan = finalizeRevalidatedReconcilePlan({
      initialTabsScanned: 0,
      groupId: "group-1",
      previousOrder: ["entry-replaced"],
      previousEntriesById,
      existingMappings: [{ tabEntryId: "entry-replaced", browserTabId: 44, groupId: "group-1" }],
      plannedTabUpserts: revalidated,
    });

    expect(finalizedPlan.nextOrder).toEqual([]);
    expect(finalizedPlan.closedEntryIds).toEqual(["entry-replaced"]);
    expect(finalizedPlan.mappingPuts).toEqual([]);
    expect(finalizedPlan.removedEntryIds).toEqual(["entry-replaced"]);
  });

  it("drops a planned upsert when the tab moved into a different window before live revalidation", () => {
    const revalidated = revalidatePlannedTabUpserts({
      plannedTabUpserts: [
        {
          browserTabId: 55,
          entryId: "entry-5",
          url: "https://example.com/original",
          title: "Original",
          pinned: false,
          createdAt: 1,
          needsUpsert: false,
        },
      ],
      previousOrder: [],
      previousEntriesById: new Map(),
      existingMappings: [],
      groupId: "group-1",
      expectedWindowId: 9,
      liveBrowserTabsById: new Map([
        [
          55,
          {
            browserTabId: 55,
            windowId: 12,
            index: 0,
            url: "https://example.com/original",
            title: "Original",
            pinned: false,
          },
        ],
      ]),
      timestamp: 1,
      generateId: () => "generated-entry-5",
    });

    expect(revalidated).toEqual([]);
  });

  it("reorders revalidated upserts to match the live tab strip order", () => {
    const previousEntriesById = new Map([
      [
        "entry-a",
        {
          id: "entry-a",
          groupId: "group-1",
          url: "https://example.com/a",
          title: "A",
          pinned: false,
          createdAt: 1,
        },
      ],
      [
        "entry-b",
        {
          id: "entry-b",
          groupId: "group-1",
          url: "https://example.com/b",
          title: "B",
          pinned: false,
          createdAt: 1,
        },
      ],
    ]);

    const revalidated = revalidatePlannedTabUpserts({
      plannedTabUpserts: [
        {
          browserTabId: 101,
          entryId: "entry-a",
          url: "https://example.com/a",
          title: "A",
          pinned: false,
          createdAt: 1,
          needsUpsert: false,
        },
        {
          browserTabId: 202,
          entryId: "entry-b",
          url: "https://example.com/b",
          title: "B",
          pinned: false,
          createdAt: 1,
          needsUpsert: false,
        },
      ],
      previousOrder: ["entry-a", "entry-b"],
      previousEntriesById,
      existingMappings: [
        { tabEntryId: "entry-a", browserTabId: 101, groupId: "group-1" },
        { tabEntryId: "entry-b", browserTabId: 202, groupId: "group-1" },
      ],
      groupId: "group-1",
      expectedWindowId: 9,
      liveBrowserTabsById: new Map([
        [
          101,
          {
            browserTabId: 101,
            windowId: 9,
            index: 1,
            url: "https://example.com/a",
            title: "A",
            pinned: false,
          },
        ],
        [
          202,
          {
            browserTabId: 202,
            windowId: 9,
            index: 0,
            url: "https://example.com/b",
            title: "B",
            pinned: false,
          },
        ],
      ]),
      timestamp: 1,
      generateId: () => "generated-entry-reordered",
    });

    expect(revalidated.map((entry) => entry.entryId)).toEqual(["entry-b", "entry-a"]);

    const finalizedPlan = finalizeRevalidatedReconcilePlan({
      initialTabsScanned: 2,
      groupId: "group-1",
      previousOrder: ["entry-a", "entry-b"],
      previousEntriesById,
      existingMappings: [
        { tabEntryId: "entry-a", browserTabId: 101, groupId: "group-1" },
        { tabEntryId: "entry-b", browserTabId: 202, groupId: "group-1" },
      ],
      plannedTabUpserts: revalidated,
    });

    expect(finalizedPlan.nextOrder).toEqual(["entry-b", "entry-a"]);
  });
});

describe("finalizeRevalidatedReconcilePlan", () => {
  it("closes and unmaps a tab that disappears during live revalidation", () => {
    const plan = finalizeRevalidatedReconcilePlan({
      initialTabsScanned: 1,
      groupId: "group-1",
      previousOrder: ["entry-a"],
      previousEntriesById: new Map([
        [
          "entry-a",
          {
            id: "entry-a",
            groupId: "group-1",
            url: "https://example.com/a",
            title: "A",
            createdAt: 1,
          },
        ],
      ]),
      existingMappings: [{ tabEntryId: "entry-a", browserTabId: 44, groupId: "group-1" }],
      plannedTabUpserts: [],
    });

    expect(plan.nextOrder).toEqual([]);
    expect(plan.closedEntryIds).toEqual(["entry-a"]);
    expect(plan.mappingPuts).toEqual([]);
    expect(plan.removedEntryIds).toEqual(["entry-a"]);
    expect(plan.counts).toEqual({
      tabsScanned: 1,
      tabsChanged: 1,
      mappingUpdates: 0,
      deletions: 1,
      stableIdReuses: 0,
      generatedIds: 0,
    });
  });

  it("drops stale mapping puts for tabs that no longer survive revalidation", () => {
    const plan = finalizeRevalidatedReconcilePlan({
      initialTabsScanned: 2,
      groupId: "group-1",
      previousOrder: [],
      previousEntriesById: new Map(),
      existingMappings: [],
      plannedTabUpserts: [
        {
          browserTabId: 12,
          entryId: "entry-b",
          url: "https://example.com/b",
          title: "B",
          pinned: false,
          createdAt: 2,
          needsUpsert: true,
        },
      ],
    });

    expect(plan.nextOrder).toEqual(["entry-b"]);
    expect(plan.mappingPuts).toEqual([{ tabEntryId: "entry-b", browserTabId: 12, groupId: "group-1" }]);
    expect(plan.removedEntryIds).toEqual([]);
  });

  it("keeps an entry mapped when a later reconcile sees zero syncable tabs but the mapped browser tab still exists", () => {
    const plan = finalizeRevalidatedReconcilePlan({
      initialTabsScanned: 0,
      groupId: "group-1",
      previousOrder: ["entry-replaced"],
      previousEntriesById: new Map([
        [
          "entry-replaced",
          {
            id: "entry-replaced",
            groupId: "group-1",
            url: "https://example.com/original",
            title: "Original",
            createdAt: 1,
          },
        ],
      ]),
      existingMappings: [{ tabEntryId: "entry-replaced", browserTabId: 55, groupId: "group-1" }],
      plannedTabUpserts: [],
      retainedEntryIds: new Set(["entry-replaced"]),
    });

    expect(plan.nextOrder).toEqual(["entry-replaced"]);
    expect(plan.closedEntryIds).toEqual([]);
    expect(plan.mappingPuts).toEqual([]);
    expect(plan.removedEntryIds).toEqual([]);
  });
});

describe("planRevalidatedMappingMutations", () => {
  it("rebuilds mapping deletes from the entries that survive the live Yjs rebase", () => {
    const doc = new Y.Doc();
    const order = doc.getArray<string>("order");
    order.insert(0, ["entry-kept", "entry-stale"]);

    const rebased = rebaseReconcileOrderStateForTarget({
      target: order,
      plannedNextOrder: ["entry-kept", "entry-stale"],
      plannedClosedEntryIds: [],
      upsertEntryIds: new Set(["entry-kept"]),
      hasEntry: (entryId) => entryId === "entry-kept",
    });
    const retainedEntryIds = new Set(rebased.nextOrder);

    const mappingPlan = planRevalidatedMappingMutations({
      groupId: "group-1",
      existingMappings: [
        { tabEntryId: "entry-kept", browserTabId: 11, groupId: "group-1" },
        { tabEntryId: "entry-stale", browserTabId: 22, groupId: "group-1" },
      ],
      plannedTabUpserts: [
        {
          browserTabId: 11,
          entryId: "entry-kept",
          url: "https://example.com/kept",
          title: "Kept",
          pinned: false,
          createdAt: 1,
          needsUpsert: true,
        },
        {
          browserTabId: 22,
          entryId: "entry-stale",
          url: "https://example.com/stale",
          title: "Stale",
          pinned: false,
          createdAt: 1,
          needsUpsert: false,
        },
      ].filter((entry) => retainedEntryIds.has(entry.entryId)),
    });

    expect(rebased).toEqual({
      nextOrder: ["entry-kept"],
      closedEntryIds: [],
    });
    expect(mappingPlan).toEqual({
      mappingPuts: [],
      removedEntryIds: ["entry-stale"],
    });
  });

  it("drops stale mapping puts for entries the live Yjs rebase excludes", () => {
    const doc = new Y.Doc();
    const order = doc.getArray<string>("order");
    order.insert(0, ["entry-old"]);

    const rebased = rebaseReconcileOrderStateForTarget({
      target: order,
      plannedNextOrder: ["entry-new"],
      plannedClosedEntryIds: ["entry-old"],
      upsertEntryIds: new Set(),
      hasEntry: () => false,
    });
    const retainedEntryIds = new Set(rebased.nextOrder);
    const mappingPlan = planRevalidatedMappingMutations({
      groupId: "group-1",
      existingMappings: [{ tabEntryId: "entry-old", browserTabId: 44, groupId: "group-1" }],
      plannedTabUpserts: [
        {
          browserTabId: 55,
          entryId: "entry-new",
          url: "https://example.com/new",
          title: "New",
          pinned: false,
          createdAt: 1,
          needsUpsert: false,
        },
      ].filter((entry) => retainedEntryIds.has(entry.entryId)),
    });

    expect(rebased).toEqual({
      nextOrder: [],
      closedEntryIds: [],
    });
    expect(mappingPlan).toEqual({
      mappingPuts: [],
      removedEntryIds: ["entry-old"],
    });
  });
});
