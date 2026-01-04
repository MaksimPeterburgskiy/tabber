import type {
  TabEntry,
  TabGroup,
  TabGroupSnapshot,
  TabGroupSnapshotReason,
  Workspace,
  WorkspaceVisit,
} from "@tabber/shared";
import Dexie, { type EntityTable } from "dexie";

/**
 * Extended workspace with icon and archived status
 */
export interface WorkspaceRecord extends Workspace {
  icon?: string;
  color?: string;
  sortOrder: number;
  archived: boolean;
}

/**
 * Extended tab group with auto-update setting
 */
export interface TabGroupRecord extends TabGroup {
  autoUpdate: boolean;
}

/**
 * Local mapping of tab IDs to browser tab IDs
 */
export interface TabMapping {
  tabEntryId: string;
  browserTabId: number;
  groupId: string;
}

/**
 * Local mapping of group IDs to browser window IDs
 */
export interface WindowMapping {
  groupId: string;
  browserWindowId: number;
  isLinked: boolean;
}

/**
 * Device information
 */
export interface DeviceInfo {
  id: string;
  deviceId: string;
  name: string;
  createdAt: number;
  lastSeenAt: number;
}

export interface MetaRecord {
  key: string;
  value: string;
  updatedAt: number;
}

// ============================================
// App Settings (local)
// ============================================

export interface AppSettings {
  selfHostMode: boolean;
  selfHostServerUrl: string;
  selfHostAuthToken: string;
  historyRetentionDays: number;
  snapshotsEnabled: boolean;
  snapshotIntervalMs: number;
}

const APP_SETTINGS_META_KEY = "appSettings";

const DEFAULT_HISTORY_RETENTION_DAYS = 30;
const DEFAULT_SNAPSHOT_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes

const DEFAULT_SETTINGS: AppSettings = {
  selfHostMode: false,
  selfHostServerUrl: "http://localhost:3000",
  selfHostAuthToken: "",
  historyRetentionDays: DEFAULT_HISTORY_RETENTION_DAYS,
  snapshotsEnabled: true,
  snapshotIntervalMs: DEFAULT_SNAPSHOT_INTERVAL_MS,
};

const MIN_HISTORY_RETENTION_DAYS = 1;
const MAX_HISTORY_RETENTION_DAYS = 365;

const MIN_SNAPSHOT_INTERVAL_MS = 60 * 1000; // 1 minute
const MAX_SNAPSHOT_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours

function clampInt(n: number, min: number, max: number): number {
  const i = Math.trunc(n);
  if (!Number.isFinite(i)) return min;
  return Math.max(min, Math.min(max, i));
}

function normalizeBaseUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    const base = `${parsed.protocol}//${parsed.host}${parsed.pathname}`.replace(/\/+$/, "");
    return base;
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

function sanitizeSettings(input: unknown): AppSettings {
  const raw = (input && typeof input === "object" ? (input as Record<string, unknown>) : {}) as Record<
    string,
    unknown
  >;

  const selfHostMode = typeof raw.selfHostMode === "boolean" ? raw.selfHostMode : DEFAULT_SETTINGS.selfHostMode;
  const selfHostServerUrl =
    typeof raw.selfHostServerUrl === "string" ? normalizeBaseUrl(raw.selfHostServerUrl) : DEFAULT_SETTINGS.selfHostServerUrl;
  const selfHostAuthToken =
    typeof raw.selfHostAuthToken === "string" ? raw.selfHostAuthToken : DEFAULT_SETTINGS.selfHostAuthToken;

  const historyRetentionDays =
    typeof raw.historyRetentionDays === "number"
      ? clampInt(raw.historyRetentionDays, MIN_HISTORY_RETENTION_DAYS, MAX_HISTORY_RETENTION_DAYS)
      : DEFAULT_SETTINGS.historyRetentionDays;

  const snapshotsEnabled =
    typeof raw.snapshotsEnabled === "boolean" ? raw.snapshotsEnabled : DEFAULT_SETTINGS.snapshotsEnabled;

  const snapshotIntervalMs =
    typeof raw.snapshotIntervalMs === "number"
      ? clampInt(raw.snapshotIntervalMs, MIN_SNAPSHOT_INTERVAL_MS, MAX_SNAPSHOT_INTERVAL_MS)
      : DEFAULT_SETTINGS.snapshotIntervalMs;

  return {
    selfHostMode,
    selfHostServerUrl,
    selfHostAuthToken,
    historyRetentionDays,
    snapshotsEnabled,
    snapshotIntervalMs,
  };
}

let settingsCache: { settings: AppSettings; fetchedAt: number } | null = null;
const SETTINGS_CACHE_TTL_MS = 1_000;

