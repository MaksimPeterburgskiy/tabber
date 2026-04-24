// Tabber Background Service Worker
// Handles pinned tab management, session tracking, and linked-window auto-updating

import { elapsedHighResMs, highResNowMs } from "@tabber/shared";
import {
    applyTabGroupToWindow,
    createTabGroup,
    createEmptyLinkedTabGroupInNewWindow,
    exportExtensionStateSnapshotForTests,
    db,
    ensureSession,
    getMaterializerDebugState,
    getAppSettings,
    getNextTabGroupName,
    getTabEntriesForGroup,
    getTabGroup,
    getWindowMappingByBrowserId,
    linkWindowToTabGroup,
    recordWorkspaceVisitForGroup,
    resetExtensionLocalStateForTests,
    seedWorkspaceFixtureForTests,
    setYjsMaterializerActive,
    syncTabGroupFromWindow,
    unlinkWindowByBrowserId,
    updateTabEntry,
    waitForMaterializerIdleForTests,
} from "@/lib/db";
import { subscribeDbInvalidated } from "@/lib/dbBroadcast";
import {
  areExtensionTestHooksEnabled,
  exportExtensionDiagnostics,
  recordExtensionDiagnostic,
  recordExtensionDiagnosticLocally,
  resetExtensionDiagnostics,
  startExtensionDiagnostics,
  TABBER_INTERNAL_RECORD_DIAGNOSTIC_MESSAGE_TYPE,
  type TabberInternalRecordDiagnosticMessage,
} from "@/lib/diagnostics";
import { clearTabberSyncOwnerLeaseForTests, startTabberSyncOwnerLease } from "@/lib/syncOwner";
import { syncWindowFromTabGroup } from "@/lib/windowAutoUpdate";
import {
  getTabberSyncDebugState,
  setTabberSyncConfig,
  setTabberSyncOwnerActive,
  tabberWsSyncBaseUrlFromServerBaseUrl,
} from "@/lib/yjs";
import {
  clearWindowReconcileSuppression,
  getWindowReconcileSuppressionStatus,
  restoreWindowReconcileSuppression,
  setWindowReconcileSuppression,
  type WindowReconcileSuppressionState,
} from "@/lib/reconcileSuppression";
import { registerTabReplacementListener } from "@/lib/tabReplacementListener";

const DASHBOARD_PATH = "/dashboard.html";
const RECONCILE_DEBOUNCE_MS = 150;
const APPLY_RECONCILE_SUPPRESSION_FALLBACK_MS = 5 * 60_000;
const CONTEXT_MENU_OPEN_DASHBOARD_ID = "tabber-open-dashboard";
const ENSURE_PINNED_ALARM_PREFIX = "tabber-ensure-pinned:";
const ENSURE_PINNED_RETRY_WINDOW_MS = 10 * 60_000;
const ENSURE_PINNED_ACTIVATION_THROTTLE_MS = 500;
const TEST_IDLE_POLL_MS = 50;
const TEST_IDLE_QUIESCENCE_MS = 300;

type TabberTestMessage =
  | { type: "tabber:test:diagnostics:start"; runId: string }
  | { type: "tabber:test:diagnostics:reset" }
  | { type: "tabber:test:diagnostics:export" }
  | { type: "tabber:test:fixture:reset-state" }
  | {
      type: "tabber:test:fixture:seed";
      workspaceName: string;
      groupCount: number;
      tabsPerGroup: number;
      pinnedEvery?: number;
    }
  | {
      type: "tabber:test:fixture:create-linked-window";
      workspaceId: string;
      groupName?: string;
    }
  | {
      type: "tabber:test:fixture:link-window";
      groupId: string;
    }
  | {
      type: "tabber:test:fixture:create-window";
      url?: string;
    }
  | {
      type: "tabber:test:fixture:apply-link-window";
      windowId: number;
      groupId: string;
    }
  | {
      type: "tabber:test:window:mutate";
      windowId: number;
      action: "add" | "navigate" | "pin" | "close" | "move";
      syncStrategy?: "browser" | "entry";
      tabIndex?: number;
      url?: string;
      targetIndex?: number;
      pinned?: boolean;
    }
  | { type: "tabber:test:window:tabs"; windowId: number }
  | { type: "tabber:test:state:export" }
  | { type: "tabber:test:idle:wait"; timeoutMs?: number };

type TabberInternalMessage =
  | TabberInternalRecordDiagnosticMessage
  | { type: "tabber:internal:reconcile-suppress"; windowId: number; durationMs?: number }
  | { type: "tabber:internal:reconcile-clear"; windowId: number };

const ensurePinnedInWindowQueue = new Map<number, Promise<void>>();
const dashboardTabIdByWindowId = new Map<number, number>();
const ensurePinnedLastActivatedEnsureMs = new Map<number, number>();

interface EnsurePinnedRetryState {
  attempts: number;
  until: number;
}

const ensurePinnedRetryState = new Map<number, EnsurePinnedRetryState>();
let backgroundOwnsSync = false;

interface PersistedAutoUpdateRetryState {
  groupId: string;
  reason: string;
  notBefore: number;
}

interface PendingAutoUpdateRequest {
  groupId: string;
  reason: string;
  materializationId?: string;
  enqueuedAt: number;
  generation: number;
}

interface AutoUpdateSchedulerState {
  running: boolean;
  runningRequest: PendingAutoUpdateRequest | null;
  pending: PendingAutoUpdateRequest | null;
  generation: number;
  completedGeneration: number;
  waiters: Array<{
    generation: number;
    resolve: () => void;
  }>;
}

interface PersistedReconcileState {
  pending: boolean;
  lastRequestedAtMs: number;
  lastReason: string;
}

interface PersistedDetachedTabContext {
  oldWindowId: number;
  oldLinkedGroupId?: string;
  detachedAt: number;
}

interface PersistedBackgroundRuntimeState {
  dashboardTabIdByWindowId: Array<[number, number]>;
  ensurePinnedLastActivatedEnsureMs: Array<[number, number]>;
  ensurePinnedRetryState: Array<[number, EnsurePinnedRetryState]>;
  reconcileSuppressUntilMs: Array<[number, number]>;
  reconcileSuppressedActiveWindowIds: number[];
  autoUpdateSuppressUntilMs: Array<[number, number]>;
  detachedTabs: Array<[number, PersistedDetachedTabContext]>;
  autoUpdateRetryState: Array<[number, PersistedAutoUpdateRetryState]>;
  reconcileStateByWindowId: Array<[number, PersistedReconcileState]>;
}

const BACKGROUND_RUNTIME_STATE_KEY = "tabber:background-runtime-state";
let runtimeStatePersistPromise: Promise<void> | null = null;
let runtimeStatePersistDirty = false;

type StorageAreaLike = Pick<Browser.storage.StorageArea, "get" | "set" | "remove">;

