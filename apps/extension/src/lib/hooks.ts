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
  getTabEntriesForGroups,
  getTabGroupsForWorkspace,
  getWorkspaceStats,
  getWindowMappingsForGroups,
  countTabGroupSnapshotsBatch,
  getWorkspaceStatsByWorkspaceIds,
  type TabGroupRecord,
  type WorkspaceRecord,
  type WindowMapping,
} from "./db";
import type { TabEntry, TabGroupSnapshot, WorkspaceVisit } from "@tabber/shared";
import type { AppSettings } from "./db";
import { subscribeDbInvalidated, type DbInvalidatedMessage } from "./dbBroadcast";

let invalidationVersion = 0;
const invalidationListeners = new Set<{
  listener: () => void;
  shouldInvalidate: (message: DbInvalidatedMessage) => boolean;
}>();
let invalidationUnsubscribe: (() => void) | null = null;

function ensureInvalidationSubscription(): void {
  if (invalidationUnsubscribe) return;
  invalidationUnsubscribe = subscribeDbInvalidated((message) => {
    invalidationVersion += 1;
    for (const subscription of invalidationListeners) {
      if (subscription.shouldInvalidate(message)) subscription.listener();
    }
  });
}

function subscribeInvalidation(
  shouldInvalidate: (message: DbInvalidatedMessage) => boolean,
  listener: () => void
): () => void {
  ensureInvalidationSubscription();
  const subscription = { listener, shouldInvalidate };
  invalidationListeners.add(subscription);
  return () => {
    invalidationListeners.delete(subscription);
    if (invalidationListeners.size === 0 && invalidationUnsubscribe) {
      invalidationUnsubscribe();
      invalidationUnsubscribe = null;
    }
  };
}

function getInvalidationSnapshot(): number {
  return invalidationVersion;
}

function useDbInvalidationTick(shouldInvalidate: (message: DbInvalidatedMessage) => boolean): number {
  return useSyncExternalStore(
    (listener) => subscribeInvalidation(shouldInvalidate, listener),
    getInvalidationSnapshot,
    getInvalidationSnapshot
  );
}

const settingsInvalidation = (message: DbInvalidatedMessage): boolean => message.scope === "settings";

const rootInvalidation = (message: DbInvalidatedMessage): boolean =>
  message.scope === "root" || message.scope === "settings";

const mappingInvalidation = (message: DbInvalidatedMessage): boolean =>
  message.scope === "root" || message.scope === "workspace" || message.scope === "group";

function workspaceInvalidation(workspaceId: string | undefined): (message: DbInvalidatedMessage) => boolean {
  return (message) =>
    message.scope === "root" ||
    message.scope === "settings" ||
    (workspaceId !== undefined &&
      (message.workspaceId === undefined || message.workspaceId === workspaceId) &&
      (message.scope === "workspace" || message.scope === "group" || message.scope === "tab" || message.scope === "history"));
}

function groupInvalidation(groupId: string | undefined): (message: DbInvalidatedMessage) => boolean {
  return (message) => {
    if (!groupId) return message.scope === "root";
    if (message.scope === "root" || message.scope === "settings") return true;
    if (message.groupId === groupId) return true;
    if (message.affectedGroupIds?.includes(groupId)) return true;
    return message.scope === "workspace" && !message.groupId && !message.affectedGroupIds;
  };
}

/**
 * Hook to get app-wide settings stored in IndexedDB
 */
export function useAppSettings(): AppSettings | undefined {
  const tick = useDbInvalidationTick(settingsInvalidation);
  return useLiveQuery(() => getAppSettings({ allowCache: false }), [tick]);
}

/**
 * Hook to get all non-archived workspaces
 */
export function useWorkspaces(): WorkspaceRecord[] | undefined {
  const tick = useDbInvalidationTick(rootInvalidation);
  return useLiveQuery(() => getAllWorkspaces(), [tick]);
}

/**
 * Hook to get a single workspace by ID
 */
export function useWorkspace(id: string | undefined): WorkspaceRecord | undefined {
  const tick = useDbInvalidationTick(workspaceInvalidation(id));
  return useLiveQuery(() => (id ? db.workspaces.get(id) : undefined), [id, tick]);
}

/**
 * Hook to get all tab groups for a workspace
 */
export function useTabGroups(workspaceId: string | undefined): TabGroupRecord[] | undefined {
  const tick = useDbInvalidationTick(workspaceInvalidation(workspaceId));
  return useLiveQuery(
    () => (workspaceId ? getTabGroupsForWorkspace(workspaceId) : undefined),
    [workspaceId, tick]
  );
}

/**
 * Hook to get a single tab group by ID
 */
export function useTabGroup(id: string | undefined): TabGroupRecord | undefined {
  const tick = useDbInvalidationTick(groupInvalidation(id));
  return useLiveQuery(() => (id ? db.tabGroups.get(id) : undefined), [id, tick]);
}

/**
 * Hook to get all tab entries for a group
 */