async function readSettingsFromDb(): Promise<AppSettings> {
  const record = await db.meta.get(APP_SETTINGS_META_KEY);
  if (!record?.value) return DEFAULT_SETTINGS;

  try {
    const parsed = JSON.parse(record.value) as unknown;
    return sanitizeSettings({ ...DEFAULT_SETTINGS, ...(parsed as object) });
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export async function getAppSettings(options?: { allowCache?: boolean }): Promise<AppSettings> {
  const allowCache = options?.allowCache !== false;
  const nowTs = Date.now();

  if (allowCache && settingsCache && nowTs - settingsCache.fetchedAt < SETTINGS_CACHE_TTL_MS) {
    return settingsCache.settings;
  }

  const settings = await readSettingsFromDb();
  settingsCache = { settings, fetchedAt: nowTs };
  return settings;
}

export async function updateAppSettings(updates: Partial<AppSettings>): Promise<AppSettings> {
  const { now } = await import("@tabber/shared");
  const current = await getAppSettings({ allowCache: false });
  const next = sanitizeSettings({ ...current, ...updates });

  await db.meta.put({
    key: APP_SETTINGS_META_KEY,
    value: JSON.stringify(next),
    updatedAt: now(),
  });

  settingsCache = { settings: next, fetchedAt: Date.now() };
  return next;
}

export async function resetAppSettings(): Promise<AppSettings> {
  const { now } = await import("@tabber/shared");
  await db.meta.put({
    key: APP_SETTINGS_META_KEY,
    value: JSON.stringify(DEFAULT_SETTINGS),
    updatedAt: now(),
  });
  settingsCache = { settings: DEFAULT_SETTINGS, fetchedAt: Date.now() };
  return DEFAULT_SETTINGS;
}

/**
 * Local session tracking for each browser window
 */
export interface SessionRecord {
  id: string;
  browserWindowId: number;
  linkedGroupId?: string;
  createdAt: number;
  lastSeenAt: number;
}

/**
 * Tabber database using Dexie
 */
const db = new Dexie("TabberDB") as Dexie & {
  workspaces: EntityTable<WorkspaceRecord, "id">;
  tabGroups: EntityTable<TabGroupRecord, "id">;
  tabEntries: EntityTable<TabEntry, "id">;
  tabMappings: EntityTable<TabMapping, "tabEntryId">;
  windowMappings: EntityTable<WindowMapping, "groupId">;
  deviceInfo: EntityTable<DeviceInfo, "id">;
  meta: EntityTable<MetaRecord, "key">;
  sessions: EntityTable<SessionRecord, "id">;
  workspaceVisits: EntityTable<WorkspaceVisit, "id">;
  tabGroupSnapshots: EntityTable<TabGroupSnapshot, "id">;
};

// Database schema
db.version(1).stores({
  workspaces: "id, name, sortOrder, archived, createdAt, updatedAt",
  tabGroups: "id, workspaceId, name, position, createdAt, updatedAt",
  tabEntries: "id, groupId, position, createdAt, updatedAt",
  tabMappings: "tabEntryId, browserTabId, groupId",
  windowMappings: "groupId, browserWindowId, isLinked",
  deviceInfo: "id, deviceId",
});

db.version(2).stores({
  workspaces: "id, name, sortOrder, archived, createdAt, updatedAt",
  tabGroups: "id, workspaceId, name, position, createdAt, updatedAt",
  tabEntries: "id, groupId, position, createdAt, updatedAt",
  tabMappings: "tabEntryId, browserTabId, groupId",
  windowMappings: "groupId, browserWindowId, isLinked",
  deviceInfo: "id, deviceId",
  sessions: "id, &browserWindowId, linkedGroupId, lastSeenAt",
  workspaceVisits:
    "id, [workspaceId+urlId], workspaceId, lastSeenAt, hostname, url, title, lastGroupId",
  tabGroupSnapshots: "id, groupId, createdAt, [groupId+createdAt], workspaceId, reason",
});

db.version(3).stores({
  workspaces: "id, name, sortOrder, archived, createdAt, updatedAt",
  tabGroups: "id, workspaceId, name, position, createdAt, updatedAt",
  tabEntries: "id, groupId, position, createdAt, updatedAt",
  tabMappings: "tabEntryId, browserTabId, groupId",
  windowMappings: "groupId, browserWindowId, isLinked",
  deviceInfo: "id, deviceId",
  meta: "key, updatedAt",
  sessions: "id, &browserWindowId, linkedGroupId, lastSeenAt",
  workspaceVisits:
    "id, [workspaceId+urlId], workspaceId, lastSeenAt, hostname, url, title, lastGroupId",
  tabGroupSnapshots: "id, groupId, createdAt, [groupId+createdAt], workspaceId, reason",
});

export { db };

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

function isSyncableTabUrl(url: string): boolean {
  return !isInternalUrl(url) && !isTabberExtensionUrl(url);
}

async function incrementMetaCounter(key: string): Promise<number> {
  const { now } = await import("@tabber/shared");
  const timestamp = now();

  return db.transaction("rw", db.meta, async () => {
    const existing = await db.meta.get(key);
    const current = existing ? Number.parseInt(existing.value, 10) : 0;
    const next = Number.isFinite(current) ? current + 1 : 1;
    await db.meta.put({ key, value: String(next), updatedAt: timestamp });
    return next;
  });
}

export async function getNextTabGroupName(): Promise<string> {
  // Keep the counter key stable to avoid a migration.
  const n = await incrementMetaCounter("sessionCounter");
  return `Tab Group ${n}`;
}

// Back-compat: older UI code still asks for a "session" name.
export async function getNextSessionName(): Promise<string> {
  return getNextTabGroupName();
}

// ============================================
// Workspace Operations
// ============================================

export async function createWorkspace(
  name: string,
  options: Partial<Omit<WorkspaceRecord, "id" | "name" | "createdAt" | "updatedAt">> = {}
): Promise<WorkspaceRecord> {
  const { generateId, now } = await import("@tabber/shared");
  const timestamp = now();

  const maxSortOrder = await db.workspaces
    .orderBy("sortOrder")
    .reverse()
    .first()
    .then((w) => w?.sortOrder ?? -1);

  const workspace: WorkspaceRecord = {
    id: generateId(),
    name,
    sortOrder: options.sortOrder ?? maxSortOrder + 1,
    archived: options.archived ?? false,
    icon: options.icon,
    color: options.color,
    createdAt: timestamp,
    updatedAt: timestamp,
  };

  await db.workspaces.add(workspace);
  return workspace;
}

export async function getWorkspace(id: string): Promise<WorkspaceRecord | undefined> {
  return db.workspaces.get(id);
}

export async function getAllWorkspaces(): Promise<WorkspaceRecord[]> {
  return db.workspaces.orderBy("sortOrder").filter((w) => !w.archived).toArray();
}

export async function updateWorkspace(
  id: string,
  updates: Partial<Omit<WorkspaceRecord, "id" | "createdAt">>
): Promise<void> {
  const { now } = await import("@tabber/shared");
  await db.workspaces.update(id, { ...updates, updatedAt: now() });
}

export async function deleteWorkspace(id: string): Promise<void> {
  // Delete all tab groups and their entries first
  const groups = await db.tabGroups.where("workspaceId").equals(id).toArray();
  for (const group of groups) {
    await deleteTabGroup(group.id);
  }
  await db.workspaces.delete(id);
}

// ============================================
// Tab Group Operations
// ============================================

export async function createTabGroup(
  workspaceId: string,
  name: string,
  options: Partial<Omit<TabGroupRecord, "id" | "workspaceId" | "name" | "createdAt" | "updatedAt">> = {}
): Promise<TabGroupRecord> {
  const { generateId, now } = await import("@tabber/shared");
  const timestamp = now();

  const maxPosition = await db.tabGroups
    .where("workspaceId")
    .equals(workspaceId)
    .toArray()
    .then((groups) => Math.max(-1, ...groups.map((g) => g.position)));

  const tabGroup: TabGroupRecord = {
    id: generateId(),
    workspaceId,
    name,
    position: options.position ?? maxPosition + 1,
    collapsed: options.collapsed ?? false,
    color: options.color,
    autoUpdate: options.autoUpdate ?? true,
    createdAt: timestamp,
    updatedAt: timestamp,
  };

  await db.tabGroups.add(tabGroup);
  return tabGroup;
}

export async function getTabGroup(id: string): Promise<TabGroupRecord | undefined> {
  return db.tabGroups.get(id);
}

export async function getTabGroupsForWorkspace(workspaceId: string): Promise<TabGroupRecord[]> {
  return db.tabGroups.where("workspaceId").equals(workspaceId).sortBy("position");
}

export async function updateTabGroup(
  id: string,
  updates: Partial<Omit<TabGroupRecord, "id" | "createdAt">>
): Promise<void> {
  const { now } = await import("@tabber/shared");
  await db.tabGroups.update(id, { ...updates, updatedAt: now() });
}

export async function deleteTabGroup(id: string): Promise<void> {
  // Delete all tab entries first
  await db.tabEntries.where("groupId").equals(id).delete();
  // Delete mappings
  await db.tabMappings.where("groupId").equals(id).delete();
  const mapping = await db.windowMappings.get(id);
  await db.windowMappings.delete(id);
  await db.tabGroupSnapshots.where("groupId").equals(id).delete();
  if (mapping) {
    await setSessionLinkedGroup(mapping.browserWindowId, undefined);
  }
  // Delete the group
  await db.tabGroups.delete(id);
}

// ============================================
// Tab Entry Operations
// ============================================

export async function createTabEntry(
  groupId: string,
  url: string,
  title: string,
  options: Partial<Omit<TabEntry, "id" | "groupId" | "url" | "title" | "createdAt" | "updatedAt">> = {}
): Promise<TabEntry> {
  const { generateId, now } = await import("@tabber/shared");
  const timestamp = now();

  const maxPosition = await db.tabEntries
    .where("groupId")
    .equals(groupId)
    .toArray()
    .then((entries) => Math.max(-1, ...entries.map((e) => e.position)));

  const tabEntry: TabEntry = {
    id: generateId(),
    groupId,
    url,
    title,
    position: options.position ?? maxPosition + 1,
    pinned: options.pinned ?? false,
    favicon: options.favicon,
    createdAt: timestamp,
    updatedAt: timestamp,
  };

  await db.tabEntries.add(tabEntry);
  return tabEntry;
}

export async function getTabEntry(id: string): Promise<TabEntry | undefined> {
  return db.tabEntries.get(id);
}

export async function getTabEntriesForGroup(groupId: string): Promise<TabEntry[]> {
  return db.tabEntries.where("groupId").equals(groupId).sortBy("position");
}

export async function updateTabEntry(
  id: string,
  updates: Partial<Omit<TabEntry, "id" | "createdAt">>
): Promise<void> {
  const { now } = await import("@tabber/shared");
  await db.tabEntries.update(id, { ...updates, updatedAt: now() });
}

export async function deleteTabEntry(id: string): Promise<void> {
  await db.tabMappings.delete(id);
  await db.tabEntries.delete(id);
}

// ============================================
// Window / Tab Mapping Operations
// ============================================

export async function setWindowMapping(
  groupId: string,
  browserWindowId: number,
  isLinked: boolean
): Promise<void> {
  await db.windowMappings.put({ groupId, browserWindowId, isLinked });
}

export async function getWindowMapping(groupId: string): Promise<WindowMapping | undefined> {
  return db.windowMappings.get(groupId);
}

export async function getWindowMappingByBrowserId(
  browserWindowId: number
): Promise<WindowMapping | undefined> {
  return db.windowMappings.where("browserWindowId").equals(browserWindowId).first();
}

export async function removeWindowMapping(groupId: string): Promise<void> {
  await db.windowMappings.delete(groupId);
}

export async function setTabMapping(
  tabEntryId: string,
  browserTabId: number,
  groupId: string
): Promise<void> {
  await db.tabMappings.put({ tabEntryId, browserTabId, groupId });
}

export async function getTabMapping(tabEntryId: string): Promise<TabMapping | undefined> {
  return db.tabMappings.get(tabEntryId);
}

export async function getTabMappingByBrowserId(browserTabId: number): Promise<TabMapping | undefined> {
  return db.tabMappings.where("browserTabId").equals(browserTabId).first();
}

export async function removeTabMapping(tabEntryId: string): Promise<void> {
  await db.tabMappings.delete(tabEntryId);
}

// ============================================
// Session Operations (per browser window)
// ============================================

export async function ensureSession(browserWindowId: number): Promise<SessionRecord> {
  const existing = await db.sessions.where("browserWindowId").equals(browserWindowId).first();
  const { generateId, now } = await import("@tabber/shared");
  const timestamp = now();

  if (existing) {
    await db.sessions.update(existing.id, { lastSeenAt: timestamp });
    return { ...existing, lastSeenAt: timestamp };
  }

  const session: SessionRecord = {
    id: generateId(),
    browserWindowId,
    createdAt: timestamp,
    lastSeenAt: timestamp,
  };

  await db.sessions.add(session);
  return session;
}

export async function getSessionByBrowserWindowId(
  browserWindowId: number
): Promise<SessionRecord | undefined> {
  return db.sessions.where("browserWindowId").equals(browserWindowId).first();
}

export async function removeSessionByBrowserWindowId(browserWindowId: number): Promise<void> {
  const session = await db.sessions.where("browserWindowId").equals(browserWindowId).first();
  if (session) await db.sessions.delete(session.id);
}

export async function setSessionLinkedGroup(
  browserWindowId: number,
  linkedGroupId: string | undefined
): Promise<void> {
  const session = await ensureSession(browserWindowId);
  await db.sessions.update(session.id, { linkedGroupId });
}

// ============================================
// Save Current Window Flow
// ============================================

export interface SaveWindowOptions {
  workspaceId?: string;
  workspaceName?: string;
  groupName: string;
  link?: boolean;
}

export async function saveCurrentWindow(
  windowId: number,
  options: SaveWindowOptions
): Promise<{ workspace: WorkspaceRecord; group: TabGroupRecord; tabs: TabEntry[] }> {
  // Get workspace or create new one
  let workspace: WorkspaceRecord;
  if (options.workspaceId) {
    const existing = await getWorkspace(options.workspaceId);
    if (!existing) throw new Error(`Workspace not found: ${options.workspaceId}`);
    workspace = existing;
  } else {
    workspace = await createWorkspace(options.workspaceName || "New Workspace");
  }

  // Create the tab group
  const group = await createTabGroup(workspace.id, options.groupName);

  // Get all tabs from the window
  const browserTabs = await browser.tabs.query({ windowId });
  const tabs: TabEntry[] = [];

  for (let i = 0; i < browserTabs.length; i++) {
    const browserTab = browserTabs[i];
    if (!browserTab.url) continue;

    // Skip extension pages and other internal pages
    const url = browserTab.url;
    if (url.startsWith("chrome://") || url.startsWith("chrome-extension://") || 
        url.startsWith("about:") || url.startsWith("moz-extension://")) {
      continue;
    }

    const tabEntry = await createTabEntry(group.id, url, browserTab.title || "Untitled", {
      favicon: browserTab.favIconUrl,
      pinned: browserTab.pinned,
      position: i,
    });

    tabs.push(tabEntry);

    // Create tab mapping if linking
    if (options.link && browserTab.id) {
      await setTabMapping(tabEntry.id, browserTab.id, group.id);
    }

    // Record history on save (even if the window isn't linked)
    try {
      await recordWorkspaceVisit({
        workspaceId: workspace.id,
        url: tabEntry.url,
        title: tabEntry.title,
        lastGroupId: group.id,
      });
    } catch (err) {
      console.warn("[Tabber] Failed to record history entry on save:", err);
    }
  }

  // Create window mapping if linking
  if (options.link) {
    await setWindowMapping(group.id, windowId, true);
    await setSessionLinkedGroup(windowId, group.id);
  }

  // Create a restore point for this explicit save
  try {
    const { generateId, now } = await import("@tabber/shared");
    await db.tabGroupSnapshots.add({
      id: generateId(),
      groupId: group.id,
      workspaceId: workspace.id,
      name: `${group.name} (Saved)`,
      reason: "save-session",
      createdAt: now(),
      tabs: tabs
        .slice()
        .sort((a, b) => a.position - b.position)
        .map((t) => ({
          url: t.url,
          title: t.title,
          favicon: t.favicon,
          pinned: t.pinned,
          position: t.position,
        })),
    });
  } catch (err) {
    console.warn("[Tabber] Failed to create save-session snapshot:", err);
  }

  return { workspace, group, tabs };
}

// ============================================
// Open Workspace / Group Flow
// ============================================

export interface OpenGroupResult {
  windowId: number;
  tabIds: number[];
}

/**
 * Check if a browser window is eligible to be reused for opening a tab group.
 * A window is reusable if:
 * 1. It is unlinked (not associated with any tab group)
 * 2. It has no syncable tabs (empty or only has internal/extension pages)
 */
async function isWindowReusable(browserWindowId: number): Promise<boolean> {
  // Check if window is linked to a tab group
  const mapping = await getWindowMappingByBrowserId(browserWindowId);
  if (mapping?.isLinked) {
    return false;
  }

  // Check if window has any syncable tabs
  const tabs = await browser.tabs.query({ windowId: browserWindowId });
  const syncableTabs = tabs.filter((t) => t.url && isSyncableTabUrl(t.url));
  return syncableTabs.length === 0;
}

export async function openTabGroup(
  groupId: string,
  options: { link?: boolean; discarded?: boolean; reuseWindowId?: number } = {}
): Promise<OpenGroupResult> {
  const group = await getTabGroup(groupId);
  if (!group) throw new Error(`Tab group not found: ${groupId}`);

  const tabEntries = await getTabEntriesForGroup(groupId);
  if (tabEntries.length === 0) {
    throw new Error("Tab group has no tabs");
  }

  const urls = tabEntries.map((t) => t.url);
  let windowId: number | undefined;

  // Check if we can reuse the specified window
  if (options.reuseWindowId) {
    const canReuse = await isWindowReusable(options.reuseWindowId);
    if (canReuse) {
      windowId = options.reuseWindowId;
      let preservedActiveTabId: number | undefined;

      // Preserve focus on the currently-active tab (dashboard) in this window.
      try {
        const [activeTab] = await browser.tabs.query({
          windowId,
          active: true,
        });
        preservedActiveTabId = activeTab?.id ?? undefined;
      } catch {
        // Best-effort only.
      }

      // Create new tabs with the group's URLs without stealing focus from the current tab.
      for (let i = 0; i < urls.length; i++) {
        await browser.tabs.create({
          windowId,
          url: urls[i],
          active: false,
        });
      }

      if (preservedActiveTabId !== undefined) {
        try {
          await browser.tabs.update(preservedActiveTabId, { active: true });
        } catch {
          // Ignore focus restore errors (e.g. tab was closed).
        }
      }
    }
  }

  // If we couldn't reuse a window, create a new one
  if (windowId === undefined) {
    // Create new window with all tabs.
    // Note: passing unsupported properties to `browser.tabs.create` can cause runtime errors
    // in some browsers; opening via `windows.create({ url: string[] })` is the most portable.
    let newWindow: Browser.windows.Window | undefined;
    try {
      newWindow = await browser.windows.create({
        url: urls,
        focused: true,
      });
    } catch {
      // Fallback: some environments may not support `url: string[]`.
      newWindow = await browser.windows.create({
        url: urls[0],
        focused: true,
      });
      if (!newWindow?.id) throw new Error("Failed to create window");

      for (let i = 1; i < urls.length; i++) {
        await browser.tabs.create({
          windowId: newWindow.id,
          url: urls[i],
          active: false,
        });
      }
    }

    if (!newWindow?.id) throw new Error("Failed to create window");
    windowId = newWindow.id;
  }
  const tabIds: number[] = [];

  // Establish mapping between created browser tabs and stored entries.
  // The background worker may create an extra pinned dashboard tab; ignore extension pages.
  const browserTabs = await browser.tabs.query({ windowId });

  const createdSyncableTabs = (browserTabs ?? [])
    .filter((t: Browser.tabs.Tab) => (t.url ? isSyncableTabUrl(t.url) : false))
    .sort((a: Browser.tabs.Tab, b: Browser.tabs.Tab) => (a.index ?? 0) - (b.index ?? 0))
    .slice(0, tabEntries.length);

  for (let i = 0; i < tabEntries.length; i++) {
    const entry = tabEntries[i];
    const browserTab = createdSyncableTabs[i];
    const browserTabId = browserTab?.id;
    if (!browserTabId) continue;

    tabIds.push(browserTabId);

    if (options.link) {
      await setTabMapping(entry.id, browserTabId, groupId);
    }

    if (entry.pinned) {
      try {
        await browser.tabs.update(browserTabId, { pinned: true });
      } catch {
        // Some browsers may reject pinning in certain contexts; ignore.
      }
    }

    if (options.discarded && typeof browser.tabs.discard === "function") {
      try {
        await browser.tabs.discard(browserTabId);
      } catch {
        // Discard isn't supported in all browsers or for all tabs; ignore.
      }
    }
  }

  // Create window mapping if linking
  if (options.link) {
    await setWindowMapping(groupId, windowId, true);
    await setSessionLinkedGroup(windowId, groupId);
  }

  return { windowId, tabIds };
}

export async function openWorkspace(
  workspaceId: string,
  options: { link?: boolean; discarded?: boolean; reuseWindowId?: number } = {}
): Promise<OpenGroupResult[]> {
  const groups = await getTabGroupsForWorkspace(workspaceId);
  const results: OpenGroupResult[] = [];

  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    try {
      // Only the first group may reuse the current window; the rest should open new windows.
      const groupOptions =
        i === 0
          ? options
          : { link: options.link, discarded: options.discarded, reuseWindowId: undefined };

      const result = await openTabGroup(group.id, groupOptions);
      results.push(result);
    } catch (error) {
      console.error(`Failed to open group ${group.id}:`, error);
    }
  }

  return results;
}

// ============================================
// Linking + Auto-update (window <-> group)
// ============================================

export async function unlinkWindowByBrowserId(browserWindowId: number): Promise<void> {
  const mapping = await getWindowMappingByBrowserId(browserWindowId);
  if (!mapping) {
    await setSessionLinkedGroup(browserWindowId, undefined);
    return;
  }

  await db.windowMappings.delete(mapping.groupId);
  await db.tabMappings.where("groupId").equals(mapping.groupId).delete();
  await setSessionLinkedGroup(browserWindowId, undefined);
}

export async function linkWindowToTabGroup(browserWindowId: number, groupId: string): Promise<void> {
  const existingForWindow = await getWindowMappingByBrowserId(browserWindowId);
  if (existingForWindow?.groupId === groupId) {
    await setSessionLinkedGroup(browserWindowId, groupId);
    return;
  }

  // Enforce: one tab group per window
  if (existingForWindow && existingForWindow.groupId !== groupId) {
    await unlinkWindowByBrowserId(browserWindowId);
  }

  // Enforce: one window per tab group
  const existingForGroup = await getWindowMapping(groupId);
  if (existingForGroup && existingForGroup.browserWindowId !== browserWindowId) {
    throw new Error("Tab group is already linked to another window");
  }

  await setWindowMapping(groupId, browserWindowId, true);
  await setSessionLinkedGroup(browserWindowId, groupId);
  await syncTabGroupFromWindow(browserWindowId, groupId);
}

export async function createEmptyLinkedTabGroupInNewWindow(params: {
  workspaceId: string;
  groupName?: string;
}): Promise<{ group: TabGroupRecord; windowId: number }> {
  const groupName = params.groupName ?? (await getNextTabGroupName());
  const group = await createTabGroup(params.workspaceId, groupName);

  // A browser window can't be truly empty. Start with about:blank; it will be ignored by sync.
  const win = await browser.windows.create({ url: "about:blank", focused: true });
  if (!win?.id) throw new Error("Failed to create window");

  await linkWindowToTabGroup(win.id, group.id);

  return { group, windowId: win.id };
}

export async function syncTabGroupFromWindow(browserWindowId: number, groupId: string): Promise<void> {
  const group = await getTabGroup(groupId);
  if (!group) throw new Error(`Tab group not found: ${groupId}`);

  const settings = await getAppSettings();

  const browserTabs = await browser.tabs.query({ windowId: browserWindowId });
  const syncedTabs = browserTabs
    .filter((t) => t.id !== undefined && t.url && isSyncableTabUrl(t.url))
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0));

  const { generateId, now } = await import("@tabber/shared");
  const timestamp = now();

  const snapshotTabs = syncedTabs.map((t, position) => ({
    url: t.url!,
    title: t.title || "Untitled",
    favicon: t.favIconUrl,
    pinned: t.pinned || false,
    position,
  }));

  await db.transaction(
    "rw",
    db.tabEntries,
    db.tabMappings,
    db.tabGroups,
    db.tabGroupSnapshots,
    async () => {
      const existingEntries = await db.tabEntries.where("groupId").equals(groupId).toArray();
      const existingMappings = await db.tabMappings.where("groupId").equals(groupId).toArray();
      const mappingByBrowserTabId = new Map<number, TabMapping>();
      for (const m of existingMappings) mappingByBrowserTabId.set(m.browserTabId, m);

      const seenEntryIds = new Set<string>();

      for (let position = 0; position < syncedTabs.length; position++) {
        const tab = syncedTabs[position];
        const browserTabId = tab.id;
        const url = tab.url;
        if (!browserTabId || !url) continue;

        const existingMapping = mappingByBrowserTabId.get(browserTabId);
        const title = tab.title || "Untitled";

        if (existingMapping) {
          const existingEntry = await db.tabEntries.get(existingMapping.tabEntryId);
          if (existingEntry) {
            await db.tabEntries.update(existingEntry.id, {
              url,
              title,
              favicon: tab.favIconUrl,
              pinned: tab.pinned || false,
              position,
              updatedAt: timestamp,
            });
            seenEntryIds.add(existingEntry.id);
          } else {
            const newEntryId = generateId();
            await db.tabEntries.add({
              id: newEntryId,
              groupId,
              url,
              title,
              favicon: tab.favIconUrl,
              pinned: tab.pinned || false,
              position,
              createdAt: timestamp,
              updatedAt: timestamp,
            });
            await db.tabMappings.put({ tabEntryId: newEntryId, browserTabId, groupId });
            seenEntryIds.add(newEntryId);
          }
        } else {
          const newEntryId = generateId();
          await db.tabEntries.add({
            id: newEntryId,
            groupId,
            url,
            title,
            favicon: tab.favIconUrl,
            pinned: tab.pinned || false,
            position,
            createdAt: timestamp,
            updatedAt: timestamp,
          });
          await db.tabMappings.put({ tabEntryId: newEntryId, browserTabId, groupId });
          seenEntryIds.add(newEntryId);
        }
      }

      // Remove entries that no longer exist in the window
      for (const entry of existingEntries) {
        if (!seenEntryIds.has(entry.id)) {
          await db.tabMappings.delete(entry.id);
          await db.tabEntries.delete(entry.id);
        }
      }

      await db.tabGroups.update(groupId, { updatedAt: timestamp });

      // Periodic snapshot for restore points (best-effort; MV3 may sleep)
      const latestSnapshot = await db.tabGroupSnapshots
        .where("[groupId+createdAt]")
        .between([groupId, 0], [groupId, Number.MAX_SAFE_INTEGER])
        .last();

      const shouldSnapshot =
        settings.snapshotsEnabled &&
        snapshotTabs.length > 0 &&
        (!latestSnapshot || timestamp - latestSnapshot.createdAt >= settings.snapshotIntervalMs);

      if (shouldSnapshot) {
        await db.tabGroupSnapshots.add({
          id: generateId(),
          groupId,
          workspaceId: group.workspaceId,
          name: `${group.name} (Auto)`,
          reason: "periodic",
          createdAt: timestamp,
          tabs: snapshotTabs,
        });
      }
    }
  );
}

