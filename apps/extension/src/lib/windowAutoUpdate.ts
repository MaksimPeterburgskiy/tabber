import { elapsedHighResMs, highResNowMs } from "@tabber/shared";
import { getTabNavigationUrl } from "./browserTabs";
import { db, getTabEntriesForGroup, getTabGroup } from "./db";
import { profileExtensionDiagnosticStep, recordExtensionDiagnostic } from "./diagnostics";
import { planWindowApply } from "./windowApplyPlan";

const APPLY_CREATE_CHUNK_SIZE = 20;
const APPLY_CREATE_CHUNK_YIELD_MS = 0;
const TAB_STRIP_EDIT_RETRY_ATTEMPTS = 5;
const TAB_STRIP_EDIT_RETRY_DELAY_MS = 50;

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

async function updatePinnedTabBestEffort(tabId: number, pinned: boolean): Promise<boolean> {
  for (let attempt = 1; attempt <= TAB_STRIP_EDIT_RETRY_ATTEMPTS; attempt += 1) {
    try {
      await browser.tabs.update(tabId, { pinned });
      return true;
    } catch (err) {
      if (!isTabsCannotBeEditedError(err)) return false;
      if (attempt === TAB_STRIP_EDIT_RETRY_ATTEMPTS) throw err;
      await delayTabStripEditRetry();
    }
  }

  return false;
}

function delayApplyChunk(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, APPLY_CREATE_CHUNK_YIELD_MS));
}

function delayTabStripEditRetry(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, TAB_STRIP_EDIT_RETRY_DELAY_MS));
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
  const tabById = new Map<number, Browser.tabs.Tab>();
  for (const tab of initialTabs) {
    if (tab.id !== undefined) tabById.set(tab.id, tab);
  }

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
  const createEntriesById = new Map(plan.createEntries.map((entry) => [entry.id, entry]));

  if (plan.noOp) {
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
        creates: 0,
        removes: 0,
        updates: 0,
        moves: 0,
        mappingRepairs: 0,
      },
      noOp: true,
    });
    return;
  }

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
        createChunkSize: APPLY_CREATE_CHUNK_SIZE,
      },
      onSuccess: (result) => ({
        counts: {
          createdTabs: result.createdTabs,
          missingIds: result.missingIds,
          createChunks: result.createChunks,
          yieldedCreateChunks: result.yieldedCreateChunks,
        },
        noOp: plan.createEntries.length === 0,
      }),
    },
    async () => {
      let createdTabs = 0;
      let missingIds = 0;

      const createChunks = Math.ceil(plan.createEntries.length / APPLY_CREATE_CHUNK_SIZE);
      let yieldedCreateChunks = 0;
      for (let chunkStart = 0; chunkStart < plan.createEntries.length; chunkStart += APPLY_CREATE_CHUNK_SIZE) {
        const chunk = plan.createEntries.slice(chunkStart, chunkStart + APPLY_CREATE_CHUNK_SIZE);

        for (const entry of chunk) {
          const created = await browser.tabs.create({
            windowId: browserWindowId,
            url: entry.url,
            active: false,
            pinned: entry.pinned,
          });
          if (created.id === undefined) {
            missingIds += 1;
            continue;
          }
          createdTabs += 1;
          assignedTabIdByEntryId.set(entry.id, created.id);
          tabById.set(created.id, created);
        }

        if (chunkStart + APPLY_CREATE_CHUNK_SIZE < plan.createEntries.length) {
          yieldedCreateChunks += 1;
          await delayApplyChunk();
        }
      }
      return {
        createdTabs,
        missingIds,
        createChunks,
        yieldedCreateChunks,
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

  const requestedTabUpdatesByTabId = new Map<number, { tabId: number; url?: string; pinned?: boolean }>();
  for (const update of plan.updates) {
    if (!tabById.has(update.tabId)) continue;
    requestedTabUpdatesByTabId.set(update.tabId, { ...update });
  }
  for (const entry of desiredEntries) {
    if (!createEntriesById.has(entry.id) || !entry.pinned) continue;

    const tabId = assignedTabIdByEntryId.get(entry.id);
    if (tabId === undefined) continue;

    const tab = tabById.get(tabId);
    if (!tab || tab.pinned === entry.pinned) continue;

    const existing = requestedTabUpdatesByTabId.get(tabId) ?? { tabId };
    existing.pinned = entry.pinned;
    requestedTabUpdatesByTabId.set(tabId, existing);
  }
  const requestedTabUpdates = Array.from(requestedTabUpdatesByTabId.values());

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
      const updateResults = requestedTabUpdates.map((update) => ({
        requestedChanges: (update.url !== undefined ? 1 : 0) + (update.pinned !== undefined ? 1 : 0),
        appliedChanges: 0,
      }));

      await Promise.all(
        requestedTabUpdates.map(async (update, index) => {
          if (update.url === undefined) return;
          if (await updateTabBestEffort(update.tabId, { url: update.url })) {
            updateResults[index].appliedChanges += 1;
          }
        })
      );

      for (let index = 0; index < requestedTabUpdates.length; index += 1) {
        const update = requestedTabUpdates[index];
        if (update.pinned === undefined) continue;
        if (await updatePinnedTabBestEffort(update.tabId, update.pinned)) {
          updateResults[index].appliedChanges += 1;
        }
      }

      let updatedTabs = 0;
      let partialTabs = 0;
      let failedTabs = 0;
      let appliedChanges = 0;
      let failedChanges = 0;

      for (const result of updateResults) {
        if (result.requestedChanges === 0) continue;

        appliedChanges += result.appliedChanges;
        failedChanges += result.requestedChanges - result.appliedChanges;
        if (result.appliedChanges === result.requestedChanges) updatedTabs += 1;
        else if (result.appliedChanges === 0) failedTabs += 1;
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

  const assignedTabIds = new Set(assignedTabIdByEntryId.values());
  const pinnedNonSyncableCount = initialTabs.filter(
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
  const createdMappingPuts = plan.createEntries
    .map((entry) => {
      const browserTabId = assignedTabIdByEntryId.get(entry.id);
      return browserTabId === undefined ? null : { tabEntryId: entry.id, browserTabId, groupId };
    })
    .filter((mapping): mapping is { tabEntryId: string; browserTabId: number; groupId: string } => mapping !== null);
  const mappingPuts = [...plan.mappingPuts, ...createdMappingPuts];
  const mappingDeletes = plan.mappingDeletes;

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
