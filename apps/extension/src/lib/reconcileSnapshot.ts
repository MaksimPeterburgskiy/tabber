export interface ReconcileSnapshotEntry {
  url: string;
  title: string;
  favicon?: string;
  pinned?: boolean;
}

export interface ReconcileSnapshotTab {
  url: string;
  title: string;
  favicon?: string;
  pinned: boolean;
  position: number;
}

export function resolveSnapshotOrderForReconcile(params: {
  hasDocChanges: boolean;
  liveOrder: readonly string[];
  rebasedOrder: readonly string[];
}): string[] {
  return params.hasDocChanges ? [...params.rebasedOrder] : [...params.liveOrder];
}

export function buildSnapshotTabsFromOrder(params: {
  order: readonly string[];
  getEntry: (entryId: string) => ReconcileSnapshotEntry | undefined;
}): ReconcileSnapshotTab[] {
  const snapshotTabs: ReconcileSnapshotTab[] = [];

  for (const entryId of params.order) {
    const entry = params.getEntry(entryId);
    if (!entry) {
      continue;
    }

    snapshotTabs.push({
      url: entry.url,
      title: entry.title,
      favicon: entry.favicon,
      pinned: entry.pinned ?? false,
      position: snapshotTabs.length,
    });
  }

  return snapshotTabs;
}

export function shouldCreatePeriodicSnapshot(params: {
  snapshotsEnabled: boolean;
  syncedTabCount: number;
  timestamp: number;
  latestSnapshotCreatedAt?: number | null;
  snapshotIntervalMs: number;
}): boolean {
  if (!params.snapshotsEnabled || params.syncedTabCount === 0) {
    return false;
  }

  return (
    params.latestSnapshotCreatedAt == null ||
    params.timestamp - params.latestSnapshotCreatedAt >= params.snapshotIntervalMs
  );
}

export function shouldPersistPeriodicSnapshotForSyncWindow(params: {
  snapshotDue: boolean;
  hasDocChanges: boolean;
  hasMappingChanges: boolean;
  liveSyncedTabCount: number;
}): boolean {
  if (!params.snapshotDue) {
    return false;
  }

  if (params.liveSyncedTabCount === 0) {
    return false;
  }

  return params.hasDocChanges || !params.hasMappingChanges;
}

export function isSyncWindowNoOp(params: {
  hasDocChanges: boolean;
  hasMappingChanges: boolean;
  shouldSnapshot: boolean;
}): boolean {
  return !params.hasDocChanges && !params.hasMappingChanges && !params.shouldSnapshot;
}
