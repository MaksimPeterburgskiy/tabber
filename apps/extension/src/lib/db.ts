import type {
  TabEntry,
  TabGroup,
  TabGroupSnapshot,
  TabGroupSnapshotReason,
  Workspace,
  WorkspaceVisit,
} from "@tabber/shared";
import {
  elapsedHighResMs,
  highResNowMs,
  isSyncableUrl,
  TABBER_YJS_ROOT_WORKSPACES_MAP_KEY,
  TABBER_YJS_WORKSPACE_GROUPS_MAP_KEY,
  TABBER_YJS_WORKSPACE_GROUP_TABS_MAP_KEY,
  TABBER_YJS_WORKSPACE_TABS_MAP_KEY,
} from "@tabber/shared";
import * as Y from "yjs";
import Dexie, { type EntityTable } from "dexie";
import {
  classifyTabberDocUpdateOrigin,
  createLocalExplicitOrigin,
  createLocalReconcileOrigin,
  getRootDocHandle,
  getWorkspaceDocHandle,
  resetTabberYjsForTests,
} from "./yjs";
import type { TabberDocUpdateCause } from "./yjs";
import { broadcastDbInvalidated } from "./dbBroadcast";
import { profileExtensionDiagnosticStep, recordExtensionDiagnostic } from "./diagnostics";
import {
  createWorkspaceMaterializeInvalidation,
  describeWorkspaceMaterializeInvalidation,
  diffWorkspaceListenerIds,
  hasWorkspaceMaterializeInvalidationWork,
  mergeMaterializerCause,
  mergeWorkspaceMaterializeInvalidation,
  DEFAULT_UPDATE_CAUSE,
  type WorkspaceMaterializeInvalidation,
} from "./materializerPlan";
import { getTabNavigationUrl } from "./browserTabs";
import {
  applyReconcileOrderMutationsForTarget,
  planReconcileOrderMutationsForTarget,
  rebaseAndApplyReconcileOrderStateForTarget,
  rebaseReconcileOrderStateForTarget,
} from "./reconcileOrder";
import {
  buildSnapshotTabsFromOrder,
  isSyncWindowNoOp,
  resolveSnapshotOrderForReconcile,
  shouldCreatePeriodicSnapshot,
  shouldPersistPeriodicSnapshotForSyncWindow,
} from "./reconcileSnapshot";
import {
  finalizeRevalidatedReconcilePlan,
  type ReconcileBrowserTabPresence,
  getReconcileLiveBrowserTabSnapshot,
  planRevalidatedMappingMutations,
  type ReconcileLiveBrowserTabSnapshot,
  revalidatePlannedTabUpserts,
} from "./reconcileUpserts";
import { planTabGroupReconcile } from "./reconcilePlan";
import {
  resetRecentTabReplacementStateForTests,
} from "./tabReplacements";
import { getReplacementBrowserTabIdsByOriginalIdBestEffort } from "./replacementLookup";
export { recordRecentTabReplacement } from "./tabReplacements";
import { syncWindowFromTabGroup } from "./windowAutoUpdate";

type DbMaterializedMessage = {
  type: "tabber:db-materialized";
  scope: "root" | "workspace";
  workspaceId?: string;
  cause?: TabberDocUpdateCause;
  materializationId?: string;
  at: number;
};

function notifyDbMaterialized(
  scope: DbMaterializedMessage["scope"],
  workspaceId?: string,
  cause?: TabberDocUpdateCause,
  materializationId?: string
): void {
  try {
    void browser.runtime
      .sendMessage({
        type: "tabber:db-materialized",
        scope,
        workspaceId,
        cause,
        materializationId,
        at: Date.now(),
      } satisfies DbMaterializedMessage)
      .catch(() => undefined);
  } catch {
    // ignore
  }
}

type ReconcileSuppressionControl = {
  suppress: (windowId: number, durationMs?: number) => Promise<void> | void;
  clear: (windowId: number) => Promise<void> | void;
};

const RELINK_RECONCILE_SUPPRESSION_TAIL_MS = 300;

async function notifyReconcileSuppression(
  windowId: number,
  durationMs?: number,
  control?: ReconcileSuppressionControl
): Promise<void> {
  if (control) {
    try {
      await control.suppress(windowId, durationMs);
    } catch {
      // ignore
    }
    return;
  }

  try {
    await browser.runtime
      .sendMessage({
        type: "tabber:internal:reconcile-suppress",
        windowId,
        durationMs,
      })
      .catch(() => undefined);
  } catch {
    // ignore
  }
}

/**
 * Extended workspace with icon and archived status
 */
export interface WorkspaceRecord extends Workspace {
  icon?: string;
  color?: string;
  sortOrder: number;
  archived: boolean;
  archivedSortKey: number;
}

