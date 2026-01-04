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

// Get the full URL to the dashboard
function getDashboardUrl(): string {
  return browser.runtime.getURL(DASHBOARD_PATH);
}

// Check if a tab is our dashboard tab
function isDashboardTab(tab: Browser.tabs.Tab): boolean {
  const dashboardUrl = getDashboardUrl();
  return tab.url?.startsWith(dashboardUrl) ?? false;
}

function isTabberTabUrl(url: string | undefined): boolean {
  if (!url) return false;
  return url.startsWith(browser.runtime.getURL(""));
}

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

async function findDashboardTabInWindow(windowId: number): Promise<Browser.tabs.Tab | undefined> {
  const dashboardUrl = getDashboardUrl();
  const tabs = await browser.tabs.query({ windowId });
  return tabs.find((t) => t.url?.startsWith(dashboardUrl));
}

// Ensure a pinned Tabber tab exists in the given window
async function ensurePinnedTabInWindow(
  windowId: number,
  options?: { activate?: boolean; focusWindow?: boolean }
): Promise<void> {
  try {
    const activate = options?.activate ?? false;
    const focusWindow = options?.focusWindow ?? false;
    const existingDashboard = await findDashboardTabInWindow(windowId);

    if (existingDashboard?.id !== undefined) {
      const dashboardTabId = existingDashboard.id;

      if (!existingDashboard.pinned || activate) {
        await browser.tabs.update(dashboardTabId, { pinned: true, active: activate });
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
    await browser.tabs.create({
      windowId,
      url: getDashboardUrl(),
      pinned: true,
      index: 0,
      active: activate,
    });
    if (focusWindow) {
      await browser.windows.update(windowId, { focused: true });
    }
    console.log(`[Tabber] Created pinned dashboard tab in window ${windowId}`);
  } catch (error) {
    console.error(`[Tabber] Failed to ensure pinned tab in window ${windowId}:`, error);
  }
}

// Ensure pinned tabs exist in all normal windows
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

async function reconcileLinkedWindow(windowId: number, reason: string): Promise<void> {
  try {
    const mapping = await getWindowMappingByBrowserId(windowId);
    if (!mapping?.isLinked) return;

    await syncTabGroupFromWindow(windowId, mapping.groupId);
  } catch (err) {
    console.warn(`[Tabber] Reconcile failed (${reason}) for window ${windowId}:`, err);
  }
}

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

export default defineBackground(() => {
  console.log("[Tabber] Background service worker started");

  registerOpenDashboardContextMenu().catch((err) => {
    console.warn("[Tabber] Context menu registration failed:", err);
  });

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

    // Small delay to let the window initialize.
    setTimeout(() => {
      ensurePinnedTabInWindow(windowId, { activate: false, focusWindow: false });
    }, 150);
  });

  if ("action" in browser) {
    browser.action.onClicked.addListener(async (tab) => {
      const windowId = tab.windowId;
      if (typeof windowId !== "number") return;
      await ensurePinnedTabInWindow(windowId, { activate: true, focusWindow: true });
    });
  }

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

  browser.windows.onRemoved.addListener(async (windowId) => {
    // If a linked window closes, keep the group but clear ephemeral mappings.
    try {
      await unlinkWindowByBrowserId(windowId);
    } catch (err) {
      console.warn("[Tabber] Failed to unlink closed window:", err);
    }
  });

  // Recreate pinned tab if it gets unpinned or closed
  browser.tabs.onRemoved.addListener(async (tabId, removeInfo) => {
    if (!removeInfo.isWindowClosing) {
      // Check if the removed tab was our dashboard
      // We can't check the tab URL after removal, so we verify by checking if dashboard exists
      setTimeout(async () => {
        try {
          const dashboardTab = await findDashboardTabInWindow(removeInfo.windowId);
          const hasDashboard = dashboardTab !== undefined;
          if (!hasDashboard) {
            await ensurePinnedTabInWindow(removeInfo.windowId, { activate: false });
          }
        } catch (error) {
          // Window might have closed
        }
      }, 100);
    }

    scheduleReconcile(removeInfo.windowId, "tab-removed");
  });

  // Keep dashboard pinned if user tries to unpin it
  browser.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
    if (changeInfo.pinned === false && isDashboardTab(tab) && tab.windowId) {
      // Re-pin the dashboard tab
      try {
        await browser.tabs.update(tabId, { pinned: true });
        console.log("[Tabber] Re-pinned dashboard tab");
      } catch (error) {
        console.error("[Tabber] Failed to re-pin dashboard:", error);
      }
    }
  });

  // Auto-update linked windows and record history (Phase 2)
  browser.tabs.onCreated.addListener((tab) => {
    if (tab.windowId) {
      scheduleReconcile(tab.windowId, "tab-created");
    }
  });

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

  browser.tabs.onAttached.addListener(async (tabId, attachInfo) => {
    const newWindowId = attachInfo.newWindowId;
    scheduleReconcile(newWindowId, "tab-attached");

    // Make sure the new window gets a pinned dashboard tab, even if `windows.onCreated` didn't fire/was missing fields.
    setTimeout(() => {
      ensurePinnedTabInWindow(newWindowId, { activate: false, focusWindow: false });
    }, 150);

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
