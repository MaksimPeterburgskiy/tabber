// Tabber Background Service Worker
// Handles pinned tab management, session tracking, and linked-window auto-updating

import {
  createTabGroup,
  ensureSession,
  getWindowMappingByBrowserId,
  getTabGroup,
  getNextTabGroupName,
  linkWindowToTabGroup,
  recordWorkspaceVisitForGroup,
  syncTabGroupFromWindow,
  unlinkWindowByBrowserId,
} from "@/lib/db";

const DASHBOARD_PATH = "/dashboard.html";
const RECONCILE_DEBOUNCE_MS = 250;
const CONTEXT_MENU_OPEN_DASHBOARD_ID = "tabber-open-dashboard";
const ENSURE_PINNED_ALARM_PREFIX = "tabber-ensure-pinned:";
const ENSURE_PINNED_RETRY_WINDOW_MS = 10 * 60_000;
const ENSURE_PINNED_ACTIVATION_THROTTLE_MS = 500;

const ensurePinnedInWindowQueue = new Map<number, Promise<void>>();
const dashboardTabIdByWindowId = new Map<number, number>();
const ensurePinnedLastActivatedEnsureMs = new Map<number, number>();

interface EnsurePinnedRetryState {
  attempts: number;
  until: number;
}

const ensurePinnedRetryState = new Map<number, EnsurePinnedRetryState>();

// Build the full extension URL to the dashboard page.
function getDashboardUrl(): string {
  return browser.runtime.getURL(DASHBOARD_PATH);
}

// Check whether a given tab is pointing at the Tabber dashboard page.
function isDashboardTab(tab: Browser.tabs.Tab): boolean {
  const dashboardUrl = getDashboardUrl();
  const url = tab.url ?? (tab as { pendingUrl?: string }).pendingUrl;
  return url?.startsWith(dashboardUrl) ?? false;
}

// Detect the transient Chrome error thrown while a tab strip is being modified (e.g., during drag).
function isTabsCannotBeEditedError(error: unknown): boolean {
  const message = String(error);
  return message.includes("Tabs cannot be edited right now");
}

// Detect the error returned when a referenced window has already closed.
function isNoSuchWindowError(error: unknown): boolean {
  const message = String(error);
  return message.includes("No window with id") || message.includes("No window with ID");
}

// Build a per-window alarm name used for ensure-pinned retries.
function getEnsurePinnedAlarmName(windowId: number): string {
  return `${ENSURE_PINNED_ALARM_PREFIX}${windowId}`;
}

// Parse a per-window ensure-pinned alarm name back into its window id.
function parseEnsurePinnedAlarmWindowId(name: string): number | undefined {
  if (!name.startsWith(ENSURE_PINNED_ALARM_PREFIX)) return undefined;
  const value = Number(name.slice(ENSURE_PINNED_ALARM_PREFIX.length));
  if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) return undefined;
  return value;
}

// Compute an exponential backoff delay (capped) for ensure-pinned retries.
function computeEnsurePinnedRetryDelayMs(attempts: number): number {
  const base = 100;
  const max = 2000;
  const exp = Math.min(Math.max(attempts - 1, 0), 5);
  return Math.min(base * 2 ** exp, max);
}

// Clear any retry state and cancel a scheduled retry alarm for this window.
async function clearEnsurePinnedRetry(windowId: number): Promise<void> {
  ensurePinnedRetryState.delete(windowId);
  if ("alarms" in browser) {
    await browser.alarms.clear(getEnsurePinnedAlarmName(windowId));
  }
}

// Schedule a retry (via alarms) for ensurePinnedTabInWindowOnce, within a bounded retry window.
async function scheduleEnsurePinnedRetry(windowId: number): Promise<void> {
  if (!("alarms" in browser)) return;

  const now = Date.now();
  const existing = ensurePinnedRetryState.get(windowId);

  const until = existing?.until ?? now + ENSURE_PINNED_RETRY_WINDOW_MS;
  if (now > until) {
    await clearEnsurePinnedRetry(windowId);
    return;
  }

  const attempts = (existing?.attempts ?? 0) + 1;
  ensurePinnedRetryState.set(windowId, { attempts, until });

  const delayMs = computeEnsurePinnedRetryDelayMs(attempts);
  await browser.alarms.create(getEnsurePinnedAlarmName(windowId), { when: now + delayMs });
}

