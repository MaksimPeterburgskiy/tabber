import { db, getTabEntriesForGroup, getTabGroup } from "./db";
import { recordExtensionDiagnostic } from "./diagnostics";
import { planWindowApply } from "./windowApplyPlan";

function getTabUrl(tab: Browser.tabs.Tab): string | undefined {
  const pendingUrl = (tab as { pendingUrl?: string }).pendingUrl;
  return pendingUrl ?? tab.url;
}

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

async function moveTabsBestEffort(tabIds: number[], index: number): Promise<void> {
  if (tabIds.length === 0) return;
  try {
    await browser.tabs.move(tabIds, { index });
  } catch {
    const results = await Promise.allSettled(tabIds.map((tabId) => browser.tabs.move(tabId, { index })));
    for (const result of results) {
      if (result.status === "rejected" && isTabsCannotBeEditedError(result.reason)) throw result.reason;
    }
  }
}

async function removeTabsBestEffort(tabIds: number[]): Promise<void> {
  if (tabIds.length === 0) return;
  try {
    await browser.tabs.remove(tabIds);
  } catch {
    const results = await Promise.allSettled(tabIds.map((tabId) => browser.tabs.remove(tabId)));
    for (const result of results) {
      if (result.status === "rejected" && isTabsCannotBeEditedError(result.reason)) throw result.reason;
    }
  }
}

type TabUpdateProperties = Parameters<typeof browser.tabs.update>[1];

async function updateTabBestEffort(tabId: number, update: TabUpdateProperties): Promise<void> {
  try {
    await browser.tabs.update(tabId, update);
  } catch (err) {
    if (isTabsCannotBeEditedError(err)) throw err;
  }
}

/**
 * Applies the stored tab group state onto an existing browser window.
 *
 * This is the "reverse" of `syncTabGroupFromWindow` and is used to make linked
 * windows converge on remote/Yjs updates.
 */
export async function syncWindowFromTabGroup(browserWindowId: number, groupId: string): Promise<void> {
  const startedAt = Date.now();
  const group = await getTabGroup(groupId);
  if (!group) throw new Error(`Tab group not found: ${groupId}`);

  const desiredEntries = await getTabEntriesForGroup(groupId);

  const existingMappings = await db.tabMappings.where("groupId").equals(groupId).toArray();

  const initialTabs = await browser.tabs.query({ windowId: browserWindowId });
  const initialSyncableTabs = initialTabs
    .filter((t) => t.id !== undefined && isSyncableUrl(getTabUrl(t)))
    .slice()
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0));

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
      url: getTabUrl(tab),
      pinned: tab.pinned ?? false,
    })),
  });

  const assignedTabIdByEntryId = new Map(plan.assignedTabIdByEntryId);

  for (const entry of plan.createEntries) {
    const created = await browser.tabs.create({
      windowId: browserWindowId,
      url: entry.url,
      active: false,
    });
    if (created.id === undefined) continue;
    assignedTabIdByEntryId.set(entry.id, created.id);
  }

  await removeTabsBestEffort(plan.toRemoveTabIds);

  // Refresh after create/remove before pin/url/order operations.
  const afterCreateTabs = await browser.tabs.query({ windowId: browserWindowId });
  const tabById = new Map<number, Browser.tabs.Tab>();
  for (const t of afterCreateTabs) {
    if (t.id !== undefined) tabById.set(t.id, t);
  }

  for (const entry of desiredEntries) {
    const tabId = assignedTabIdByEntryId.get(entry.id);
    if (tabId === undefined) continue;

    const tab = tabById.get(tabId);
    if (!tab) continue;

    const currentUrl = getTabUrl(tab);
    if (currentUrl && currentUrl !== entry.url) {
      await updateTabBestEffort(tabId, { url: entry.url });
    }

    if (tab.pinned !== entry.pinned) {
      await updateTabBestEffort(tabId, { pinned: entry.pinned });
    }
  }

  // Refresh after pinning, since pinned/unpinned affects index constraints.
  const afterPinTabs = await browser.tabs.query({ windowId: browserWindowId });
  const pinnedNonSyncableCount = afterPinTabs.filter((t) => t.pinned && !isSyncableUrl(getTabUrl(t))).length;

  const pinnedIds: number[] = [];
  const unpinnedIds: number[] = [];
  for (const entry of desiredEntries) {
    const tabId = assignedTabIdByEntryId.get(entry.id);
    if (tabId === undefined) continue;
    if (entry.pinned) pinnedIds.push(tabId);
    else unpinnedIds.push(tabId);
  }

  if (!plan.noOp) {
    await moveTabsBestEffort(pinnedIds, pinnedNonSyncableCount);
    await moveTabsBestEffort(unpinnedIds, pinnedNonSyncableCount + pinnedIds.length);
  }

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

  await db.transaction("rw", db.tabMappings, async () => {
    if (mappingPuts.length > 0) await db.tabMappings.bulkPut(mappingPuts);
    if (mappingDeletes.length > 0) await db.tabMappings.bulkDelete(mappingDeletes);
  });

  await recordExtensionDiagnostic({
    operation: "apply.sync-window",
    status: "success",
    durationMs: Date.now() - startedAt,
    ids: {
      windowId: browserWindowId,
      groupId,
      workspaceId: group.workspaceId,
    },
    counts: {
      creates: plan.counts.creates,
      removes: plan.counts.removes,
      updates: plan.counts.updates,
      moves: plan.noOp ? 0 : plan.counts.moves,
      mappingRepairs: plan.counts.mappingRepairs,
    },
    noOp: plan.noOp,
  });
}
