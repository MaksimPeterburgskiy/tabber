import { getTabNavigationUrl } from "./browserTabs";
import { planTabGroupReconcile } from "./reconcilePlan";
import type {
  PlannedTabUpsert,
  ReconcileExistingMapping,
  ReconcileExistingTabEntry,
  ReconcilePlan,
} from "./reconcilePlan";

export interface ReconcileLiveBrowserTabSnapshot {
  browserTabId: number;
  windowId: number;
  index: number;
  url: string;
  title: string;
  favicon?: string;
  pinned: boolean;
}

export interface ReconcileBrowserTabPresence {
  browserTabId: number;
  windowId: number;
  index: number;
  url?: string;
  title: string;
  favicon?: string;
  pinned: boolean;
  hasSyncableUrl: boolean;
}

function hasNavigationUrl(url: string | undefined): url is string {
  return typeof url === "string" && url.length > 0;
}

export function getReconcileLiveBrowserTabSnapshot(
  tab: Browser.tabs.Tab
): ReconcileLiveBrowserTabSnapshot | null {
  const url = getTabNavigationUrl(tab);
  if (tab.id === undefined || tab.windowId === undefined || !url) {
    return null;
  }

  return {
    browserTabId: tab.id,
    windowId: tab.windowId,
    index: tab.index ?? Number.MAX_SAFE_INTEGER,
    url,
    title: tab.title || "Untitled",
    favicon: tab.favIconUrl,
    pinned: tab.pinned ?? false,
  };
}

