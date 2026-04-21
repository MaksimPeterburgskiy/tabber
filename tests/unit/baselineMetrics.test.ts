import { describe, expect, it } from "vitest";
import type { TabberDiagnosticsSnapshot } from "@tabber/shared";
import { filterSnapshotToWindow } from "../e2e/support/baselineMetrics";

function createSnapshot(overrides: Partial<TabberDiagnosticsSnapshot>): TabberDiagnosticsSnapshot {
  return {
    enabled: true,
    runId: "run-1",
    updatedAt: 0,
    droppedEvents: 0,
    counters: {},
    events: [],
    profiles: {},
    ...overrides,
  };
}

describe("filterSnapshotToWindow", () => {
  it("ignores dropped events that are provably older than the measured window", () => {
    const snapshot = createSnapshot({
      droppedEvents: 12,
      events: [
        {
          runId: "run-1",
          timestamp: 900,
          component: "extension",
          operation: "setup",
          status: "success",
        },
        {
          runId: "run-1",
          timestamp: 1_100,
          component: "extension",
          operation: "reconcile.run",
          status: "success",
        },
      ],
    });

    const filtered = filterSnapshotToWindow(snapshot, 1_000, 2_000);

    expect(filtered.droppedEvents).toBe(0);
    expect(filtered.events).toHaveLength(1);
  });

  it("retains dropped event counts when the measured window may be truncated", () => {
    const snapshot = createSnapshot({
      droppedEvents: 3,
      events: [
        {
          runId: "run-1",
          timestamp: 1_200,
          component: "extension",
          operation: "reconcile.run",
          status: "success",
        },
      ],
    });

    const filtered = filterSnapshotToWindow(snapshot, 1_000, 2_000);

    expect(filtered.droppedEvents).toBe(3);
  });
});
