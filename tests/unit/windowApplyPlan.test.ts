import { describe, expect, it } from "vitest";
import { planWindowApply } from "../../apps/extension/src/lib/windowApplyPlan";

describe("planWindowApply", () => {
  it("detects a true no-op apply", () => {
    const plan = planWindowApply({
      groupId: "group-1",
      desiredEntries: [{ id: "entry-a", url: "https://example.com/a", pinned: false }],
      existingMappings: [{ tabEntryId: "entry-a", browserTabId: 1, groupId: "group-1" }],
      initialSyncableTabs: [{ browserTabId: 1, index: 0, url: "https://example.com/a", pinned: false }],
    });

    expect(plan.noOp).toBe(true);
    expect(plan.counts).toEqual({
      creates: 0,
      removes: 0,
      updates: 0,
      moves: 0,
      mappingRepairs: 0,
    });
  });

  it("counts create/remove/update work", () => {
    const plan = planWindowApply({
      groupId: "group-1",
      desiredEntries: [{ id: "entry-a", url: "https://example.com/a-next", pinned: true }],
      existingMappings: [{ tabEntryId: "entry-a", browserTabId: 1, groupId: "group-1" }],
      initialSyncableTabs: [
        { browserTabId: 1, index: 0, url: "https://example.com/a", pinned: false },
        { browserTabId: 2, index: 1, url: "https://example.com/remove", pinned: false },
      ],
    });

    expect(plan.noOp).toBe(false);
    expect(plan.counts.removes).toBe(1);
    expect(plan.counts.updates).toBe(1);
    expect(plan.counts.moves).toBe(1);
  });

  it("does not count move work for url-only updates", () => {
    const plan = planWindowApply({
      groupId: "group-1",
      desiredEntries: [{ id: "entry-a", url: "https://example.com/a-next", pinned: false }],
      existingMappings: [{ tabEntryId: "entry-a", browserTabId: 1, groupId: "group-1" }],
      initialSyncableTabs: [{ browserTabId: 1, index: 0, url: "https://example.com/a", pinned: false }],
    });

    expect(plan.noOp).toBe(false);
    expect(plan.counts.updates).toBe(1);
    expect(plan.counts.moves).toBe(0);
  });

  it("repairs reused mappings with the caller group id", () => {
    const plan = planWindowApply({
      groupId: "group-1",
      desiredEntries: [{ id: "entry-a", url: "https://example.com/a", pinned: false }],
      existingMappings: [],
      initialSyncableTabs: [{ browserTabId: 42, index: 0, url: "https://example.com/a", pinned: false }],
    });

    expect(plan.mappingPuts).toEqual([{ tabEntryId: "entry-a", browserTabId: 42, groupId: "group-1" }]);
  });

  it("reuses a mapped blank replacement tab and schedules a navigation to the desired url", () => {
    const plan = planWindowApply({
      groupId: "group-1",
      desiredEntries: [{ id: "entry-a", url: "https://example.com/a", pinned: false }],
      existingMappings: [{ tabEntryId: "entry-a", browserTabId: 55, groupId: "group-1" }],
      initialSyncableTabs: [],
      retainedMappedTabsWithoutUrl: [{ browserTabId: 55, index: 0, url: undefined, pinned: false }],
    });

    expect(Array.from(plan.assignedTabIdByEntryId.entries())).toEqual([["entry-a", 55]]);
    expect(plan.createEntries).toEqual([]);
    expect(plan.toRemoveTabIds).toEqual([]);
    expect(plan.updates).toEqual([{ tabId: 55, url: "https://example.com/a" }]);
    expect(plan.noOp).toBe(false);
  });

  it("counts move work when a retained blank mapped tab needs to move ahead of a syncable tab", () => {
    const plan = planWindowApply({
      groupId: "group-1",
      desiredEntries: [
        { id: "entry-replacement", url: "https://example.com/replacement", pinned: false },
        { id: "entry-existing", url: "https://example.com/existing", pinned: false },
      ],
      existingMappings: [
        { tabEntryId: "entry-replacement", browserTabId: 55, groupId: "group-1" },
        { tabEntryId: "entry-existing", browserTabId: 77, groupId: "group-1" },
      ],
      initialSyncableTabs: [{ browserTabId: 77, index: 0, url: "https://example.com/existing", pinned: false }],
      retainedMappedTabsWithoutUrl: [
        { browserTabId: 55, index: 1, url: undefined, pinned: false },
      ],
    });

    expect(Array.from(plan.assignedTabIdByEntryId.entries())).toEqual([
      ["entry-replacement", 55],
      ["entry-existing", 77],
    ]);
    expect(plan.updates).toEqual([{ tabId: 55, url: "https://example.com/replacement" }]);
    expect(plan.counts.moves).toBe(1);
    expect(plan.noOp).toBe(false);
  });

  it("counts separate pinned and unpinned move batches when apply work is needed", () => {
    const plan = planWindowApply({
      groupId: "group-1",
      desiredEntries: [
        { id: "entry-a", url: "https://example.com/a", pinned: true },
        { id: "entry-b", url: "https://example.com/b", pinned: false },
      ],
      existingMappings: [
        { tabEntryId: "entry-a", browserTabId: 1, groupId: "group-1" },
        { tabEntryId: "entry-b", browserTabId: 2, groupId: "group-1" },
      ],
      initialSyncableTabs: [
        { browserTabId: 1, index: 0, url: "https://example.com/a", pinned: false },
        { browserTabId: 2, index: 1, url: "https://example.com/b", pinned: false },
      ],
    });

    expect(plan.noOp).toBe(false);
    expect(plan.counts.updates).toBe(1);
    expect(plan.counts.moves).toBe(2);
  });
});
