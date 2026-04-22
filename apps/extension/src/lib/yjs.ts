import * as Y from "yjs";
import { IndexeddbPersistence } from "y-indexeddb";
import { WebsocketProvider } from "y-websocket";
import {
  TABBER_YJS_ROOT_DOC_NAME,
  elapsedHighResMs,
  highResNowMs,
  tabberWorkspaceDocName,
} from "@tabber/shared";
import { recordExtensionDiagnostic } from "./diagnostics";

export interface TabberSyncConfig {
  enabled: boolean;
  /**
   * Base websocket server URL (no trailing slash), e.g. `ws://localhost:3000/sync`.
   * `WebsocketProvider` will append `/${room}`.
   */
  serverUrl: string;
  token: string;
}

export interface TabberYjsDocHandle {
  docName: string;
  doc: Y.Doc;
  ready: Promise<void>;
}

export interface TabberDocUpdateCause {
  source: "remote" | "local-reconcile" | "local-explicit" | "local-generic";
  applyToLinkedWindows: boolean;
  windowId?: number;
  groupId?: string;
  reason?: string;
}

interface TabberYjsOrigin {
  __tabberOrigin: true;
  source: "bootstrap-remote" | "local-reconcile" | "local-explicit";
  windowId?: number;
  groupId?: string;
  reason?: string;
}

type InternalHandle = TabberYjsDocHandle & {
  persistence: IndexeddbPersistence;
  wsProvider: WebsocketProvider | null;
  wsServerUrl: string | null;
  syncStatePromise: Promise<void> | null;
  bootstrapPromise: Promise<boolean> | null;
  appliedSyncStateKey: string | null;
};

let syncConfig: TabberSyncConfig = { enabled: false, serverUrl: "", token: "" };
let syncOwnerActive = false;
let lastSyncActivityAt = Date.now();

let rootHandle: InternalHandle | null = null;
const workspaceHandles = new Map<string, InternalHandle>();
const wsProviderOrigins = new WeakSet<object>();
const BOOTSTRAP_TIMEOUT_MS = 5_000;

function markSyncActivity(): void {
  lastSyncActivityAt = Date.now();
}

