import type { TabberDocUpdateCause } from "./yjs";

export const DEFAULT_UPDATE_CAUSE: TabberDocUpdateCause = {
  source: "local-generic",
  applyToLinkedWindows: false,
};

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
