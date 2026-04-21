import * as Y from "yjs";
import * as syncProtocol from "y-protocols/sync";
import * as awarenessProtocol from "y-protocols/awareness";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";
import path from "node:path";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import { elapsedHighResMs, highResNowMs } from "@tabber/shared";
import { profileServerDiagnosticStep, recordServerDiagnostic } from "./diagnostics";
import { shouldFinalizeDocAfterDisconnect } from "./bootstrap";

const messageSync = 0;
const messageAwareness = 1;

const DATA_DIR = process.env.TABBER_DATA_DIR || path.join(process.cwd(), "data");
const YJS_DIR = path.join(DATA_DIR, "yjs");
const PERSIST_DEBOUNCE_MS = 1_000;
const PING_TIMEOUT_MS = 30_000;

function docFilename(docName: string): string {
  return `${encodeURIComponent(docName)}.bin`;
}

function docPath(docName: string): string {
  return path.join(YJS_DIR, docFilename(docName));
}

function readPersistedStateSync(docName: string): Uint8Array | null {
  try {
    const buf = fsSync.readFileSync(docPath(docName));
    return new Uint8Array(buf);
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function encodeDocState(doc: WSSharedDoc, cause: string): Uint8Array {
  const startedAt = highResNowMs();
  const state = Y.encodeStateAsUpdate(doc);
  recordServerDiagnostic({
    operation: "persist.encode",
    profileKey: `persist.encode.${cause}`,
    status: "success",
    durationMs: elapsedHighResMs(startedAt),
    cause,
    ids: {
      docName: doc.name,
    },
    bytes: {
      payload: state.length,
    },
    counts: {
      connections: doc.conns.size,
    },
  });
  return state;
}

async function writePersistedState(docName: string, state: Uint8Array): Promise<void> {
  await fs.mkdir(YJS_DIR, { recursive: true });
  const target = docPath(docName);
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmp, state);
  await fs.rename(tmp, target);
}

const persistTimers = new Map<string, NodeJS.Timeout>();
const persistWrites = new Map<string, Promise<void>>();
const finalizingDocs = new Map<string, Promise<void>>();

function enqueuePersistWrite(docName: string, state: Uint8Array): Promise<void> {
  const previous = persistWrites.get(docName) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      const startedAt = highResNowMs();
      await writePersistedState(docName, state);
      recordServerDiagnostic({
        operation: "persist.flush",
        status: "success",
        durationMs: elapsedHighResMs(startedAt),
        ids: {
          docName,
        },
        bytes: {
          payload: state.length,
        },
      });
    })
    .finally(() => {
      if (persistWrites.get(docName) === next) {
        persistWrites.delete(docName);
      }
    });

  persistWrites.set(docName, next);
  return next;
}

async function flushPersistNow(doc: WSSharedDoc): Promise<void> {
  const pending = persistTimers.get(doc.name);
  if (pending) {
    clearTimeout(pending);
    persistTimers.delete(doc.name);
  }

  await enqueuePersistWrite(doc.name, encodeDocState(doc, "flush-now"));
}

function schedulePersist(doc: WSSharedDoc): void {
  if (persistTimers.has(doc.name)) return;

  recordServerDiagnostic({
    operation: "persist.enqueue",
    status: "scheduled",
    ids: {
      docName: doc.name,
    },
    counts: {
      connections: doc.conns.size,
    },
  });

  const timer = setTimeout(() => {
    persistTimers.delete(doc.name);
    void enqueuePersistWrite(doc.name, encodeDocState(doc, "debounced")).catch((err) => {
      console.error("[Tabber] Failed to persist Yjs doc:", doc.name, err);
      recordServerDiagnostic({
        operation: "persist.flush",
        status: "error",
        ids: {
          docName: doc.name,
        },
        detail: {
          message: err instanceof Error ? err.message : String(err),
        },
      });
    });
  }, PERSIST_DEBOUNCE_MS);

  persistTimers.set(doc.name, timer);
}

function send(doc: WSSharedDoc, conn: any, message: Uint8Array): void {
  try {
    conn.send(message, {}, (err: unknown) => {
      if (err) closeConn(doc, conn);
    });
  } catch {
    closeConn(doc, conn);
  }
}