function normalizeServerUrl(raw: string): string {
  return raw.replace(/\/+$/, "");
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function tabberBootstrapUrlFromWsSyncBaseUrl(serverUrl: string): string {
  const normalized = normalizeServerUrl(serverUrl);
  const parsed = new URL(normalized);
  const protocol =
    parsed.protocol === "wss:" ? "https:" : parsed.protocol === "ws:" ? "http:" : parsed.protocol;
  const pathname = parsed.pathname.replace(/\/sync$/, "").replace(/\/+$/, "");
  return `${protocol}//${parsed.host}${pathname}/bootstrap`;
}

function isSameConfig(a: TabberSyncConfig, b: TabberSyncConfig): boolean {
  return (
    a.enabled === b.enabled &&
    normalizeServerUrl(a.serverUrl) === normalizeServerUrl(b.serverUrl) &&
    a.token === b.token
  );
}

function syncStateKey(config: TabberSyncConfig): string {
  return JSON.stringify({
    enabled: config.enabled,
    serverUrl: normalizeServerUrl(config.serverUrl),
    token: config.token,
  });
}

function createOrigin(
  source: TabberYjsOrigin["source"],
  extras: Omit<TabberYjsOrigin, "__tabberOrigin" | "source"> = {}
): TabberYjsOrigin {
  return {
    __tabberOrigin: true,
    source,
    ...extras,
  };
}

function isTabberOrigin(origin: unknown): origin is TabberYjsOrigin {
  if (!origin || typeof origin !== "object") return false;
  return (origin as Partial<TabberYjsOrigin>).__tabberOrigin === true;
}

function isWsProviderOrigin(origin: unknown): boolean {
  return !!origin && typeof origin === "object" && wsProviderOrigins.has(origin as object);
}

function destroyProvider(handle: InternalHandle): void {
  if (!handle.wsProvider) return;
  markSyncActivity();
  handle.wsProvider.destroy();
  handle.wsProvider = null;
  handle.wsServerUrl = null;
}

function ensureProvider(handle: InternalHandle, config: TabberSyncConfig): void {
  const desiredUrl = normalizeServerUrl(config.serverUrl);
  if (!handle.wsProvider || handle.wsServerUrl !== desiredUrl) {
    destroyProvider(handle);
    handle.wsProvider = new WebsocketProvider(desiredUrl, handle.docName, handle.doc, {
      connect: false,
      params: { token: config.token },
    });
    handle.wsProvider.on("status", () => {
      markSyncActivity();
    });
    handle.wsProvider.on("sync", () => {
      markSyncActivity();
    });
    handle.wsProvider.on("connection-close", () => {
      markSyncActivity();
    });
    handle.wsProvider.on("connection-error", () => {
      markSyncActivity();
    });
    wsProviderOrigins.add(handle.wsProvider as object);
    handle.wsServerUrl = desiredUrl;
    markSyncActivity();
    return;
  }

  handle.wsProvider.params = { token: config.token };
  markSyncActivity();
}

async function bootstrapHandleFromServer(
  handle: InternalHandle,
  config: TabberSyncConfig
): Promise<boolean> {
  if (!config.enabled || !config.serverUrl) return false;
  if (handle.bootstrapPromise) return handle.bootstrapPromise;

  handle.bootstrapPromise = (async () => {
    markSyncActivity();
    const startedAt = highResNowMs();
    const bootstrapUrl = new URL(tabberBootstrapUrlFromWsSyncBaseUrl(config.serverUrl));
    bootstrapUrl.searchParams.set("docName", handle.docName);

    const stateVector = Y.encodeStateVector(handle.doc);
    if (stateVector.length > 0) {
      bootstrapUrl.searchParams.set("stateVectorBase64", toBase64(stateVector));
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), BOOTSTRAP_TIMEOUT_MS) as unknown as number;

    try {
      const response = await fetch(bootstrapUrl.toString(), {
        headers: config.token
          ? {
              Authorization: `Bearer ${config.token}`,
            }
          : undefined,
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(`Bootstrap failed (${response.status}) for ${handle.docName}`);
      }

      const payload = (await response.json()) as {
        updateBase64?: string | null;
      };
      if (!payload.updateBase64) {
        await recordExtensionDiagnostic({
          operation: "sync.bootstrap",
          status: "success",
          durationMs: elapsedHighResMs(startedAt),
          ids: {
            docName: handle.docName,
          },
          bytes: {
            returned: 0,
          },
          noOp: true,
        });
        return false;
      }

      const update = fromBase64(payload.updateBase64);
      if (update.length === 0) {
        await recordExtensionDiagnostic({
          operation: "sync.bootstrap",
          status: "success",
          durationMs: elapsedHighResMs(startedAt),
          ids: {
            docName: handle.docName,
          },
          bytes: {
            returned: 0,
          },
          noOp: true,
        });
        return false;
      }

      Y.applyUpdate(handle.doc, update, createOrigin("bootstrap-remote"));
      markSyncActivity();
      await recordExtensionDiagnostic({
        operation: "sync.bootstrap",
        status: "success",
        durationMs: elapsedHighResMs(startedAt),
        ids: {
          docName: handle.docName,
        },
        bytes: {
          returned: update.length,
          stateVector: stateVector.length,
        },
      });
      return true;
    } catch (error) {
      const normalizedError =
        error instanceof Error && error.name === "AbortError"
          ? new Error(`Bootstrap timed out after ${BOOTSTRAP_TIMEOUT_MS}ms for ${handle.docName}`)
          : error;

      await recordExtensionDiagnostic({
        operation: "sync.bootstrap",
        status: "error",
        durationMs: elapsedHighResMs(startedAt),
        ids: {
          docName: handle.docName,
        },
        detail: {
          message: normalizedError instanceof Error ? normalizedError.message : String(normalizedError),
        },
      });
      throw normalizedError;
    } finally {
      clearTimeout(timeoutId);
      markSyncActivity();
    }
  })().finally(() => {
    handle.bootstrapPromise = null;
    markSyncActivity();
  });

  return handle.bootstrapPromise;
}

async function applyConfigToHandle(
  handle: InternalHandle,
  config: TabberSyncConfig
): Promise<void> {
  const desiredEnabled = config.enabled && !!config.serverUrl;
  if (!desiredEnabled) {
    destroyProvider(handle);
    return;
  }

  ensureProvider(handle, config);

  try {
    await bootstrapHandleFromServer(handle, config);
  } catch (error) {
    console.warn("[Tabber] Failed to bootstrap Yjs doc before connect:", {
      docName: handle.docName,
      error,
    });
  }

  handle.wsProvider?.connect();
}

async function ensureHandleSyncState(handle: InternalHandle): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const desiredKey = syncStateKey(syncConfig);
    if (!handle.syncStatePromise && handle.appliedSyncStateKey === desiredKey) return;

    if (!handle.syncStatePromise) {
      markSyncActivity();
      const configSnapshot = {
        enabled: syncConfig.enabled,
        serverUrl: syncConfig.serverUrl,
        token: syncConfig.token,
      };
      const desiredKeySnapshot = desiredKey;

      handle.syncStatePromise = applyConfigToHandle(handle, configSnapshot)
        .then(() => {
          handle.appliedSyncStateKey = desiredKeySnapshot;
        })
        .finally(() => {
          handle.syncStatePromise = null;
          markSyncActivity();
        });
    }

    await handle.syncStatePromise;
  }

  console.warn("[Tabber] Sync handle state did not settle after retries:", {
    docName: handle.docName,
    desiredKey: syncStateKey(syncConfig),
    appliedSyncStateKey: handle.appliedSyncStateKey,
  });
}

