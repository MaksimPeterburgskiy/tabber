export interface ReconcileBrowserTabSnapshot {
  browserTabId: number;
  url: string;
  title: string;
  favicon?: string;
  pinned: boolean;
}

export interface ReconcileExistingTabEntry {
  id: string;
  groupId: string;
  url: string;
  title: string;
  favicon?: string;
  pinned?: boolean;
  createdAt: number;
}

export interface ReconcileExistingMapping {
  tabEntryId: string;
  browserTabId: number;
  groupId: string;
}

export interface PlannedTabUpsert {
  browserTabId: number;
  entryId: string;
  url: string;
  title: string;
  favicon?: string;
  pinned: boolean;
  createdAt: number;
  needsUpsert: boolean;
}

export interface ReconcilePlan {
  nextOrder: string[];
  closedEntryIds: string[];
  mappingPuts: ReconcileExistingMapping[];
  removedEntryIds: string[];
  plannedTabUpserts: PlannedTabUpsert[];
  counts: {
    tabsScanned: number;
    tabsChanged: number;
    mappingUpdates: number;
    deletions: number;
    stableIdReuses: number;
    generatedIds: number;
  };
}

function areStringArraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function planTabGroupReconcile(params: {
  browserTabs: ReconcileBrowserTabSnapshot[];
  previousOrder: string[];
  previousEntriesById: Map<string, ReconcileExistingTabEntry>;
  existingMappings: ReconcileExistingMapping[];
  groupId: string;
  timestamp: number;
  generateId: () => string;
  preferredEntryIdsByBrowserTabId?: ReadonlyMap<number, string>;
  reservedEntryIds?: ReadonlySet<string>;
}): ReconcilePlan {
  const currentBrowserTabIds = new Set<number>(params.browserTabs.map((tab) => tab.browserTabId));
  const previousOrderSet = new Set(params.previousOrder);
  const mappingByBrowserTabId = new Map<number, ReconcileExistingMapping>();
  for (const mapping of params.existingMappings) {
    mappingByBrowserTabId.set(mapping.browserTabId, mapping);
  }

  const availableEntryIdsByUrl = new Map<string, string[]>();
  for (const entryId of params.previousOrder) {
    const existing = params.previousEntriesById.get(entryId);
    if (!existing?.url) continue;
    const group = availableEntryIdsByUrl.get(existing.url) ?? [];
    group.push(entryId);
    availableEntryIdsByUrl.set(existing.url, group);
  }

  const reservedPreferredBrowserTabIdByEntryId = new Map<string, number>();
  for (const [browserTabId, preferredEntryId] of params.preferredEntryIdsByBrowserTabId ?? []) {
    if (!params.previousEntriesById.has(preferredEntryId)) {
      continue;
    }

    reservedPreferredBrowserTabIdByEntryId.set(preferredEntryId, browserTabId);
  }

  const isEntryIdReservedForOtherTab = (entryId: string, browserTabId: number): boolean => {
    const reservedBrowserTabId = reservedPreferredBrowserTabIdByEntryId.get(entryId);
    return reservedBrowserTabId !== undefined && reservedBrowserTabId !== browserTabId;
  };

  const usedEntryIds = new Set<string>(params.reservedEntryIds ?? []);
  const nextTabEntryIds: string[] = [];
  const mappingPuts: ReconcileExistingMapping[] = [];
  const plannedTabUpserts: PlannedTabUpsert[] = [];
  const desiredEntryIdByBrowserTabId = new Map<number, string>();

  let stableIdReuses = 0;
  let generatedIds = 0;

  for (const tab of params.browserTabs) {
    const existingMapping = mappingByBrowserTabId.get(tab.browserTabId);
    let desiredEntryId: string;

    if (
      existingMapping?.tabEntryId &&
      params.previousEntriesById.has(existingMapping.tabEntryId) &&
      !usedEntryIds.has(existingMapping.tabEntryId) &&
      !isEntryIdReservedForOtherTab(existingMapping.tabEntryId, tab.browserTabId)
    ) {
      desiredEntryId = existingMapping.tabEntryId;
      stableIdReuses += 1;
    } else {
      const preferredEntryId = params.preferredEntryIdsByBrowserTabId?.get(tab.browserTabId);
      if (
        preferredEntryId &&
        !usedEntryIds.has(preferredEntryId) &&
        !isEntryIdReservedForOtherTab(preferredEntryId, tab.browserTabId)
      ) {
        desiredEntryId = preferredEntryId;
        if (params.previousEntriesById.has(preferredEntryId)) {
          stableIdReuses += 1;
        } else {
          generatedIds += 1;
        }
      } else {
        const candidates = availableEntryIdsByUrl.get(tab.url) ?? [];
        const reused = candidates.find(
          (id) =>
            params.previousEntriesById.has(id) &&
            !usedEntryIds.has(id) &&
            !isEntryIdReservedForOtherTab(id, tab.browserTabId)
        );
        if (reused) {
          desiredEntryId = reused;
          stableIdReuses += 1;
        } else {
          desiredEntryId = params.generateId();
          generatedIds += 1;
        }
      }
    }

    nextTabEntryIds.push(desiredEntryId);
    usedEntryIds.add(desiredEntryId);
    desiredEntryIdByBrowserTabId.set(tab.browserTabId, desiredEntryId);

    if (!existingMapping || existingMapping.tabEntryId !== desiredEntryId) {
      mappingPuts.push({
        tabEntryId: desiredEntryId,
        browserTabId: tab.browserTabId,
        groupId: params.groupId,
      });
    }

    const existing = params.previousEntriesById.get(desiredEntryId);
    const needsUpsert =
      !existing ||
      existing.groupId !== params.groupId ||
      existing.url !== tab.url ||
      existing.title !== tab.title ||
      existing.favicon !== tab.favicon ||
      (existing.pinned ?? false) !== tab.pinned;

    plannedTabUpserts.push({
      browserTabId: tab.browserTabId,
      entryId: desiredEntryId,
      url: tab.url,
      title: tab.title,
      favicon: tab.favicon,
      pinned: tab.pinned,
      createdAt: existing?.createdAt ?? params.timestamp,
      needsUpsert,
    });
  }

  const nextSet = new Set(nextTabEntryIds);

  const closedEntryIds = params.existingMappings
    .filter(
      (mapping) =>
        previousOrderSet.has(mapping.tabEntryId) &&
        !currentBrowserTabIds.has(mapping.browserTabId) &&
        !nextSet.has(mapping.tabEntryId)
    )
    .map((mapping) => mapping.tabEntryId)
    .filter((id) => params.previousEntriesById.has(id));
  const closedSet = new Set(closedEntryIds);

  const nextOrder = [
    ...nextTabEntryIds,
    ...params.previousOrder.filter(
      (entryId) => !nextSet.has(entryId) && !closedSet.has(entryId) && params.previousEntriesById.has(entryId)
    ),
  ];

  const removedEntryIds = Array.from(
    new Set(
      params.existingMappings
        .filter(
          (mapping) =>
            (!currentBrowserTabIds.has(mapping.browserTabId) && !nextSet.has(mapping.tabEntryId)) ||
            closedSet.has(mapping.tabEntryId)
        )
        .concat(
          params.existingMappings.filter(
            (mapping) =>
              currentBrowserTabIds.has(mapping.browserTabId) &&
              desiredEntryIdByBrowserTabId.get(mapping.browserTabId) !== undefined &&
              desiredEntryIdByBrowserTabId.get(mapping.browserTabId) !== mapping.tabEntryId
          )
        )
        .map((mapping) => mapping.tabEntryId)
    )
  );

  const upserts = plannedTabUpserts.filter((entry) => entry.needsUpsert);

  return {
    nextOrder,
    closedEntryIds,
    mappingPuts,
    removedEntryIds,
    plannedTabUpserts,
    counts: {
      tabsScanned: params.browserTabs.length,
      tabsChanged: upserts.length + (areStringArraysEqual(params.previousOrder, nextOrder) ? 0 : 1),
      mappingUpdates: mappingPuts.length,
      deletions: closedEntryIds.length,
      stableIdReuses,
      generatedIds,
    },
  };
}
