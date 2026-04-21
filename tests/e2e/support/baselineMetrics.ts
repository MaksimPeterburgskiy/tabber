import type { TabberDiagnosticsSnapshot } from "@tabber/shared";
import { buildDiagnosticProfiles } from "../../../packages/shared/src/diagnosticProfiles";

function percentile(values: number[], p: number): number {
  if (values.length === 0) {
    throw new Error("Cannot calculate a percentile from an empty set of values.");
  }

  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[index];
}

export function filterSnapshotToWindow(
  snapshot: TabberDiagnosticsSnapshot,
  startedAt: number,
  finishedAt: number
): TabberDiagnosticsSnapshot {
  const events = snapshot.events.filter(
    (event) => event.timestamp >= startedAt && event.timestamp <= finishedAt
  );
  const counters: Record<string, number> = {};

  for (const event of events) {
    counters[`${event.operation}:${event.status}`] = (counters[`${event.operation}:${event.status}`] ?? 0) + 1;
    if (event.noOp) {
      counters[`${event.operation}:no-op`] = (counters[`${event.operation}:no-op`] ?? 0) + 1;
    }
  }

  const earliestRetainedTimestamp = snapshot.events.reduce(
    (earliest, event) => Math.min(earliest, event.timestamp),
    Number.POSITIVE_INFINITY
  );
  const droppedEvents = earliestRetainedTimestamp < startedAt ? 0 : snapshot.droppedEvents;

  return {
    ...snapshot,
    updatedAt: finishedAt,
    droppedEvents,
    counters,
    events,
    profiles: buildDiagnosticProfiles(events),
  };
}

export function collectMeasuredMetrics(
  scenarioName: string,
  snapshots: TabberDiagnosticsSnapshot[],
  extraMetrics: Record<string, number>
) {
  const droppedSnapshots = snapshots
    .map((snapshot, index) => ({ index, droppedEvents: snapshot.droppedEvents }))
    .filter((snapshot) => snapshot.droppedEvents > 0);
  if (droppedSnapshots.length > 0) {
    throw new Error(
      `Cannot evaluate ${scenarioName} metrics with dropped diagnostics events: ${droppedSnapshots
        .map((snapshot) => `snapshot-${snapshot.index}=${snapshot.droppedEvents}`)
        .join(", ")}`
    );
  }

  const reconcileDurations = snapshots.flatMap((snapshot) =>
    snapshot.events
      .filter((event) => event.operation === "reconcile.run" && typeof event.durationMs === "number")
      .map((event) => event.durationMs as number)
  );
  const applyPasses = snapshots.reduce(
    (count, snapshot) =>
      count +
      snapshot.events.filter((event) => event.operation === "apply.sync-window" && event.status === "success").length,
    0
  );
  const remoteChangeCount = snapshots.reduce(
    (count, snapshot) =>
      count +
      snapshot.events.filter((event) => {
        if (event.status !== "success") return false;
        if (event.operation === "sync.bootstrap") {
          return event.noOp !== true;
        }
        return (
          (event.operation === "materialize.workspace" || event.operation === "materialize.root") &&
          event.cause === "remote"
        );
      }).length,
    0
  );

  const metrics: Record<string, number> = {
    ...extraMetrics,
    maxApplyPassesPerRemoteChange:
      remoteChangeCount > 0 ? applyPasses / remoteChangeCount : applyPasses,
  };

  if (reconcileDurations.length > 0) {
    metrics.localReconcileP95Ms = percentile(reconcileDurations, 0.95);
  }

  return metrics;
}