async function createHandle(docName: string): Promise<InternalHandle> {
  const doc = new Y.Doc();
  const persistence = new IndexeddbPersistence(docName, doc);

  const ready = new Promise<void>((resolve) => {
    persistence.once("synced", () => resolve());
  });

  return {
    docName,
    doc,
    persistence,
    wsProvider: null,
    wsServerUrl: null,
    ready,
    syncStatePromise: null,
    bootstrapPromise: null,
    appliedSyncStateKey: null,
  };
}

async function getOrCreateRootHandle(): Promise<InternalHandle> {
  if (!rootHandle) rootHandle = await createHandle(TABBER_YJS_ROOT_DOC_NAME);
  await rootHandle.ready;
  await ensureHandleSyncState(rootHandle);
  return rootHandle;
}

async function getOrCreateWorkspaceHandle(workspaceId: string): Promise<InternalHandle> {
  const existing = workspaceHandles.get(workspaceId);
  if (existing) {
    await existing.ready;
    await ensureHandleSyncState(existing);
    return existing;
  }

  const created = await createHandle(tabberWorkspaceDocName(workspaceId));
  workspaceHandles.set(workspaceId, created);
  await created.ready;
  await ensureHandleSyncState(created);
  return created;
}

export function createLocalReconcileOrigin(params: {
  windowId: number;
  groupId: string;
  reason?: string;
}): TabberYjsOrigin {
  return createOrigin("local-reconcile", params);
}

export function createLocalExplicitOrigin(params: {
  groupId?: string;
  reason: string;
}): TabberYjsOrigin {
  return createOrigin("local-explicit", params);
}

export function classifyTabberDocUpdateOrigin(origin: unknown): TabberDocUpdateCause {
  if (isWsProviderOrigin(origin)) {
    return {
      source: "remote",
      applyToLinkedWindows: true,
    };
  }

  if (isTabberOrigin(origin)) {
    if (origin.source === "bootstrap-remote") {
      return {
        source: "remote",
        applyToLinkedWindows: true,
      };
    }

    if (origin.source === "local-explicit") {
      return {
        source: "local-explicit",
        applyToLinkedWindows: true,
        groupId: origin.groupId,
        reason: origin.reason,
      };
    }

    return {
      source: "local-reconcile",
      applyToLinkedWindows: false,
      windowId: origin.windowId,
      groupId: origin.groupId,
      reason: origin.reason,
    };
  }

  return {
    source: "local-generic",
    applyToLinkedWindows: false,
  };
}

export async function setTabberSyncConfig(next: TabberSyncConfig): Promise<void> {
  if (isSameConfig(syncConfig, next)) return;

  syncConfig = {
    enabled: next.enabled,
    serverUrl: normalizeServerUrl(next.serverUrl),
    token: next.token,
  };

  const handles = [rootHandle, ...workspaceHandles.values()].filter((handle): handle is InternalHandle => !!handle);
  await Promise.all(handles.map((handle) => ensureHandleSyncState(handle)));

  await recordExtensionDiagnostic({
    operation: "sync.config",
    status: "success",
    counts: {
      enabled: syncConfig.enabled ? 1 : 0,
      handles: handles.length,
    },
    detail: {
      serverUrl: syncConfig.serverUrl,
    },
  });
}

export function getTabberSyncConfig(): TabberSyncConfig {
  return syncConfig;
}

export async function setTabberSyncOwnerActive(next: boolean): Promise<void> {
  if (syncOwnerActive === next) return;
  syncOwnerActive = next;

  await recordExtensionDiagnostic({
    operation: "sync.owner",
    status: "success",
    counts: {
      active: next ? 1 : 0,
    },
  });
}

