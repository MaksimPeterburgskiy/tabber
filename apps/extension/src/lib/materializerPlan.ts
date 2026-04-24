import type { TabberDocUpdateCause } from "./yjs";

export const DEFAULT_UPDATE_CAUSE: TabberDocUpdateCause = {
  source: "local-generic",
  applyToLinkedWindows: false,
};

export interface WorkspaceMaterializeInvalidation {
  rematerializeGroups: boolean;
  rematerializeAllTabs: boolean;
  dirtyTabGroupIds: Set<string>;
  dirtyTabEntryIds: Set<string>;
}

export function createWorkspaceMaterializeInvalidation(
  input?: Partial<{
    rematerializeGroups: boolean;
    rematerializeAllTabs: boolean;
    dirtyTabGroupIds: Iterable<string>;
    dirtyTabEntryIds: Iterable<string>;
  }>
): WorkspaceMaterializeInvalidation {
  return {
    rematerializeGroups: input?.rematerializeGroups ?? false,
    rematerializeAllTabs: input?.rematerializeAllTabs ?? false,
    dirtyTabGroupIds: new Set(input?.dirtyTabGroupIds ?? []),
    dirtyTabEntryIds: new Set(input?.dirtyTabEntryIds ?? []),
  };
}

export function mergeWorkspaceMaterializeInvalidation(
  current: WorkspaceMaterializeInvalidation | null | undefined,
  incoming: WorkspaceMaterializeInvalidation | null | undefined
): WorkspaceMaterializeInvalidation {
  const next = incoming ?? createWorkspaceMaterializeInvalidation();
  if (!current) {
    return createWorkspaceMaterializeInvalidation(next);
  }

  return createWorkspaceMaterializeInvalidation({
    rematerializeGroups: current.rematerializeGroups || next.rematerializeGroups,
    rematerializeAllTabs: current.rematerializeAllTabs || next.rematerializeAllTabs,
    dirtyTabGroupIds: [...current.dirtyTabGroupIds, ...next.dirtyTabGroupIds],
    dirtyTabEntryIds: [...current.dirtyTabEntryIds, ...next.dirtyTabEntryIds],
  });
}

export function hasWorkspaceMaterializeInvalidationWork(
  invalidation: WorkspaceMaterializeInvalidation | null | undefined
): boolean {
  if (!invalidation) return false;
  return (
    invalidation.rematerializeGroups ||
    invalidation.rematerializeAllTabs ||
    invalidation.dirtyTabGroupIds.size > 0 ||
    invalidation.dirtyTabEntryIds.size > 0
  );
}

export function describeWorkspaceMaterializeInvalidation(
  invalidation: WorkspaceMaterializeInvalidation | null | undefined
): { rematerializeGroups: number; rematerializeAllTabs: number; dirtyTabGroups: number; dirtyTabEntries: number } {
  if (!invalidation) {
    return {
      rematerializeGroups: 0,
      rematerializeAllTabs: 0,
      dirtyTabGroups: 0,
      dirtyTabEntries: 0,
    };
  }

  return {
    rematerializeGroups: invalidation.rematerializeGroups ? 1 : 0,
    rematerializeAllTabs: invalidation.rematerializeAllTabs ? 1 : 0,
    dirtyTabGroups: invalidation.dirtyTabGroupIds.size,
    dirtyTabEntries: invalidation.dirtyTabEntryIds.size,
  };
}

export function mergeMaterializerCause(
  current: TabberDocUpdateCause | null | undefined,
  incoming: TabberDocUpdateCause | null | undefined
): TabberDocUpdateCause {
  const next = incoming ?? DEFAULT_UPDATE_CAUSE;
  if (!current) return next;
  if (current.applyToLinkedWindows && !next.applyToLinkedWindows) return current;
  if (!current.applyToLinkedWindows && next.applyToLinkedWindows) return next;

  const priority = (cause: TabberDocUpdateCause): number => {
    if (cause.source === "remote") return 4;
    if (cause.source === "local-explicit") return 3;
    if (cause.source === "local-reconcile") return 2;
    return 1;
  };

  return priority(next) >= priority(current) ? next : current;
}

export function diffWorkspaceListenerIds(currentIds: Iterable<string>, nextIds: Iterable<string>): {
  added: string[];
  removed: string[];
} {
  const current = new Set(currentIds);
  const next = new Set(nextIds);

  return {
    added: Array.from(next).filter((id) => !current.has(id)),
    removed: Array.from(current).filter((id) => !next.has(id)),
  };
}