function getRuntimeStateStorage(): {
  storageArea: StorageAreaLike;
  isSessionBacked: boolean;
} {
  const sessionArea = (browser.storage as unknown as {
    session?: Browser.storage.StorageArea;
  }).session;
  if (sessionArea) {
    return {
      storageArea: sessionArea,
      isSessionBacked: true,
    };
  }

  return {
    storageArea: browser.storage.local,
    isSessionBacked: false,
  };
}

async function resetBackgroundRuntimeStateForTests(): Promise<void> {
  runtimeStatePersistDirty = false;
  await runtimeStatePersistPromise?.catch(() => undefined);
  runtimeStatePersistPromise = null;

  for (const state of reconcileStateByWindowId.values()) {
    if (state.timerId !== undefined) clearTimeout(state.timerId);
  }
  for (const retryTimer of autoUpdateRetryTimers.values()) {
    clearTimeout(retryTimer);
  }

  dashboardTabIdByWindowId.clear();
  ensurePinnedInWindowQueue.clear();
  ensurePinnedLastActivatedEnsureMs.clear();
  ensurePinnedRetryState.clear();
  detachedTabs.clear();
  resolveAllAutoUpdateWaitersForTests();
  autoUpdateSchedulerByWindowId.clear();
  autoUpdateActiveWindows.clear();
  reconcileSuppressUntilMs.clear();
  reconcileSuppressedActiveWindows.clear();
  autoUpdateSuppressUntilMs.clear();
  autoUpdateRetryTimers.clear();
  autoUpdateRetryState.clear();
  reconcileStateByWindowId.clear();

  if ("alarms" in browser) {
    const alarms = await browser.alarms.getAll().catch(() => []);
    await Promise.allSettled(
      alarms
        .filter((alarm) => parseEnsurePinnedAlarmWindowId(alarm.name) !== undefined)
        .map((alarm) => browser.alarms.clear(alarm.name))
    );
  }

  await getRuntimeStateStorage().storageArea.remove(BACKGROUND_RUNTIME_STATE_KEY).catch(() => undefined);
}

function mapToArray<V>(map: Map<number, V>): Array<[number, V]> {
  return Array.from(map.entries());
}

function mapFromArray<V>(entries: Array<[number, V]> | undefined, target: Map<number, V>): void {
  target.clear();
  if (!entries) return;
  for (const [key, value] of entries) {
    if (typeof key === "number" && Number.isFinite(key)) {
      target.set(key, value);
    }
  }
}