function workspaceArchivedSortKey(archived: boolean | undefined): number {
  return archived ? 1 : 0;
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
const DEV_DEFAULT_SELF_HOST_MODE = import.meta.env.VITE_TABBER_DEFAULT_SELF_HOST_MODE === "1";
const DEV_DEFAULT_SELF_HOST_SERVER_URL = normalizeBaseUrl(
  import.meta.env.VITE_TABBER_DEFAULT_SELF_HOST_SERVER_URL ?? "http://localhost:3000"
);
const DEV_DEFAULT_SELF_HOST_AUTH_TOKEN = import.meta.env.VITE_TABBER_DEFAULT_SELF_HOST_AUTH_TOKEN ?? "";

const DEFAULT_SETTINGS: AppSettings = {
  selfHostMode: DEV_DEFAULT_SELF_HOST_MODE,
  selfHostServerUrl: DEV_DEFAULT_SELF_HOST_SERVER_URL,
  selfHostAuthToken: DEV_DEFAULT_SELF_HOST_AUTH_TOKEN,
  historyRetentionDays: DEFAULT_HISTORY_RETENTION_DAYS,
  snapshotsEnabled: true,
  snapshotIntervalMs: DEFAULT_SNAPSHOT_INTERVAL_MS,
};

const MIN_HISTORY_RETENTION_DAYS = 1;
const MAX_HISTORY_RETENTION_DAYS = 365;

const MIN_SNAPSHOT_INTERVAL_MS = 60 * 1000; // 1 minute
const MAX_SNAPSHOT_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours
const HISTORY_RETENTION_PRUNE_MIN_INTERVAL_MS = 5 * 60 * 1000;

let lastWorkspaceVisitPruneStartedAt = 0;
let workspaceVisitPrunePromise: Promise<void> | null = null;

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
  broadcastDbInvalidated({ scope: "settings" });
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
  broadcastDbInvalidated({ scope: "settings" });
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

db.version(4).stores({
  workspaces: "id, name, sortOrder, archivedSortKey, [archivedSortKey+sortOrder], archived, createdAt, updatedAt",
  tabGroups: "id, workspaceId, [workspaceId+position], name, position, createdAt, updatedAt",
  tabEntries: "id, groupId, [groupId+position], position, createdAt, updatedAt",
  tabMappings: "tabEntryId, browserTabId, groupId",
  windowMappings: "groupId, browserWindowId, isLinked",
  deviceInfo: "id, deviceId",
  meta: "key, updatedAt",
  sessions: "id, &browserWindowId, linkedGroupId, lastSeenAt",
  workspaceVisits:
    "id, [workspaceId+urlId], workspaceId, [workspaceId+lastSeenAt], lastSeenAt, hostname, url, title, lastGroupId",
  tabGroupSnapshots: "id, groupId, createdAt, [groupId+createdAt], workspaceId, reason",
}).upgrade((tx) => {
  return tx.table<WorkspaceRecord, string>("workspaces").toCollection().modify((workspace) => {
    workspace.archivedSortKey = workspaceArchivedSortKey(workspace.archived);
  });
});

export { db };

// ============================================
// Phase 3 (Yjs) bootstrap + Dexie materializer
// ============================================

type YWorkspaceRecord = Omit<WorkspaceRecord, "sortOrder"> & {
  sortOrder: number;
};

type YTabGroupRecord = Omit<TabGroupRecord, "position"> & {
  position?: never;
};

type YTabEntryRecord = Omit<TabEntry, "position"> & {
  position?: never;
};

const PHASE3_RESET_META_KEY = "phase3:yjsResetDone";

function createLocalRootMutationCause(reason: string): TabberDocUpdateCause {
  return {
    source: "local-generic",
    applyToLinkedWindows: false,
    reason,
  };
}

let yjsStorageReadyPromise: Promise<void> | null = null;
let materializerActive = false;
let materializerActivationId = 0;
let materializerSettleTimer: number | undefined;
let workspaceListenerSyncRunningCount = 0;

type WorkspaceListenerState = {
  cleanup: () => void;
};

const workspaceListenerCleanup = new Map<string, WorkspaceListenerState>();
let rootListenerCleanup: (() => void) | null = null;
const groupWorkspaceCache = new Map<string, string>();

interface RootMaterializerState {
  timer: number | undefined;
  running: boolean;
  dirty: boolean;
  queuedCause: TabberDocUpdateCause | null;
  generation: number;
  passCount: number;
  idleWaiters: Array<() => void>;
}

interface WorkspaceMaterializerState {
  timer: number | undefined;
  running: boolean;
  dirty: boolean;
  queuedCause: TabberDocUpdateCause | null;
  queuedInvalidation: WorkspaceMaterializeInvalidation | null;
  generation: number;
  passCount: number;
  idleWaiters: Array<() => void>;
}

const rootMaterializerState: RootMaterializerState = {
  timer: undefined,
  running: false,
  dirty: false,
  queuedCause: null,
  generation: 0,
  passCount: 0,
  idleWaiters: [],
};

const workspaceMaterializerStates = new Map<string, WorkspaceMaterializerState>();

function createWorkspaceMaterializerState(): WorkspaceMaterializerState {
  return {
    timer: undefined,
    running: false,
    dirty: false,
    queuedCause: null,
    queuedInvalidation: null,
    generation: 0,
    passCount: 0,
    idleWaiters: [],
  };
}

function getWorkspaceMaterializerState(workspaceId: string): WorkspaceMaterializerState {
  let state = workspaceMaterializerStates.get(workspaceId);
  if (!state) {
    state = createWorkspaceMaterializerState();
    workspaceMaterializerStates.set(workspaceId, state);
  }
  return state;
}

function notifyIdleWaiters(waiters: Array<() => void>): void {
  const pending = waiters.splice(0);
  for (const resolve of pending) resolve();
}

function armRootMaterializeTimer(delayMs = 50): void {
  if (rootMaterializerState.timer !== undefined || rootMaterializerState.running) return;
  rootMaterializerState.timer = setTimeout(() => {
    rootMaterializerState.timer = undefined;
    void runRootMaterializerLoop().catch((err) => console.warn("[Tabber] Root materializer failed:", err));
  }, delayMs) as unknown as number;
}

function armWorkspaceMaterializeTimer(
  workspaceId: string,
  state: WorkspaceMaterializerState = getWorkspaceMaterializerState(workspaceId),
  delayMs = 50
): void {
  if (state.timer !== undefined || state.running) return;
  state.timer = setTimeout(() => {
    state.timer = undefined;
    void runWorkspaceMaterializerLoop(workspaceId, state).catch((err) =>
      console.warn("[Tabber] Workspace materializer failed:", { workspaceId, err })
    );
  }, delayMs) as unknown as number;
}

function isMaterializerActivationCurrent(expectedActivationId: number): boolean {
  return materializerActive && expectedActivationId === materializerActivationId;
}

async function ensurePhase3ResetOnce(): Promise<void> {
  // This implementation treats Phase 3 as a breaking rewrite: it clears the old
  // Dexie-sourced domain tables once and then rebuilds them from the Yjs docs.
  // Local-only tables (sessions/mappings/meta/settings) remain intact.
  const existing = await db.meta.get(PHASE3_RESET_META_KEY);
  if (existing?.value === "1") return;

  await db.transaction(
    "rw",
    [
      db.workspaces,
      db.tabGroups,
      db.tabEntries,
      db.tabMappings,
      db.windowMappings,
      db.workspaceVisits,
      db.tabGroupSnapshots,
      db.meta,
    ],
    async () => {
      // Clear domain + derived tables.
      await db.workspaces.clear();
      await db.tabGroups.clear();
      await db.tabEntries.clear();

      // Clear local mappings that refer to tab/group ids that will be recreated.
      await db.tabMappings.clear();
      await db.windowMappings.clear();

      // Clear phase-2 local features that depended on the old tables.
      await db.workspaceVisits.clear();
      await db.tabGroupSnapshots.clear();

      await db.meta.put({
        key: PHASE3_RESET_META_KEY,
        value: "1",
        updatedAt: Date.now(),
      });
    }
  );
}

export async function ensureYjsStorageReady(): Promise<void> {
  if (!yjsStorageReadyPromise) {
    yjsStorageReadyPromise = ensurePhase3ResetOnce();
  }
  await yjsStorageReadyPromise;
}

function getRootWorkspaceMap(doc: Y.Doc): Y.Map<YWorkspaceRecord> {
  return doc.getMap<YWorkspaceRecord>(TABBER_YJS_ROOT_WORKSPACES_MAP_KEY);
}

function getWorkspaceGroupsMap(doc: Y.Doc): Y.Map<YTabGroupRecord> {
  return doc.getMap<YTabGroupRecord>(TABBER_YJS_WORKSPACE_GROUPS_MAP_KEY);
}

function getWorkspaceTabsMap(doc: Y.Doc): Y.Map<YTabEntryRecord> {
  return doc.getMap<YTabEntryRecord>(TABBER_YJS_WORKSPACE_TABS_MAP_KEY);
}

function getWorkspaceGroupTabsMap(doc: Y.Doc): Y.Map<Y.Array<string>> {
  return doc.getMap<Y.Array<string>>(TABBER_YJS_WORKSPACE_GROUP_TABS_MAP_KEY);
}

function ensureGroupTabsArray(groupTabsMap: Y.Map<Y.Array<string>>, groupId: string): Y.Array<string> {
  let arr = groupTabsMap.get(groupId);
  if (!arr) {
    arr = new Y.Array<string>();
    groupTabsMap.set(groupId, arr);
  }
  return arr;
}

async function findWorkspaceForGroupId(
  groupId: string
): Promise<{ workspaceId: string; wsDoc: Y.Doc; group: YTabGroupRecord }> {
  const cachedWorkspaceId = groupWorkspaceCache.get(groupId);
  if (cachedWorkspaceId) {
    const ws = await getWorkspaceDocHandle(cachedWorkspaceId);
    const group = getWorkspaceGroupsMap(ws.doc).get(groupId);
    if (group) return { workspaceId: cachedWorkspaceId, wsDoc: ws.doc, group };
    groupWorkspaceCache.delete(groupId);
  }

  // Fast path: use the materialized Dexie record to locate the workspace doc.
  // This helps recover from stale caches and avoids scanning all workspaces.
  const materialized = await db.tabGroups.get(groupId);
  if (materialized?.workspaceId) {
    const ws = await getWorkspaceDocHandle(materialized.workspaceId);
    const group = getWorkspaceGroupsMap(ws.doc).get(groupId);
    if (group) {
      groupWorkspaceCache.set(groupId, materialized.workspaceId);
      return { workspaceId: materialized.workspaceId, wsDoc: ws.doc, group };
    }
  }

  const root = await getRootDocHandle();
  const workspaceIds = Array.from(getRootWorkspaceMap(root.doc).keys());

  for (const workspaceId of workspaceIds) {
    const ws = await getWorkspaceDocHandle(workspaceId);
    const yGroups = getWorkspaceGroupsMap(ws.doc);
    const group = yGroups.get(groupId);
    if (group) {
      groupWorkspaceCache.set(groupId, workspaceId);
      return { workspaceId, wsDoc: ws.doc, group };
    }
  }

  throw new Error(`Tab group not found: ${groupId}`);
}

function toTabGroupRecordFromYjs(workspaceDoc: Y.Doc, group: YTabGroupRecord): TabGroupRecord {
  const yGroups = getWorkspaceGroupsMap(workspaceDoc);
  const sorted = Array.from(yGroups.values()).sort((a, b) => a.createdAt - b.createdAt);
  const position = Math.max(
    0,
    sorted.findIndex((g) => g.id === group.id)
  );

  return {
    id: group.id,
    workspaceId: group.workspaceId,
    name: group.name,
    color: group.color,
    collapsed: group.collapsed ?? false,
    autoUpdate: group.autoUpdate ?? true,
    position,
    createdAt: group.createdAt,
    updatedAt: group.updatedAt,
  };
}

async function findWorkspaceForTabEntryId(
  tabEntryId: string
): Promise<{ workspaceId: string; wsDoc: Y.Doc; tab: YTabEntryRecord }> {
  const root = await getRootDocHandle();
  const workspaceIds = Array.from(getRootWorkspaceMap(root.doc).keys());

  for (const workspaceId of workspaceIds) {
    const ws = await getWorkspaceDocHandle(workspaceId);
    const yTabs = getWorkspaceTabsMap(ws.doc);
    const tab = yTabs.get(tabEntryId);
    if (tab) return { workspaceId, wsDoc: ws.doc, tab };
  }

  throw new Error(`Tab entry not found: ${tabEntryId}`);
}

async function cleanupLocalStateForDeletedWorkspaces(workspaceIds: string[]): Promise<{
  deletedGroups: number;
  deletedTabs: number;
}> {
  let deletedGroups = 0;
  let deletedTabs = 0;

  for (const workspaceId of workspaceIds) {
    const groupIds = (await db.tabGroups.where("workspaceId").equals(workspaceId).primaryKeys()) as string[];
    await db.transaction("rw", db.tabGroups, db.tabEntries, async () => {
      if (groupIds.length > 0) {
        deletedTabs += await db.tabEntries.where("groupId").anyOf(groupIds).delete();
      }
      deletedGroups += await db.tabGroups.where("workspaceId").equals(workspaceId).delete();
    });
    await cleanupLocalStateForDeletedGroups(groupIds);
    for (const groupId of groupIds) groupWorkspaceCache.delete(groupId);
  }

  return { deletedGroups, deletedTabs };
}

async function materializeRootRowsOnce(
  cause: TabberDocUpdateCause = DEFAULT_UPDATE_CAUSE,
  context: { generation: number; pass: number }
): Promise<void> {
  const startedAt = highResNowMs();
  const root = await getRootDocHandle();
  const yWorkspaces = getRootWorkspaceMap(root.doc);

  const desired: WorkspaceRecord[] = [];
  for (const value of yWorkspaces.values()) {
    desired.push({
      id: value.id,
      name: value.name,
      icon: value.icon,
      color: value.color,
      sortOrder: value.sortOrder ?? 0,
      archived: value.archived ?? false,
      archivedSortKey: workspaceArchivedSortKey(value.archived ?? false),
      createdAt: value.createdAt,
      updatedAt: value.updatedAt,
    });
  }

  let rowsWritten = 0;
  let rowsDeleted = 0;
  let existingWorkspaceIdsQueryMs = 0;
  let existingWorkspaceIdsCount = 0;
  let transactionMs = 0;
  let deletedWorkspaceIds: string[] = [];

  const transactionStartedAt = highResNowMs();
  await db.transaction("rw", db.workspaces, async () => {
    const existingWorkspaceIdsStartedAt = highResNowMs();
    const existingIds = new Set<string>((await db.workspaces.toCollection().primaryKeys()) as string[]);
    existingWorkspaceIdsQueryMs = highResNowMs() - existingWorkspaceIdsStartedAt;
    existingWorkspaceIdsCount = existingIds.size;
    const desiredIds = new Set(desired.map((w) => w.id));

    if (desired.length > 0) {
      await db.workspaces.bulkPut(desired);
      rowsWritten += desired.length;
    }

    const toDelete: string[] = [];
    for (const id of existingIds) {
      if (!desiredIds.has(id)) toDelete.push(id);
    }
    if (toDelete.length > 0) {
      await db.workspaces.bulkDelete(toDelete);
      rowsDeleted += toDelete.length;
      deletedWorkspaceIds = toDelete;
    }
  });
  transactionMs = highResNowMs() - transactionStartedAt;

  const deletedWorkspaceRows = await cleanupLocalStateForDeletedWorkspaces(deletedWorkspaceIds);
  rowsDeleted += deletedWorkspaceRows.deletedGroups + deletedWorkspaceRows.deletedTabs;

  const materializationId = `root:${context.generation}:${context.pass}`;
  broadcastDbInvalidated({ scope: "root", cause, materializationId });
  notifyDbMaterialized("root", undefined, cause, materializationId);

  await recordExtensionDiagnostic({
    operation: "materialize.root",
    status: "success",
    durationMs: elapsedHighResMs(startedAt),
    cause: cause.reason ?? cause.source,
    counts: {
      workspaces: desired.length,
      desiredRowsScanned: desired.length,
      rowsWritten,
      rowsDeleted,
      deletedWorkspaces: deletedWorkspaceIds.length,
      deletedWorkspaceGroups: deletedWorkspaceRows.deletedGroups,
      deletedWorkspaceTabs: deletedWorkspaceRows.deletedTabs,
      fullPass: 0,
      incrementalPass: 1,
      generation: context.generation,
      pass: context.pass,
    },
  });
  await recordExtensionDiagnostic({
    operation: "dexie.transaction",
    profileKey: "dexie.transaction.materialize-root",
    status: "success",
    durationMs: transactionMs,
    cause: cause.reason ?? cause.source,
    counts: {
      desiredWorkspaces: desired.length,
      existingWorkspaces: existingWorkspaceIdsCount,
      rowsWritten,
      rowsDeleted,
      generation: context.generation,
      pass: context.pass,
    },
  });
  await recordExtensionDiagnostic({
    operation: "dexie.query",
    profileKey: "dexie.query.materialize-root.existing-workspace-ids",
    status: "success",
    durationMs: existingWorkspaceIdsQueryMs,
    cause: cause.reason ?? cause.source,
    counts: {
      rows: existingWorkspaceIdsCount,
    },
  });
}

async function runRootMaterializerLoop(): Promise<void> {
  if (rootMaterializerState.running) {
    await new Promise<void>((resolve) => rootMaterializerState.idleWaiters.push(resolve));
    return;
  }

  rootMaterializerState.running = true;
  try {
    while (rootMaterializerState.dirty) {
      const cause = rootMaterializerState.queuedCause ?? DEFAULT_UPDATE_CAUSE;
      const generation = rootMaterializerState.generation;
      const pass = rootMaterializerState.passCount + 1;
      rootMaterializerState.queuedCause = null;
      rootMaterializerState.dirty = false;
      rootMaterializerState.passCount = pass;
      await materializeRootRowsOnce(cause, { generation, pass });
    }
  } finally {
    rootMaterializerState.running = false;
    if (rootMaterializerState.dirty) {
      armRootMaterializeTimer(0);
    } else if (rootMaterializerState.timer === undefined) {
      notifyIdleWaiters(rootMaterializerState.idleWaiters);
    }
  }
}

async function materializeRootOnce(cause: TabberDocUpdateCause = DEFAULT_UPDATE_CAUSE): Promise<void> {
  rootMaterializerState.queuedCause = mergeMaterializerCause(rootMaterializerState.queuedCause, cause);
  rootMaterializerState.dirty = true;
  rootMaterializerState.generation += 1;
  if (rootMaterializerState.timer !== undefined) {
    clearTimeout(rootMaterializerState.timer);
    rootMaterializerState.timer = undefined;
  }
  await runRootMaterializerLoop();
}

async function cleanupLocalStateForDeletedGroups(groupIds: string[]): Promise<void> {
  if (groupIds.length === 0) return;

  await db.transaction("rw", db.windowMappings, db.tabMappings, db.sessions, async () => {
    const mappings = await db.windowMappings.where("groupId").anyOf(groupIds).toArray();
    await db.windowMappings.where("groupId").anyOf(groupIds).delete();
    await db.tabMappings.where("groupId").anyOf(groupIds).delete();

    for (const mapping of mappings) {
      const session = await db.sessions.where("browserWindowId").equals(mapping.browserWindowId).first();
      if (session && session.linkedGroupId === mapping.groupId) {
        await db.sessions.update(session.id, { linkedGroupId: undefined });
      }
    }
  });
}

function uniqueIds(values: Iterable<string>): string[] {
  return Array.from(new Set(values));
}

function buildDesiredTabEntriesForGroups(params: {
  yTabs: Y.Map<YTabEntryRecord>;
  yGroupTabsMap: Y.Map<Y.Array<string>>;
  groupIds: Iterable<string>;
}): TabEntry[] {
  const desiredTabs: TabEntry[] = [];

  for (const groupId of uniqueIds(params.groupIds)) {
    const orderArr = params.yGroupTabsMap.get(groupId);
    const order = orderArr ? orderArr.toArray() : [];
    for (let i = 0; i < order.length; i += 1) {
      const tabId = order[i];
      const tab = params.yTabs.get(tabId);
      if (!tab) continue;
      if (!isSyncableUrl(tab.url)) continue;
      desiredTabs.push({
        id: tab.id,
        groupId: tab.groupId,
        url: tab.url,
        title: tab.title,
        favicon: tab.favicon,
        pinned: tab.pinned ?? false,
        position: i,
        createdAt: tab.createdAt,
        updatedAt: tab.updatedAt,
      });
    }
  }

  return desiredTabs;
}

function buildDesiredTabEntryForTabId(params: {
  yTabs: Y.Map<YTabEntryRecord>;
  yGroupTabsMap: Y.Map<Y.Array<string>>;
  desiredGroupIds: Set<string>;
  tabId: string;
}): TabEntry | null {
  const tab = params.yTabs.get(params.tabId);
  if (!tab || !params.desiredGroupIds.has(tab.groupId)) return null;

  const order = params.yGroupTabsMap.get(tab.groupId)?.toArray() ?? [];
  const position = order.indexOf(params.tabId);
  if (position < 0) return null;
  if (!isSyncableUrl(tab.url)) return null;

  return {
    id: tab.id,
    groupId: tab.groupId,
    url: tab.url,
    title: tab.title,
    favicon: tab.favicon,
    pinned: tab.pinned ?? false,
    position,
    createdAt: tab.createdAt,
    updatedAt: tab.updatedAt,
  };
}

async function materializeWorkspaceRowsOnce(
  workspaceId: string,
  cause: TabberDocUpdateCause = DEFAULT_UPDATE_CAUSE,
  invalidation: WorkspaceMaterializeInvalidation,
  context: { generation: number; pass: number }
): Promise<void> {
  if (!hasWorkspaceMaterializeInvalidationWork(invalidation)) {
    return;
  }

  const root = await getRootDocHandle();
  if (!getRootWorkspaceMap(root.doc).has(workspaceId)) return;

  const startedAt = highResNowMs();
  const ws = await getWorkspaceDocHandle(workspaceId);
  const yGroups = getWorkspaceGroupsMap(ws.doc);
  const yTabs = getWorkspaceTabsMap(ws.doc);
  const yGroupTabsMap = getWorkspaceGroupTabsMap(ws.doc);

  let deletedGroupIds: string[] = [];
  let rowsWritten = 0;
  let rowsDeleted = 0;
  let existingGroupIdsQueryMs = 0;
  let existingGroupIdsCount = 0;
  let existingTabIdsQueryMs = 0;
  let existingTabIdsCount = 0;
  let transactionMs = 0;
  let cleanupMs = 0;
  let desiredGroupCount = 0;
  let desiredTabCount = 0;
  let materializedGroupCount = 0;
  let materializedTabGroupCount = 0;
  let materializedTabCount = 0;

  const orderedGroups = Array.from(yGroups.values()).sort((a, b) => a.createdAt - b.createdAt);
  const groupPositionById = new Map<string, number>();
  for (let i = 0; i < orderedGroups.length; i += 1) {
    groupPositionById.set(orderedGroups[i].id, i);
  }

  const desiredGroupIds = new Set(orderedGroups.map((group) => group.id));
  const targetTabGroupIds = invalidation.rematerializeAllTabs
    ? orderedGroups.map((group) => group.id)
    : uniqueIds(invalidation.dirtyTabGroupIds);
  const targetTabGroupIdSet = new Set(targetTabGroupIds);
  const targetTabEntryIds = invalidation.rematerializeAllTabs
    ? []
    : uniqueIds(invalidation.dirtyTabEntryIds).filter((tabId) => {
        const tab = yTabs.get(tabId);
        return !tab || !targetTabGroupIdSet.has(tab.groupId);
      });

  desiredGroupCount = invalidation.rematerializeGroups ? orderedGroups.length : 0;
  desiredTabCount = targetTabGroupIds.reduce((count, groupId) => {
    const orderArr = yGroupTabsMap.get(groupId);
    return count + (orderArr ? orderArr.length : 0);
  }, targetTabEntryIds.length);

  const transactionStartedAt = highResNowMs();
  await db.transaction("rw", db.tabGroups, db.tabEntries, async () => {
    if (invalidation.rematerializeGroups) {
      const desiredGroups = orderedGroups.map((value) => ({
        id: value.id,
        workspaceId: value.workspaceId,
        name: value.name,
        color: value.color,
        collapsed: value.collapsed ?? false,
        autoUpdate: value.autoUpdate ?? true,
        position: groupPositionById.get(value.id) ?? 0,
        createdAt: value.createdAt,
        updatedAt: value.updatedAt,
      }));

      // Refresh group->workspace cache for this workspace.
      for (const group of desiredGroups) groupWorkspaceCache.set(group.id, workspaceId);

      const existingGroupIdsStartedAt = highResNowMs();
      const existingGroupIds = new Set<string>(
        (await db.tabGroups.where("workspaceId").equals(workspaceId).primaryKeys()) as string[]
      );
      existingGroupIdsQueryMs = highResNowMs() - existingGroupIdsStartedAt;
      existingGroupIdsCount = existingGroupIds.size;

      if (desiredGroups.length > 0) {
        await db.tabGroups.bulkPut(desiredGroups);
        rowsWritten += desiredGroups.length;
        materializedGroupCount = desiredGroups.length;
      }

      deletedGroupIds = [];
      for (const id of existingGroupIds) {
        if (!desiredGroupIds.has(id)) deletedGroupIds.push(id);
      }

      if (deletedGroupIds.length > 0) {
        await db.tabGroups.bulkDelete(deletedGroupIds);
        rowsDeleted += deletedGroupIds.length;
        rowsDeleted += await db.tabEntries.where("groupId").anyOf(deletedGroupIds).delete();
      }
    }

    if (targetTabGroupIds.length > 0) {
      const existingTabIdsStartedAt = highResNowMs();
      const existingTabIds = new Set<string>(
        (await db.tabEntries.where("groupId").anyOf(targetTabGroupIds).primaryKeys()) as string[]
      );
      existingTabIdsQueryMs = highResNowMs() - existingTabIdsStartedAt;
      existingTabIdsCount = existingTabIds.size;

      const existingTargetGroupIds = targetTabGroupIds.filter((groupId) => desiredGroupIds.has(groupId));
      const desiredTabs = buildDesiredTabEntriesForGroups({
        yTabs,
        yGroupTabsMap,
        groupIds: existingTargetGroupIds,
      });
      const desiredTabIds = new Set(
        existingTargetGroupIds.flatMap((groupId) => {
          const order = yGroupTabsMap.get(groupId)?.toArray() ?? [];
          return order.filter((tabId) => yTabs.has(tabId));
        })
      );

      if (desiredTabs.length > 0) {
        await db.tabEntries.bulkPut(desiredTabs);
        rowsWritten += desiredTabs.length;
        materializedTabCount = desiredTabs.length;
      }

      const toDeleteTabs: string[] = [];
      for (const id of existingTabIds) {
        if (!desiredTabIds.has(id)) toDeleteTabs.push(id);
      }
      if (toDeleteTabs.length > 0) {
        await db.tabEntries.bulkDelete(toDeleteTabs);
        rowsDeleted += toDeleteTabs.length;
      }

      materializedTabGroupCount = targetTabGroupIds.length;
    }

    if (targetTabEntryIds.length > 0) {
      const desiredTabs: TabEntry[] = [];
      const tabIdsToDelete: string[] = [];

      for (const tabId of targetTabEntryIds) {
        const tab = yTabs.get(tabId);
        const isOrderedTab =
          !!tab &&
          desiredGroupIds.has(tab.groupId) &&
          (yGroupTabsMap.get(tab.groupId)?.toArray() ?? []).includes(tabId);
        if (isOrderedTab && !isSyncableUrl(tab.url)) {
          continue;
        }

        const desiredTab = buildDesiredTabEntryForTabId({
          yTabs,
          yGroupTabsMap,
          desiredGroupIds,
          tabId,
        });
        if (desiredTab) {
          desiredTabs.push(desiredTab);
        } else {
          tabIdsToDelete.push(tabId);
        }
      }

      if (desiredTabs.length > 0) {
        await db.tabEntries.bulkPut(desiredTabs);
        rowsWritten += desiredTabs.length;
        materializedTabCount += desiredTabs.length;
      }
      if (tabIdsToDelete.length > 0) {
        await db.tabEntries.bulkDelete(tabIdsToDelete);
        rowsDeleted += tabIdsToDelete.length;
      }
    }

    // Clean local mappings for groups that were removed.
    // (done outside this transaction, but still serialized by IndexedDB)
  });
  transactionMs = highResNowMs() - transactionStartedAt;

  const cleanupStartedAt = highResNowMs();
  await cleanupLocalStateForDeletedGroups(deletedGroupIds);
  cleanupMs = highResNowMs() - cleanupStartedAt;

  for (const groupId of deletedGroupIds) {
    groupWorkspaceCache.delete(groupId);
  }

  const affectedGroupIds = uniqueIds([
    ...targetTabGroupIds,
    ...deletedGroupIds,
    ...(invalidation.rematerializeGroups ? orderedGroups.map((group) => group.id) : []),
  ]);
  const affectedTabEntryIds = invalidation.rematerializeAllTabs ? [] : uniqueIds(invalidation.dirtyTabEntryIds);
  const materializationId = `workspace:${workspaceId}:${context.generation}:${context.pass}`;
  broadcastDbInvalidated({
    scope: "workspace",
    workspaceId,
    affectedGroupIds,
    affectedTabEntryIds,
    cause,
    materializationId,
  });
  notifyDbMaterialized("workspace", workspaceId, cause, materializationId);

  const fullPass = invalidation.rematerializeGroups && invalidation.rematerializeAllTabs;
  await recordExtensionDiagnostic({
    operation: "materialize.workspace",
    status: "success",
    durationMs: elapsedHighResMs(startedAt),
    cause: cause.reason ?? cause.source,
    ids: {
      workspaceId,
    },
    counts: {
      desiredGroups: desiredGroupCount,
      desiredTabs: desiredTabCount,
      desiredRowsScanned: desiredGroupCount + desiredTabCount,
      materializedGroups: materializedGroupCount,
      materializedTabGroups: materializedTabGroupCount,
      materializedTabs: materializedTabCount,
      rowsWritten,
      rowsDeleted,
      deletedGroups: deletedGroupIds.length,
      fullPass: fullPass ? 1 : 0,
      incrementalPass: fullPass ? 0 : 1,
      generation: context.generation,
      pass: context.pass,
      ...describeWorkspaceMaterializeInvalidation(invalidation),
    },
  });
  await recordExtensionDiagnostic({
    operation: "dexie.transaction",
    profileKey: "dexie.transaction.materialize-workspace",
    status: "success",
    cause: cause.reason ?? cause.source,
    ids: {
      workspaceId,
    },
    durationMs: transactionMs,
    counts: {
      desiredGroups: desiredGroupCount,
      desiredTabs: desiredTabCount,
      materializedGroups: materializedGroupCount,
      materializedTabGroups: materializedTabGroupCount,
      materializedTabs: materializedTabCount,
      existingGroups: existingGroupIdsCount,
      existingTabs: existingTabIdsCount,
      rowsWritten,
      rowsDeleted,
      generation: context.generation,
      pass: context.pass,
      ...describeWorkspaceMaterializeInvalidation(invalidation),
    },
  });
  if (invalidation.rematerializeGroups) {
    await recordExtensionDiagnostic({
      operation: "dexie.query",
      profileKey: "dexie.query.materialize-workspace.existing-group-ids",
      status: "success",
      cause: cause.reason ?? cause.source,
      ids: {
        workspaceId,
      },
      durationMs: existingGroupIdsQueryMs,
      counts: {
        rows: existingGroupIdsCount,
      },
    });
  }
  if (targetTabGroupIds.length > 0) {
    await recordExtensionDiagnostic({
      operation: "dexie.query",
      profileKey: "dexie.query.materialize-workspace.existing-tab-ids",
      status: "success",
      cause: cause.reason ?? cause.source,
      ids: {
        workspaceId,
      },
      durationMs: existingTabIdsQueryMs,
      counts: {
        rows: existingTabIdsCount,
        groups: targetTabGroupIds.length,
      },
    });
  }
  if (deletedGroupIds.length > 0) {
    await recordExtensionDiagnostic({
      operation: "dexie.transaction",
      profileKey: "dexie.transaction.materialize-workspace.cleanup-deleted-groups",
      status: "success",
      cause: cause.reason ?? cause.source,
      ids: {
        workspaceId,
      },
      durationMs: cleanupMs,
      counts: {
        deletedGroups: deletedGroupIds.length,
      },
    });
  }
}

async function runWorkspaceMaterializerLoop(
  workspaceId: string,
  state: WorkspaceMaterializerState = getWorkspaceMaterializerState(workspaceId)
): Promise<void> {
  if (state.running) {
    await new Promise<void>((resolve) => state.idleWaiters.push(resolve));
    return;
  }

  state.running = true;
  try {
    while (state.dirty) {
      const cause = state.queuedCause ?? DEFAULT_UPDATE_CAUSE;
      const invalidation =
        state.queuedInvalidation ??
        createWorkspaceMaterializeInvalidation({
          rematerializeGroups: true,
          rematerializeAllTabs: true,
        });
      const generation = state.generation;
      const pass = state.passCount + 1;
      state.queuedCause = null;
      state.queuedInvalidation = null;
      state.dirty = false;
      state.passCount = pass;
      await materializeWorkspaceRowsOnce(workspaceId, cause, invalidation, { generation, pass });
    }
  } finally {
    state.running = false;
    if (state.dirty) {
      armWorkspaceMaterializeTimer(workspaceId, state, 0);
    } else if (state.timer === undefined) {
      notifyIdleWaiters(state.idleWaiters);
    }
  }
}

async function materializeWorkspaceOnce(
  workspaceId: string,
  cause: TabberDocUpdateCause = DEFAULT_UPDATE_CAUSE,
  invalidation: WorkspaceMaterializeInvalidation = createWorkspaceMaterializeInvalidation({
    rematerializeGroups: true,
    rematerializeAllTabs: true,
  })
): Promise<void> {
  const state = getWorkspaceMaterializerState(workspaceId);
  state.queuedCause = mergeMaterializerCause(state.queuedCause, cause);
  state.queuedInvalidation = mergeWorkspaceMaterializeInvalidation(state.queuedInvalidation, invalidation);
  state.dirty = true;
  state.generation += 1;
  if (state.timer !== undefined) {
    clearTimeout(state.timer);
    state.timer = undefined;
  }
  await runWorkspaceMaterializerLoop(workspaceId, state);
}

function scheduleMaterializeRoot(cause: TabberDocUpdateCause = DEFAULT_UPDATE_CAUSE): void {
  rootMaterializerState.queuedCause = mergeMaterializerCause(rootMaterializerState.queuedCause, cause);
  rootMaterializerState.dirty = true;
  rootMaterializerState.generation += 1;
  const status =
    rootMaterializerState.timer !== undefined || rootMaterializerState.running ? "deferred" : "scheduled";
  void recordExtensionDiagnostic({
    operation: "materialize.root.schedule",
    status,
    cause: cause.reason ?? cause.source,
    counts: {
      applyToLinkedWindows: rootMaterializerState.queuedCause.applyToLinkedWindows ? 1 : 0,
      generation: rootMaterializerState.generation,
    },
  });
  armRootMaterializeTimer();
}

function scheduleMaterializeWorkspace(
  workspaceId: string,
  cause: TabberDocUpdateCause = DEFAULT_UPDATE_CAUSE,
  invalidation: WorkspaceMaterializeInvalidation = createWorkspaceMaterializeInvalidation({
    rematerializeGroups: true,
    rematerializeAllTabs: true,
  })
): void {
  const state = getWorkspaceMaterializerState(workspaceId);
  state.queuedCause = mergeMaterializerCause(state.queuedCause, cause);
  state.queuedInvalidation = mergeWorkspaceMaterializeInvalidation(state.queuedInvalidation, invalidation);
  state.dirty = true;
  state.generation += 1;
  const status = state.timer !== undefined || state.running ? "deferred" : "scheduled";
  void recordExtensionDiagnostic({
    operation: "materialize.workspace.schedule",
    status,
    cause: cause.reason ?? cause.source,
    ids: {
      workspaceId,
    },
    counts: {
      applyToLinkedWindows: state.queuedCause?.applyToLinkedWindows ? 1 : 0,
      generation: state.generation,
      ...describeWorkspaceMaterializeInvalidation(state.queuedInvalidation),
    },
  });
  armWorkspaceMaterializeTimer(workspaceId, state);
}

function collectTabInvalidationFromTabEvent(
  yTabs: Y.Map<YTabEntryRecord>,
  event: Y.YMapEvent<YTabEntryRecord>
): { dirtyTabGroupIds: string[]; dirtyTabEntryIds: string[] } {
  const dirtyGroupIds = new Set<string>();
  const dirtyTabEntryIds = new Set<string>();

  for (const [tabEntryId, change] of event.changes.keys.entries()) {
    dirtyTabEntryIds.add(tabEntryId);
    const nextValue = yTabs.get(tabEntryId);
    const nextGroupId = nextValue?.groupId;

    const oldValue = change.oldValue;
    let oldGroupId: string | undefined;
    if (
      oldValue &&
      typeof oldValue === "object" &&
      "groupId" in oldValue &&
      typeof oldValue.groupId === "string" &&
      oldValue.groupId
    ) {
      oldGroupId = oldValue.groupId;
    }

    if (change.action === "delete") {
      if (oldGroupId) dirtyGroupIds.add(oldGroupId);
      continue;
    }

    if (oldGroupId && nextGroupId !== oldGroupId) {
      dirtyGroupIds.add(oldGroupId);
      if (nextGroupId) dirtyGroupIds.add(nextGroupId);
    }
  }

  return {
    dirtyTabGroupIds: Array.from(dirtyGroupIds),
    dirtyTabEntryIds: Array.from(dirtyTabEntryIds),
  };
}

function createWorkspaceListenerState(workspaceId: string, wsDoc: Y.Doc): WorkspaceListenerState {
  const yGroups = getWorkspaceGroupsMap(wsDoc);
  const yTabs = getWorkspaceTabsMap(wsDoc);
  const yGroupTabsMap = getWorkspaceGroupTabsMap(wsDoc);
  const groupOrderArrayCleanup = new Map<string, { array: Y.Array<string>; cleanup: () => void }>();

  const syncGroupOrderArrayObservers = (): void => {
    const nextGroupIds = new Set(Array.from(yGroupTabsMap.keys()));

    for (const [groupId, entry] of groupOrderArrayCleanup.entries()) {
      const nextArray = yGroupTabsMap.get(groupId);
      if (nextArray === entry.array) continue;
      entry.cleanup();
      groupOrderArrayCleanup.delete(groupId);
    }

    for (const groupId of nextGroupIds) {
      const nextArray = yGroupTabsMap.get(groupId);
      if (!nextArray || groupOrderArrayCleanup.get(groupId)?.array === nextArray) continue;

      const onOrderUpdate = (_event: Y.YArrayEvent<string>, transaction: Y.Transaction) => {
        scheduleMaterializeWorkspace(
          workspaceId,
          classifyTabberDocUpdateOrigin(transaction.origin),
          createWorkspaceMaterializeInvalidation({
            dirtyTabGroupIds: [groupId],
          })
        );
      };

      nextArray.observe(onOrderUpdate);
      groupOrderArrayCleanup.set(groupId, {
        array: nextArray,
        cleanup: () => nextArray.unobserve(onOrderUpdate),
      });
    }
  };

  const onGroupsUpdate = (event: Y.YMapEvent<YTabGroupRecord>, transaction: Y.Transaction) => {
    scheduleMaterializeWorkspace(
      workspaceId,
      classifyTabberDocUpdateOrigin(transaction.origin),
      createWorkspaceMaterializeInvalidation({
        rematerializeGroups: true,
        dirtyTabGroupIds: event.keysChanged,
      })
    );
  };

  const onTabsUpdate = (event: Y.YMapEvent<YTabEntryRecord>, transaction: Y.Transaction) => {
    const tabInvalidation = collectTabInvalidationFromTabEvent(yTabs, event);
    scheduleMaterializeWorkspace(
      workspaceId,
      classifyTabberDocUpdateOrigin(transaction.origin),
      tabInvalidation.dirtyTabGroupIds.length > 0 || tabInvalidation.dirtyTabEntryIds.length > 0
        ? createWorkspaceMaterializeInvalidation({
            dirtyTabGroupIds: tabInvalidation.dirtyTabGroupIds,
            dirtyTabEntryIds: tabInvalidation.dirtyTabEntryIds,
          })
        : createWorkspaceMaterializeInvalidation({
            rematerializeAllTabs: true,
          })
    );
  };

  const onGroupTabsMapUpdate = (event: Y.YMapEvent<Y.Array<string>>, transaction: Y.Transaction) => {
    syncGroupOrderArrayObservers();
    scheduleMaterializeWorkspace(
      workspaceId,
      classifyTabberDocUpdateOrigin(transaction.origin),
      createWorkspaceMaterializeInvalidation({
        dirtyTabGroupIds: Array.from(event.keysChanged),
      })
    );
  };

  yGroups.observe(onGroupsUpdate);
  yTabs.observe(onTabsUpdate);
  yGroupTabsMap.observe(onGroupTabsMapUpdate);
  syncGroupOrderArrayObservers();

  return {
    cleanup: () => {
      yGroups.unobserve(onGroupsUpdate);
      yTabs.unobserve(onTabsUpdate);
      yGroupTabsMap.unobserve(onGroupTabsMapUpdate);
      for (const entry of groupOrderArrayCleanup.values()) entry.cleanup();
      groupOrderArrayCleanup.clear();
    },
  };
}

async function ensureWorkspaceListenersMatchRoot(
  expectedActivationId: number = materializerActivationId,
  addedWorkspaceCause: TabberDocUpdateCause = {
    source: "remote",
    applyToLinkedWindows: true,
    reason: "owner-activation",
  }
): Promise<void> {
  if (!isMaterializerActivationCurrent(expectedActivationId)) return;
  const root = await getRootDocHandle();
  if (!isMaterializerActivationCurrent(expectedActivationId)) return;
  const workspaceIds = new Set(Array.from(getRootWorkspaceMap(root.doc).keys()));
  const diff = diffWorkspaceListenerIds(workspaceListenerCleanup.keys(), workspaceIds);

  if (diff.added.length > 0 || diff.removed.length > 0) {
    await recordExtensionDiagnostic({
      operation: "materialize.listeners",
      status: "info",
      counts: {
        added: diff.added.length,
        removed: diff.removed.length,
        total: workspaceIds.size,
      },
    });
  }

  // Add listeners for new workspaces.
  for (const workspaceId of workspaceIds) {
    if (!isMaterializerActivationCurrent(expectedActivationId)) return;
    if (workspaceListenerCleanup.has(workspaceId)) continue;
    const ws = await getWorkspaceDocHandle(workspaceId);
    if (!isMaterializerActivationCurrent(expectedActivationId)) return;
    workspaceListenerCleanup.set(workspaceId, createWorkspaceListenerState(workspaceId, ws.doc));
    scheduleMaterializeWorkspace(
      workspaceId,
      addedWorkspaceCause,
      createWorkspaceMaterializeInvalidation({
        rematerializeGroups: true,
        rematerializeAllTabs: true,
      })
    );
  }

  // Remove listeners for deleted workspaces and clear their materialized tables.
  for (const [workspaceId, cleanup] of workspaceListenerCleanup.entries()) {
    if (!isMaterializerActivationCurrent(expectedActivationId)) return;
    if (workspaceIds.has(workspaceId)) continue;
    cleanup.cleanup();
    workspaceListenerCleanup.delete(workspaceId);
    const materializerState = workspaceMaterializerStates.get(workspaceId);
    if (materializerState?.timer !== undefined) {
      clearTimeout(materializerState.timer);
      materializerState.timer = undefined;
    }
    if (materializerState) {
      materializerState.dirty = false;
      materializerState.queuedCause = null;
      materializerState.queuedInvalidation = null;
    }
    const groupIds = (await db.tabGroups.where("workspaceId").equals(workspaceId).primaryKeys()) as string[];
    await db.transaction("rw", db.tabGroups, db.tabEntries, async () => {
      await db.tabEntries.where("groupId").anyOf(groupIds).delete();
      await db.tabGroups.where("workspaceId").equals(workspaceId).delete();
    });
    await cleanupLocalStateForDeletedGroups(groupIds);
    for (const groupId of groupIds) groupWorkspaceCache.delete(groupId);
  }
}

async function runWorkspaceListenerSync(
  expectedActivationId: number = materializerActivationId,
  addedWorkspaceCause?: TabberDocUpdateCause
): Promise<void> {
  workspaceListenerSyncRunningCount += 1;
  try {
    await ensureWorkspaceListenersMatchRoot(expectedActivationId, addedWorkspaceCause);
  } finally {
    workspaceListenerSyncRunningCount = Math.max(0, workspaceListenerSyncRunningCount - 1);
  }
}

async function startYjsMaterializer(): Promise<void> {
  if (materializerActive) return;
  materializerActive = true;
  const activationId = ++materializerActivationId;
  const startedAt = highResNowMs();

  await ensureYjsStorageReady();
  if (!materializerActive || activationId !== materializerActivationId) return;

  const root = await getRootDocHandle();
  if (!materializerActive || activationId !== materializerActivationId) return;
  const yWorkspaces = getRootWorkspaceMap(root.doc);
  const onRootWorkspacesUpdate = (event: Y.YMapEvent<YWorkspaceRecord>, transaction: Y.Transaction) => {
    const cause = classifyTabberDocUpdateOrigin(transaction.origin);
    scheduleMaterializeRoot(cause);
    const hasMembershipChange = Array.from(event.changes.keys.values()).some(
      (change) => change.action === "add" || change.action === "delete"
    );
    if (!hasMembershipChange) return;
    void runWorkspaceListenerSync(activationId, cause).catch((err) =>
      console.warn("[Tabber] Failed to sync workspace listeners:", err)
    );
  };
  yWorkspaces.observe(onRootWorkspacesUpdate);
  rootListenerCleanup = () => yWorkspaces.unobserve(onRootWorkspacesUpdate);

  await runWorkspaceListenerSync(activationId);
  if (!materializerActive || activationId !== materializerActivationId) {
    rootListenerCleanup?.();
    rootListenerCleanup = null;
    return;
  }
  scheduleMaterializeRoot({
    source: "remote",
    applyToLinkedWindows: true,
    reason: "owner-activation",
  });

  await recordExtensionDiagnostic({
    operation: "materializer.start",
    status: "success",
    durationMs: elapsedHighResMs(startedAt),
    counts: {
      activationId,
    },
  });

  if (materializerSettleTimer !== undefined) clearTimeout(materializerSettleTimer);
  materializerSettleTimer = setTimeout(() => {
    materializerSettleTimer = undefined;
    if (!materializerActive) return;
    void runWorkspaceListenerSync(activationId).catch((err) =>
      console.warn("[Tabber] Failed to re-sync workspace listeners after activation:", err)
    );
    scheduleMaterializeRoot({
      source: "remote",
      applyToLinkedWindows: true,
      reason: "owner-activation-settle",
    });
  }, 1_000) as unknown as number;
}

function stopYjsMaterializer(): void {
  materializerActive = false;
  materializerActivationId += 1;
  if (rootListenerCleanup) {
    rootListenerCleanup();
    rootListenerCleanup = null;
  }
  if (rootMaterializerState.timer !== undefined) {
    clearTimeout(rootMaterializerState.timer);
    rootMaterializerState.timer = undefined;
  }
  if (materializerSettleTimer !== undefined) {
    clearTimeout(materializerSettleTimer);
    materializerSettleTimer = undefined;
  }
  rootMaterializerState.dirty = false;
  rootMaterializerState.queuedCause = null;

  for (const [workspaceId, state] of workspaceMaterializerStates.entries()) {
    if (state.timer !== undefined) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    state.dirty = false;
    state.queuedCause = null;
    state.queuedInvalidation = null;
    if (!state.running) workspaceMaterializerStates.delete(workspaceId);
  }

  for (const cleanup of workspaceListenerCleanup.values()) cleanup.cleanup();
  workspaceListenerCleanup.clear();
}

export async function setYjsMaterializerActive(active: boolean): Promise<void> {
  if (active) {
    await startYjsMaterializer();
    return;
  }
  stopYjsMaterializer();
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

  const workspace: WorkspaceRecord = {
    id: generateId(),
    name,
    sortOrder: options.sortOrder ?? 0,
    archived: options.archived ?? false,
    archivedSortKey: workspaceArchivedSortKey(options.archived ?? false),
    icon: options.icon,
    color: options.color,
    createdAt: timestamp,
    updatedAt: timestamp,
  };

  await ensureYjsStorageReady();
  const root = await getRootDocHandle();
  const yWorkspaces = getRootWorkspaceMap(root.doc);

  // Assign sortOrder based on current Yjs state.
  let maxSortOrder = -1;
  for (const w of yWorkspaces.values()) {
    maxSortOrder = Math.max(maxSortOrder, w.sortOrder ?? -1);
  }
  workspace.sortOrder = options.sortOrder ?? maxSortOrder + 1;

  root.doc.transact(() => {
    yWorkspaces.set(workspace.id, workspace);
  });

  await materializeRootOnce(createLocalRootMutationCause("workspace-create"));
  return workspace;
}

export async function getWorkspace(id: string): Promise<WorkspaceRecord | undefined> {
  return db.workspaces.get(id);
}

export async function getAllWorkspaces(): Promise<WorkspaceRecord[]> {
  return db.workspaces
    .where("[archivedSortKey+sortOrder]")
    .between([0, Dexie.minKey], [0, Dexie.maxKey])
    .toArray();
}

export async function updateWorkspace(
  id: string,
  updates: Partial<Omit<WorkspaceRecord, "id" | "createdAt">>
): Promise<void> {
  const { now } = await import("@tabber/shared");
  await ensureYjsStorageReady();
  const root = await getRootDocHandle();
  const yWorkspaces = getRootWorkspaceMap(root.doc);
  const existing = yWorkspaces.get(id);
  if (!existing) throw new Error(`Workspace not found: ${id}`);

  root.doc.transact(() => {
    const archived = updates.archived ?? existing.archived ?? false;
    yWorkspaces.set(id, {
      ...existing,
      ...updates,
      archived,
      archivedSortKey: workspaceArchivedSortKey(archived),
      id,
      createdAt: existing.createdAt,
      updatedAt: now(),
    });
  });

  await materializeRootOnce(createLocalRootMutationCause("workspace-update"));
}

export async function deleteWorkspace(id: string): Promise<void> {
  await ensureYjsStorageReady();

  const root = await getRootDocHandle();
  const yWorkspaces = getRootWorkspaceMap(root.doc);

  // Best-effort: clear the workspace doc contents so the server can GC snapshots later.
  try {
    const ws = await getWorkspaceDocHandle(id);
    ws.doc.transact(() => {
      getWorkspaceGroupsMap(ws.doc).clear();
      getWorkspaceTabsMap(ws.doc).clear();
      getWorkspaceGroupTabsMap(ws.doc).clear();
    });
  } catch {
    // ignore
  }

  root.doc.transact(() => {
    yWorkspaces.delete(id);
  });

  await materializeRootOnce(createLocalRootMutationCause("workspace-delete"));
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

  await ensureYjsStorageReady();
  const root = await getRootDocHandle();
  const yWorkspaces = getRootWorkspaceMap(root.doc);
  if (!yWorkspaces.has(workspaceId)) throw new Error(`Workspace not found: ${workspaceId}`);

  const ws = await getWorkspaceDocHandle(workspaceId);
  const yGroups = getWorkspaceGroupsMap(ws.doc);
  const yGroupTabsMap = getWorkspaceGroupTabsMap(ws.doc);

  const position = yGroups.size;
  const tabGroup: TabGroupRecord = {
    id: generateId(),
    workspaceId,
    name,
    position,
    collapsed: options.collapsed ?? false,
    color: options.color,
    autoUpdate: options.autoUpdate ?? true,
    createdAt: timestamp,
    updatedAt: timestamp,
  };

  ws.doc.transact(() => {
    const yGroup: YTabGroupRecord = {
      id: tabGroup.id,
      workspaceId: tabGroup.workspaceId,
      name: tabGroup.name,
      color: tabGroup.color,
      collapsed: tabGroup.collapsed,
      autoUpdate: tabGroup.autoUpdate,
      createdAt: tabGroup.createdAt,
      updatedAt: tabGroup.updatedAt,
    };
    yGroups.set(tabGroup.id, yGroup);
    ensureGroupTabsArray(yGroupTabsMap, tabGroup.id);
  });
  groupWorkspaceCache.set(tabGroup.id, workspaceId);
  return tabGroup;
}

export async function getTabGroup(id: string): Promise<TabGroupRecord | undefined> {
  return db.tabGroups.get(id);
}

export async function getTabGroupsForWorkspace(workspaceId: string): Promise<TabGroupRecord[]> {
  return db.tabGroups
    .where("[workspaceId+position]")
    .between([workspaceId, Dexie.minKey], [workspaceId, Dexie.maxKey])
    .toArray();
}

export async function updateTabGroup(
  id: string,
  updates: Partial<Omit<TabGroupRecord, "id" | "createdAt">>
): Promise<void> {
  const { now } = await import("@tabber/shared");
  await ensureYjsStorageReady();
  const resolved = await findWorkspaceForGroupId(id);
  const yGroups = getWorkspaceGroupsMap(resolved.wsDoc);
  const existing = yGroups.get(id);
  if (!existing) throw new Error(`Tab group not found: ${id}`);

  resolved.wsDoc.transact(() => {
    const { position: _position, ...rest } = updates as Partial<TabGroupRecord>;
    yGroups.set(id, { ...existing, ...rest, id, createdAt: existing.createdAt, updatedAt: now() });
  });
}

export async function deleteTabGroup(id: string): Promise<void> {
  await ensureYjsStorageReady();
  const resolved = await findWorkspaceForGroupId(id);
  const yGroups = getWorkspaceGroupsMap(resolved.wsDoc);
  const yTabs = getWorkspaceTabsMap(resolved.wsDoc);
  const yGroupTabsMap = getWorkspaceGroupTabsMap(resolved.wsDoc);
  const order = yGroupTabsMap.get(id);
  const tabIds = order ? order.toArray() : [];

  resolved.wsDoc.transact(() => {
    yGroups.delete(id);
    yGroupTabsMap.delete(id);
    for (const tabId of tabIds) {
      yTabs.delete(tabId);
    }
  });

  // Local-only cleanup.
  await cleanupLocalStateForDeletedGroups([id]);
  await db.tabGroupSnapshots.where("groupId").equals(id).delete();
  groupWorkspaceCache.delete(id);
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
  if (!isSyncableUrl(url)) {
    throw new Error("Refusing to store a tab entry with a non-HTTP(S) URL");
  }

  const { generateId, now } = await import("@tabber/shared");
  const timestamp = now();

  await ensureYjsStorageReady();
  const resolved = await findWorkspaceForGroupId(groupId);
  const yTabs = getWorkspaceTabsMap(resolved.wsDoc);
  const yGroupTabsMap = getWorkspaceGroupTabsMap(resolved.wsDoc);
  const order = ensureGroupTabsArray(yGroupTabsMap, groupId);

  const insertAtRaw = options.position ?? order.length;
  const insertAt = Math.max(0, Math.min(insertAtRaw, order.length));

  const tabEntry: TabEntry = {
    id: generateId(),
    groupId,
    url,
    title,
    position: insertAt,
    pinned: options.pinned ?? false,
    favicon: options.favicon,
    createdAt: timestamp,
    updatedAt: timestamp,
  };

  resolved.wsDoc.transact(() => {
    const yTab: YTabEntryRecord = {
      id: tabEntry.id,
      groupId: tabEntry.groupId,
      url: tabEntry.url,
      title: tabEntry.title,
      favicon: tabEntry.favicon,
      pinned: tabEntry.pinned,
      createdAt: tabEntry.createdAt,
      updatedAt: tabEntry.updatedAt,
    };
    yTabs.set(tabEntry.id, yTab);
    order.insert(insertAt, [tabEntry.id]);
  });
  return tabEntry;
}

export async function getTabEntry(id: string): Promise<TabEntry | undefined> {
  return db.tabEntries.get(id);
}

export async function getTabEntriesForGroup(groupId: string): Promise<TabEntry[]> {
  return db.tabEntries
    .where("[groupId+position]")
    .between([groupId, Dexie.minKey], [groupId, Dexie.maxKey])
    .toArray();
}

export async function getTabEntriesForGroups(groupIds: string[]): Promise<Record<string, TabEntry[]>> {
  const uniqueGroupIds = uniqueIds(groupIds);
  if (uniqueGroupIds.length === 0) return {};

  const entriesByGroup = await Promise.all(
    uniqueGroupIds.map(async (groupId) => {
      const entries = await db.tabEntries
        .where("[groupId+position]")
        .between([groupId, Dexie.minKey], [groupId, Dexie.maxKey])
        .toArray();
      return [groupId, entries] as const;
    })
  );
  return Object.fromEntries(entriesByGroup);
}

export async function updateTabEntry(
  id: string,
  updates: Partial<Omit<TabEntry, "id" | "createdAt">>
): Promise<void> {
  if (updates.url !== undefined && !isSyncableUrl(updates.url)) {
    throw new Error("Refusing to store a tab entry with a non-HTTP(S) URL");
  }

  const { now } = await import("@tabber/shared");
  await ensureYjsStorageReady();
  const resolved = await findWorkspaceForTabEntryId(id);
  const yTabs = getWorkspaceTabsMap(resolved.wsDoc);
  const existing = yTabs.get(id);
  if (!existing) throw new Error(`Tab entry not found: ${id}`);

  resolved.wsDoc.transact(() => {
    const { position: _position, ...rest } = updates as Partial<TabEntry>;
    yTabs.set(id, { ...existing, ...rest, id, createdAt: existing.createdAt, updatedAt: now() });
  }, createLocalExplicitOrigin({ groupId: existing.groupId, reason: "update-tab-entry" }));
}

export async function deleteTabEntry(id: string): Promise<void> {
  await ensureYjsStorageReady();
  const resolved = await findWorkspaceForTabEntryId(id);
  const yTabs = getWorkspaceTabsMap(resolved.wsDoc);
  const yGroupTabsMap = getWorkspaceGroupTabsMap(resolved.wsDoc);
  const tab = yTabs.get(id);
  if (!tab) return;

  const order = yGroupTabsMap.get(tab.groupId);
  const idx = order ? order.toArray().indexOf(id) : -1;

  resolved.wsDoc.transact(() => {
    if (order && idx >= 0) order.delete(idx, 1);
    yTabs.delete(id);
  });

  await db.tabMappings.delete(id);
}

// ============================================
// Window / Tab Mapping Operations
// ============================================

export async function setWindowMapping(
  groupId: string,
  browserWindowId: number,
  isLinked: boolean
): Promise<void> {
  await db.transaction("rw", db.windowMappings, db.tabMappings, async () => {
    // Enforce: one mapping per browser window (historical bugs could leave duplicates).
    const existing = await db.windowMappings.where("browserWindowId").equals(browserWindowId).toArray();
    const toDelete = existing.filter((m) => m.groupId !== groupId).map((m) => m.groupId);
    if (toDelete.length > 0) {
      await db.windowMappings.where("groupId").anyOf(toDelete).delete();
      await db.tabMappings.where("groupId").anyOf(toDelete).delete();
    }

    await db.windowMappings.put({ groupId, browserWindowId, isLinked });
  });
  broadcastDbInvalidated({
    scope: "group",
    groupId,
  });
}

export async function getWindowMapping(groupId: string): Promise<WindowMapping | undefined> {
  return db.windowMappings.get(groupId);
}

export async function getWindowMappingsForGroups(groupIds: string[]): Promise<Record<string, WindowMapping>> {
  const uniqueGroupIds = uniqueIds(groupIds);
  if (uniqueGroupIds.length === 0) return {};
  const mappings = await db.windowMappings.where("groupId").anyOf(uniqueGroupIds).toArray();
  return Object.fromEntries(mappings.map((mapping) => [mapping.groupId, mapping]));
}

export async function getWindowMappingByBrowserId(
  browserWindowId: number
): Promise<WindowMapping | undefined> {
  const mappings = await db.windowMappings.where("browserWindowId").equals(browserWindowId).toArray();
  if (mappings.length === 0) return undefined;
  if (mappings.length === 1) return mappings[0];

  // Prefer the session's linked group id (it is unique per browser window).
  const session = await db.sessions.where("browserWindowId").equals(browserWindowId).first();
  const preferredGroupId = session?.linkedGroupId;
  let keep =
    preferredGroupId !== undefined ? mappings.find((m) => m.groupId === preferredGroupId) : undefined;

  // Next: prefer mappings whose group exists in the materialized domain table.
  if (!keep) {
    const groupIds = mappings.map((m) => m.groupId);
    const groups = await db.tabGroups.where("id").anyOf(groupIds).toArray();
    const updatedAtById = new Map<string, number>(groups.map((g) => [g.id, g.updatedAt]));
    const existingIds = new Set(groups.map((g) => g.id));
    const existingMappings = mappings.filter((m) => existingIds.has(m.groupId));

    if (existingMappings.length === 1) {
      keep = existingMappings[0];
    } else if (existingMappings.length > 1) {
      keep = existingMappings
        .slice()
        .sort(
          (a, b) =>
            (updatedAtById.get(b.groupId) ?? 0) - (updatedAtById.get(a.groupId) ?? 0) ||
            a.groupId.localeCompare(b.groupId)
        )[0];
    }
  }

  // Fallback: keep a deterministic entry to avoid flapping.
  if (!keep) {
    keep = mappings.slice().sort((a, b) => a.groupId.localeCompare(b.groupId))[0];
  }

  // Repair: delete the extra rows so future reads are stable.
  const toDelete = mappings.filter((m) => m.groupId !== keep.groupId).map((m) => m.groupId);
  if (toDelete.length > 0) {
    await db.transaction("rw", db.windowMappings, db.tabMappings, db.sessions, async () => {
      await db.windowMappings.where("groupId").anyOf(toDelete).delete();
      await db.tabMappings.where("groupId").anyOf(toDelete).delete();

      const refreshed = await db.sessions.where("browserWindowId").equals(browserWindowId).first();
      if (refreshed?.linkedGroupId && toDelete.includes(refreshed.linkedGroupId)) {
        await db.sessions.update(refreshed.id, { linkedGroupId: keep.groupId });
      }
    });
  }

  return keep;
}

export async function removeWindowMapping(groupId: string): Promise<void> {
  await db.windowMappings.delete(groupId);
  broadcastDbInvalidated({
    scope: "group",
    groupId,
  });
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

    const url = browserTab.url;
    if (!isSyncableUrl(url)) continue;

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
  const syncableTabs = tabs.filter((t) => {
    const url = getTabNavigationUrl(t);
    return isSyncableUrl(url);
  });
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
  if (tabEntries.some((entry) => !isSyncableUrl(entry.url))) {
    throw new Error("Refusing to open a tab group containing a non-HTTP(S) URL");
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
    .filter((t: Browser.tabs.Tab) => {
      const url = getTabNavigationUrl(t);
      return isSyncableUrl(url);
    })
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

export async function applyTabGroupToWindow(
  browserWindowId: number,
  groupId: string,
  options: { link?: boolean; reconcileSuppression?: ReconcileSuppressionControl } = {}
): Promise<void> {
  const group = await getTabGroup(groupId);
  if (!group) throw new Error(`Tab group not found: ${groupId}`);

  let relinkWindow = false;
  if (options.link) {
    const existingForGroup = await getWindowMapping(groupId);
    if (existingForGroup && existingForGroup.browserWindowId !== browserWindowId) {
      throw new Error("Tab group is already linked to another window");
    }

    const existingForWindow = await db.windowMappings.where("browserWindowId").equals(browserWindowId).toArray();
    relinkWindow = existingForWindow.some((mapping) => mapping.groupId !== groupId);
  }

  const needsReconcileSuppression = options.link && relinkWindow;
  if (needsReconcileSuppression) {
    await notifyReconcileSuppression(browserWindowId, undefined, options.reconcileSuppression);
  }

  try {
    await syncWindowFromTabGroup(browserWindowId, groupId);

    if (options.link) {
      await setWindowMapping(groupId, browserWindowId, true);
      await setSessionLinkedGroup(browserWindowId, groupId);
    }
  } finally {
    if (needsReconcileSuppression) {
      await notifyReconcileSuppression(
        browserWindowId,
        RELINK_RECONCILE_SUPPRESSION_TAIL_MS,
        options.reconcileSuppression
      );
    }
  }
}

// ============================================
// Linking + Auto-update (window <-> group)
// ============================================

export async function unlinkWindowByBrowserId(browserWindowId: number): Promise<void> {
  const mappings = await db.windowMappings.where("browserWindowId").equals(browserWindowId).toArray();
  if (mappings.length === 0) {
    await setSessionLinkedGroup(browserWindowId, undefined);
    return;
  }

  const groupIds = mappings.map((m) => m.groupId);
  await db.transaction("rw", db.windowMappings, db.tabMappings, db.sessions, async () => {
    await db.windowMappings.where("groupId").anyOf(groupIds).delete();
    await db.tabMappings.where("groupId").anyOf(groupIds).delete();

    const session = await db.sessions.where("browserWindowId").equals(browserWindowId).first();
    if (session) {
      await db.sessions.update(session.id, { linkedGroupId: undefined });
    }
  });
  broadcastDbInvalidated({
    scope: "workspace",
    affectedGroupIds: groupIds,
  });
}

export async function linkWindowToTabGroup(browserWindowId: number, groupId: string): Promise<void> {
  const existingForWindow = await db.windowMappings.where("browserWindowId").equals(browserWindowId).toArray();
  if (existingForWindow.some((m) => m.groupId === groupId)) {
    // Repair duplicates and ensure the mapping is marked linked.
    await setWindowMapping(groupId, browserWindowId, true);
    await setSessionLinkedGroup(browserWindowId, groupId);
    return;
  }

  // Enforce: one tab group per window
  if (existingForWindow.length > 0) {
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
  reconcileSuppression?: ReconcileSuppressionControl;
}): Promise<{ group: TabGroupRecord; windowId: number }> {
  const groupName = params.groupName ?? (await getNextTabGroupName());
  const group = await createTabGroup(params.workspaceId, groupName);

  // A browser window can't be truly empty. Start with about:blank; it will be ignored by sync.
  const win = await browser.windows.create({ url: "about:blank", focused: true });
  if (!win?.id) throw new Error("Failed to create window");

  await applyTabGroupToWindow(win.id, group.id, {
    link: true,
    reconcileSuppression: params.reconcileSuppression,
  });

  return { group, windowId: win.id };
}

export async function syncTabGroupFromWindow(browserWindowId: number, groupId: string): Promise<void> {
  const startedAt = highResNowMs();
  await ensureYjsStorageReady();
  const resolved = await findWorkspaceForGroupId(groupId);
  const group = resolved.group;

  const browserTabs = await browser.tabs.query({ windowId: browserWindowId });
  const syncedTabs = browserTabs
    .filter((t) => {
      const url = getTabNavigationUrl(t);
      return t.id !== undefined && isSyncableUrl(url);
    })
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0));

  const { generateId, now } = await import("@tabber/shared");
  const timestamp = now();

  const wsDoc = resolved.wsDoc;
  const yGroups = getWorkspaceGroupsMap(wsDoc);
  const yTabs = getWorkspaceTabsMap(wsDoc);
  const yGroupTabsMap = getWorkspaceGroupTabsMap(wsDoc);
  const order = ensureGroupTabsArray(yGroupTabsMap, groupId);

  const previousOrder = order.toArray();

  const existingMappings = await profileExtensionDiagnosticStep(
    {
      operation: "dexie.query",
      profileKey: "dexie.query.reconcile.tab-mappings-by-group",
      cause: "sync-window",
      ids: {
        windowId: browserWindowId,
        groupId,
      },
      onSuccess: (rows) => ({
        counts: {
          rows: rows.length,
        },
      }),
    },
    () => db.tabMappings.where("groupId").equals(groupId).toArray()
  );
  const previousEntriesById = new Map<string, YTabEntryRecord>();
  for (const entryId of previousOrder) {
    const entry = yTabs.get(entryId);
    if (entry) previousEntriesById.set(entryId, entry);
  }

  const initialPlan = planTabGroupReconcile({
    browserTabs: syncedTabs
      .map((tab) => {
        const url = getTabNavigationUrl(tab);
        return tab.id && url
          ? {
              browserTabId: tab.id,
              url,
              title: tab.title || "Untitled",
              favicon: tab.favIconUrl,
              pinned: tab.pinned || false,
            }
          : null;
      })
      .filter((tab): tab is NonNullable<typeof tab> => tab !== null),
    previousOrder,
    previousEntriesById,
    existingMappings,
    groupId,
    timestamp,
    generateId,
  });

  const liveBrowserTabsById = await getLiveReconcileBrowserTabsById(
    browserWindowId
  );
  const replacementBrowserTabIdsByOriginalId = await getReplacementBrowserTabIdsByOriginalIdBestEffort(
    existingMappings
      .map((mapping) => mapping.browserTabId)
      .filter((browserTabId) => !liveBrowserTabsById.has(browserTabId))
  );
  const replacementBrowserTabIds = new Set(replacementBrowserTabIdsByOriginalId.values());
  const browserTabPresenceById = await getBrowserTabPresenceById(
    Array.from(replacementBrowserTabIds)
  );
  const replacementBrowserTabsById = new Map(
    Array.from(browserTabPresenceById.entries()).filter(([browserTabId]) => replacementBrowserTabIds.has(browserTabId))
  );
  const plannedTabUpserts = revalidatePlannedTabUpserts({
    plannedTabUpserts: initialPlan.plannedTabUpserts,
    previousOrder,
    previousEntriesById,
    existingMappings,
    groupId,
    expectedWindowId: browserWindowId,
    liveBrowserTabsById,
    replacementBrowserTabIdsByOriginalId,
    replacementBrowserTabsById,
    timestamp,
    generateId,
  });
  const plan = finalizeRevalidatedReconcilePlan({
    initialTabsScanned: initialPlan.counts.tabsScanned,
    groupId,
    previousOrder,
    previousEntriesById,
    existingMappings,
    plannedTabUpserts,
  });
  const upserts = plannedTabUpserts.filter((t) => t.needsUpsert);
  // Snapshot gating should track truly live syncable browser tabs, not retained
  // replacement placeholders that still lack a syncable URL.
  const liveSyncedTabCount = liveBrowserTabsById.size;
  const plannedAnchorOrder = plannedTabUpserts.map((entry) => entry.entryId);
  const upsertEntryIds = new Set<string>(upserts.map((entry) => entry.entryId));
  let rebasedOrderState: ReturnType<typeof rebaseReconcileOrderStateForTarget>;
  let liveMappingPlan: Pick<typeof plan, "mappingPuts" | "removedEntryIds"> = {
    mappingPuts: plan.mappingPuts,
    removedEntryIds: plan.removedEntryIds,
  };
  let hasMappingChanges = false;

  let snapshotDue = false;
  let shouldSnapshot = false;
  let snapshotCreated = false;
  let snapshotTabCount = 0;

  rebasedOrderState = rebaseReconcileOrderStateForTarget({
    target: order,
    plannedNextOrder: plan.nextOrder,
    plannedAnchorOrder,
    plannedClosedEntryIds: plan.closedEntryIds,
    upsertEntryIds,
    hasEntry: (entryId) => yTabs.has(entryId),
  });
  const refreshLiveMappingPlan = (): void => {
    const retainedEntryIds = new Set(rebasedOrderState.nextOrder);
    liveMappingPlan = planRevalidatedMappingMutations({
      groupId,
      existingMappings,
      plannedTabUpserts: plannedTabUpserts.filter((entry) => retainedEntryIds.has(entry.entryId)),
    });
    hasMappingChanges = liveMappingPlan.mappingPuts.length > 0 || liveMappingPlan.removedEntryIds.length > 0;
  };
  refreshLiveMappingPlan();
  let orderPlan = planReconcileOrderMutationsForTarget(order, rebasedOrderState.nextOrder);
  let orderChanged = orderPlan.operations.length > 0;
  let hasDocChanges = orderChanged || upserts.length > 0 || rebasedOrderState.closedEntryIds.length > 0;

  const settings = await getAppSettings();
  if (settings.snapshotsEnabled && liveSyncedTabCount > 0) {
    const latestSnapshot = await profileExtensionDiagnosticStep(
      {
        operation: "dexie.query",
        profileKey: "dexie.query.reconcile.latest-snapshot",
        cause: "sync-window",
        ids: {
          windowId: browserWindowId,
          groupId,
        },
        onSuccess: (snapshot) => ({
          counts: {
            rows: snapshot ? 1 : 0,
          },
        }),
      },
      () =>
        db.tabGroupSnapshots
          .where("[groupId+createdAt]")
          .between([groupId, 0], [groupId, Number.MAX_SAFE_INTEGER])
          .last()
    );

    const snapshotCandidateOrder = resolveSnapshotOrderForReconcile({
      hasDocChanges,
      liveOrder: order.toArray(),
      rebasedOrder: rebasedOrderState.nextOrder,
    });
    snapshotDue = shouldCreatePeriodicSnapshot({
      snapshotsEnabled: settings.snapshotsEnabled,
      syncedTabCount: liveSyncedTabCount,
      timestamp,
      latestSnapshotCreatedAt: latestSnapshot?.createdAt,
      snapshotIntervalMs: settings.snapshotIntervalMs,
    });
  }

  shouldSnapshot = shouldPersistPeriodicSnapshotForSyncWindow({
    snapshotDue,
    hasDocChanges,
    hasMappingChanges,
    liveSyncedTabCount,
  });

  const buildReconcileCounts = () => ({
    ...plan.counts,
    tabsChanged: upserts.length + (orderChanged ? 1 : 0),
    mappingUpdates: liveMappingPlan.mappingPuts.length,
    deletions: rebasedOrderState.closedEntryIds.length,
  });

  if (
    isSyncWindowNoOp({
      hasDocChanges,
      hasMappingChanges,
      shouldSnapshot,
    })
  ) {
    await recordExtensionDiagnostic({
      operation: "reconcile.sync-window",
      status: "success",
      durationMs: elapsedHighResMs(startedAt),
      cause: "sync-window",
      ids: {
        windowId: browserWindowId,
        groupId,
        workspaceId: group.workspaceId,
      },
      counts: {
        ...buildReconcileCounts(),
        tabsScanned: syncedTabs.length,
        removedMappings: 0,
        orderMoved: 0,
        orderInserted: 0,
        orderDeleted: 0,
        snapshotCreated: 0,
        snapshotTabs: 0,
      },
      noOp: true,
    });
    return;
  }

  if (hasDocChanges) {
    const yjsWriteStartedAt = highResNowMs();
    let wroteDocChanges = false;
    wsDoc.transact(() => {
      // Upsert any tabs whose syncable fields changed.
      for (const t of upserts) {
        yTabs.set(t.entryId, {
          id: t.entryId,
          groupId,
          url: t.url,
          title: t.title,
          favicon: t.favicon,
          pinned: t.pinned,
          createdAt: t.createdAt,
          updatedAt: timestamp,
        });
      }

      const liveOrderResult = rebaseAndApplyReconcileOrderStateForTarget({
        target: order,
        plannedNextOrder: plan.nextOrder,
        plannedAnchorOrder,
        plannedClosedEntryIds: plan.closedEntryIds,
        upsertEntryIds,
        hasEntry: (entryId) => yTabs.has(entryId),
      });
      rebasedOrderState = liveOrderResult.rebasedOrderState;
      orderPlan = liveOrderResult.orderPlan;
      orderChanged = liveOrderResult.orderChanged;
      hasDocChanges = orderChanged || upserts.length > 0 || rebasedOrderState.closedEntryIds.length > 0;
      refreshLiveMappingPlan();
      shouldSnapshot = shouldPersistPeriodicSnapshotForSyncWindow({
        snapshotDue,
        hasDocChanges,
        hasMappingChanges,
        liveSyncedTabCount,
      });

      if (!hasDocChanges) {
        return;
      }

      // Delete tabs that were closed in the window.
      for (const tabEntryId of rebasedOrderState.closedEntryIds) {
        yTabs.delete(tabEntryId);
      }

      // Only bump the group timestamp once the live rebase confirms the
      // transaction still contains a real doc mutation.
      const currentGroup = yGroups.get(groupId);
      wroteDocChanges = true;
      if (currentGroup) {
        yGroups.set(groupId, { ...currentGroup, updatedAt: timestamp });
      }
    }, createLocalReconcileOrigin({ windowId: browserWindowId, groupId, reason: "sync-window" }));
    if (wroteDocChanges) {
      await recordExtensionDiagnostic({
        operation: "reconcile.write-yjs",
        profileKey: "reconcile.write-yjs.sync-window",
        status: "success",
        durationMs: highResNowMs() - yjsWriteStartedAt,
        cause: "sync-window",
        ids: {
          windowId: browserWindowId,
          groupId,
          workspaceId: group.workspaceId,
        },
        counts: {
          upserts: upserts.length,
          closedTabs: rebasedOrderState.closedEntryIds.length,
          orderChanged: orderChanged ? 1 : 0,
          orderMoved: orderPlan?.counts.moved ?? 0,
          orderInserted: orderPlan?.counts.inserted ?? 0,
          orderDeleted: orderPlan?.counts.deleted ?? 0,
        },
      });
    }
  }

  if (
    isSyncWindowNoOp({
      hasDocChanges,
      hasMappingChanges,
      shouldSnapshot,
    })
  ) {
    await recordExtensionDiagnostic({
      operation: "reconcile.sync-window",
      status: "success",
      durationMs: elapsedHighResMs(startedAt),
      cause: "sync-window",
      ids: {
        windowId: browserWindowId,
        groupId,
        workspaceId: group.workspaceId,
      },
      counts: {
        ...buildReconcileCounts(),
        tabsScanned: syncedTabs.length,
        removedMappings: 0,
        orderMoved: 0,
        orderInserted: 0,
        orderDeleted: 0,
        snapshotCreated: 0,
        snapshotTabs: 0,
      },
      noOp: true,
    });
    return;
  }

  if (hasMappingChanges) {
    const mappingWriteStartedAt = highResNowMs();
    await db.transaction("rw", db.tabMappings, async () => {
      if (liveMappingPlan.mappingPuts.length > 0) {
        await db.tabMappings.bulkPut(liveMappingPlan.mappingPuts);
      }
      if (liveMappingPlan.removedEntryIds.length > 0) {
        await db.tabMappings.bulkDelete(liveMappingPlan.removedEntryIds);
      }
    });
    await recordExtensionDiagnostic({
      operation: "dexie.transaction",
      profileKey: "dexie.transaction.reconcile.tab-mappings",
      status: "success",
      durationMs: highResNowMs() - mappingWriteStartedAt,
      cause: "sync-window",
      ids: {
        windowId: browserWindowId,
        groupId,
        workspaceId: group.workspaceId,
      },
      counts: {
        puts: liveMappingPlan.mappingPuts.length,
        deletes: liveMappingPlan.removedEntryIds.length,
      },
    });
  }

  if (shouldSnapshot) {
    const snapshotOrder = resolveSnapshotOrderForReconcile({
      hasDocChanges,
      liveOrder: order.toArray(),
      rebasedOrder: rebasedOrderState.nextOrder,
    });
    const snapshotTabs = buildSnapshotTabsFromOrder({
      order: snapshotOrder,
      getEntry: (entryId) => yTabs.get(entryId),
    });
    snapshotTabCount = snapshotTabs.length;

    if (snapshotTabs.length > 0) {
      await profileExtensionDiagnosticStep(
        {
          operation: "dexie.write",
          profileKey: "dexie.write.reconcile.snapshot-create",
          cause: "sync-window",
          ids: {
            windowId: browserWindowId,
            groupId,
            workspaceId: group.workspaceId,
          },
          counts: {
            tabs: snapshotTabs.length,
          },
        },
        () =>
          db.tabGroupSnapshots.add({
            id: generateId(),
            groupId,
            workspaceId: group.workspaceId,
            name: `${group.name} (Auto)`,
            reason: "periodic",
            createdAt: timestamp,
            tabs: snapshotTabs,
          })
      );
      snapshotCreated = true;
    }
  }

  await recordExtensionDiagnostic({
    operation: "reconcile.sync-window",
    status: "success",
    durationMs: elapsedHighResMs(startedAt),
    cause: "sync-window",
    ids: {
      windowId: browserWindowId,
      groupId,
      workspaceId: group.workspaceId,
    },
    counts: {
      ...buildReconcileCounts(),
      tabsScanned: syncedTabs.length,
      removedMappings: liveMappingPlan.removedEntryIds.length,
      orderMoved: orderPlan?.counts.moved ?? 0,
      orderInserted: orderPlan?.counts.inserted ?? 0,
      orderDeleted: orderPlan?.counts.deleted ?? 0,
      snapshotCreated: snapshotCreated ? 1 : 0,
      snapshotTabs: snapshotTabCount,
    },
    noOp: !hasDocChanges && !hasMappingChanges && !snapshotCreated,
  });
}

async function getLiveReconcileBrowserTabsById(browserWindowId: number): Promise<Map<number, ReconcileLiveBrowserTabSnapshot>> {
  const liveTabs = await browser.tabs.query({ windowId: browserWindowId });

  return new Map(
    liveTabs
      .map((tab) => getReconcileLiveBrowserTabSnapshot(tab))
      .filter((tab): tab is ReconcileLiveBrowserTabSnapshot => tab !== null && isSyncableUrl(tab.url))
      .map((tab) => [tab.browserTabId, tab] as const)
  );
}

async function getBrowserTabPresenceById(browserTabIds: readonly number[]): Promise<Map<number, ReconcileBrowserTabPresence>> {
  const browserTabs = await Promise.all(browserTabIds.map(async (browserTabId): Promise<ReconcileBrowserTabPresence | null> => {
    try {
      const tab = await browser.tabs.get(browserTabId);
      if (tab.id === undefined || tab.windowId === undefined) {
        return null;
      }

      const url = getTabNavigationUrl(tab);

      return {
        browserTabId: tab.id,
        windowId: tab.windowId,
        index: tab.index ?? Number.MAX_SAFE_INTEGER,
        url,
        title: tab.title || "Untitled",
        favicon: tab.favIconUrl,
        pinned: tab.pinned ?? false,
        hasSyncableUrl: isSyncableUrl(url),
      };
    } catch {
      return null;
    }
  }));

  const presentBrowserTabs = browserTabs.filter((tab): tab is ReconcileBrowserTabPresence => tab !== null);
  return new Map(presentBrowserTabs.map((tab) => [tab.browserTabId, tab] as const));
}

// ============================================
// Workspace History (local)
// ============================================

export async function pruneWorkspaceVisitsRetention(params: {
  retentionDays?: number;
  now?: number;
  force?: boolean;
} = {}): Promise<void> {
  const timestamp = params.now ?? Date.now();
  if (!params.force && timestamp - lastWorkspaceVisitPruneStartedAt < HISTORY_RETENTION_PRUNE_MIN_INTERVAL_MS) {
    if (workspaceVisitPrunePromise) await workspaceVisitPrunePromise;
    return;
  }

  const retentionDays = params.retentionDays ?? (await getAppSettings()).historyRetentionDays;
  const cutoff = timestamp - retentionDays * 24 * 60 * 60 * 1000;
  lastWorkspaceVisitPruneStartedAt = timestamp;
  workspaceVisitPrunePromise = db.workspaceVisits.where("lastSeenAt").below(cutoff).delete().then(() => undefined);

  try {
    await workspaceVisitPrunePromise;
  } finally {
    if (workspaceVisitPrunePromise) workspaceVisitPrunePromise = null;
  }
}

function scheduleWorkspaceVisitsRetentionPrune(params: { retentionDays: number; now: number }): void {
  if (params.now - lastWorkspaceVisitPruneStartedAt < HISTORY_RETENTION_PRUNE_MIN_INTERVAL_MS) return;
  void pruneWorkspaceVisitsRetention({
    retentionDays: params.retentionDays,
    now: params.now,
  }).catch((err) => console.warn("[Tabber] Failed to prune workspace history retention:", err));
}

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
  });

  broadcastDbInvalidated({
    scope: "history",
    workspaceId: params.workspaceId,
    groupId: params.lastGroupId,
  });

  scheduleWorkspaceVisitsRetentionPrune({ retentionDays, now: timestamp });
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
  return db.workspaceVisits
    .where("[workspaceId+lastSeenAt]")
    .between([workspaceId, Dexie.minKey], [workspaceId, Dexie.maxKey])
    .reverse()
    .limit(limit)
    .toArray();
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
  if (tabEntries.some((entry) => !isSyncableUrl(entry.url))) {
    throw new Error("Refusing to snapshot a tab group containing a non-HTTP(S) URL");
  }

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
  broadcastDbInvalidated({
    scope: "group",
    workspaceId: group.workspaceId,
    groupId: group.id,
  });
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
  return db.tabGroupSnapshots
    .where("[groupId+createdAt]")
    .between([groupId, Dexie.minKey], [groupId, Dexie.maxKey])
    .reverse()
    .limit(limit)
    .toArray();
}