export function tabberWsSyncBaseUrlFromServerBaseUrl(serverBaseUrl: string): string {
  const raw = serverBaseUrl.trim();
  if (!raw) return "";

  try {
    const parsed = new URL(raw);
    const proto =
      parsed.protocol === "https:" ? "wss:" : parsed.protocol === "http:" ? "ws:" : parsed.protocol;
    const base = `${proto}//${parsed.host}${parsed.pathname}`.replace(/\/+$/, "");
    return base.endsWith("/sync") ? base : `${base}/sync`;
  } catch {
    // Fallback for inputs that aren't valid URLs.
    const base = raw.replace(/\/+$/, "");
    if (base.startsWith("ws://") || base.startsWith("wss://")) {
      return base.endsWith("/sync") ? base : `${base}/sync`;
    }
    if (base.startsWith("http://")) {
      return tabberWsSyncBaseUrlFromServerBaseUrl(base.replace(/^http:\/\//, "ws://"));
    }
    if (base.startsWith("https://")) {
      return tabberWsSyncBaseUrlFromServerBaseUrl(base.replace(/^https:\/\//, "wss://"));
    }
    return base.endsWith("/sync") ? base : `${base}/sync`;
  }
}

export async function getRootDocHandle(): Promise<TabberYjsDocHandle> {
  return getOrCreateRootHandle();
}

export async function getWorkspaceDocHandle(
  workspaceId: string
): Promise<TabberYjsDocHandle> {
  return getOrCreateWorkspaceHandle(workspaceId);
}

export function getTabberSyncDebugState(): {
  ownerActive: boolean;
  configEnabled: boolean;
  rootHandleReady: boolean;
  workspaceHandles: string[];
  bootstrapInFlightDocs: string[];
  syncStateInFlightDocs: string[];
  providerConnectingDocs: string[];
  providerConnectedDocs: string[];
  providerPendingSyncDocs: string[];
  providerSyncedDocs: string[];
  lastActivityAt: number;
} {
  const handles = [
    ...(rootHandle ? [rootHandle] : []),
    ...workspaceHandles.values(),
  ];

  return {
    ownerActive: syncOwnerActive,
    configEnabled: syncConfig.enabled,
    rootHandleReady: rootHandle !== null,
    workspaceHandles: Array.from(workspaceHandles.keys()),
    bootstrapInFlightDocs: handles.filter((handle) => handle.bootstrapPromise !== null).map((handle) => handle.docName),
    syncStateInFlightDocs: handles.filter((handle) => handle.syncStatePromise !== null).map((handle) => handle.docName),
    providerConnectingDocs: handles
      .filter((handle) => handle.wsProvider?.wsconnecting)
      .map((handle) => handle.docName),
    providerConnectedDocs: handles.filter((handle) => handle.wsProvider?.wsconnected).map((handle) => handle.docName),
    providerPendingSyncDocs: handles
      .filter((handle) => handle.wsProvider && handle.wsProvider.shouldConnect !== false && !handle.wsProvider.synced)
      .map((handle) => handle.docName),
    providerSyncedDocs: handles.filter((handle) => handle.wsProvider?.synced).map((handle) => handle.docName),
    lastActivityAt: lastSyncActivityAt,
  };
}

export async function resetTabberYjsForTests(): Promise<void> {
  const handles = [rootHandle, ...workspaceHandles.values()].filter((handle): handle is InternalHandle => !!handle);

  for (const handle of handles) {
    destroyProvider(handle);
    const persistence = handle.persistence as IndexeddbPersistence & {
      clearData?: () => Promise<void>;
      destroy?: () => Promise<void>;
    };

    if (typeof persistence.clearData === "function") {
      await persistence.clearData();
    } else if (typeof persistence.destroy === "function") {
      await persistence.destroy();
    }

    handle.doc.destroy();
  }

  rootHandle = null;
  workspaceHandles.clear();
}

export async function bootstrapHandleFromServerForTests(params: {
  docName: string;
  config: TabberSyncConfig;
  doc?: Y.Doc;
}): Promise<boolean> {
  const handle: InternalHandle = {
    docName: params.docName,
    doc: params.doc ?? new Y.Doc(),
    persistence: null as unknown as IndexeddbPersistence,
    wsProvider: null,
    wsServerUrl: null,
    ready: Promise.resolve(),
    syncStatePromise: null,
    bootstrapPromise: null,
    appliedSyncStateKey: null,
  };

  return bootstrapHandleFromServer(handle, params.config);
}
