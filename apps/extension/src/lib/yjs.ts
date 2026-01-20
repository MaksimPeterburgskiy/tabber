import * as Y from "yjs";
import { IndexeddbPersistence } from "y-indexeddb";
import { WebsocketProvider } from "y-websocket";
import {
  TABBER_YJS_ROOT_DOC_NAME,
  tabberWorkspaceDocName,
} from "@tabber/shared";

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

let syncConfig: TabberSyncConfig = { enabled: false, serverUrl: "", token: "" };

type InternalHandle = TabberYjsDocHandle & {
  persistence: IndexeddbPersistence;
  wsProvider: WebsocketProvider | null;
  wsServerUrl: string | null;
};

let rootHandle: InternalHandle | null = null;
const workspaceHandles = new Map<string, InternalHandle>();

function normalizeServerUrl(raw: string): string {
  return raw.replace(/\/+$/, "");
}

function isSameConfig(a: TabberSyncConfig, b: TabberSyncConfig): boolean {
  return (
    a.enabled === b.enabled &&
    normalizeServerUrl(a.serverUrl) === normalizeServerUrl(b.serverUrl) &&
    a.token === b.token
  );
}

function applyConfigToHandle(handle: InternalHandle, config: TabberSyncConfig): void {
  const desiredEnabled = config.enabled && !!config.serverUrl;
  const desiredUrl = normalizeServerUrl(config.serverUrl);

  if (!desiredEnabled) {
    if (handle.wsProvider) {
      handle.wsProvider.destroy();
      handle.wsProvider = null;
    }
    handle.wsServerUrl = null;
    return;
  }

  if (!handle.wsProvider) {
    handle.wsProvider = new WebsocketProvider(desiredUrl, handle.docName, handle.doc, {
      params: { token: config.token },
    });
    handle.wsServerUrl = desiredUrl;
    return;
  }

  // If the server URL changed, recreate the provider.
  if (handle.wsServerUrl !== desiredUrl) {
    handle.wsProvider.destroy();
    handle.wsProvider = new WebsocketProvider(desiredUrl, handle.docName, handle.doc, {
      params: { token: config.token },
    });
    handle.wsServerUrl = desiredUrl;
    return;
  }

  // Token changes take effect on next reconnect.
  handle.wsProvider.params = { token: config.token };
}

export function setTabberSyncConfig(next: TabberSyncConfig): void {
  if (isSameConfig(syncConfig, next)) return;

  syncConfig = {
    enabled: next.enabled,
    serverUrl: normalizeServerUrl(next.serverUrl),
    token: next.token,
  };

  if (rootHandle) applyConfigToHandle(rootHandle, syncConfig);
  for (const handle of workspaceHandles.values()) applyConfigToHandle(handle, syncConfig);
}

export function getTabberSyncConfig(): TabberSyncConfig {
  return syncConfig;
}

export function tabberWsSyncBaseUrlFromServerBaseUrl(serverBaseUrl: string): string {
  const raw = serverBaseUrl.trim();
  if (!raw) return "";

  try {
    const parsed = new URL(raw);
    const proto = parsed.protocol === "https:" ? "wss:" : parsed.protocol === "http:" ? "ws:" : parsed.protocol;
    const base = `${proto}//${parsed.host}${parsed.pathname}`.replace(/\/+$/, "");
    return base.endsWith("/sync") ? base : `${base}/sync`;
  } catch {
    // Fallback for inputs that aren't valid URLs.
    const base = raw.replace(/\/+$/, "");
    if (base.startsWith("ws://") || base.startsWith("wss://")) {
      return base.endsWith("/sync") ? base : `${base}/sync`;
    }
    if (base.startsWith("http://")) return tabberWsSyncBaseUrlFromServerBaseUrl(base.replace(/^http:\/\//, "ws://"));
    if (base.startsWith("https://")) return tabberWsSyncBaseUrlFromServerBaseUrl(base.replace(/^https:\/\//, "wss://"));
    return base.endsWith("/sync") ? base : `${base}/sync`;
  }
}

async function createHandle(docName: string): Promise<InternalHandle> {
  const doc = new Y.Doc();
  const persistence = new IndexeddbPersistence(docName, doc);

  const ready = new Promise<void>((resolve) => {
    persistence.once("synced", () => resolve());
  });

  const handle: InternalHandle = {
    docName,
    doc,
    persistence,
    wsProvider: null,
    wsServerUrl: null,
    ready,
  };
  applyConfigToHandle(handle, syncConfig);

  return handle;
}

export async function getRootDocHandle(): Promise<TabberYjsDocHandle> {
  if (!rootHandle) rootHandle = await createHandle(TABBER_YJS_ROOT_DOC_NAME);
  await rootHandle.ready;
  return rootHandle;
}

export async function getWorkspaceDocHandle(
  workspaceId: string
): Promise<TabberYjsDocHandle> {
  const docName = tabberWorkspaceDocName(workspaceId);
  let handle = workspaceHandles.get(workspaceId);
  if (!handle) {
    handle = await createHandle(docName);
    workspaceHandles.set(workspaceId, handle);
  }
  await handle.ready;
  return handle;
}