export async function countTabGroupSnapshotsBatch(groupIds: string[]): Promise<Record<string, number>> {
  const uniqueGroupIds = uniqueIds(groupIds);
  if (uniqueGroupIds.length === 0) return {};

  const counts = await Promise.all(
    uniqueGroupIds.map(async (groupId) => {
      const count = await db.tabGroupSnapshots.where("groupId").equals(groupId).count();
      return [groupId, count] as const;
    })
  );
  return Object.fromEntries(counts);
}

export async function deleteTabGroupSnapshot(snapshotId: string): Promise<void> {
  const snapshot = await db.tabGroupSnapshots.get(snapshotId);
  await db.tabGroupSnapshots.delete(snapshotId);
  if (snapshot) {
    broadcastDbInvalidated({
      scope: "group",
      workspaceId: snapshot.workspaceId,
      groupId: snapshot.groupId,
    });
  }
}

export async function restoreTabGroupFromSnapshot(params: {
  snapshotId: string;
  createNewGroup?: boolean;
}): Promise<TabGroupRecord> {
  const snapshot = await db.tabGroupSnapshots.get(params.snapshotId);
  if (!snapshot) throw new Error(`Snapshot not found: ${params.snapshotId}`);
  if (snapshot.tabs.some((tab) => !isSyncableUrl(tab.url))) {
    throw new Error("Refusing to restore a tab group snapshot containing a non-HTTP(S) URL");
  }

  await ensureYjsStorageReady();
  const resolved = await findWorkspaceForGroupId(snapshot.groupId);
  const groupRecord = await getTabGroup(snapshot.groupId);
  const group = groupRecord ?? toTabGroupRecordFromYjs(resolved.wsDoc, resolved.group);

  const restoredGroup = params.createNewGroup === false ? group : await createTabGroup(
    snapshot.workspaceId,
    `${group.name} (Restored ${new Date(snapshot.createdAt).toLocaleDateString()})`
  );

  const { generateId, now } = await import("@tabber/shared");
  const timestamp = now();

  const ws = await getWorkspaceDocHandle(snapshot.workspaceId);
  const yTabs = getWorkspaceTabsMap(ws.doc);
  const yGroupTabsMap = getWorkspaceGroupTabsMap(ws.doc);
  const order = ensureGroupTabsArray(yGroupTabsMap, restoredGroup.id);

  ws.doc.transact(() => {
    if (params.createNewGroup === false) {
      const existing = order.toArray();
      if (order.length > 0) order.delete(0, order.length);
      for (const tabId of existing) yTabs.delete(tabId);
    } else {
      if (order.length > 0) order.delete(0, order.length);
    }

    const tabs = snapshot.tabs.slice().sort((a, b) => a.position - b.position);
    const newIds: string[] = [];
    for (const tab of tabs) {
      const id = generateId();
      newIds.push(id);
      yTabs.set(id, {
        id,
        groupId: restoredGroup.id,
        url: tab.url,
        title: tab.title,
        favicon: tab.favicon,
        pinned: tab.pinned,
        createdAt: timestamp,
        updatedAt: timestamp,
      });
    }
    if (newIds.length > 0) order.insert(0, newIds);
  }, createLocalExplicitOrigin({ groupId: restoredGroup.id, reason: "restore-tab-group-from-snapshot" }));

  // Restored tabs are not linked to existing browser tabs.
  await db.tabMappings.where("groupId").equals(restoredGroup.id).delete();

  return restoredGroup;
}

