import { useLiveQuery } from "dexie-react-hooks";
import { useSyncExternalStore } from "react";
import {
  db,
  getAppSettings,
  getLatestTabGroupSnapshot,
  getAllWorkspaces,
  getRecentWorkspaceVisits,
  getWindowMapping,
  getWindowMappingByBrowserId,
  searchWorkspaceVisits,
  countTabGroupSnapshots,
  getTabGroupSnapshots,
  getTabEntriesForGroup,
  getTabGroupsForWorkspace,
  getWorkspaceStats,
  getWorkspaceStatsByWorkspaceIds,
  type TabGroupRecord,
  type WorkspaceRecord,
} from "./db";
import type { TabGroupSnapshot, WorkspaceVisit } from "@tabber/shared";
import type { AppSettings } from "./db";
import { subscribeDbInvalidated } from "./dbBroadcast";

let invalidationVersion = 0;
const invalidationListeners = new Set<() => void>();
let invalidationUnsubscribe: (() => void) | null = null;

function ensureInvalidationSubscription(): void {
  if (invalidationUnsubscribe) return;
  invalidationUnsubscribe = subscribeDbInvalidated(() => {
    invalidationVersion += 1;
    for (const listener of invalidationListeners) listener();
  });
}

function subscribeInvalidation(listener: () => void): () => void {
  ensureInvalidationSubscription();
  invalidationListeners.add(listener);
  return () => {
    invalidationListeners.delete(listener);
    if (invalidationListeners.size === 0 && invalidationUnsubscribe) {
      invalidationUnsubscribe();
      invalidationUnsubscribe = null;
    }
  };
}

function getInvalidationSnapshot(): number {
  return invalidationVersion;
}

function useDbInvalidationTick(): number {
  return useSyncExternalStore(subscribeInvalidation, getInvalidationSnapshot, getInvalidationSnapshot);
}

/**
 * Hook to get app-wide settings stored in IndexedDB
 */
export function useAppSettings(): AppSettings | undefined {
  const tick = useDbInvalidationTick();
  return useLiveQuery(() => getAppSettings({ allowCache: false }), [tick]);
}

/**
 * Hook to get all non-archived workspaces
 */
export function useWorkspaces(): WorkspaceRecord[] | undefined {
  const tick = useDbInvalidationTick();
  return useLiveQuery(() => getAllWorkspaces(), [tick]);
}

/**
 * Hook to get a single workspace by ID
 */
export function useWorkspace(id: string | undefined): WorkspaceRecord | undefined {
  const tick = useDbInvalidationTick();
  return useLiveQuery(() => (id ? db.workspaces.get(id) : undefined), [id, tick]);
}

/**
 * Hook to get all tab groups for a workspace
 */
export function useTabGroups(workspaceId: string | undefined): TabGroupRecord[] | undefined {
  const tick = useDbInvalidationTick();
  return useLiveQuery(
    () => (workspaceId ? getTabGroupsForWorkspace(workspaceId) : undefined),
    [workspaceId, tick]
  );
}

/**
 * Hook to get a single tab group by ID
 */
export function useTabGroup(id: string | undefined): TabGroupRecord | undefined {
  const tick = useDbInvalidationTick();
  return useLiveQuery(() => (id ? db.tabGroups.get(id) : undefined), [id, tick]);
}

/**
 * Hook to get all tab entries for a group
 */
export function useTabEntries(groupId: string | undefined) {
  const tick = useDbInvalidationTick();
  return useLiveQuery(
    () => (groupId ? getTabEntriesForGroup(groupId) : undefined),
    [groupId, tick]
  );
}

/**
 * Hook to get workspace statistics
 */
export function useWorkspaceStats(workspaceId: string | undefined) {
  const tick = useDbInvalidationTick();
  return useLiveQuery(
    () => (workspaceId ? getWorkspaceStats(workspaceId) : undefined),
    [workspaceId, tick]
  );
}

/**
 * Hook to get all workspaces with their stats
 */
export function useWorkspacesWithStats() {
  const workspaces = useWorkspaces();
  const tick = useDbInvalidationTick();

  return useLiveQuery(async () => {
    if (!workspaces) return undefined;

    const statsByWorkspaceId = await getWorkspaceStatsByWorkspaceIds(workspaces.map((workspace) => workspace.id));
    const results = workspaces.map((workspace) => {
      const stats = statsByWorkspaceId.get(workspace.id) ?? { groupCount: 0, tabCount: 0 };
      return { ...workspace, ...stats };
    });

    return results;
  }, [workspaces, tick]);
}

/**
 * Hook to get the window mapping (linked group) for a browser window id
 */
export function useWindowMappingByBrowserId(browserWindowId: number | undefined) {
  const tick = useDbInvalidationTick();
  return useLiveQuery(
    () => (browserWindowId ? getWindowMappingByBrowserId(browserWindowId) : undefined),
    [browserWindowId, tick]
  );
}

export function useWindowMapping(groupId: string | undefined) {
  const tick = useDbInvalidationTick();
  return useLiveQuery(() => (groupId ? getWindowMapping(groupId) : undefined), [groupId, tick]);
}

/**
 * Hook to get recent/searchable workspace history
 */
export function useWorkspaceVisits(params: {
  workspaceId: string | undefined;
  query: string;
  limit?: number;
}): WorkspaceVisit[] | undefined {
  const tick = useDbInvalidationTick();
  return useLiveQuery(async () => {
    if (!params.workspaceId) return undefined;
    const q = params.query.trim();
    if (!q) return getRecentWorkspaceVisits(params.workspaceId, params.limit ?? 30);
    return searchWorkspaceVisits({ workspaceId: params.workspaceId, query: q, limit: params.limit ?? 50 });
  }, [params.workspaceId, params.query, params.limit, tick]);
}

export function useLatestSnapshot(groupId: string | undefined): TabGroupSnapshot | undefined {
  const tick = useDbInvalidationTick();
  return useLiveQuery(() => (groupId ? getLatestTabGroupSnapshot(groupId) : undefined), [groupId, tick]);
}

export function useSnapshotCount(groupId: string | undefined): number | undefined {
  const tick = useDbInvalidationTick();
  return useLiveQuery(() => (groupId ? countTabGroupSnapshots(groupId) : undefined), [groupId, tick]);
}

export function useTabGroupSnapshots(groupId: string | undefined, limit = 25): TabGroupSnapshot[] | undefined {
  const tick = useDbInvalidationTick();
  return useLiveQuery(() => (groupId ? getTabGroupSnapshots(groupId, limit) : undefined), [groupId, limit, tick]);
}