function closeConn(doc: WSSharedDoc, conn: any): void {
  if (!doc.conns.has(conn)) return;

  const controlledIds = doc.conns.get(conn);
  doc.conns.delete(conn);

  if (controlledIds && controlledIds.size > 0) {
    awarenessProtocol.removeAwarenessStates(doc.awareness, Array.from(controlledIds), null);
  }

  recordServerDiagnostic({
    operation: "ws.disconnect",
    status: "success",
    ids: {
      docName: doc.name,
    },
    counts: {
      connections: doc.conns.size,
    },
  });

  if (shouldFinalizeDocAfterDisconnect(doc.conns.size, finalizingDocs.has(doc.name))) {
    finalizeDocIfIdle(doc);
  }

  try {
    conn.close();
  } catch {
    // ignore
  }
}

function isSocketOpen(conn: any): boolean {
  const openState = typeof conn?.OPEN === "number" ? conn.OPEN : 1;
  return conn?.readyState === openState;
}

function updateHandler(update: Uint8Array, _origin: unknown, doc: WSSharedDoc): void {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, messageSync);
  syncProtocol.writeUpdate(encoder, update);
  const message = encoding.toUint8Array(encoder);
  doc.conns.forEach((_, conn) => send(doc, conn, message));
  schedulePersist(doc);
}

export class WSSharedDoc extends Y.Doc {
  name: string;
  conns: Map<any, Set<number>>;
  awareness: awarenessProtocol.Awareness;

  constructor(name: string) {
    super({ gc: true });
    this.name = name;
    this.conns = new Map();
    this.awareness = new awarenessProtocol.Awareness(this);
    this.awareness.setLocalState(null);

    const awarenessChangeHandler = (
      changes: { added: number[]; updated: number[]; removed: number[] },
      conn: any | null
    ) => {
      const changedClients = changes.added.concat(changes.updated, changes.removed);
      if (conn !== null) {
        const connControlledIds = this.conns.get(conn);
        if (connControlledIds) {
          changes.added.forEach((clientId) => connControlledIds.add(clientId));
          changes.removed.forEach((clientId) => connControlledIds.delete(clientId));
        }
      }

      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, messageAwareness);
      encoding.writeVarUint8Array(
        encoder,
        awarenessProtocol.encodeAwarenessUpdate(this.awareness, changedClients)
      );
      const buff = encoding.toUint8Array(encoder);
      this.conns.forEach((_, c) => send(this, c, buff));
    };

    this.awareness.on("update", awarenessChangeHandler);
    this.on("update", updateHandler as any);
  }
}

export const docs = new Map<string, WSSharedDoc>();

async function waitForDocFinalization(docName: string): Promise<void> {
  const pending = finalizingDocs.get(docName);
  if (!pending) return;
  await pending;
}

function finalizeDocIfIdle(doc: WSSharedDoc): void {
  if (doc.conns.size !== 0) return;
  if (finalizingDocs.has(doc.name)) return;

  recordServerDiagnostic({
    operation: "persist.finalize-on-disconnect",
    profileKey: "persist.finalize-on-disconnect.start",
    status: "start",
    ids: {
      docName: doc.name,
    },
  });

  const startedAt = highResNowMs();
  const finalizePromise = flushPersistNow(doc)
    .then(() => {
      recordServerDiagnostic({
        operation: "persist.finalize-on-disconnect",
        status: "success",
        durationMs: elapsedHighResMs(startedAt),
        ids: {
          docName: doc.name,
        },
        counts: {
          connections: doc.conns.size,
        },
      });
      if (doc.conns.size === 0 && docs.get(doc.name) === doc) {
        docs.delete(doc.name);
      }
    })
    .catch((err) => {
      console.error("[Tabber] Failed to flush Yjs doc on disconnect:", doc.name, err);
      recordServerDiagnostic({
        operation: "persist.finalize-on-disconnect",
        status: "error",
        durationMs: elapsedHighResMs(startedAt),
        ids: {
          docName: doc.name,
        },
        detail: {
          message: err instanceof Error ? err.message : String(err),
        },
      });
    })
    .finally(() => {
      if (finalizingDocs.get(doc.name) === finalizePromise) {
        finalizingDocs.delete(doc.name);
      }
    });

  finalizingDocs.set(doc.name, finalizePromise);
}

export async function getYDoc(docName: string, gc = true): Promise<WSSharedDoc> {
  const existing = docs.get(docName);
  if (existing) return existing;

  await waitForDocFinalization(docName);

  const resumed = docs.get(docName);
  if (resumed) return resumed;

  const doc = new WSSharedDoc(docName);
  doc.gc = gc;

  const stored = readPersistedStateSync(docName);
  if (stored) {
    Y.applyUpdate(doc, stored);
  }

  docs.set(docName, doc);
  return doc;
}