// ============================================
// Stats / Counts
// ============================================

export async function getWorkspaceStats(workspaceId: string): Promise<{
  groupCount: number;
  tabCount: number;
}> {
  return (await getWorkspaceStatsByWorkspaceIds([workspaceId])).get(workspaceId) ?? {
    groupCount: 0,
    tabCount: 0,
  };
}

export async function getWorkspaceStatsByWorkspaceIds(workspaceIds: string[]): Promise<
  Map<
    string,
    {
      groupCount: number;
      tabCount: number;
    }
  >
> {
  const uniqueWorkspaceIds = uniqueIds(workspaceIds);
  const stats = new Map<string, { groupCount: number; tabCount: number }>();
  for (const workspaceId of uniqueWorkspaceIds) {
    stats.set(workspaceId, { groupCount: 0, tabCount: 0 });
  }
  if (uniqueWorkspaceIds.length === 0) return stats;

  const groups = await db.tabGroups.where("workspaceId").anyOf(uniqueWorkspaceIds).toArray();
  const groupIds = groups.map((group) => group.id);
  const groupWorkspaceIds = new Map<string, string>();
  for (const group of groups) {
    groupWorkspaceIds.set(group.id, group.workspaceId);
    const current = stats.get(group.workspaceId);
    if (current) current.groupCount += 1;
  }

  if (groupIds.length === 0) return stats;

  await db.tabEntries
    .where("groupId")
    .anyOf(groupIds)
    .each((tab) => {
      const workspaceId = groupWorkspaceIds.get(tab.groupId);
      if (!workspaceId) return;
      const current = stats.get(workspaceId);
      if (current) current.tabCount += 1;
    });

  return stats;
}