// ============================================
// Workspace History (local)
// ============================================

export async function recordWorkspaceVisit(params: {
  workspaceId: string;
  url: string;
  title: string;
  lastGroupId?: string;
  retentionDays?: number;
}): Promise<void> {
  const { urlToUrlId, generateId, now } = await import("@tabber/shared");
  const resolved = await urlToUrlId(params.url);
  if (!resolved) return;

  const timestamp = now();
  const retentionDays = params.retentionDays ?? (await getAppSettings()).historyRetentionDays;

  await db.transaction("rw", db.workspaceVisits, async () => {
    const existing = await db.workspaceVisits
      .where("[workspaceId+urlId]")
      .equals([params.workspaceId, resolved.urlId])
      .first();

    if (existing) {
      await db.workspaceVisits.update(existing.id, {
        url: resolved.normalizedUrl,
        title: params.title,
        hostname: resolved.hostname,
        lastSeenAt: timestamp,
        lastGroupId: params.lastGroupId,
        visitCount: existing.visitCount + 1,
        updatedAt: timestamp,
      });
    } else {
      const visit: WorkspaceVisit = {
        id: generateId(),
        workspaceId: params.workspaceId,
        urlId: resolved.urlId,
        url: resolved.normalizedUrl,
        title: params.title,
        hostname: resolved.hostname,
        lastSeenAt: timestamp,
        lastGroupId: params.lastGroupId,
        visitCount: 1,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      await db.workspaceVisits.add(visit);
    }

    const cutoff = timestamp - retentionDays * 24 * 60 * 60 * 1000;
    await db.workspaceVisits.where("lastSeenAt").below(cutoff).delete();
  });
}

export async function recordWorkspaceVisitForGroup(params: {
  groupId: string;
  url: string;
  title: string;
}): Promise<void> {
  const group = await getTabGroup(params.groupId);
  if (!group) return;

  await recordWorkspaceVisit({
    workspaceId: group.workspaceId,
    url: params.url,
    title: params.title,
    lastGroupId: params.groupId,
  });
}

export async function getRecentWorkspaceVisits(
  workspaceId: string,
  limit = 30
): Promise<WorkspaceVisit[]> {
  const rows = await db.workspaceVisits
    .where("workspaceId")
    .equals(workspaceId)
    .sortBy("lastSeenAt");

  return rows.reverse().slice(0, limit);
}

export async function searchWorkspaceVisits(params: {
  workspaceId: string;
  query: string;
  limit?: number;
}): Promise<WorkspaceVisit[]> {
  const q = params.query.trim().toLowerCase();
  if (!q) return getRecentWorkspaceVisits(params.workspaceId, params.limit ?? 30);

  const rows = await db.workspaceVisits
    .where("workspaceId")
    .equals(params.workspaceId)
    .filter((v) => {
      return (
        v.title.toLowerCase().includes(q) ||
        v.url.toLowerCase().includes(q) ||
        v.hostname.toLowerCase().includes(q)
      );
    })
    .toArray();

  rows.sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  return rows.slice(0, params.limit ?? 50);
}

// ============================================
// Restore Points (snapshots)
// ============================================

export async function createTabGroupSnapshot(params: {
  groupId: string;
  reason: TabGroupSnapshotReason;
  name?: string;
}): Promise<TabGroupSnapshot> {
  const { generateId, now } = await import("@tabber/shared");
  const group = await getTabGroup(params.groupId);
  if (!group) throw new Error(`Tab group not found: ${params.groupId}`);

  const tabEntries = await getTabEntriesForGroup(params.groupId);
  const snapshot: TabGroupSnapshot = {
    id: generateId(),
    groupId: params.groupId,
    workspaceId: group.workspaceId,
    name: params.name ?? `${group.name} (Snapshot)`,
    reason: params.reason,
    createdAt: now(),
    tabs: tabEntries
      .slice()
      .sort((a, b) => a.position - b.position)
      .map((t) => ({
        url: t.url,
        title: t.title,
        favicon: t.favicon,
        pinned: t.pinned,
        position: t.position,
      })),
  };

  await db.tabGroupSnapshots.add(snapshot);
  return snapshot;
}

export async function getLatestTabGroupSnapshot(
  groupId: string
): Promise<TabGroupSnapshot | undefined> {
  return db.tabGroupSnapshots
    .where("[groupId+createdAt]")
    .between([groupId, 0], [groupId, Number.MAX_SAFE_INTEGER])
    .last();
}

export async function countTabGroupSnapshots(groupId: string): Promise<number> {
  return db.tabGroupSnapshots.where("groupId").equals(groupId).count();
}

export async function getTabGroupSnapshots(groupId: string, limit = 25): Promise<TabGroupSnapshot[]> {
  const rows = await db.tabGroupSnapshots.where("groupId").equals(groupId).sortBy("createdAt");
  return rows.reverse().slice(0, limit);
}

export async function deleteTabGroupSnapshot(snapshotId: string): Promise<void> {
  await db.tabGroupSnapshots.delete(snapshotId);
}

export async function restoreTabGroupFromSnapshot(params: {
  snapshotId: string;
  createNewGroup?: boolean;
}): Promise<TabGroupRecord> {
  const snapshot = await db.tabGroupSnapshots.get(params.snapshotId);
  if (!snapshot) throw new Error(`Snapshot not found: ${params.snapshotId}`);

  const group = await getTabGroup(snapshot.groupId);
  if (!group) throw new Error(`Tab group not found: ${snapshot.groupId}`);

  const restoredGroup = params.createNewGroup === false ? group : await createTabGroup(
    snapshot.workspaceId,
    `${group.name} (Restored ${new Date(snapshot.createdAt).toLocaleDateString()})`
  );

  const { generateId, now } = await import("@tabber/shared");
  const timestamp = now();

  await db.transaction("rw", db.tabEntries, db.tabMappings, async () => {
    if (params.createNewGroup === false) {
      await db.tabEntries.where("groupId").equals(restoredGroup.id).delete();
      await db.tabMappings.where("groupId").equals(restoredGroup.id).delete();
    }

    for (const tab of snapshot.tabs.slice().sort((a, b) => a.position - b.position)) {
      await db.tabEntries.add({
        id: generateId(),
        groupId: restoredGroup.id,
        url: tab.url,
        title: tab.title,
        favicon: tab.favicon,
        pinned: tab.pinned,
        position: tab.position,
        createdAt: timestamp,
        updatedAt: timestamp,
      });
    }
  });

  return restoredGroup;
}

// ============================================
// Stats / Counts
// ============================================

export async function getWorkspaceStats(workspaceId: string): Promise<{
  groupCount: number;
  tabCount: number;
}> {
  const groups = await getTabGroupsForWorkspace(workspaceId);
  let tabCount = 0;

  for (const group of groups) {
    const entries = await db.tabEntries.where("groupId").equals(group.id).count();
    tabCount += entries;
  }

  return { groupCount: groups.length, tabCount };
}