async function configureYjsSyncFromSettings(): Promise<void> {
  const settings = await getAppSettings({ allowCache: false });
  const serverUrl = settings.selfHostMode ? tabberWsSyncBaseUrlFromServerBaseUrl(settings.selfHostServerUrl) : "";
  await setTabberSyncConfig({
    enabled: settings.selfHostMode && !!serverUrl,
    serverUrl,
    token: settings.selfHostAuthToken,
  });
}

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
  persistBackgroundRuntimeStateSoon();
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
  persistBackgroundRuntimeStateSoon();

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
      persistBackgroundRuntimeStateSoon();
    } catch {
      dashboardTabIdByWindowId.delete(windowId);
      persistBackgroundRuntimeStateSoon();
    }
  }

  const dashboardTabs = await findDashboardTabsInWindow(windowId);
  const existingDashboard = dashboardTabs[0];

  if (existingDashboard?.id !== undefined) {
    const dashboardTabId = existingDashboard.id;
    dashboardTabIdByWindowId.set(windowId, dashboardTabId);
    persistBackgroundRuntimeStateSoon();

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
    persistBackgroundRuntimeStateSoon();
  } else {
    const createdTabs = await findDashboardTabsInWindow(windowId);
    const createdDashboard = createdTabs[0];
    if (createdDashboard?.id !== undefined) {
      dashboardTabIdByWindowId.set(windowId, createdDashboard.id);
      persistBackgroundRuntimeStateSoon();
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

const autoUpdateSchedulerByWindowId = new Map<number, AutoUpdateSchedulerState>();
const autoUpdateActiveWindows = new Set<number>();
const reconcileSuppressUntilMs = new Map<number, number>();
const reconcileSuppressedActiveWindows = new Set<number>();
const reconcileSuppressionState: WindowReconcileSuppressionState = {
  untilMsByWindowId: reconcileSuppressUntilMs,
  activeWindowIds: reconcileSuppressedActiveWindows,
};
const autoUpdateSuppressUntilMs = new Map<number, number>();
const autoUpdateRetryTimers = new Map<number, number>();
const autoUpdateRetryState = new Map<number, PersistedAutoUpdateRetryState>();

interface ReconcileState {
  pending: boolean;
  running: boolean;
  lastRequestedAtMs: number;
  lastReason: string;
  timerId?: number;
}

const reconcileStateByWindowId = new Map<number, ReconcileState>();

function getReconcileState(windowId: number): ReconcileState {
  const existing = reconcileStateByWindowId.get(windowId);
  if (existing) return existing;
  const created: ReconcileState = {
    pending: false,
    running: false,
    lastRequestedAtMs: 0,
    lastReason: "unknown",
  };
  reconcileStateByWindowId.set(windowId, created);
  return created;
}

function snapshotBackgroundRuntimeState(): PersistedBackgroundRuntimeState {
  return {
    dashboardTabIdByWindowId: mapToArray(dashboardTabIdByWindowId),
    ensurePinnedLastActivatedEnsureMs: mapToArray(ensurePinnedLastActivatedEnsureMs),
    ensurePinnedRetryState: mapToArray(ensurePinnedRetryState),
    reconcileSuppressUntilMs: mapToArray(reconcileSuppressUntilMs),
    reconcileSuppressedActiveWindowIds: Array.from(reconcileSuppressedActiveWindows),
    autoUpdateSuppressUntilMs: mapToArray(autoUpdateSuppressUntilMs),
    detachedTabs: mapToArray(detachedTabs),
    autoUpdateRetryState: mapToArray(autoUpdateRetryState),
    reconcileStateByWindowId: Array.from(reconcileStateByWindowId.entries()).map(([windowId, state]) => [
      windowId,
      {
        pending: state.pending,
        lastRequestedAtMs: state.lastRequestedAtMs,
        lastReason: state.lastReason,
      },
    ]),
  };
}

function persistBackgroundRuntimeStateSoon(): void {
  runtimeStatePersistDirty = true;
  if (runtimeStatePersistPromise) return;
  runtimeStatePersistPromise = Promise.resolve()
    .then(async () => {
      const { storageArea } = getRuntimeStateStorage();
      while (runtimeStatePersistDirty) {
        runtimeStatePersistDirty = false;
        await storageArea.set({
          [BACKGROUND_RUNTIME_STATE_KEY]: snapshotBackgroundRuntimeState(),
        });
      }
    })
    .catch((error) => {
      console.warn("[Tabber] Failed to persist background runtime state:", error);
    })
    .finally(() => {
      runtimeStatePersistPromise = null;
    });
}

function scheduleAutoUpdateRetryTimer(windowId: number, state: PersistedAutoUpdateRetryState): void {
  const existing = autoUpdateRetryTimers.get(windowId);
  if (existing) clearTimeout(existing);

  const delayMs = Math.max(state.notBefore - Date.now(), 0);
  const timer = setTimeout(() => {
    autoUpdateRetryTimers.delete(windowId);
    void requestAutoUpdate(windowId, state.groupId, `${state.reason}:retry`).catch(() => undefined);
  }, delayMs) as unknown as number;

  autoUpdateRetryTimers.set(windowId, timer);
}

async function restoreBackgroundRuntimeState(): Promise<void> {
  const { storageArea, isSessionBacked } = getRuntimeStateStorage();
  const raw = await storageArea.get(BACKGROUND_RUNTIME_STATE_KEY);
  const persisted = raw[BACKGROUND_RUNTIME_STATE_KEY] as Partial<PersistedBackgroundRuntimeState> | undefined;
  if (!persisted || typeof persisted !== "object") return;

  mapFromArray(persisted.dashboardTabIdByWindowId, dashboardTabIdByWindowId);
  mapFromArray(persisted.ensurePinnedLastActivatedEnsureMs, ensurePinnedLastActivatedEnsureMs);
  mapFromArray(persisted.ensurePinnedRetryState, ensurePinnedRetryState);
  const reconcileSuppressedActiveWindowIds =
    persisted.reconcileSuppressedActiveWindowIds ??
    (isSessionBacked ? undefined : persisted.reconcileSuppressUntilMs?.map(([windowId]) => windowId));
  restoreWindowReconcileSuppression(reconcileSuppressionState, {
    timedEntries: persisted.reconcileSuppressUntilMs,
    activeWindowIds: reconcileSuppressedActiveWindowIds,
    canRestoreActiveSuppression: isSessionBacked,
  });
  mapFromArray(persisted.autoUpdateSuppressUntilMs, autoUpdateSuppressUntilMs);
  mapFromArray(persisted.detachedTabs, detachedTabs);
  mapFromArray(persisted.autoUpdateRetryState, autoUpdateRetryState);

  reconcileStateByWindowId.clear();
  for (const [windowId, state] of persisted.reconcileStateByWindowId ?? []) {
    if (typeof windowId !== "number" || !state) continue;
    reconcileStateByWindowId.set(windowId, {
      pending: !!state.pending,
      running: false,
      lastRequestedAtMs: state.lastRequestedAtMs ?? 0,
      lastReason: state.lastReason ?? "restored",
    });
  }

  const now = Date.now();
  for (const [windowId, until] of autoUpdateSuppressUntilMs.entries()) {
    if (until <= now) autoUpdateSuppressUntilMs.delete(windowId);
  }
  for (const [tabId, detached] of detachedTabs.entries()) {
    if (now - detached.detachedAt > 10_000) detachedTabs.delete(tabId);
  }
  for (const [windowId, retry] of ensurePinnedRetryState.entries()) {
    if (retry.until <= now) ensurePinnedRetryState.delete(windowId);
  }

  let prunedAutoUpdateRetryState = false;
  for (const [windowId, state] of autoUpdateRetryState.entries()) {
    if (state.notBefore <= now) {
      autoUpdateRetryState.delete(windowId);
      prunedAutoUpdateRetryState = true;
      void requestAutoUpdate(windowId, state.groupId, `${state.reason}:restored-retry`).catch(() => undefined);
      continue;
    }
    scheduleAutoUpdateRetryTimer(windowId, state);
  }
  if (prunedAutoUpdateRetryState) persistBackgroundRuntimeStateSoon();

  for (const [windowId, state] of reconcileStateByWindowId.entries()) {
    if (state.pending) scheduleReconcileTimer(windowId);
  }
}

function suppressReconcileForWindow(windowId: number, durationMs?: number): void {
  setWindowReconcileSuppression(reconcileSuppressionState, windowId, {
    durationMs,
    fallbackMs: APPLY_RECONCILE_SUPPRESSION_FALLBACK_MS,
  });
  persistBackgroundRuntimeStateSoon();
  scheduleReconcileTimer(windowId);
}

function clearReconcileSuppressionForWindow(windowId: number): void {
  const { removedTimedSuppression, removedActiveSuppression } = clearWindowReconcileSuppression(
    reconcileSuppressionState,
    windowId
  );
  if (!removedTimedSuppression && !removedActiveSuppression) return;
  if (removedTimedSuppression) persistBackgroundRuntimeStateSoon();
  scheduleReconcileTimer(windowId);
}

function isReconcileSuppressedForWindow(windowId: number): boolean {
  const suppression = getWindowReconcileSuppressionStatus(reconcileSuppressionState, windowId);
  if (suppression.expiredTimedSuppression) {
    persistBackgroundRuntimeStateSoon();
  }
  return suppression.untilMs !== undefined;
}

function suppressAutoUpdateForWindow(windowId: number, durationMs: number): void {
  autoUpdateSuppressUntilMs.set(windowId, Date.now() + durationMs);
  persistBackgroundRuntimeStateSoon();
}

function isAutoUpdateSuppressedForWindow(windowId: number): boolean {
  const until = autoUpdateSuppressUntilMs.get(windowId);
  if (until === undefined) return false;
  if (Date.now() > until) {
    autoUpdateSuppressUntilMs.delete(windowId);
    persistBackgroundRuntimeStateSoon();
    return false;
  }
  return true;
}

function cancelReconcile(windowId: number): void {
  const state = reconcileStateByWindowId.get(windowId);
  if (!state?.timerId) return;
  clearTimeout(state.timerId);
  state.timerId = undefined;
}

function clearReconcileState(windowId: number): void {
  cancelReconcile(windowId);
  reconcileStateByWindowId.delete(windowId);
  persistBackgroundRuntimeStateSoon();
}

function scheduleReconcileTimer(windowId: number): void {
  const state = getReconcileState(windowId);
  if (state.running) return;
  if (!state.pending) return;

  cancelReconcile(windowId);

  const nowMs = Date.now();
  const suppression = getWindowReconcileSuppressionStatus(reconcileSuppressionState, windowId, nowMs);
  if (suppression.expiredTimedSuppression) persistBackgroundRuntimeStateSoon();
  const suppressUntil = suppression.untilMs;
  const debouncedAtMs = state.lastRequestedAtMs + RECONCILE_DEBOUNCE_MS;
  let runAtMs = Math.max(debouncedAtMs, suppressUntil ?? 0, nowMs);

  // If an auto-update apply pass is active, defer reconcile retries briefly to avoid busy-looping.
  if (autoUpdateActiveWindows.has(windowId)) {
    runAtMs = Math.max(runAtMs, nowMs + 100);
    void recordExtensionDiagnostic({
      operation: "reconcile.schedule",
      status: "deferred",
      ids: {
        windowId,
      },
      cause: state.lastReason,
    });
  }

  const delayMs = runAtMs - nowMs;
  const timer = setTimeout(() => {
    const current = reconcileStateByWindowId.get(windowId);
    if (current) current.timerId = undefined;
    void runReconcile(windowId).catch((err) => console.warn("[Tabber] Reconcile runner failed:", err));
  }, delayMs) as unknown as number;

  state.timerId = timer;
}

async function runReconcile(windowId: number): Promise<void> {
  const state = getReconcileState(windowId);
  if (!state.pending) return;

  // Don't reconcile mid-apply, and don't reconcile while we're intentionally ignoring apply-induced tab events.
  if (autoUpdateActiveWindows.has(windowId) || isReconcileSuppressedForWindow(windowId)) {
    void recordExtensionDiagnostic({
      operation: "reconcile.run",
      status: autoUpdateActiveWindows.has(windowId) ? "deferred" : "suppressed",
      ids: {
        windowId,
      },
      cause: state.lastReason,
    });
    scheduleReconcileTimer(windowId);
    return;
  }

  state.pending = false;
  state.running = true;
  persistBackgroundRuntimeStateSoon();
  const reason = state.lastReason;
  try {
    await reconcileLinkedWindow(windowId, reason);
  } finally {
    state.running = false;
    persistBackgroundRuntimeStateSoon();
    // If we got additional events while running, schedule another pass.
    scheduleReconcileTimer(windowId);
  }
}

function createAutoUpdateSchedulerState(): AutoUpdateSchedulerState {
  return {
    running: false,
    runningRequest: null,
    pending: null,
    generation: 0,
    completedGeneration: 0,
    waiters: [],
  };
}

function getAutoUpdateSchedulerState(windowId: number): AutoUpdateSchedulerState {
  let state = autoUpdateSchedulerByWindowId.get(windowId);
  if (!state) {
    state = createAutoUpdateSchedulerState();
    autoUpdateSchedulerByWindowId.set(windowId, state);
  }
  return state;
}

function notifyAutoUpdateWaiters(state: AutoUpdateSchedulerState): void {
  const ready = state.waiters.filter((waiter) => waiter.generation <= state.completedGeneration);
  state.waiters = state.waiters.filter((waiter) => waiter.generation > state.completedGeneration);
  for (const waiter of ready) waiter.resolve();
}

function waitForAutoUpdateGeneration(state: AutoUpdateSchedulerState, generation: number): Promise<void> {
  if (generation <= state.completedGeneration) return Promise.resolve();
  return new Promise<void>((resolve) => {
    state.waiters.push({ generation, resolve });
  });
}

function resolveAllAutoUpdateWaitersForTests(): void {
  for (const state of autoUpdateSchedulerByWindowId.values()) {
    state.completedGeneration = Math.max(state.completedGeneration, state.generation);
    notifyAutoUpdateWaiters(state);
  }
}

function scheduleAutoUpdateRetry(windowId: number, groupId: string, reason: string): void {
  const until = autoUpdateSuppressUntilMs.get(windowId);
  const baseDelayMs = reason.includes("tabs-not-editable") ? 500 : 50;
  const state: PersistedAutoUpdateRetryState = {
    groupId,
    reason,
    notBefore: Math.max(until ?? Date.now(), Date.now()) + baseDelayMs,
  };
  autoUpdateRetryState.set(windowId, state);
  persistBackgroundRuntimeStateSoon();
  scheduleAutoUpdateRetryTimer(windowId, state);
  void recordExtensionDiagnostic({
    operation: "auto-update.retry",
    status: "scheduled",
    ids: {
      windowId,
      groupId,
    },
    cause: reason,
  });
}

function clearAutoUpdateRetryState(windowId: number): void {
  const retryTimer = autoUpdateRetryTimers.get(windowId);
  if (retryTimer) {
    clearTimeout(retryTimer);
    autoUpdateRetryTimers.delete(windowId);
  }

  if (!autoUpdateRetryState.delete(windowId)) return;
  persistBackgroundRuntimeStateSoon();
}

// Debounce reconcile runs for a window so bursts of tab events coalesce into a single sync.
function scheduleReconcile(windowId: number, reason: string): void {
  const reconcileSuppressed = isReconcileSuppressedForWindow(windowId);
  const autoUpdateActive = autoUpdateActiveWindows.has(windowId);

  const state = getReconcileState(windowId);
  state.pending = true;
  state.lastRequestedAtMs = Date.now();
  state.lastReason = reason;
  persistBackgroundRuntimeStateSoon();
  void recordExtensionDiagnostic({
    operation: "reconcile.schedule",
    status: reconcileSuppressed ? "suppressed" : autoUpdateActive ? "deferred" : "scheduled",
    ids: {
      windowId,
    },
    cause: reason,
  });

  if (
    reason === "tab-created" ||
    reason === "tab-removed" ||
    reason === "tab-moved" ||
    reason === "tab-detached" ||
    reason === "tab-attached"
  ) {
    // Give the local reconcile a chance to run before we apply remote changes back onto this window.
    // Avoid extending auto-update suppression for the tab events we caused ourselves during an apply pass.
    if (!autoUpdateActive && !reconcileSuppressed) {
      suppressAutoUpdateForWindow(windowId, 1_500);
    }
  }

  scheduleReconcileTimer(windowId);
}

function isDuplicateAutoUpdateRequest(
  request: PendingAutoUpdateRequest | null,
  groupId: string,
  materializationId: string | undefined
): boolean {
  return (
    !!materializationId &&
    !!request &&
    request.groupId === groupId &&
    request.materializationId === materializationId
  );
}

async function requestAutoUpdate(
  windowId: number,
  groupId: string,
  reason: string,
  materializationId?: string
): Promise<void> {
  const state = getAutoUpdateSchedulerState(windowId);
  const duplicateRequest = isDuplicateAutoUpdateRequest(state.runningRequest, groupId, materializationId)
    ? state.runningRequest
    : isDuplicateAutoUpdateRequest(state.pending, groupId, materializationId)
      ? state.pending
      : null;

  if (duplicateRequest) {
    const applied = waitForAutoUpdateGeneration(state, duplicateRequest.generation);
    await recordExtensionDiagnostic({
      operation: "auto-update.request",
      profileKey: "auto-update.request.linked-window",
      status: "deferred",
      ids: {
        windowId,
        groupId,
      },
      cause: reason,
      counts: {
        queued: 1,
        collapsed: 1,
        duplicate: 1,
        generation: duplicateRequest.generation,
        pending: state.pending ? 1 : 0,
        running: state.running ? 1 : 0,
      },
      detail: {
        materializationId: materializationId ?? "",
      },
    });

    await applied;
    return;
  }

  const hadPending = state.pending !== null;
  const status = state.running || hadPending ? "deferred" : "scheduled";
  state.generation += 1;
  const generation = state.generation;
  state.pending = {
    groupId,
    reason,
    materializationId,
    enqueuedAt: highResNowMs(),
    generation,
  };

  await recordExtensionDiagnostic({
    operation: "auto-update.request",
    profileKey: "auto-update.request.linked-window",
    status,
    ids: {
      windowId,
      groupId,
    },
    cause: reason,
    counts: {
      queued: status === "scheduled" ? 0 : 1,
      collapsed: hadPending ? 1 : 0,
      generation,
      pending: state.pending ? 1 : 0,
      running: state.running ? 1 : 0,
    },
    detail: materializationId
      ? {
          materializationId,
        }
      : undefined,
  });

  const applied = waitForAutoUpdateGeneration(state, generation);

  if (!state.running) {
    void runAutoUpdateSchedulerForWindow(windowId, state).catch((err) => {
      console.warn(`[Tabber] Auto-update scheduler failed for window ${windowId}:`, err);
    });
  }

  await applied;
}

async function runAutoUpdateSchedulerForWindow(
  windowId: number,
  state: AutoUpdateSchedulerState = getAutoUpdateSchedulerState(windowId)
): Promise<void> {
  if (state.running) return;
  state.running = true;
  try {
    while (state.pending) {
      const request = state.pending;
      state.pending = null;
      state.runningRequest = request;
      try {
        await applyGroupToLinkedWindow(windowId, request);
      } catch (err) {
        console.warn(`[Tabber] Auto-update failed (${request.reason}) for window ${windowId}:`, err);
      } finally {
        if (state.runningRequest === request) state.runningRequest = null;
        state.completedGeneration = Math.max(state.completedGeneration, request.generation);
        notifyAutoUpdateWaiters(state);
      }
    }
  } finally {
    state.running = false;
    if (state.pending) {
      void runAutoUpdateSchedulerForWindow(windowId, state).catch((err) => {
        console.warn(`[Tabber] Auto-update scheduler failed for window ${windowId}:`, err);
      });
    } else if (state.waiters.length === 0) {
      autoUpdateSchedulerByWindowId.delete(windowId);
    }
  }
}

async function applyGroupToLinkedWindow(windowId: number, request: PendingAutoUpdateRequest): Promise<void> {
  const { groupId, reason, enqueuedAt, generation } = request;
  const startedAt = highResNowMs();
  const queuedMs = elapsedHighResMs(enqueuedAt, startedAt);
  try {
    if (isAutoUpdateSuppressedForWindow(windowId)) {
      await recordExtensionDiagnostic({
        operation: "auto-update.apply",
        status: "suppressed",
        ids: {
          windowId,
          groupId,
        },
        cause: reason,
        counts: {
          queuedMs,
          generation,
        },
      });
      scheduleAutoUpdateRetry(windowId, groupId, reason);
      return;
    }

    const group = await getTabGroup(groupId);
    if (!group) throw new Error(`Tab group not found: ${groupId}`);
    if (!group.autoUpdate) {
      clearAutoUpdateRetryState(windowId);
      return;
    }

    cancelReconcile(windowId);
    clearAutoUpdateRetryState(windowId);

    console.debug(`[Tabber] Auto-updating window ${windowId} (${reason}) <- group ${groupId}`);
    autoUpdateActiveWindows.add(windowId);
    try {
      await syncWindowFromTabGroup(windowId, groupId);
      await recordExtensionDiagnostic({
        operation: "auto-update.apply",
        status: "success",
        durationMs: elapsedHighResMs(startedAt),
        ids: {
          windowId,
          groupId,
        },
        cause: reason,
        counts: {
          queuedMs,
          generation,
        },
      });
    } finally {
      autoUpdateActiveWindows.delete(windowId);
      // Ignore the immediate tab events caused by the apply pass.
      suppressReconcileForWindow(windowId, 300);
      scheduleReconcileTimer(windowId);
    }
  } catch (err) {
    if (isNoSuchWindowError(err)) {
      clearAutoUpdateRetryState(windowId);
      await unlinkWindowByBrowserId(windowId).catch(() => undefined);
      return;
    }

    const message = String(err);
    if (message.includes("Tab group not found:")) {
      console.warn(`[Tabber] Unlinking window ${windowId} after auto-update failure:`, message);
      clearAutoUpdateRetryState(windowId);
      await unlinkWindowByBrowserId(windowId).catch(() => undefined);
      return;
    }

    if (isTabsCannotBeEditedError(err)) {
      // Tab strip is in a transient "dragging" state; retry shortly.
      scheduleAutoUpdateRetry(windowId, groupId, "retry-tabs-not-editable");
      return;
    }

    console.warn(`[Tabber] Auto-update failed (${reason}) for window ${windowId}:`, err);
    await recordExtensionDiagnostic({
      operation: "auto-update.apply",
      status: "error",
      durationMs: elapsedHighResMs(startedAt),
      ids: {
        windowId,
        groupId,
      },
      cause: reason,
      counts: {
        queuedMs,
        generation,
      },
      detail: {
        message: err instanceof Error ? err.message : String(err),
      },
    });
  }
}

async function scheduleAutoUpdateForWorkspace(
  workspaceId: string,
  reason: string,
  materializationId?: string
): Promise<void> {
  const mappings = (await db.windowMappings.toArray()).filter((m) => m.isLinked);
  if (mappings.length === 0) return;

  for (const mapping of mappings) {
    const group = await getTabGroup(mapping.groupId);
    if (!group) continue;
    if (group.workspaceId !== workspaceId) continue;
    await requestAutoUpdate(mapping.browserWindowId, mapping.groupId, reason, materializationId);
  }
}

async function scheduleAutoUpdateForAllLinked(reason: string, materializationId?: string): Promise<void> {
  const mappings = (await db.windowMappings.toArray()).filter((m) => m.isLinked);
  if (mappings.length === 0) return;
  for (const mapping of mappings) {
    await requestAutoUpdate(mapping.browserWindowId, mapping.groupId, reason, materializationId);
  }
}

// If a window is linked, sync its tab group from the current window state.
async function reconcileLinkedWindow(windowId: number, reason: string): Promise<void> {
  const startedAt = highResNowMs();
  try {
    const mapping = await getWindowMappingByBrowserId(windowId);
    if (!mapping?.isLinked) return;

    console.debug(`[Tabber] Reconciling window ${windowId} (${reason}) -> group ${mapping.groupId}`);
    await syncTabGroupFromWindow(windowId, mapping.groupId);
    await recordExtensionDiagnostic({
      operation: "reconcile.run",
      status: "success",
      durationMs: elapsedHighResMs(startedAt),
      ids: {
        windowId,
        groupId: mapping.groupId,
      },
      cause: reason,
    });
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Tab group not found:")) {
      console.warn(
        `[Tabber] Unlinking window ${windowId} after reconcile failure (${reason}):`,
        err.message
      );
      try {
        await unlinkWindowByBrowserId(windowId);
      } catch (unlinkErr) {
        console.warn(`[Tabber] Failed to unlink window ${windowId} after reconcile failure:`, unlinkErr);
      }
      return;
    }
    console.warn(`[Tabber] Reconcile failed (${reason}) for window ${windowId}:`, err);
    await recordExtensionDiagnostic({
      operation: "reconcile.run",
      status: "error",
      durationMs: elapsedHighResMs(startedAt),
      ids: {
        windowId,
      },
      cause: reason,
      detail: {
        message: err instanceof Error ? err.message : String(err),
      },
    });
  }
}

// On startup/wake: ensure sessions exist for all current normal windows.
async function initializeSessions(): Promise<void> {
  const windows = await browser.windows.getAll({ windowTypes: ["normal"] });
  for (const win of windows) {
    if (!win.id) continue;
    await ensureSession(win.id);
  }
}

async function setBackgroundSyncOwnership(isOwner: boolean): Promise<void> {
  backgroundOwnsSync = isOwner;
  await setTabberSyncOwnerActive(isOwner);
  await setYjsMaterializerActive(isOwner);
  await recordExtensionDiagnostic({
    operation: "background.owner-handoff",
    status: "success",
    counts: {
      owner: isOwner ? 1 : 0,
    },
  });
}

function shouldApplyMaterializedCause(cause: unknown): boolean {
  if (!cause || typeof cause !== "object") return false;
  return (cause as { applyToLinkedWindows?: unknown }).applyToLinkedWindows === true;
}

let backgroundSyncOwnerLeaseController: Awaited<ReturnType<typeof startTabberSyncOwnerLease>> | null = null;
let backgroundSyncOwnerLeaseSettled = false;
let backgroundSyncOwnerLeaseStartVersion = 0;
let backgroundSyncOwnerLeaseBootstrapPromise: Promise<void> | null = null;

async function stopBackgroundSyncOwnerLeaseForTests(): Promise<void> {
  backgroundSyncOwnerLeaseStartVersion += 1;
  const controller = backgroundSyncOwnerLeaseController;
  backgroundSyncOwnerLeaseController = null;
  backgroundSyncOwnerLeaseSettled = false;
  await controller?.stop().catch(() => undefined);
  await backgroundSyncOwnerLeaseBootstrapPromise?.catch(() => undefined);
  backgroundSyncOwnerLeaseSettled = true;
}

function getBackgroundIdleSnapshot(): {
  ownerActive: boolean;
  reconcilePending: number;
  reconcileRunning: number;
  autoUpdateActive: number;
  autoUpdatePending: number;
  autoUpdateRetries: number;
  ensurePinnedQueued: number;
  ensurePinnedRetries: number;
  materializer: ReturnType<typeof getMaterializerDebugState>;
  sync: ReturnType<typeof getTabberSyncDebugState>;
} {
  let reconcilePending = 0;
  let reconcileRunning = 0;
  for (const state of reconcileStateByWindowId.values()) {
    if (state.pending || state.timerId !== undefined) reconcilePending += 1;
    if (state.running) reconcileRunning += 1;
  }
  const autoUpdatePending = Array.from(autoUpdateSchedulerByWindowId.values()).filter(
    (state) => state.pending || state.running || state.waiters.length > 0
  ).length;

  return {
    ownerActive: backgroundOwnsSync,
    reconcilePending,
    reconcileRunning,
    autoUpdateActive: autoUpdateActiveWindows.size,
    autoUpdatePending,
    autoUpdateRetries: autoUpdateRetryState.size,
    ensurePinnedQueued: ensurePinnedInWindowQueue.size,
    ensurePinnedRetries: ensurePinnedRetryState.size,
    materializer: getMaterializerDebugState(),
    sync: getTabberSyncDebugState(),
  };
}

async function waitForBackgroundIdle(timeoutMs = 10_000): Promise<ReturnType<typeof getBackgroundIdleSnapshot>> {
  const deadline = Date.now() + timeoutMs;
  let idleSince: number | null = null;

  while (Date.now() < deadline) {
    await waitForMaterializerIdleForTests(Math.min(timeoutMs, 1_000)).catch(() => undefined);
    const snapshot = getBackgroundIdleSnapshot();
    const syncInFlight =
      snapshot.sync.bootstrapInFlightDocs.length > 0 ||
      snapshot.sync.syncStateInFlightDocs.length > 0 ||
      snapshot.sync.providerConnectingDocs.length > 0 ||
      snapshot.sync.providerPendingSyncDocs.length > 0;
    const syncQuiet =
      snapshot.sync.lastActivityAt <= Date.now() - TEST_IDLE_QUIESCENCE_MS;
    const isIdle =
      backgroundSyncOwnerLeaseSettled &&
      snapshot.reconcilePending === 0 &&
      snapshot.reconcileRunning === 0 &&
      snapshot.autoUpdateActive === 0 &&
      snapshot.autoUpdatePending === 0 &&
      snapshot.autoUpdateRetries === 0 &&
      snapshot.ensurePinnedQueued === 0 &&
      snapshot.ensurePinnedRetries === 0 &&
      !snapshot.materializer.pendingRoot &&
      !snapshot.materializer.pendingSettle &&
      snapshot.materializer.pendingWorkspaceIds.length === 0 &&
      !snapshot.materializer.runningRoot &&
      snapshot.materializer.runningWorkspaceIds.length === 0 &&
      snapshot.materializer.runningListenerSyncCount === 0 &&
      !syncInFlight;

    if (isIdle && syncQuiet) {
      idleSince ??= Date.now();
      if (Date.now() - idleSince >= TEST_IDLE_QUIESCENCE_MS) {
        return snapshot;
      }
    } else {
      idleSince = null;
    }
    await new Promise((resolve) => setTimeout(resolve, TEST_IDLE_POLL_MS));
  }

  throw new Error("Timed out waiting for background idle");
}

async function mutateWindowForTest(message: Extract<TabberTestMessage, { type: "tabber:test:window:mutate" }>): Promise<void> {
  const tabs = (await browser.tabs.query({ windowId: message.windowId }))
    .filter((tab) => tab.id !== undefined && isSyncableUrl(tab.url))
    .sort((left, right) => (left.index ?? 0) - (right.index ?? 0));
  const useEntrySync = message.syncStrategy === "entry";
  const linkedGroup = useEntrySync ? await getWindowMappingByBrowserId(message.windowId) : undefined;
  const linkedEntries =
    linkedGroup?.isLinked ? await getTabEntriesForGroup(linkedGroup.groupId) : [];
  const linkedEntry = linkedEntries[Math.max(0, Math.min(message.tabIndex ?? 0, Math.max(linkedEntries.length - 1, 0)))];

  if (message.action === "add") {
    await browser.tabs.create({
      windowId: message.windowId,
      url: message.url ?? "https://example.com/added",
      active: false,
    });
    return;
  }

  const tab = tabs[Math.max(0, Math.min(message.tabIndex ?? 0, Math.max(tabs.length - 1, 0)))];
  if (!tab?.id) {
    throw new Error(`No syncable tab available in window ${message.windowId}`);
  }

  if (message.action === "navigate") {
    if (linkedEntry) {
      await updateTabEntry(linkedEntry.id, {
        url: message.url ?? "https://example.com/navigated",
      });
      return;
    }

    await browser.tabs.update(tab.id, {
      url: message.url ?? "https://example.com/navigated",
    });
    return;
  }

  if (message.action === "pin") {
    if (linkedEntry) {
      await updateTabEntry(linkedEntry.id, {
        pinned: message.pinned ?? true,
      });
      return;
    }

    await browser.tabs.update(tab.id, {
      pinned: message.pinned ?? true,
    });
    return;
  }

  if (message.action === "close") {
    await browser.tabs.remove(tab.id);
    return;
  }

  if (message.action === "move") {
    await browser.tabs.move(tab.id, {
      index: message.targetIndex ?? 0,
    });
  }
}

async function exportWindowTabsForTest(windowId: number): Promise<Array<{ url: string; pinned: boolean }>> {
  return (await browser.tabs.query({ windowId }))
    .filter((tab) => isSyncableUrl(tab.url))
    .sort((left, right) => (left.index ?? 0) - (right.index ?? 0))
    .map((tab) => ({
      url: tab.url!,
      pinned: tab.pinned ?? false,
    }));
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
  backgroundSyncOwnerLeaseSettled = false;
  const backgroundSyncOwnerLeaseVersion = backgroundSyncOwnerLeaseStartVersion;

  const bootstrapPromise = (async () => {
    const startedAt = highResNowMs();
    const bootstrapSteps = [
      {
        label: "configure sync from settings",
        promise: configureYjsSyncFromSettings(),
      },
      {
        label: "restore background runtime state",
        promise: restoreBackgroundRuntimeState(),
      },
      {
        label: "initialize background sessions",
        promise: initializeSessions(),
      },
    ] as const;

    const results = await Promise.allSettled(bootstrapSteps.map((step) => step.promise));
    const failedSteps = results.filter((result) => result.status === "rejected").length;
    for (let i = 0; i < results.length; i += 1) {
      const result = results[i];
      if (result.status === "fulfilled") continue;
      console.warn(`[Tabber] Failed to ${bootstrapSteps[i].label}:`, result.reason);
    }

    await recordExtensionDiagnostic({
      operation: "background.bootstrap",
      status: failedSteps === 0 ? "success" : "error",
      durationMs: elapsedHighResMs(startedAt),
      counts: {
        steps: bootstrapSteps.length,
        failedSteps,
      },
    });

    if (backgroundSyncOwnerLeaseVersion !== backgroundSyncOwnerLeaseStartVersion) return;

    const controller = await startTabberSyncOwnerLease({
      role: "background",
      onOwnershipChange: async (isOwner) => {
        await setBackgroundSyncOwnership(isOwner);
      },
    });

    if (backgroundSyncOwnerLeaseVersion !== backgroundSyncOwnerLeaseStartVersion) {
      await controller.stop().catch(() => undefined);
      return;
    }

    backgroundSyncOwnerLeaseController = controller;
    backgroundSyncOwnerLeaseSettled = true;
  })();
  backgroundSyncOwnerLeaseBootstrapPromise = bootstrapPromise;
  void bootstrapPromise
    .catch((err) => {
      console.warn("[Tabber] Failed to bootstrap background sync:", err);
    })
    .finally(() => {
      if (backgroundSyncOwnerLeaseBootstrapPromise === bootstrapPromise) {
        backgroundSyncOwnerLeaseBootstrapPromise = null;
      }
      backgroundSyncOwnerLeaseSettled = true;
    });

  // Keep sync configuration fresh when the dashboard updates settings.
  browser.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    const msg = message as unknown;
    if (!msg || typeof msg !== "object") return;
    const type = (msg as { type?: unknown }).type;

    const respond = <T>(promise: Promise<T>) => {
      void promise
        .then((value) => sendResponse?.(value))
        .catch((error) =>
          sendResponse?.({
            __tabberTestError: error instanceof Error ? error.message : String(error),
          })
        );
      return true;
    };

    if (areExtensionTestHooksEnabled() && type === TABBER_INTERNAL_RECORD_DIAGNOSTIC_MESSAGE_TYPE) {
      const internalMessage = msg as TabberInternalRecordDiagnosticMessage;
      return respond(
        recordExtensionDiagnosticLocally(internalMessage.event).then(() => ({ ok: true }))
      );
    }

    if (type === "tabber:internal:reconcile-suppress") {
      const internalMessage = msg as Extract<TabberInternalMessage, { type: "tabber:internal:reconcile-suppress" }>;
      return respond(
        Promise.resolve().then(() => {
          suppressReconcileForWindow(internalMessage.windowId, internalMessage.durationMs);
          return { ok: true };
        })
      );
    }

    if (type === "tabber:internal:reconcile-clear") {
      const internalMessage = msg as Extract<TabberInternalMessage, { type: "tabber:internal:reconcile-clear" }>;
      return respond(
        Promise.resolve().then(() => {
          clearReconcileSuppressionForWindow(internalMessage.windowId);
          return { ok: true };
        })
      );
    }

    if (areExtensionTestHooksEnabled() && typeof type === "string" && type.startsWith("tabber:test:")) {
      const testMessage = msg as TabberTestMessage;

      if (testMessage.type === "tabber:test:diagnostics:start") {
        return respond(startExtensionDiagnostics(testMessage.runId));
      }

      if (testMessage.type === "tabber:test:diagnostics:reset") {
        return respond(resetExtensionDiagnostics());
      }

      if (testMessage.type === "tabber:test:diagnostics:export") {
        return respond(exportExtensionDiagnostics());
      }

      if (testMessage.type === "tabber:test:fixture:reset-state") {
        return respond(
          stopBackgroundSyncOwnerLeaseForTests()
            .then(() => resetExtensionLocalStateForTests())
            .then(async () => {
            await resetBackgroundRuntimeStateForTests();
            backgroundOwnsSync = false;
            await clearTabberSyncOwnerLeaseForTests();
            await setTabberSyncOwnerActive(false);
            await resetExtensionDiagnostics();
            await configureYjsSyncFromSettings();
            return { ok: true };
            })
        );
      }

      if (testMessage.type === "tabber:test:fixture:seed") {
        return respond(
          seedWorkspaceFixtureForTests({
            workspaceName: testMessage.workspaceName,
            groupCount: testMessage.groupCount,
            tabsPerGroup: testMessage.tabsPerGroup,
            pinnedEvery: testMessage.pinnedEvery,
          })
        );
      }

      if (testMessage.type === "tabber:test:fixture:create-linked-window") {
        return respond(
          createEmptyLinkedTabGroupInNewWindow({
            workspaceId: testMessage.workspaceId,
            groupName: testMessage.groupName,
            reconcileSuppression: {
              suppress: suppressReconcileForWindow,
              clear: clearReconcileSuppressionForWindow,
            },
          })
        );
      }

      if (testMessage.type === "tabber:test:fixture:link-window") {
        return respond(
          browser.windows.create({ url: "about:blank", focused: false }).then(async (window) => {
            const windowId = window?.id;
            if (!windowId) throw new Error("Failed to create browser window");
            await ensureSession(windowId);
            await applyTabGroupToWindow(windowId, testMessage.groupId, {
              link: true,
              reconcileSuppression: {
                suppress: suppressReconcileForWindow,
                clear: clearReconcileSuppressionForWindow,
              },
            });
            return { windowId, groupId: testMessage.groupId };
          })
        );
      }

      if (testMessage.type === "tabber:test:fixture:create-window") {
        return respond(
          browser.windows
            .create({
              url: testMessage.url ?? "https://example.com/fixture",
              focused: false,
            })
            .then(async (window) => {
              const windowId = window?.id;
              if (!windowId) throw new Error("Failed to create browser window");
              await ensureSession(windowId);
              return { windowId };
            })
        );
      }

      if (testMessage.type === "tabber:test:fixture:apply-link-window") {
        return respond(
          ensureSession(testMessage.windowId).then(async () => {
            await applyTabGroupToWindow(testMessage.windowId, testMessage.groupId, {
              link: true,
              reconcileSuppression: {
                suppress: suppressReconcileForWindow,
                clear: clearReconcileSuppressionForWindow,
              },
            });
            return { ok: true };
          })
        );
      }

      if (testMessage.type === "tabber:test:window:mutate") {
        return respond(mutateWindowForTest(testMessage).then(() => ({ ok: true })));
      }

      if (testMessage.type === "tabber:test:window:tabs") {
        return respond(exportWindowTabsForTest(testMessage.windowId));
      }

      if (testMessage.type === "tabber:test:state:export") {
        return respond(
          exportExtensionStateSnapshotForTests().then((state) => ({
            ...state,
            idle: getBackgroundIdleSnapshot(),
          }))
        );
      }

      if (testMessage.type === "tabber:test:idle:wait") {
        return respond(waitForBackgroundIdle(testMessage.timeoutMs));
      }
    }

    if (type === "tabber:settings-updated") {
      return respond(
        configureYjsSyncFromSettings()
          .then(async () => scheduleAutoUpdateForAllLinked("settings-updated"))
          .catch((err) => {
            console.warn("[Tabber] Failed to reconfigure sync:", err);
            throw err;
          })
      );
    }

    if (type === "tabber:db-materialized") {
      const scope = (msg as { scope?: unknown }).scope;
      const workspaceId = (msg as { workspaceId?: unknown }).workspaceId;
      const cause = (msg as { cause?: unknown }).cause;
      const materializationId = (msg as { materializationId?: unknown }).materializationId;
      const applyToken = typeof materializationId === "string" && materializationId ? materializationId : undefined;

      if (!shouldApplyMaterializedCause(cause)) return;

      const promise =
        scope === "workspace" && typeof workspaceId === "string" && workspaceId
          ? scheduleAutoUpdateForWorkspace(workspaceId, "db-materialized-workspace", applyToken)
          : scheduleAutoUpdateForAllLinked("db-materialized-root", applyToken);

      return respond(
        promise.catch((err) => {
          console.warn("[Tabber] Failed to auto-update linked windows after materialize:", err);
          throw err;
        })
      );
    }
  });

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

  // Apply remote/Yjs updates onto any linked windows so the real tab strips converge with the DB model.
  subscribeDbInvalidated((msg) => {
    if (!shouldApplyMaterializedCause(msg.cause)) return;

    if (msg.scope === "workspace" && msg.workspaceId) {
      scheduleAutoUpdateForWorkspace(msg.workspaceId, "db-invalidated-workspace", msg.materializationId).catch((err) => {
        console.warn("[Tabber] Failed to auto-update workspace windows:", err);
      });
      return;
    }

    scheduleAutoUpdateForAllLinked("db-invalidated-root", msg.materializationId).catch((err) => {
      console.warn("[Tabber] Failed to auto-update linked windows:", err);
    });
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
    persistBackgroundRuntimeStateSoon();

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
    persistBackgroundRuntimeStateSoon();
    ensurePinnedInWindowQueue.delete(windowId);
    ensurePinnedLastActivatedEnsureMs.delete(windowId);
    persistBackgroundRuntimeStateSoon();
    const autoUpdateState = autoUpdateSchedulerByWindowId.get(windowId);
    if (autoUpdateState) {
      autoUpdateState.completedGeneration = Math.max(autoUpdateState.completedGeneration, autoUpdateState.generation);
      notifyAutoUpdateWaiters(autoUpdateState);
      autoUpdateSchedulerByWindowId.delete(windowId);
    }
    autoUpdateActiveWindows.delete(windowId);
    reconcileSuppressUntilMs.delete(windowId);
    autoUpdateSuppressUntilMs.delete(windowId);
    autoUpdateRetryState.delete(windowId);
    const retryTimer = autoUpdateRetryTimers.get(windowId);
    if (retryTimer) {
      clearTimeout(retryTimer);
      autoUpdateRetryTimers.delete(windowId);
    }
    clearReconcileState(windowId);
    persistBackgroundRuntimeStateSoon();
    await clearEnsurePinnedRetry(windowId);
  });

  // Recreate pinned dashboard tab if it gets closed (and keep linked windows in sync).
  browser.tabs.onRemoved.addListener(async (tabId, removeInfo) => {
    if (!removeInfo.isWindowClosing) {
      if (dashboardTabIdByWindowId.get(removeInfo.windowId) === tabId) {
        dashboardTabIdByWindowId.delete(removeInfo.windowId);
        persistBackgroundRuntimeStateSoon();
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

    console.debug(`[Tabber] Tab created in window ${tab.windowId}: tab ${tab.id ?? "unknown"}`);
    scheduleReconcile(tab.windowId, "tab-created");
  });

  registerTabReplacementListener({
    onReplaced: browser.tabs.onReplaced,
    scheduleReconcile,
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
      persistBackgroundRuntimeStateSoon();

      // Best-effort cleanup to avoid leaking entries.
      setTimeout(() => {
        const existing = detachedTabs.get(tabId);
        if (existing && Date.now() - existing.detachedAt > 10_000) {
          detachedTabs.delete(tabId);
          persistBackgroundRuntimeStateSoon();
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
    persistBackgroundRuntimeStateSoon();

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