function messageListener(conn: any, doc: WSSharedDoc, message: Uint8Array): void {
  try {
    const encoder = encoding.createEncoder();
    const decoder = decoding.createDecoder(message);
    const messageType = decoding.readVarUint(decoder);

    switch (messageType) {
      case messageSync: {
        encoding.writeVarUint(encoder, messageSync);
        syncProtocol.readSyncMessage(decoder, encoder, doc, conn);
        if (encoding.length(encoder) > 1) {
          send(doc, conn, encoding.toUint8Array(encoder));
        }
        break;
      }
      case messageAwareness: {
        awarenessProtocol.applyAwarenessUpdate(
          doc.awareness,
          decoding.readVarUint8Array(decoder),
          conn
        );
        break;
      }
      default:
        break;
    }
  } catch (err) {
    console.error(err);
  }
}

export async function setupWSConnection(conn: any, docName: string, gc = true): Promise<void> {
  conn.binaryType = "arraybuffer";
  let closedBeforeSetup = false;
  const markClosedBeforeSetup = () => {
    closedBeforeSetup = true;
  };
  conn.once?.("close", markClosedBeforeSetup);

  const doc = await getYDoc(docName, gc);
  conn.off?.("close", markClosedBeforeSetup);
  if (closedBeforeSetup || !isSocketOpen(conn)) {
    return;
  }
  doc.conns.set(conn, new Set());

  recordServerDiagnostic({
    operation: "ws.connect",
    status: "success",
    ids: {
      docName,
    },
    counts: {
      connections: doc.conns.size,
    },
  });

  conn.on("message", (message: ArrayBuffer) => {
    messageListener(conn, doc, new Uint8Array(message));
  });

  let pongReceived = true;
  const pingInterval = setInterval(() => {
    if (!pongReceived) {
      if (doc.conns.has(conn)) closeConn(doc, conn);
      clearInterval(pingInterval);
      return;
    }

    if (doc.conns.has(conn)) {
      pongReceived = false;
      try {
        conn.ping();
      } catch {
        closeConn(doc, conn);
        clearInterval(pingInterval);
      }
    }
  }, PING_TIMEOUT_MS);

  conn.on("close", () => {
    closeConn(doc, conn);
    clearInterval(pingInterval);
  });

  conn.on("pong", () => {
    pongReceived = true;
  });

  // Send sync step 1
  {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, messageSync);
    syncProtocol.writeSyncStep1(encoder, doc);
    send(doc, conn, encoding.toUint8Array(encoder));

    const awarenessStates = doc.awareness.getStates();
    if (awarenessStates.size > 0) {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, messageAwareness);
      encoding.writeVarUint8Array(
        encoder,
        awarenessProtocol.encodeAwarenessUpdate(doc.awareness, Array.from(awarenessStates.keys()))
      );
      send(doc, conn, encoding.toUint8Array(encoder));
    }
  }
}

export async function getPersistedYjsUpdate(docName: string): Promise<Uint8Array | null> {
  return profileServerDiagnosticStep(
    {
      operation: "bootstrap.load",
      profileKey: "bootstrap.load.persisted-file",
      cause: "persisted",
      ids: {
        docName,
      },
      onSuccess: (update) => ({
        counts: {
          empty: update ? 0 : 1,
        },
        bytes: {
          payload: update?.length ?? 0,
        },
        noOp: update === null,
      }),
      onError: () => ({
        cause: "persisted",
      }),
    },
    async () => {
      try {
        const buf = await fs.readFile(docPath(docName));
        return new Uint8Array(buf);
      } catch (err) {
        if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "ENOENT") {
          return null;
        }
        throw err;
      }
    }
  );
}

export async function getLatestYjsUpdate(docName: string): Promise<Uint8Array | null> {
  const active = docs.get(docName);
  if (active) {
    return profileServerDiagnosticStep(
      {
        operation: "bootstrap.load",
        profileKey: "bootstrap.load.active-doc",
        cause: "active",
        ids: {
          docName,
        },
        onSuccess: (update) => ({
          bytes: {
            payload: update.length,
          },
          counts: {
            connections: active.conns.size,
          },
        }),
      },
      () => encodeDocState(active, "bootstrap-active")
    );
  }

  await waitForDocFinalization(docName);

  return getPersistedYjsUpdate(docName);
}

export function getYjsHealthStats(): { activeDocuments: number; connections: number } {
  const activeDocuments = docs.size;
  let connections = 0;
  for (const doc of docs.values()) connections += doc.conns.size;
  return { activeDocuments, connections };
}