// Serialize ensure-pinned work per window to avoid races between rapid events.
async function runExclusiveForWindow(windowId: number, fn: () => Promise<void>): Promise<void> {
  const previous = ensurePinnedInWindowQueue.get(windowId) ?? Promise.resolve();

  // Keep the queue alive even if a prior task failed.
  const next = previous
    .catch(() => undefined)
    .then(fn)
    .finally(() => {
      if (ensurePinnedInWindowQueue.get(windowId) === next) {
        ensurePinnedInWindowQueue.delete(windowId);
      }
    });

  ensurePinnedInWindowQueue.set(windowId, next);
  await next;
}

async function removeTabsBestEffort(tabIds: number[]): Promise<void> {
  if (tabIds.length === 0) return;

  try {
    await browser.tabs.remove(tabIds);
  } catch {
    await Promise.allSettled(tabIds.map((tabId) => browser.tabs.remove(tabId).catch(() => undefined)));
  }
}

// Check whether a URL belongs to this extension (internal pages should not be synced).
function isTabberTabUrl(url: string | undefined): boolean {
  if (!url) return false;
  return url.startsWith(browser.runtime.getURL(""));
}

// Check whether a URL is eligible to be included in the sync model/history.
function isSyncableUrl(url: string | undefined): boolean {
  if (!url) return false;
  if (isTabberTabUrl(url)) return false;
  if (
    url.startsWith("chrome://") ||
    url.startsWith("chrome-extension://") ||
    url.startsWith("about:") ||
    url.startsWith("moz-extension://")
  ) {
    return false;
  }
  return true;
}

type DetachedTabContext = {
  oldWindowId: number;
  oldLinkedGroupId?: string;
  detachedAt: number;
};

const detachedTabs = new Map<number, DetachedTabContext>();

// Find all dashboard tabs in a window (sorted so the left-most/first tab is returned first).
async function findDashboardTabsInWindow(windowId: number): Promise<Browser.tabs.Tab[]> {
  const dashboardUrl = getDashboardUrl();
  const tabs = await browser.tabs.query({ windowId });
  return tabs
    .filter((t) => t.url?.startsWith(dashboardUrl))
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
}

// Find the "primary" dashboard tab in a window (if multiple exist, returns the left-most one).
async function findDashboardTabInWindow(windowId: number): Promise<Browser.tabs.Tab | undefined> {
  const tabs = await findDashboardTabsInWindow(windowId);
  return tabs[0];
}

interface EnsurePinnedOptions {
  activate?: boolean;
  focusWindow?: boolean;
}

// Ensure the dashboard exists in a window as the left-most pinned tab (optionally activate and/or focus the window).
async function ensurePinnedTabInWindowOnce(
  windowId: number,
  options?: EnsurePinnedOptions
): Promise<void> {
  const activate = options?.activate ?? false;
  const focusWindow = options?.focusWindow ?? false;

  const cachedDashboardTabId = dashboardTabIdByWindowId.get(windowId);
  if (cachedDashboardTabId !== undefined) {
    try {
      const tab = await browser.tabs.get(cachedDashboardTabId);
      if (tab.windowId === windowId && isDashboardTab(tab)) {
        const dashboardTabs = await findDashboardTabsInWindow(windowId);
        const extras = dashboardTabs.filter((t) => t.id !== undefined && t.id !== cachedDashboardTabId);
        if (extras.length > 0) {
          await removeTabsBestEffort(extras.map((t) => t.id!));
        }

        if (!tab.pinned || activate) {
          const update = activate ? { pinned: true, active: true } : { pinned: true };
          await browser.tabs.update(cachedDashboardTabId, update);
        }

        if (tab.index !== 0) {
          await browser.tabs.move(cachedDashboardTabId, { index: 0 });
        }

        if (focusWindow) {
          await browser.windows.update(windowId, { focused: true });
        }
        return;
      }

      // Cached tab moved to another window or navigated; clear stale cache and fall back to a fresh query.
      dashboardTabIdByWindowId.delete(windowId);
    } catch {
      dashboardTabIdByWindowId.delete(windowId);
    }
  }

  const dashboardTabs = await findDashboardTabsInWindow(windowId);
  const existingDashboard = dashboardTabs[0];

  if (existingDashboard?.id !== undefined) {
    const dashboardTabId = existingDashboard.id;
    dashboardTabIdByWindowId.set(windowId, dashboardTabId);

    const extras = dashboardTabs.filter((t) => t.id !== undefined && t.id !== dashboardTabId);
    if (extras.length > 0) {
      await removeTabsBestEffort(extras.map((t) => t.id!));
    }

    if (!existingDashboard.pinned || activate) {
      const update = activate ? { pinned: true, active: true } : { pinned: true };
      await browser.tabs.update(dashboardTabId, update);
    }

    if (existingDashboard.index !== 0) {
      await browser.tabs.move(dashboardTabId, { index: 0 });
    }

    if (focusWindow) {
      await browser.windows.update(windowId, { focused: true });
    }
    return;
  }

  // Create pinned dashboard tab at the start
  const created = await browser.tabs.create({
    windowId,
    url: getDashboardUrl(),
    pinned: true,
    index: 0,
    active: activate,
  });
  if (created.id !== undefined) {
    dashboardTabIdByWindowId.set(windowId, created.id);
  } else {
    const createdTabs = await findDashboardTabsInWindow(windowId);
    const createdDashboard = createdTabs[0];
    if (createdDashboard?.id !== undefined) {
      dashboardTabIdByWindowId.set(windowId, createdDashboard.id);
    }
  }
  if (focusWindow) {
    await browser.windows.update(windowId, { focused: true });
  }
  console.log(`[Tabber] Created pinned dashboard tab in window ${windowId}`);
}

