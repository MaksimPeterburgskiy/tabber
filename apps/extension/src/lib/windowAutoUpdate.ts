import { elapsedHighResMs, highResNowMs } from "@tabber/shared";
import { getTabNavigationUrl } from "./browserTabs";
import { db, getTabEntriesForGroup, getTabGroup } from "./db";
import { profileExtensionDiagnosticStep, recordExtensionDiagnostic } from "./diagnostics";
import { planWindowApply } from "./windowApplyPlan";

// Detect the transient Chrome error thrown while a tab strip is being modified (e.g., during drag).
function isTabsCannotBeEditedError(error: unknown): boolean {
  const message = String(error);
  return message.includes("Tabs cannot be edited right now");
}

function isInternalUrl(url: string): boolean {
  return (
    url.startsWith("chrome://") ||
    url.startsWith("chrome-extension://") ||
    url.startsWith("about:") ||
    url.startsWith("moz-extension://")
  );
}

function isTabberExtensionUrl(url: string): boolean {
  const base = browser.runtime.getURL("");
  return url.startsWith(base);
}

function isSyncableUrl(url: string | undefined): boolean {
  if (!url) return false;
  if (isInternalUrl(url)) return false;
  if (isTabberExtensionUrl(url)) return false;
  return true;
}

function hasNavigationUrl(url: string | undefined): url is string {
  return typeof url === "string" && url.length > 0;
}

interface BestEffortTabMutationResult {
  attemptedCount: number;
  appliedCount: number;
  failedCount: number;
  usedFallback: boolean;
}

function createEmptyTabMutationResult(): BestEffortTabMutationResult {
  return {
    attemptedCount: 0,
    appliedCount: 0,
    failedCount: 0,
    usedFallback: false,
  };
}

function isMovedTabResult(value: unknown): value is Browser.tabs.Tab & { id: number } {
  return !!value && typeof value === "object" && typeof (value as Browser.tabs.Tab).id === "number";
}

function countMovedTabs(
  result: Browser.tabs.Tab | Browser.tabs.Tab[] | undefined,
  requestedTabIds: readonly number[]
): number {
  const remainingRequestedIds = new Set(requestedTabIds);
  const movedTabs = Array.isArray(result) ? result : result ? [result] : [];

  let movedCount = 0;
  for (const tab of movedTabs) {
    if (!isMovedTabResult(tab)) continue;
    if (!remainingRequestedIds.delete(tab.id)) continue;
    movedCount += 1;
  }

  return movedCount;
}

async function moveTabsBestEffort(tabIds: number[], index: number): Promise<BestEffortTabMutationResult> {
  if (tabIds.length === 0) return createEmptyTabMutationResult();
  try {
    const movedTabs = countMovedTabs(await browser.tabs.move(tabIds, { index }), tabIds);
    return {
      attemptedCount: tabIds.length,
      appliedCount: movedTabs,
      failedCount: tabIds.length - movedTabs,
      usedFallback: false,
    };
  } catch {
    let appliedCount = 0;
    let failedCount = 0;
    let nextIndex = index;

    for (const tabId of tabIds) {
      try {
        const movedTabs = countMovedTabs(await browser.tabs.move(tabId, { index: nextIndex }), [tabId]);
        appliedCount += movedTabs;
        failedCount += 1 - movedTabs;
        nextIndex += movedTabs;
      } catch (error) {
        if (isTabsCannotBeEditedError(error)) throw error;
        failedCount += 1;
      }
    }

    return {
      attemptedCount: tabIds.length,
      appliedCount,
      failedCount,
      usedFallback: true,
    };
  }
}

async function removeTabsBestEffort(tabIds: number[]): Promise<BestEffortTabMutationResult> {
  if (tabIds.length === 0) return createEmptyTabMutationResult();
  try {
    await browser.tabs.remove(tabIds);
    return {
      attemptedCount: tabIds.length,
      appliedCount: tabIds.length,
      failedCount: 0,
      usedFallback: false,
    };
  } catch {
    const results = await Promise.allSettled(tabIds.map((tabId) => browser.tabs.remove(tabId)));
    let appliedCount = 0;
    let failedCount = 0;
    for (const result of results) {
      if (result.status === "fulfilled") {
        appliedCount += 1;
        continue;
      }
      if (isTabsCannotBeEditedError(result.reason)) throw result.reason;
      failedCount += 1;
    }
    return {
      attemptedCount: tabIds.length,
      appliedCount,
      failedCount,
      usedFallback: true,
    };
  }
}