export async function getWorkspaceStatsBatch(workspaceIds: string[]): Promise<
  Record<
    string,
    {
      groupCount: number;
      tabCount: number;
    }
  >
> {
  const statsByWorkspaceId = await getWorkspaceStatsByWorkspaceIds(workspaceIds);
  return Object.fromEntries(statsByWorkspaceId.entries());
}

export function getMaterializerDebugState(): {
  active: boolean;
  activationId: number;
  pendingRoot: boolean;
  pendingSettle: boolean;
  pendingWorkspaceIds: string[];
  runningRoot: boolean;
  runningWorkspaceIds: string[];
  runningListenerSyncCount: number;
  listenerWorkspaceIds: string[];
} {
  return {
    active: materializerActive,
    activationId: materializerActivationId,
    pendingRoot: rootMaterializerState.timer !== undefined || rootMaterializerState.dirty,
    pendingSettle: materializerSettleTimer !== undefined,
    pendingWorkspaceIds: Array.from(workspaceMaterializerStates.entries())
      .filter(([, state]) => state.timer !== undefined || state.dirty)
      .map(([workspaceId]) => workspaceId),
    runningRoot: rootMaterializerState.running,
    runningWorkspaceIds: Array.from(workspaceMaterializerStates.entries())
      .filter(([, state]) => state.running)
      .map(([workspaceId]) => workspaceId),
    runningListenerSyncCount: workspaceListenerSyncRunningCount,
    listenerWorkspaceIds: Array.from(workspaceListenerCleanup.keys()),
  };
}