// Ensure a pinned dashboard tab exists, retrying via alarms on transient errors (e.g. during tab drag).
async function ensurePinnedTabInWindowWithRetry(
  windowId: number,
  options?: EnsurePinnedOptions
): Promise<void> {
  await runExclusiveForWindow(windowId, async () => {
    try {
      await ensurePinnedTabInWindowOnce(windowId, options);
      await clearEnsurePinnedRetry(windowId);
      return;
    } catch (error) {
      if (isNoSuchWindowError(error)) {
        await clearEnsurePinnedRetry(windowId);
        return;
      }

      if (isTabsCannotBeEditedError(error)) {
        await scheduleEnsurePinnedRetry(windowId);
        return;
      }

      await clearEnsurePinnedRetry(windowId);
      console.error(`[Tabber] Failed to ensure pinned tab in window ${windowId}:`, error);
    }
  });
}

// Best-effort ensure the dashboard tab exists/pinned without scheduling retries.
async function ensurePinnedTabInWindow(
  windowId: number,
  options?: EnsurePinnedOptions
): Promise<void> {
  await runExclusiveForWindow(windowId, async () => {
    try {
      await ensurePinnedTabInWindowOnce(windowId, options);
    } catch (error) {
      console.error(`[Tabber] Failed to ensure pinned tab in window ${windowId}:`, error);
    }
  });
}

// Ensure pinned tabs exist in all normal windows (used at startup).
async function ensurePinnedTabsInAllWindows(): Promise<void> {
  try {
    const windows = await browser.windows.getAll({ windowTypes: ["normal"] });
    for (const win of windows) {
      if (win.id) {
        await ensurePinnedTabInWindow(win.id, { activate: false });
      }
    }
  } catch (error) {
    console.error("[Tabber] Failed to ensure pinned tabs:", error);
  }
}

const reconcileTimers = new Map<number, number>();

// Debounce reconcile runs for a window so bursts of tab events coalesce into a single sync.
function scheduleReconcile(windowId: number, reason: string): void {
  const existing = reconcileTimers.get(windowId);
  if (existing) clearTimeout(existing);

  const timer = setTimeout(async () => {
    reconcileTimers.delete(windowId);
    await reconcileLinkedWindow(windowId, reason);
  }, RECONCILE_DEBOUNCE_MS);

  // In MV3, setTimeout returns a number-like id in most environments.
  reconcileTimers.set(windowId, timer as unknown as number);
}

// If a window is linked, sync its tab group from the current window state.
async function reconcileLinkedWindow(windowId: number, reason: string): Promise<void> {
  try {
    const mapping = await getWindowMappingByBrowserId(windowId);
    if (!mapping?.isLinked) return;

    await syncTabGroupFromWindow(windowId, mapping.groupId);
  } catch (err) {
    console.warn(`[Tabber] Reconcile failed (${reason}) for window ${windowId}:`, err);
  }
}