type TabUpdateProperties = Parameters<typeof browser.tabs.update>[1];

async function updateTabBestEffort(tabId: number, update: TabUpdateProperties): Promise<boolean> {
  try {
    await browser.tabs.update(tabId, update);
    return true;
  } catch (err) {
    if (isTabsCannotBeEditedError(err)) throw err;
    return false;
  }
}

/**
 * Applies the stored tab group state onto an existing browser window.
 *
 * This is the "reverse" of `syncTabGroupFromWindow` and is used to make linked
 * windows converge on remote/Yjs updates.
 */
export async function syncWindowFromTabGroup(browserWindowId: number, groupId: string): Promise<void> {
  const startedAt = highResNowMs();
  const group = await getTabGroup(groupId);
  if (!group) throw new Error(`Tab group not found: ${groupId}`);

  const desiredEntries = await getTabEntriesForGroup(groupId);

  const existingMappings = await profileExtensionDiagnosticStep(
    {
      operation: "dexie.query",
      profileKey: "dexie.query.apply.tab-mappings-by-group",
      ids: {
        windowId: browserWindowId,
        groupId,
        workspaceId: group.workspaceId,
      },
      onSuccess: (rows) => ({
        counts: {
          rows: rows.length,
        },
      }),
    },
    () => db.tabMappings.where("groupId").equals(groupId).toArray()
  );

  const initialTabs = await profileExtensionDiagnosticStep(
    {
      operation: "browser.tabs.query",
      profileKey: "browser.tabs.query.apply.initial-window",
      ids: {
        windowId: browserWindowId,
        groupId,
        workspaceId: group.workspaceId,
      },
      onSuccess: (tabs) => ({
        counts: {
          rows: tabs.length,
        },
      }),
    },
    () => browser.tabs.query({ windowId: browserWindowId })
  );
  const initialSyncableTabs = initialTabs
    .filter((t) => t.id !== undefined && isSyncableUrl(getTabNavigationUrl(t)))
    .slice()
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  const desiredEntryIds = new Set(desiredEntries.map((entry) => entry.id));
  const retainedMappedTabsWithoutUrl = initialTabs
    .filter((tab) => {
      if (tab.id === undefined) return false;
      if (hasNavigationUrl(getTabNavigationUrl(tab))) return false;

      return existingMappings.some(
        (mapping) => mapping.browserTabId === tab.id && desiredEntryIds.has(mapping.tabEntryId)
      );
    })
    .map((tab) => ({
      browserTabId: tab.id!,
      index: tab.index ?? Number.MAX_SAFE_INTEGER,
      url: undefined,
      pinned: tab.pinned ?? false,
    }));

  const plan = planWindowApply({
    groupId,
    desiredEntries: desiredEntries.map((entry) => ({
      id: entry.id,
      url: entry.url,
      pinned: entry.pinned,
    })),
    existingMappings,
    initialSyncableTabs: initialSyncableTabs.map((tab) => ({
      browserTabId: tab.id!,
      index: tab.index ?? Number.MAX_SAFE_INTEGER,
      url: getTabNavigationUrl(tab),
      pinned: tab.pinned ?? false,
    })),
    retainedMappedTabsWithoutUrl,
  });

  const assignedTabIdByEntryId = new Map(plan.assignedTabIdByEntryId);

  await profileExtensionDiagnosticStep(
    {
      operation: "browser.tabs.create",
      profileKey: "browser.tabs.create.apply-window",
      ids: {
        windowId: browserWindowId,
        groupId,
        workspaceId: group.workspaceId,
      },
      counts: {
        requestedCreates: plan.createEntries.length,
      },
      onSuccess: (result) => ({
        counts: {
          createdTabs: result.createdTabs,
          missingIds: result.missingIds,
        },
        noOp: plan.createEntries.length === 0,
      }),
    },
    async () => {
      let createdTabs = 0;
      let missingIds = 0;
      for (const entry of plan.createEntries) {
        const created = await browser.tabs.create({
          windowId: browserWindowId,
          url: entry.url,
          active: false,
        });
        if (created.id === undefined) {
          missingIds += 1;
          continue;
        }
        createdTabs += 1;
        assignedTabIdByEntryId.set(entry.id, created.id);
      }
      return {
        createdTabs,
        missingIds,
      };
    }
  );

  await profileExtensionDiagnosticStep(
    {
      operation: "browser.tabs.remove",
      profileKey: "browser.tabs.remove.apply-window",
      ids: {
        windowId: browserWindowId,
        groupId,
        workspaceId: group.workspaceId,
      },
      counts: {
        requestedRemovals: plan.toRemoveTabIds.length,
      },
      onSuccess: (result) => ({
        counts: {
          removedTabs: result.appliedCount,
          failedTabs: result.failedCount,
          fallbackRuns: result.usedFallback ? 1 : 0,
        },
        noOp: plan.toRemoveTabIds.length === 0,
      }),
    },
    () => removeTabsBestEffort(plan.toRemoveTabIds)
  );

  // Refresh after create/remove before pin/url/order operations.
  const afterCreateTabs = await profileExtensionDiagnosticStep(
    {
      operation: "browser.tabs.query",
      profileKey: "browser.tabs.query.apply.after-create-remove",
      ids: {
        windowId: browserWindowId,
        groupId,
        workspaceId: group.workspaceId,
      },
      onSuccess: (tabs) => ({
        counts: {
          rows: tabs.length,
        },
      }),
    },
    () => browser.tabs.query({ windowId: browserWindowId })
  );
  const tabById = new Map<number, Browser.tabs.Tab>();
  for (const t of afterCreateTabs) {
    if (t.id !== undefined) tabById.set(t.id, t);
  }

  const requestedTabUpdates = desiredEntries
    .map((entry) => {
      const tabId = assignedTabIdByEntryId.get(entry.id);
      if (tabId === undefined) return null;

      const tab = tabById.get(tabId);
      if (!tab) return null;

      const nextUpdate: { tabId: number; url?: string; pinned?: boolean } = { tabId };
      const currentUrl = getTabNavigationUrl(tab);
      if (currentUrl !== entry.url) {
        nextUpdate.url = entry.url;
      }
      if (tab.pinned !== entry.pinned) {
        nextUpdate.pinned = entry.pinned;
      }

      return nextUpdate.url !== undefined || nextUpdate.pinned !== undefined ? nextUpdate : null;
    })
    .filter((update): update is { tabId: number; url?: string; pinned?: boolean } => update !== null);

  await profileExtensionDiagnosticStep(
    {
      operation: "browser.tabs.update",
      profileKey: "browser.tabs.update.apply-window",
      ids: {
        windowId: browserWindowId,
        groupId,
        workspaceId: group.workspaceId,
      },
      counts: {
        requestedTabs: requestedTabUpdates.length,
        requestedChanges: requestedTabUpdates.reduce(
          (count, update) => count + (update.url !== undefined ? 1 : 0) + (update.pinned !== undefined ? 1 : 0),
          0
        ),
      },
      onSuccess: (result) => ({
        counts: {
          updatedTabs: result.updatedTabs,
          partialTabs: result.partialTabs,
          failedTabs: result.failedTabs,
          appliedChanges: result.appliedChanges,
          failedChanges: result.failedChanges,
        },
        noOp: requestedTabUpdates.length === 0,
      }),
    },
    async () => {
      let updatedTabs = 0;
      let partialTabs = 0;
      let failedTabs = 0;
      let appliedChanges = 0;
      let failedChanges = 0;

      for (const update of requestedTabUpdates) {
        const requestedChanges = (update.url !== undefined ? 1 : 0) + (update.pinned !== undefined ? 1 : 0);
        if (requestedChanges === 0) continue;

        const tabId = update.tabId;
        let appliedTabChanges = 0;
        if (update.url !== undefined && (await updateTabBestEffort(tabId, { url: update.url }))) {
          appliedTabChanges += 1;
        }
        if (update.pinned !== undefined && (await updateTabBestEffort(tabId, { pinned: update.pinned }))) {
          appliedTabChanges += 1;
        }

        appliedChanges += appliedTabChanges;
        failedChanges += requestedChanges - appliedTabChanges;
        if (appliedTabChanges === requestedChanges) updatedTabs += 1;
        else if (appliedTabChanges === 0) failedTabs += 1;
        else partialTabs += 1;
      }

      return {
        updatedTabs,
        partialTabs,
        failedTabs,
        appliedChanges,
        failedChanges,
      };
    }
  );

  // Refresh after pinning, since pinned/unpinned affects index constraints.
  const afterPinTabs = await profileExtensionDiagnosticStep(
    {
      operation: "browser.tabs.query",
      profileKey: "browser.tabs.query.apply.after-update",
      ids: {
        windowId: browserWindowId,
        groupId,
        workspaceId: group.workspaceId,
      },
      onSuccess: (tabs) => ({
        counts: {
          rows: tabs.length,
        },
      }),
    },
    () => browser.tabs.query({ windowId: browserWindowId })
  );
  const assignedTabIds = new Set(assignedTabIdByEntryId.values());
  const pinnedNonSyncableCount = afterPinTabs.filter(
    (t) => t.id !== undefined && t.pinned && !isSyncableUrl(getTabNavigationUrl(t)) && !assignedTabIds.has(t.id)
  ).length;

  const pinnedIds: number[] = [];
  const unpinnedIds: number[] = [];
  for (const entry of desiredEntries) {
    const tabId = assignedTabIdByEntryId.get(entry.id);
    if (tabId === undefined) continue;
    if (entry.pinned) pinnedIds.push(tabId);
    else unpinnedIds.push(tabId);
  }

  await profileExtensionDiagnosticStep(
    {
      operation: "browser.tabs.move",
      profileKey: "browser.tabs.move.apply-window",
      ids: {
        windowId: browserWindowId,
        groupId,
        workspaceId: group.workspaceId,
      },
      counts: {
        requestedMoveBatches: plan.counts.moves,
        targetPinnedTabs: pinnedIds.length,
        targetUnpinnedTabs: unpinnedIds.length,
      },
      onSuccess: (result) => ({
        counts: {
          movedTabs: result.movedTabs,
          failedTabs: result.failedTabs,
          fallbackRuns: result.fallbackRuns,
        },
        noOp: plan.counts.moves === 0,
      }),
    },
    async () => {
      let movedTabs = 0;
      let failedTabs = 0;
      let fallbackRuns = 0;

      if (plan.counts.moves > 0) {
        const pinnedMoveResult = await moveTabsBestEffort(pinnedIds, pinnedNonSyncableCount);
        const unpinnedMoveResult = await moveTabsBestEffort(unpinnedIds, pinnedNonSyncableCount + pinnedIds.length);
        movedTabs = pinnedMoveResult.appliedCount + unpinnedMoveResult.appliedCount;
        failedTabs = pinnedMoveResult.failedCount + unpinnedMoveResult.failedCount;
        fallbackRuns =
          (pinnedMoveResult.usedFallback ? 1 : 0) + (unpinnedMoveResult.usedFallback ? 1 : 0);
      }

      return {
        movedTabs,
        failedTabs,
        fallbackRuns,
      };
    }
  );

  // Persist/repair local mappings for future incremental updates.
  const mappingPuts = desiredEntries
    .map((entry) => {
      const browserTabId = assignedTabIdByEntryId.get(entry.id);
      if (browserTabId === undefined) return null;
      return { tabEntryId: entry.id, browserTabId, groupId };
    })
    .filter((m): m is { tabEntryId: string; browserTabId: number; groupId: string } => m !== null);

  const desiredEntryIdSet = new Set(desiredEntries.map((t) => t.id));
  const mappingDeletes = existingMappings.filter((m) => !desiredEntryIdSet.has(m.tabEntryId)).map((m) => m.tabEntryId);

  await profileExtensionDiagnosticStep(
    {
      operation: "dexie.transaction",
      profileKey: "dexie.transaction.apply.tab-mappings",
      ids: {
        windowId: browserWindowId,
        groupId,
        workspaceId: group.workspaceId,
      },
      counts: {
        puts: mappingPuts.length,
        deletes: mappingDeletes.length,
      },
      onSuccess: () => ({
        noOp: mappingPuts.length === 0 && mappingDeletes.length === 0,
      }),
    },
    () =>
      db.transaction("rw", db.tabMappings, async () => {
        if (mappingPuts.length > 0) await db.tabMappings.bulkPut(mappingPuts);
        if (mappingDeletes.length > 0) await db.tabMappings.bulkDelete(mappingDeletes);
      })
  );

  await recordExtensionDiagnostic({
    operation: "apply.sync-window",
    status: "success",
    durationMs: elapsedHighResMs(startedAt),
    ids: {
      windowId: browserWindowId,
      groupId,
      workspaceId: group.workspaceId,
    },
    counts: {
      creates: plan.counts.creates,
      removes: plan.counts.removes,
      updates: plan.counts.updates,
      moves: plan.counts.moves,
      mappingRepairs: plan.counts.mappingRepairs,
    },
    noOp: plan.noOp,
  });
}
