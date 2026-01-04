import { useLiveQuery } from "dexie-react-hooks";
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
  type TabGroupRecord,
  type WorkspaceRecord,
} from "./db";
import type { TabGroupSnapshot, WorkspaceVisit } from "@tabber/shared";
import type { AppSettings } from "./db";

/**
 * Hook to get app-wide settings stored in IndexedDB
 */
export function useAppSettings(): AppSettings | undefined {
  return useLiveQuery(() => getAppSettings({ allowCache: false }));
}

/**
 * Hook to get all non-archived workspaces
 */
export function useWorkspaces(): WorkspaceRecord[] | undefined {
  return useLiveQuery(() => getAllWorkspaces());
}

/**
 * Hook to get a single workspace by ID
 */
export function useWorkspace(id: string | undefined): WorkspaceRecord | undefined {
  return useLiveQuery(() => (id ? db.workspaces.get(id) : undefined), [id]);
}

/**
 * Hook to get all tab groups for a workspace
 */
export function useTabGroups(workspaceId: string | undefined): TabGroupRecord[] | undefined {
  return useLiveQuery(
    () => (workspaceId ? getTabGroupsForWorkspace(workspaceId) : undefined),
    [workspaceId]
  );
}

/**
 * Hook to get a single tab group by ID
 */
export function useTabGroup(id: string | undefined): TabGroupRecord | undefined {
  return useLiveQuery(() => (id ? db.tabGroups.get(id) : undefined), [id]);
}

/**
 * Hook to get all tab entries for a group
 */
export function useTabEntries(groupId: string | undefined) {
  return useLiveQuery(
    () => (groupId ? getTabEntriesForGroup(groupId) : undefined),
    [groupId]
  );
}

/**
 * Hook to get workspace statistics
 */
export function useWorkspaceStats(workspaceId: string | undefined) {
  return useLiveQuery(
    () => (workspaceId ? getWorkspaceStats(workspaceId) : undefined),
    [workspaceId]
  );
}

/**
 * Hook to get all workspaces with their stats
 */
export function useWorkspacesWithStats() {
  const workspaces = useWorkspaces();

  return useLiveQuery(async () => {
    if (!workspaces) return undefined;

    const results = await Promise.all(
      workspaces.map(async (workspace) => {
        const stats = await getWorkspaceStats(workspace.id);
        return { ...workspace, ...stats };
      })
    );

    return results;
  }, [workspaces]);
}

/**
 * Hook to get the window mapping (linked group) for a browser window id
 */
export function useWindowMappingByBrowserId(browserWindowId: number | undefined) {
  return useLiveQuery(
    () => (browserWindowId ? getWindowMappingByBrowserId(browserWindowId) : undefined),
    [browserWindowId]
  );
}

export function useWindowMapping(groupId: string | undefined) {
  return useLiveQuery(() => (groupId ? getWindowMapping(groupId) : undefined), [groupId]);
}

/**
 * Hook to get recent/searchable workspace history
 */
export function useWorkspaceVisits(params: {
  workspaceId: string | undefined;
  query: string;
  limit?: number;
}): WorkspaceVisit[] | undefined {
  return useLiveQuery(async () => {
    if (!params.workspaceId) return undefined;
    const q = params.query.trim();
    if (!q) return getRecentWorkspaceVisits(params.workspaceId, params.limit ?? 30);
    return searchWorkspaceVisits({ workspaceId: params.workspaceId, query: q, limit: params.limit ?? 50 });
  }, [params.workspaceId, params.query, params.limit]);
}

export function useLatestSnapshot(groupId: string | undefined): TabGroupSnapshot | undefined {
  return useLiveQuery(() => (groupId ? getLatestTabGroupSnapshot(groupId) : undefined), [groupId]);
}

export function useSnapshotCount(groupId: string | undefined): number | undefined {
  return useLiveQuery(() => (groupId ? countTabGroupSnapshots(groupId) : undefined), [groupId]);
}

export function useTabGroupSnapshots(groupId: string | undefined, limit = 25): TabGroupSnapshot[] | undefined {
  return useLiveQuery(() => (groupId ? getTabGroupSnapshots(groupId, limit) : undefined), [groupId, limit]);
}