// On startup: ensure sessions exist for all windows and reconcile any window already linked to a group.
async function initializeSessionsAndLinks(): Promise<void> {
  const windows = await browser.windows.getAll({ windowTypes: ["normal"] });
  for (const win of windows) {
    if (!win.id) continue;
    await ensureSession(win.id);

    const mapping = await getWindowMappingByBrowserId(win.id);
    if (mapping?.isLinked) {
      scheduleReconcile(win.id, "startup");
    }
  }
}

// Register the "Open Dashboard" context menu entry on the extension action.
async function registerOpenDashboardContextMenu(): Promise<void> {
  try {
    if (!("contextMenus" in browser)) return;

    // Best-effort cleanup to avoid duplicate-id errors across restarts.
    await browser.contextMenus.removeAll();

    const baseItem = {
      id: CONTEXT_MENU_OPEN_DASHBOARD_ID,
      title: "Open Dashboard",
    } as const;

    // MV3 (Chromium) uses "action"; older/Firefox may use "browser_action".
    try {
      await browser.contextMenus.create({ ...baseItem, contexts: ["action", "browser_action"] as never });
      return;
    } catch {
      // Fall through to per-browser contexts.
    }

    try {
      await browser.contextMenus.create({ ...baseItem, contexts: ["action"] as never });
    } catch {
      await browser.contextMenus.create({ ...baseItem, contexts: ["browser_action"] as never });
    }
  } catch (err) {
    console.warn("[Tabber] Failed to register context menu:", err);
  }
}

