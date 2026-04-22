import { describe, expect, it } from "vitest";
import {
  buildSnapshotTabsFromOrder,
  isSyncWindowNoOp,
  resolveSnapshotOrderForReconcile,
  shouldCreatePeriodicSnapshot,
  shouldPersistPeriodicSnapshotForSyncWindow,
} from "../../apps/extension/src/lib/reconcileSnapshot";

describe("buildSnapshotTabsFromOrder", () => {
  it("builds snapshot tabs from rebased shared order so remote-only entries are preserved", () => {
    const entries = new Map([
      [
        "entry-a",
        {
          url: "https://example.com/a",
          title: "A",
          pinned: false,
        },
      ],
      [
        "entry-remote",
        {
          url: "https://example.com/remote",
          title: "Remote",
          pinned: true,
        },
      ],
      [
        "entry-c",
        {
          url: "https://example.com/c",
          title: "C",
          pinned: false,
        },
      ],
    ]);

    const snapshotTabs = buildSnapshotTabsFromOrder({
      order: ["entry-a", "entry-remote", "entry-c"],
      getEntry: (entryId) => entries.get(entryId),
    });

    expect(snapshotTabs).toEqual([
      {
        url: "https://example.com/a",
        title: "A",
        pinned: false,
        position: 0,
      },
      {
        url: "https://example.com/remote",
        title: "Remote",
        pinned: true,
        position: 1,
      },
      {
        url: "https://example.com/c",
        title: "C",
        pinned: false,
        position: 2,
      },
    ]);
  });

  it("skips missing entries without leaving position gaps", () => {
    const snapshotTabs = buildSnapshotTabsFromOrder({
      order: ["entry-a", "entry-missing", "entry-b"],
      getEntry: (entryId) =>
        entryId === "entry-missing"
          ? undefined
          : {
              url: `https://example.com/${entryId}`,
              title: entryId,
              pinned: false,
            },
    });

    expect(snapshotTabs.map((tab) => tab.position)).toEqual([0, 1]);
    expect(snapshotTabs.map((tab) => tab.title)).toEqual(["entry-a", "entry-b"]);
  });
});

describe("resolveSnapshotOrderForReconcile", () => {
  it("prefers the live shared order when reconcile work only repairs mappings", () => {
    expect(
      resolveSnapshotOrderForReconcile({
        hasDocChanges: false,
        liveOrder: ["entry-remote", "entry-b", "entry-a"],
        rebasedOrder: ["entry-a", "entry-b"],
      })
    ).toEqual(["entry-remote", "entry-b", "entry-a"]);
  });

  it("keeps the rebased order when this reconcile is about to write doc changes", () => {
    expect(
      resolveSnapshotOrderForReconcile({
        hasDocChanges: true,
        liveOrder: ["entry-b", "entry-a"],
        rebasedOrder: ["entry-a", "entry-b"],
      })
    ).toEqual(["entry-a", "entry-b"]);
  });
});

describe("shouldCreatePeriodicSnapshot", () => {
  it("returns true for a stable group when the snapshot interval has elapsed", () => {
    const shouldSnapshot = shouldCreatePeriodicSnapshot({
      snapshotsEnabled: true,
      syncedTabCount: 3,
      timestamp: 200_000,
      latestSnapshotCreatedAt: 100_000,
      snapshotIntervalMs: 60_000,
    });

    expect(shouldSnapshot).toBe(true);
  });

  it("returns false when snapshots are disabled or there are no synced tabs", () => {
    expect(
      shouldCreatePeriodicSnapshot({
        snapshotsEnabled: false,
        syncedTabCount: 3,
        timestamp: 200_000,
        latestSnapshotCreatedAt: 100_000,
        snapshotIntervalMs: 60_000,
      })
    ).toBe(false);

    expect(
      shouldCreatePeriodicSnapshot({
        snapshotsEnabled: true,
        syncedTabCount: 0,
        timestamp: 200_000,
        latestSnapshotCreatedAt: 100_000,
        snapshotIntervalMs: 60_000,
      })
    ).toBe(false);
  });
});

describe("isSyncWindowNoOp", () => {
  it("does not treat a due snapshot as a no-op reconcile", () => {
    expect(
      isSyncWindowNoOp({
        hasDocChanges: false,
        hasMappingChanges: false,
        shouldSnapshot: true,
      })
    ).toBe(false);
  });
});

describe("shouldPersistPeriodicSnapshotForSyncWindow", () => {
  it("skips interval snapshots during mapping-only bookkeeping reconciles", () => {
    expect(
      shouldPersistPeriodicSnapshotForSyncWindow({
        snapshotDue: true,
        hasDocChanges: false,
        hasMappingChanges: true,
        liveSyncedTabCount: 2,
      })
    ).toBe(false);
  });

  it("keeps due snapshots for stable no-op reconciles and real doc writes", () => {
    expect(
      shouldPersistPeriodicSnapshotForSyncWindow({
        snapshotDue: true,
        hasDocChanges: false,
        hasMappingChanges: false,
        liveSyncedTabCount: 2,
      })
    ).toBe(true);

    expect(
      shouldPersistPeriodicSnapshotForSyncWindow({
        snapshotDue: true,
        hasDocChanges: true,
        hasMappingChanges: true,
        liveSyncedTabCount: 2,
      })
    ).toBe(true);
  });

  it("skips interval snapshots when the current window has no live syncable tabs", () => {
    expect(
      shouldPersistPeriodicSnapshotForSyncWindow({
        snapshotDue: true,
        hasDocChanges: false,
        hasMappingChanges: false,
        liveSyncedTabCount: 0,
      })
    ).toBe(false);
  });

  it("still skips interval snapshots when retained replacement placeholders exist but no live syncable tabs remain", () => {
    expect(
      shouldPersistPeriodicSnapshotForSyncWindow({
        snapshotDue: true,
        hasDocChanges: true,
        hasMappingChanges: false,
        liveSyncedTabCount: 0,
      })
    ).toBe(false);
  });
});
