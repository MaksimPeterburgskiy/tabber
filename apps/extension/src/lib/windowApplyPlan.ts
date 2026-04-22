export interface ApplyDesiredEntry {
  id: string;
  url: string;
  pinned: boolean;
}

export interface ApplyExistingMapping {
  tabEntryId: string;
  browserTabId: number;
  groupId: string;
}

export interface ApplyExistingTab {
  browserTabId: number;
  index: number;
  url?: string;
  pinned: boolean;
}

export interface WindowApplyPlan {
  assignedTabIdByEntryId: Map<string, number>;
  createEntries: ApplyDesiredEntry[];
  toRemoveTabIds: number[];
  updates: Array<{ tabId: number; url?: string; pinned?: boolean }>;
  mappingPuts: ApplyExistingMapping[];
  mappingDeletes: string[];
  noOp: boolean;
  counts: {
    creates: number;
    removes: number;
    updates: number;
    moves: number;
    mappingRepairs: number;
  };
}

export function planWindowApply(params: {
  groupId: string;
  desiredEntries: ApplyDesiredEntry[];
  existingMappings: ApplyExistingMapping[];
  initialSyncableTabs: ApplyExistingTab[];
  retainedMappedTabsWithoutUrl?: ApplyExistingTab[];
}): WindowApplyPlan {
  const desiredEntryIdSet = new Set(params.desiredEntries.map((entry) => entry.id));
  const existingMappingByEntryId = new Map<string, ApplyExistingMapping>();
  const mappedTabIdByEntryId = new Map<string, number>();
  for (const mapping of params.existingMappings) {
    existingMappingByEntryId.set(mapping.tabEntryId, mapping);
    mappedTabIdByEntryId.set(mapping.tabEntryId, mapping.browserTabId);
  }

  const initialById = new Map<number, ApplyExistingTab>();
  const initialTabIdsByUrl = new Map<string, number[]>();
  for (const tab of params.initialSyncableTabs) {
    initialById.set(tab.browserTabId, tab);
    if (!tab.url) continue;
    const tabIds = initialTabIdsByUrl.get(tab.url);
    if (tabIds) tabIds.push(tab.browserTabId);
    else initialTabIdsByUrl.set(tab.url, [tab.browserTabId]);
  }
  const nextInitialTabIndexByUrl = new Map<string, number>();
  const retainedMappedTabById = new Map(
    (params.retainedMappedTabsWithoutUrl ?? []).map((tab) => [tab.browserTabId, tab] as const)
  );
  const currentOrderedIds = [...params.initialSyncableTabs, ...(params.retainedMappedTabsWithoutUrl ?? [])]
    .slice()
    .sort((left, right) => left.index - right.index)
    .map((tab) => tab.browserTabId);

  const getAssignableTabById = (browserTabId: number): ApplyExistingTab | undefined =>
    initialById.get(browserTabId) ?? retainedMappedTabById.get(browserTabId);

  const usedTabIds = new Set<number>();
  const assignedTabIdByEntryId = new Map<string, number>();
  const createEntries: ApplyDesiredEntry[] = [];

  for (const entry of params.desiredEntries) {
    const mappedTabId = mappedTabIdByEntryId.get(entry.id);
    if (mappedTabId !== undefined && getAssignableTabById(mappedTabId) && !usedTabIds.has(mappedTabId)) {
      assignedTabIdByEntryId.set(entry.id, mappedTabId);
      usedTabIds.add(mappedTabId);
      continue;
    }

    const candidateTabIds = initialTabIdsByUrl.get(entry.url);
    let candidateTabId: number | undefined;
    if (candidateTabIds) {
      let candidateIndex = nextInitialTabIndexByUrl.get(entry.url) ?? 0;
      while (candidateIndex < candidateTabIds.length && usedTabIds.has(candidateTabIds[candidateIndex]!)) {
        candidateIndex += 1;
      }
      if (candidateIndex < candidateTabIds.length) {
        candidateTabId = candidateTabIds[candidateIndex];
        nextInitialTabIndexByUrl.set(entry.url, candidateIndex + 1);
      }
    }
    if (candidateTabId !== undefined) {
      assignedTabIdByEntryId.set(entry.id, candidateTabId);
      usedTabIds.add(candidateTabId);
      continue;
    }

    createEntries.push(entry);
  }

  const desiredBrowserTabIds = new Set<number>(assignedTabIdByEntryId.values());
  const toRemoveTabIds = params.initialSyncableTabs
    .map((tab) => tab.browserTabId)
    .filter((tabId) => !desiredBrowserTabIds.has(tabId));

  const updates: Array<{ tabId: number; url?: string; pinned?: boolean }> = [];
  for (const entry of params.desiredEntries) {
    const tabId = assignedTabIdByEntryId.get(entry.id);
    if (tabId === undefined) continue;
    const tab = getAssignableTabById(tabId);
    if (!tab) continue;

    const update: { tabId: number; url?: string; pinned?: boolean } = { tabId };
    if (tab.url !== entry.url) {
      update.url = entry.url;
    }
    if (tab.pinned !== entry.pinned) {
      update.pinned = entry.pinned;
    }

    if (update.url !== undefined || update.pinned !== undefined) {
      updates.push(update);
    }
  }

  const expectedOrderedAssignedIds = params.desiredEntries
    .map((entry) => assignedTabIdByEntryId.get(entry.id))
    .filter((tabId): tabId is number => tabId !== undefined && getAssignableTabById(tabId) !== undefined);
  const orderUnchanged =
    expectedOrderedAssignedIds.length === currentOrderedIds.length &&
    expectedOrderedAssignedIds.every((tabId, index) => tabId === currentOrderedIds[index]);

  const mappingPuts = params.desiredEntries
    .map((entry) => {
      const browserTabId = assignedTabIdByEntryId.get(entry.id);
      if (browserTabId === undefined) return null;
      const existing = existingMappingByEntryId.get(entry.id);
      if (existing?.browserTabId === browserTabId) return null;
      return {
        tabEntryId: entry.id,
        browserTabId,
        groupId: existing?.groupId ?? params.groupId,
      };
    })
    .filter((value): value is ApplyExistingMapping => value !== null);

  const mappingDeletes = params.existingMappings
    .filter((mapping) => !desiredEntryIdSet.has(mapping.tabEntryId))
    .map((mapping) => mapping.tabEntryId);

  const pinnedEntryCount = params.desiredEntries.filter((entry) => entry.pinned).length;
  const unpinnedEntryCount = params.desiredEntries.length - pinnedEntryCount;
  const hasPinnedStateChanges = updates.some((update) => update.pinned !== undefined);
  const moveCount =
    createEntries.length > 0 || toRemoveTabIds.length > 0 || hasPinnedStateChanges || !orderUnchanged
      ? (pinnedEntryCount > 0 ? 1 : 0) + (unpinnedEntryCount > 0 ? 1 : 0)
      : 0;

  return {
    assignedTabIdByEntryId,
    createEntries,
    toRemoveTabIds,
    updates,
    mappingPuts,
    mappingDeletes,
    noOp:
      createEntries.length === 0 &&
      toRemoveTabIds.length === 0 &&
      updates.length === 0 &&
      moveCount === 0 &&
      mappingPuts.length === 0 &&
      mappingDeletes.length === 0,
    counts: {
      creates: createEntries.length,
      removes: toRemoveTabIds.length,
      updates: updates.length,
      moves: moveCount,
      mappingRepairs: mappingPuts.length + mappingDeletes.length,
    },
  };
}