export async function waitForMaterializerIdleForTests(timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (
      rootMaterializerState.timer === undefined &&
      !rootMaterializerState.dirty &&
      !rootMaterializerState.running &&
      materializerSettleTimer === undefined &&
      Array.from(workspaceMaterializerStates.values()).every(
        (state) => state.timer === undefined && !state.dirty && !state.running
      ) &&
      workspaceListenerSyncRunningCount === 0
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  throw new Error("Timed out waiting for materializer idle");
}

export async function resetExtensionLocalStateForTests(): Promise<void> {
  stopYjsMaterializer();
  await waitForMaterializerIdleForTests();
  await resetTabberYjsForTests();

  yjsStorageReadyPromise = null;
  settingsCache = null;
  groupWorkspaceCache.clear();
  lastWorkspaceVisitPruneStartedAt = 0;
  await workspaceVisitPrunePromise?.catch(() => undefined);
  workspaceVisitPrunePromise = null;
  await resetRecentTabReplacementStateForTests();

  await db.transaction(
    "rw",
    [
      db.workspaces,
      db.tabGroups,
      db.tabEntries,
      db.tabMappings,
      db.windowMappings,
      db.deviceInfo,
      db.meta,
      db.sessions,
      db.workspaceVisits,
      db.tabGroupSnapshots,
    ],
    async () => {
      await db.workspaces.clear();
      await db.tabGroups.clear();
      await db.tabEntries.clear();
      await db.tabMappings.clear();
      await db.windowMappings.clear();
      await db.deviceInfo.clear();
      await db.meta.clear();
      await db.sessions.clear();
      await db.workspaceVisits.clear();
      await db.tabGroupSnapshots.clear();
    }
  );
}

export async function seedWorkspaceFixtureForTests(params: {
  workspaceName: string;
  groupCount: number;
  tabsPerGroup: number;
  pinnedEvery?: number;
}): Promise<{
  workspaceId: string;
  groupIds: string[];
  tabCount: number;
}> {
  const workspace = await createWorkspace(params.workspaceName);
  const ws = await getWorkspaceDocHandle(workspace.id);
  const yGroups = getWorkspaceGroupsMap(ws.doc);
  const yTabs = getWorkspaceTabsMap(ws.doc);
  const yGroupTabsMap = getWorkspaceGroupTabsMap(ws.doc);
  const { generateId, now } = await import("@tabber/shared");
  const timestamp = now();
  const groupIds: string[] = [];

  ws.doc.transact(() => {
    for (let groupIndex = 0; groupIndex < params.groupCount; groupIndex += 1) {
      const groupId = generateId();
      groupIds.push(groupId);
      yGroups.set(groupId, {
        id: groupId,
        workspaceId: workspace.id,
        name: `Fixture Group ${groupIndex + 1}`,
        collapsed: false,
        autoUpdate: true,
        createdAt: timestamp + groupIndex,
        updatedAt: timestamp + groupIndex,
      });

      const order = ensureGroupTabsArray(yGroupTabsMap, groupId);
      const tabIds: string[] = [];
      for (let tabIndex = 0; tabIndex < params.tabsPerGroup; tabIndex += 1) {
        const tabId = generateId();
        tabIds.push(tabId);
        yTabs.set(tabId, {
          id: tabId,
          groupId,
          url: `https://example.com/${groupIndex + 1}/${tabIndex + 1}`,
          title: `Fixture ${groupIndex + 1}-${tabIndex + 1}`,
          favicon: undefined,
          pinned: params.pinnedEvery ? tabIndex % params.pinnedEvery === 0 : false,
          createdAt: timestamp + tabIndex,
          updatedAt: timestamp + tabIndex,
        });
      }
      if (tabIds.length > 0) order.insert(0, tabIds);
    }
  }, createLocalExplicitOrigin({ reason: "seed-fixture" }));

  await materializeWorkspaceOnce(workspace.id, {
    source: "local-explicit",
    applyToLinkedWindows: true,
    reason: "seed-fixture",
  });

  return {
    workspaceId: workspace.id,
    groupIds,
    tabCount: params.groupCount * params.tabsPerGroup,
  };
}

export async function exportExtensionStateSnapshotForTests(): Promise<{
  workspaces: WorkspaceRecord[];
  groups: TabGroupRecord[];
  tabs: TabEntry[];
  windowMappings: WindowMapping[];
}> {
  return {
    workspaces: await db.workspaces.orderBy("sortOrder").toArray(),
    groups: await db.tabGroups.orderBy("position").toArray(),
    tabs: await db.tabEntries.orderBy("position").toArray(),
    windowMappings: await db.windowMappings.toArray(),
  };
}