// Background service worker entrypoint: registers listeners and bootstraps pinned dashboard + sync behavior.
export default defineBackground(() => {
  console.log("[Tabber] Background service worker started");

  // Handle per-window ensure-pinned retries via the alarms API (MV3-friendly).
  if ("alarms" in browser) {
    browser.alarms.onAlarm.addListener((alarm) => {
      const windowId = parseEnsurePinnedAlarmWindowId(alarm.name);
      if (windowId === undefined) return;

      ensurePinnedTabInWindowWithRetry(windowId, { activate: false, focusWindow: false }).catch((err) => {
        console.warn("[Tabber] Ensure pinned alarm failed:", err);
      });
    });
  }

  // Register the "Open Dashboard" context menu on startup (best-effort).
  registerOpenDashboardContextMenu().catch((err) => {
    console.warn("[Tabber] Context menu registration failed:", err);
  });

  // Re-register context menu after install/update, because some browsers clear menu state on reloads.
  browser.runtime.onInstalled.addListener(() => {
    registerOpenDashboardContextMenu().catch((err) => {
      console.warn("[Tabber] Context menu registration failed:", err);
    });
  });

  // Ensure pinned tabs exist on startup
  ensurePinnedTabsInAllWindows();

  // Track all current windows as sessions and reconcile any linked windows
  initializeSessionsAndLinks().catch((err) => {
    console.warn("[Tabber] Failed to initialize sessions:", err);
  });

  // Create pinned tab when a new window is created
  browser.windows.onCreated.addListener(async (window) => {
    const windowId = window.id;
    if (!windowId) return;

    // Some browsers omit the `type` field here; treat missing as "normal".
    if (window.type && window.type !== "normal") return;

    await ensureSession(windowId);

    // When a tab is dragged into a new window, Chrome may briefly reject tab edits until the drag completes.
    await ensurePinnedTabInWindowWithRetry(windowId, { activate: false, focusWindow: false });
  });

  // Fallback: when a dragged-out window becomes focused, ensure it has a pinned dashboard.
  browser.windows.onFocusChanged.addListener(async (windowId) => {
    if (windowId === browser.windows.WINDOW_ID_NONE) return;
    try {
      const win = await browser.windows.get(windowId);
      // Some browsers omit the `type` field here; treat missing as "normal".
      if (win.type && win.type !== "normal") return;

      await ensurePinnedTabInWindowWithRetry(windowId, { activate: false, focusWindow: false });
    } catch {
      // Window might have closed.
    }
  });

  // Another fallback: after a drag completes, Chrome will typically activate the tab in the destination window.
  // Ensuring here covers cases where the earlier attempts ran while the tab strip was still "not editable".
  browser.tabs.onActivated.addListener(async (activeInfo) => {
    const retryState = ensurePinnedRetryState.get(activeInfo.windowId);
    if (!retryState) return;

    const now = Date.now();
    if (now > retryState.until) {
      await clearEnsurePinnedRetry(activeInfo.windowId);
      return;
    }

    const last = ensurePinnedLastActivatedEnsureMs.get(activeInfo.windowId);
    if (last !== undefined && now - last < ENSURE_PINNED_ACTIVATION_THROTTLE_MS) return;
    ensurePinnedLastActivatedEnsureMs.set(activeInfo.windowId, now);

    await ensurePinnedTabInWindowWithRetry(activeInfo.windowId, { activate: false, focusWindow: false });
  });

  // Clicking the extension action focuses/activates the dashboard in the current window.
  if ("action" in browser) {
    browser.action.onClicked.addListener(async (tab) => {
      const windowId = tab.windowId;
      if (typeof windowId !== "number") return;
      await ensurePinnedTabInWindow(windowId, { activate: true, focusWindow: true });
    });
  }

  // Handle the "Open Dashboard" context menu click (action icon menu).
  if ("contextMenus" in browser) {
    browser.contextMenus.onClicked.addListener(async (info, tab) => {
      if (info.menuItemId !== CONTEXT_MENU_OPEN_DASHBOARD_ID) return;

      const windowId = tab?.windowId;
      if (typeof windowId === "number") {
        await ensurePinnedTabInWindow(windowId, { activate: true, focusWindow: true });
        return;
      }

      const focused = await browser.windows.getLastFocused({ windowTypes: ["normal"] });
      if (focused?.id) {
        await ensurePinnedTabInWindow(focused.id, { activate: true, focusWindow: true });
      }
    });
  }

  // Cleanup per-window mappings and retry state when a window closes.
  browser.windows.onRemoved.addListener(async (windowId) => {
    // If a linked window closes, keep the group but clear ephemeral mappings.
    try {
      await unlinkWindowByBrowserId(windowId);
    } catch (err) {
      console.warn("[Tabber] Failed to unlink closed window:", err);
    }

    dashboardTabIdByWindowId.delete(windowId);
    ensurePinnedInWindowQueue.delete(windowId);
    ensurePinnedLastActivatedEnsureMs.delete(windowId);
    await clearEnsurePinnedRetry(windowId);
  });

  // Recreate pinned dashboard tab if it gets closed (and keep linked windows in sync).
  browser.tabs.onRemoved.addListener(async (tabId, removeInfo) => {
    if (!removeInfo.isWindowClosing) {
      if (dashboardTabIdByWindowId.get(removeInfo.windowId) === tabId) {
        dashboardTabIdByWindowId.delete(removeInfo.windowId);
      }

      // We can't check the tab URL after removal, so verify by checking whether a dashboard tab still exists.
      try {
        const dashboardTab = await findDashboardTabInWindow(removeInfo.windowId);
        const hasDashboard = dashboardTab !== undefined;
        if (!hasDashboard) {
          await ensurePinnedTabInWindowWithRetry(removeInfo.windowId, { activate: false, focusWindow: false });
        }
      } catch {
        // Window might have closed
      }
    }

    scheduleReconcile(removeInfo.windowId, "tab-removed");
  });

  // Keep dashboard pinned if user tries to unpin it
  browser.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
    if (!tab.windowId) return;
    if (!isDashboardTab(tab)) return;

    if (changeInfo.pinned === false) {
      // Re-pin the dashboard tab
      try {
        await browser.tabs.update(tabId, { pinned: true });
        console.log("[Tabber] Re-pinned dashboard tab");
      } catch (error) {
        console.error("[Tabber] Failed to re-pin dashboard:", error);
      }
    }

    // When Chrome restores windows/tabs, the dashboard URL may be set after the window is created and after we
    // may have already created one. Ensuring here dedupes to a single pinned dashboard tab.
    if (changeInfo.url || changeInfo.status === "complete") {
      await ensurePinnedTabInWindowWithRetry(tab.windowId, { activate: false, focusWindow: false });
    }
  });

  // Trigger reconcile when a new tab is created (linked windows will sync shortly after).
  browser.tabs.onCreated.addListener((tab) => {
    if (!tab.windowId) return;

    // During session restore (common on macOS when a window is "closed" but Chrome keeps running), Chrome may
    // re-create the pinned dashboard tab after the window exists. Ensure here to dedupe to a single dashboard.
    if (isDashboardTab(tab)) {
      ensurePinnedTabInWindowWithRetry(tab.windowId, { activate: false, focusWindow: false }).catch((err) => {
        console.warn("[Tabber] Failed to ensure dashboard on tab-created:", err);
      });
      return;
    }

    scheduleReconcile(tab.windowId, "tab-created");
  });

  // Trigger reconcile when a tab is reordered.
  browser.tabs.onMoved.addListener((tabId, moveInfo) => {
    scheduleReconcile(moveInfo.windowId, "tab-moved");
  });

  // When a tab is dragged out into its own new window:
  // - ensure the pinned dashboard exists in the new window
  // - if the source window is linked, create a new tab group in the same workspace and link the new window to it
  browser.tabs.onDetached.addListener(async (tabId, detachInfo) => {
    scheduleReconcile(detachInfo.oldWindowId, "tab-detached");
    try {
      const mapping = await getWindowMappingByBrowserId(detachInfo.oldWindowId);
      detachedTabs.set(tabId, {
        oldWindowId: detachInfo.oldWindowId,
        oldLinkedGroupId: mapping?.isLinked ? mapping.groupId : undefined,
        detachedAt: Date.now(),
      });

      // Best-effort cleanup to avoid leaking entries.
      setTimeout(() => {
        const existing = detachedTabs.get(tabId);
        if (existing && Date.now() - existing.detachedAt > 10_000) {
          detachedTabs.delete(tabId);
        }
      }, 10_000);
    } catch (err) {
      console.warn("[Tabber] Failed to capture detach context:", err);
    }
  });

  // When a detached tab is attached into a new window, optionally create/link a new group and ensure the dashboard exists.
  browser.tabs.onAttached.addListener(async (tabId, attachInfo) => {
    const newWindowId = attachInfo.newWindowId;
    scheduleReconcile(newWindowId, "tab-attached");

    // Make sure the new window gets a pinned dashboard tab, even if `windows.onCreated` didn't fire/was missing fields.
    // When a tab is dragged into a new window, Chrome may briefly reject tab edits until the drag completes.
    await ensurePinnedTabInWindowWithRetry(newWindowId, { activate: false, focusWindow: false });

    const detachContext = detachedTabs.get(tabId);
    if (!detachContext) return;
    detachedTabs.delete(tabId);

    // Only consider "tab dragged out into its own new window" (not moved into an existing window).
    if (!detachContext.oldLinkedGroupId) return;

    try {
      // If the destination window is already linked, treat this as a move between existing windows.
      const existingDestMapping = await getWindowMappingByBrowserId(newWindowId);
      if (existingDestMapping?.isLinked) return;

      // Heuristic: a "dragged out into its own new window" window should contain no internal/non-syncable pages,
      // and exactly this one syncable tab.
      const destTabs = await browser.tabs.query({ windowId: newWindowId });
      const hasNonTabberNonSyncable = destTabs.some((t) => {
        if (!t.url) return false;
        return !isTabberTabUrl(t.url) && !isSyncableUrl(t.url);
      });
      if (hasNonTabberNonSyncable) return;

      const syncableTabs = destTabs.filter((t) => t.id !== undefined && isSyncableUrl(t.url));
      if (syncableTabs.length !== 1 || syncableTabs[0]?.id !== tabId) return;

      const sourceGroup = await getTabGroup(detachContext.oldLinkedGroupId);
      if (!sourceGroup) return;

      const groupName = await getNextTabGroupName();
      const newGroup = await createTabGroup(sourceGroup.workspaceId, groupName);

      await ensureSession(newWindowId);
      await linkWindowToTabGroup(newWindowId, newGroup.id);

      scheduleReconcile(newWindowId, "detached-window-linked");
    } catch (err) {
      console.warn("[Tabber] Failed to link detached window to new group:", err);
    }
  });

  // Trigger reconcile on tab navigations/title changes, and record history for linked windows (best-effort).
  browser.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
    if (!tab.windowId) return;

    // Keep the dashboard pinned (above), but don't let it drive the sync model.
    if (isTabberTabUrl(tab.url)) return;

    if (changeInfo.pinned !== undefined || changeInfo.url || changeInfo.title || changeInfo.status === "complete") {
      scheduleReconcile(tab.windowId, "tab-updated");
    }

    // History capture: record navigations in linked windows (best-effort).
    if (changeInfo.status === "complete" && isSyncableUrl(tab.url)) {
      const mapping = await getWindowMappingByBrowserId(tab.windowId);
      if (!mapping?.isLinked) return;
      await recordWorkspaceVisitForGroup({
        groupId: mapping.groupId,
        url: tab.url!,
        title: tab.title || "Untitled",
      });
    }
  });
});