export function revalidatePlannedTabUpserts(params: {
  plannedTabUpserts: readonly PlannedTabUpsert[];
  previousOrder: readonly string[];
  previousEntriesById: ReadonlyMap<string, ReconcileExistingTabEntry>;
  existingMappings: readonly ReconcileExistingMapping[];
  groupId: string;
  expectedWindowId: number;
  liveBrowserTabsById: ReadonlyMap<number, ReconcileLiveBrowserTabSnapshot>;
  replacementBrowserTabIdsByOriginalId?: ReadonlyMap<number, number>;
  replacementBrowserTabsById?: ReadonlyMap<number, ReconcileBrowserTabPresence>;
  timestamp: number;
  generateId: () => string;
}): PlannedTabUpsert[] {
  interface RevalidatedPlannedTabUpsert {
    originalIndex: number;
    liveIndex?: number;
    plannedUpsert: PlannedTabUpsert;
  }

  const getReplacementLiveTabSnapshot = (
    replacementTabId: number
  ): ReconcileLiveBrowserTabSnapshot | undefined => {
    const replacementTab = params.replacementBrowserTabsById?.get(replacementTabId);
    if (
      !replacementTab ||
      replacementTab.windowId !== params.expectedWindowId ||
      !replacementTab.hasSyncableUrl ||
      !hasNavigationUrl(replacementTab.url)
    ) {
      return undefined;
    }

    return {
      browserTabId: replacementTab.browserTabId,
      windowId: replacementTab.windowId,
      index: replacementTab.index,
      url: replacementTab.url,
      title: replacementTab.title,
      favicon: replacementTab.favicon,
      pinned: replacementTab.pinned,
    };
  };

  const previousOrderIndexByEntryId = new Map(params.previousOrder.map((entryId, index) => [entryId, index] as const));
  const preferredEntryIdsByBrowserTabId = new Map<number, string>();
  const consumedLiveBrowserTabIds = new Set<number>();
  const retainedReplacementUpserts: RevalidatedPlannedTabUpsert[] = [];
  const retainedReplacementEntryIds = new Set<string>();
  const retainedReplacementBrowserTabIds = new Set<number>();

  for (const mapping of params.existingMappings) {
    const replacementTabId = params.replacementBrowserTabIdsByOriginalId?.get(mapping.browserTabId);
    if (replacementTabId === undefined || !params.previousEntriesById.has(mapping.tabEntryId)) {
      continue;
    }

    const replacementLiveTab =
      params.liveBrowserTabsById.get(replacementTabId) ?? getReplacementLiveTabSnapshot(replacementTabId);
    if (replacementLiveTab?.windowId === params.expectedWindowId) {
      preferredEntryIdsByBrowserTabId.set(replacementTabId, mapping.tabEntryId);
      continue;
    }

    const replacementTab = params.replacementBrowserTabsById?.get(replacementTabId);
    if (
      replacementTab?.windowId === params.expectedWindowId &&
      !hasNavigationUrl(replacementTab.url) &&
      !retainedReplacementBrowserTabIds.has(replacementTabId)
    ) {
      const existingEntry = params.previousEntriesById.get(mapping.tabEntryId);
      if (!existingEntry) {
        continue;
      }

      retainedReplacementEntryIds.add(mapping.tabEntryId);
      retainedReplacementBrowserTabIds.add(replacementTabId);
      retainedReplacementUpserts.push({
        originalIndex: previousOrderIndexByEntryId.get(mapping.tabEntryId) ?? Number.MAX_SAFE_INTEGER,
        plannedUpsert: {
          browserTabId: replacementTabId,
          entryId: mapping.tabEntryId,
          url: existingEntry.url,
          title: existingEntry.title,
          favicon: existingEntry.favicon,
          pinned: existingEntry.pinned ?? false,
          createdAt: existingEntry.createdAt,
          needsUpsert: false,
        },
      });
    }
  }

  const liveBrowserTabs = params.plannedTabUpserts.flatMap((plannedUpsert, originalIndex) => {
    const replacementTabId = params.replacementBrowserTabIdsByOriginalId?.get(plannedUpsert.browserTabId);
    const liveTab =
      params.liveBrowserTabsById.get(plannedUpsert.browserTabId) ??
      (replacementTabId === undefined
        ? undefined
        : params.liveBrowserTabsById.get(replacementTabId) ?? getReplacementLiveTabSnapshot(replacementTabId));
    if (!liveTab || liveTab.windowId !== params.expectedWindowId) {
      return [];
    }
    if (consumedLiveBrowserTabIds.has(liveTab.browserTabId)) {
      return [];
    }

    consumedLiveBrowserTabIds.add(liveTab.browserTabId);
    // Only force a preferred id when it points at an existing saved entry.
    // Freshly generated ids should be reconsidered against the live tab state
    // so revalidation can still reuse a stable existing entry when appropriate.
    if (
      liveTab.browserTabId !== plannedUpsert.browserTabId &&
      params.previousEntriesById.has(plannedUpsert.entryId)
    ) {
      preferredEntryIdsByBrowserTabId.set(
        liveTab.browserTabId,
        preferredEntryIdsByBrowserTabId.get(liveTab.browserTabId) ?? plannedUpsert.entryId
      );
    }

    return [{
      liveIndex: liveTab.index,
      originalIndex,
      browserTab: {
        browserTabId: liveTab.browserTabId,
        url: liveTab.url,
        title: liveTab.title,
        favicon: liveTab.favicon,
        pinned: liveTab.pinned,
      },
    }];
  });

  liveBrowserTabs.sort((left, right) => {
    if (left.liveIndex !== right.liveIndex) {
      return left.liveIndex - right.liveIndex;
    }

    return left.originalIndex - right.originalIndex;
  });

  const revalidatedLivePlannedUpserts = planTabGroupReconcile({
    browserTabs: liveBrowserTabs.map((entry) => entry.browserTab),
    previousOrder: [...params.previousOrder],
    previousEntriesById: new Map(params.previousEntriesById),
    existingMappings: [...params.existingMappings],
    groupId: params.groupId,
    timestamp: params.timestamp,
    generateId: params.generateId,
    preferredEntryIdsByBrowserTabId,
    reservedEntryIds: retainedReplacementEntryIds,
  }).plannedTabUpserts;

  const mergedPlannedUpserts: RevalidatedPlannedTabUpsert[] = [
    ...liveBrowserTabs.map((entry, index) => ({
      originalIndex: entry.originalIndex,
      liveIndex: entry.liveIndex,
      plannedUpsert: revalidatedLivePlannedUpserts[index]!,
    })),
    ...retainedReplacementUpserts,
  ];

  return mergedPlannedUpserts
    .sort((left, right) => {
      if (left.liveIndex !== undefined && right.liveIndex !== undefined) {
        if (left.liveIndex !== right.liveIndex) {
          return left.liveIndex - right.liveIndex;
        }
      }

      return left.originalIndex - right.originalIndex;
    })
    .map((entry) => entry.plannedUpsert);
}

function areStringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function finalizeRevalidatedReconcilePlan(params: {
  initialTabsScanned: number;
  groupId: string;
  previousOrder: readonly string[];
  previousEntriesById: ReadonlyMap<string, ReconcileExistingTabEntry>;
  existingMappings: readonly ReconcileExistingMapping[];
  plannedTabUpserts: readonly PlannedTabUpsert[];
  retainedEntryIds?: ReadonlySet<string>;
}): ReconcilePlan {
  const currentBrowserTabIds = new Set<number>(params.plannedTabUpserts.map((tab) => tab.browserTabId));
  const previousOrderSet = new Set(params.previousOrder);
  const mappingByBrowserTabId = new Map<number, ReconcileExistingMapping>();
  const retainedEntryIds = params.retainedEntryIds ?? new Set<string>();

  for (const mapping of params.existingMappings) {
    mappingByBrowserTabId.set(mapping.browserTabId, mapping);
  }

  const nextTabEntryIds: string[] = [];
  const mappingPuts: ReconcileExistingMapping[] = [];
  const desiredEntryIdByBrowserTabId = new Map<number, string>();

  for (const plannedUpsert of params.plannedTabUpserts) {
    nextTabEntryIds.push(plannedUpsert.entryId);
    desiredEntryIdByBrowserTabId.set(plannedUpsert.browserTabId, plannedUpsert.entryId);

    const existingMapping = mappingByBrowserTabId.get(plannedUpsert.browserTabId);
    if (!existingMapping || existingMapping.tabEntryId !== plannedUpsert.entryId) {
      mappingPuts.push({
        tabEntryId: plannedUpsert.entryId,
        browserTabId: plannedUpsert.browserTabId,
        groupId: params.groupId,
      });
    }
  }

  const nextSet = new Set(nextTabEntryIds);
  const closedEntryIds = params.existingMappings
    .filter(
      (mapping) =>
        previousOrderSet.has(mapping.tabEntryId) &&
        !currentBrowserTabIds.has(mapping.browserTabId) &&
        !retainedEntryIds.has(mapping.tabEntryId) &&
        !nextSet.has(mapping.tabEntryId)
    )
    .map((mapping) => mapping.tabEntryId)
    .filter((entryId) => params.previousEntriesById.has(entryId));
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
            (
              !currentBrowserTabIds.has(mapping.browserTabId) &&
              !retainedEntryIds.has(mapping.tabEntryId) &&
              !nextSet.has(mapping.tabEntryId)
            ) ||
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

  const stableIdReuses = params.plannedTabUpserts.filter((entry) => params.previousEntriesById.has(entry.entryId)).length;
  const generatedIds = params.plannedTabUpserts.length - stableIdReuses;
  const upserts = params.plannedTabUpserts.filter((entry) => entry.needsUpsert);

  return {
    nextOrder,
    closedEntryIds,
    mappingPuts,
    removedEntryIds,
    plannedTabUpserts: [...params.plannedTabUpserts],
    counts: {
      tabsScanned: params.initialTabsScanned,
      tabsChanged: upserts.length + (areStringArraysEqual(params.previousOrder, nextOrder) ? 0 : 1),
      mappingUpdates: mappingPuts.length,
      deletions: closedEntryIds.length,
      stableIdReuses,
      generatedIds,
    },
  };
}

export function planRevalidatedMappingMutations(params: {
  groupId: string;
  existingMappings: readonly ReconcileExistingMapping[];
  plannedTabUpserts: readonly PlannedTabUpsert[];
}): Pick<ReconcilePlan, "mappingPuts" | "removedEntryIds"> {
  const existingMappingByBrowserTabId = new Map<number, ReconcileExistingMapping>();
  const desiredEntryIds = new Set<string>();
  const mappingPuts: ReconcileExistingMapping[] = [];

  for (const mapping of params.existingMappings) {
    existingMappingByBrowserTabId.set(mapping.browserTabId, mapping);
  }

  for (const plannedUpsert of params.plannedTabUpserts) {
    desiredEntryIds.add(plannedUpsert.entryId);

    const existingMapping = existingMappingByBrowserTabId.get(plannedUpsert.browserTabId);
    if (!existingMapping || existingMapping.tabEntryId !== plannedUpsert.entryId) {
      mappingPuts.push({
        tabEntryId: plannedUpsert.entryId,
        browserTabId: plannedUpsert.browserTabId,
        groupId: params.groupId,
      });
    }
  }

  const removedEntryIds = Array.from(
    new Set(
      params.existingMappings
        .filter((mapping) => !desiredEntryIds.has(mapping.tabEntryId))
        .map((mapping) => mapping.tabEntryId)
    )
  );

  return {
    mappingPuts,
    removedEntryIds,
  };
}
