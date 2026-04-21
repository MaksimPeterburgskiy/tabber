import { describe, expect, it } from "vitest";
import { planTabGroupReconcile } from "../../apps/extension/src/lib/reconcilePlan";

describe("planTabGroupReconcile", () => {
  it("reuses stable ids and preserves remote-only trailing entries", () => {
    const plan = planTabGroupReconcile({
      browserTabs: [
        {
          browserTabId: 1,
          url: "https://example.com/a",
          title: "A",
          pinned: false,
        },
      ],
      previousOrder: ["entry-a", "entry-remote"],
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
        [
          "entry-remote",
          {
            id: "entry-remote",
            groupId: "group-1",
            url: "https://example.com/remote",
            title: "Remote",
            createdAt: 2,
          },
        ],
      ]),
      existingMappings: [{ tabEntryId: "entry-a", browserTabId: 1, groupId: "group-1" }],
      groupId: "group-1",
      timestamp: 10,
      generateId: () => "generated",
    });

    expect(plan.nextOrder).toEqual(["entry-a", "entry-remote"]);
    expect(plan.counts.stableIdReuses).toBe(1);
    expect(plan.counts.generatedIds).toBe(0);
  });

  it("detects closed mapped tabs", () => {
    const plan = planTabGroupReconcile({
      browserTabs: [],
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
      existingMappings: [{ tabEntryId: "entry-a", browserTabId: 11, groupId: "group-1" }],
      groupId: "group-1",
      timestamp: 10,
      generateId: () => "generated",
    });

    expect(plan.closedEntryIds).toEqual(["entry-a"]);
    expect(plan.removedEntryIds).toEqual(["entry-a"]);
  });

  it("removes stale mappings when a browser tab is remapped to a different entry", () => {
    const plan = planTabGroupReconcile({
      browserTabs: [
        {
          browserTabId: 1,
          url: "https://example.com/a",
          title: "A",
          pinned: false,
        },
      ],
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
      existingMappings: [{ tabEntryId: "stale-entry", browserTabId: 1, groupId: "group-1" }],
      groupId: "group-1",
      timestamp: 10,
      generateId: () => "generated",
    });

    expect(plan.mappingPuts).toEqual([
      {
        tabEntryId: "entry-a",
        browserTabId: 1,
        groupId: "group-1",
      },
    ]);
    expect(plan.removedEntryIds).toEqual(["stale-entry"]);
  });

  it("does not delete a reused entry when a closed tab is replaced by a new tab with the same url", () => {
    const plan = planTabGroupReconcile({
      browserTabs: [
        {
          browserTabId: 2,
          url: "https://example.com/a",
          title: "A (new tab)",
          pinned: false,
        },
      ],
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
      existingMappings: [{ tabEntryId: "entry-a", browserTabId: 1, groupId: "group-1" }],
      groupId: "group-1",
      timestamp: 10,
      generateId: () => "generated",
    });

    expect(plan.nextOrder).toEqual(["entry-a"]);
    expect(plan.mappingPuts).toEqual([
      {
        tabEntryId: "entry-a",
        browserTabId: 2,
        groupId: "group-1",
      },
    ]);
    expect(plan.closedEntryIds).toEqual([]);
    expect(plan.removedEntryIds).toEqual([]);
  });
});