export function useTabEntries(groupId: string | undefined) {
  const tick = useDbInvalidationTick(groupInvalidation(groupId));
  return useLiveQuery(
    () => (groupId ? getTabEntriesForGroup(groupId) : undefined),
    [groupId, tick]
  );
}

export function useTabEntriesByGroup(groupIds: string[] | undefined): Record<string, TabEntry[]> | undefined {
  const key = (groupIds ?? []).join("|");
  const tick = useDbInvalidationTick((message) => {
    if (!groupIds || groupIds.length === 0) return message.scope === "root";
    return groupIds.some((groupId) => groupInvalidation(groupId)(message));
  });
  return useLiveQuery(() => (groupIds ? getTabEntriesForGroups(groupIds) : undefined), [key, tick]);
}

/**
 * Hook to get workspace statistics
 */
export function useWorkspaceStats(workspaceId: string | undefined) {
  const tick = useDbInvalidationTick(workspaceInvalidation(workspaceId));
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
  const workspaceIds = workspaces?.map((workspace) => workspace.id) ?? [];
  const workspaceKey = workspaceIds.join("|");
  const tick = useDbInvalidationTick((message) => {
    if (!workspaces) return rootInvalidation(message);
    if (rootInvalidation(message)) return true;
    return workspaceIds.some((workspaceId) => workspaceInvalidation(workspaceId)(message));
  });

  return useLiveQuery(async () => {
    if (!workspaces) return undefined;

    const statsByWorkspaceId = await getWorkspaceStatsByWorkspaceIds(workspaces.map((workspace) => workspace.id));
    return workspaces.map((workspace) => {
      const stats = statsByWorkspaceId.get(workspace.id) ?? { groupCount: 0, tabCount: 0 };
      return { ...workspace, ...stats };
    });
  }, [workspaces, workspaceKey, tick]);
}

/**
 * Hook to get the window mapping (linked group) for a browser window id
 */
export function useWindowMappingByBrowserId(browserWindowId: number | undefined) {
  const tick = useDbInvalidationTick(mappingInvalidation);
  return useLiveQuery(
    () => (browserWindowId ? getWindowMappingByBrowserId(browserWindowId) : undefined),
    [browserWindowId, tick]
  );
}

export function useWindowMapping(groupId: string | undefined) {
  const tick = useDbInvalidationTick(groupInvalidation(groupId));
  return useLiveQuery(() => (groupId ? getWindowMapping(groupId) : undefined), [groupId, tick]);
}

export function useWindowMappings(groupIds: string[] | undefined): Record<string, WindowMapping> | undefined {
  const key = (groupIds ?? []).join("|");
  const tick = useDbInvalidationTick((message) => {
    if (!groupIds || groupIds.length === 0) return message.scope === "root";
    return groupIds.some((groupId) => groupInvalidation(groupId)(message));
  });
  return useLiveQuery(() => (groupIds ? getWindowMappingsForGroups(groupIds) : undefined), [key, tick]);
}

/**
 * Hook to get recent/searchable workspace history
 */
export function useWorkspaceVisits(params: {
  workspaceId: string | undefined;
  query: string;
  limit?: number;
}): WorkspaceVisit[] | undefined {
  const tick = useDbInvalidationTick(workspaceInvalidation(params.workspaceId));
  return useLiveQuery(async () => {
    if (!params.workspaceId) return undefined;
    const q = params.query.trim();
    if (!q) return getRecentWorkspaceVisits(params.workspaceId, params.limit ?? 30);
    return searchWorkspaceVisits({ workspaceId: params.workspaceId, query: q, limit: params.limit ?? 50 });
  }, [params.workspaceId, params.query, params.limit, tick]);
}

export function useLatestSnapshot(groupId: string | undefined): TabGroupSnapshot | undefined {
  const tick = useDbInvalidationTick(groupInvalidation(groupId));
  return useLiveQuery(() => (groupId ? getLatestTabGroupSnapshot(groupId) : undefined), [groupId, tick]);
}

export function useSnapshotCount(groupId: string | undefined): number | undefined {
  const tick = useDbInvalidationTick(groupInvalidation(groupId));
  return useLiveQuery(() => (groupId ? countTabGroupSnapshots(groupId) : undefined), [groupId, tick]);
}

export function useTabGroupSnapshots(groupId: string | undefined, limit = 25): TabGroupSnapshot[] | undefined {
  const tick = useDbInvalidationTick(groupInvalidation(groupId));
  return useLiveQuery(() => (groupId ? getTabGroupSnapshots(groupId, limit) : undefined), [groupId, limit, tick]);
}

export function useSnapshotCounts(groupIds: string[] | undefined): Record<string, number> | undefined {
  const key = (groupIds ?? []).join("|");
  const tick = useDbInvalidationTick((message) => {
    if (!groupIds || groupIds.length === 0) return message.scope === "root";
    return groupIds.some((groupId) => groupInvalidation(groupId)(message));
  });
  return useLiveQuery(() => (groupIds ? countTabGroupSnapshotsBatch(groupIds) : undefined), [key, tick]);
}
