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
const ACTIVE_BOOTSTRAP_PERSISTED_ATTEMPTS = 2;
const SERVER_LOAD_ORIGIN = Symbol("tabber:server-load");

export interface YjsDocumentHealthStats {
  docName: string;
  active: boolean;
  connections: number;
  updateGeneration: number;
  checkpointBytes: number;
  updateLogBytes: number;
  updateLogEntries: number;
  checkpointAgeMs: number | null;
  pendingPersist: boolean;
  pendingCheckpoint: boolean;
  finalizing: boolean;
  lastBootstrapPayloadBytes: number | null;
}

export interface YjsActiveHealthStats {
  activeDocuments: number;
  connections: number;
}

export interface YjsHealthStats {
  activeDocuments: number;
  connections: number;
  persistedDocuments: number;
  updateLogBytes: number;
  updateLogEntries: number;
  documents?: YjsDocumentHealthStats[];
}

function docFilename(docName: string): string {
  return `${encodeURIComponent(docName)}.bin`;
}

function docLogFilename(docName: string): string {
  return `${encodeURIComponent(docName)}.updates`;
}

function docPath(docName: string): string {
  return path.join(YJS_DIR, docFilename(docName));
}

function docLogPath(docName: string): string {
  return path.join(YJS_DIR, docLogFilename(docName));
}

function readFileSyncOrNull(filePath: string): Uint8Array | null {
  try {
    const buf = fsSync.readFileSync(filePath);
    return new Uint8Array(buf);
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function readPersistedCheckpointSync(docName: string): Uint8Array | null {
  return readFileSyncOrNull(docPath(docName));
}

function readUpdateLogEntriesFromBuffer(buffer: Uint8Array): Uint8Array[] {
  const source = Buffer.from(buffer);
  const entries: Uint8Array[] = [];
  let offset = 0;
  while (offset + 4 <= source.length) {
    const length = source.readUInt32BE(offset);
    offset += 4;
    if (offset + length > source.length) break;
    entries.push(new Uint8Array(source.subarray(offset, offset + length)));
    offset += length;
  }
  return entries;
}

function readPersistedUpdateLogSync(docName: string): Uint8Array[] {
  const log = readFileSyncOrNull(docLogPath(docName));
  return log ? readUpdateLogEntriesFromBuffer(log) : [];
}

async function readPersistedCheckpoint(docName: string): Promise<Uint8Array | null> {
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

async function readPersistedUpdateLog(docName: string): Promise<{ updates: Uint8Array[]; bytes: number }> {
  try {
    const buf = await fs.readFile(docLogPath(docName));
    return { updates: readUpdateLogEntriesFromBuffer(new Uint8Array(buf)), bytes: buf.length };
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "ENOENT") {
      return { updates: [], bytes: 0 };
    }
    throw err;
  }
}

function mergePersistedUpdates(checkpoint: Uint8Array | null, updates: Uint8Array[]): Uint8Array | null {
  if (!checkpoint && updates.length === 0) return null;
  if (checkpoint && updates.length === 0) return checkpoint;
  return Y.mergeUpdates(checkpoint ? [checkpoint, ...updates] : updates);
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function persistedUpdateCoversDoc(persisted: Uint8Array, doc: Y.Doc): boolean {
  try {
    return equalBytes(Y.encodeStateVectorFromUpdate(persisted), Y.encodeStateVector(doc));
  } catch {
    return false;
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

async function appendPersistedUpdate(docName: string, update: Uint8Array): Promise<void> {
  await fs.mkdir(YJS_DIR, { recursive: true });
  const length = Buffer.allocUnsafe(4);
  length.writeUInt32BE(update.length, 0);
  await fs.appendFile(docLogPath(docName), Buffer.concat([length, Buffer.from(update)]));
}

async function clearPersistedUpdateLog(docName: string): Promise<void> {
  await fs.mkdir(YJS_DIR, { recursive: true });
  await fs.writeFile(docLogPath(docName), new Uint8Array());
}

function docNameFromPersistedFilename(fileName: string): string | null {
  try {
    if (fileName.endsWith(".updates")) {
      return decodeURIComponent(fileName.slice(0, -".updates".length));
    }
    if (fileName.endsWith(".bin")) {
      return decodeURIComponent(fileName.slice(0, -".bin".length));
    }
  } catch {
    return null;
  }
  return null;
}

function countUpdateLogEntriesFromBuffer(buffer: Uint8Array): number {
  const source = Buffer.from(buffer);
  let entries = 0;
  let offset = 0;
  while (offset + 4 <= source.length) {
    const length = source.readUInt32BE(offset);
    offset += 4;
    if (offset + length > source.length) break;
    entries += 1;
    offset += length;
  }
  return entries;
}

async function statFileOrNull(filePath: string): Promise<{ size: number; mtimeMs: number } | null> {
  try {
    const stats = await fs.stat(filePath);
    return { size: stats.size, mtimeMs: stats.mtimeMs };
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

async function listPersistedDocNames(): Promise<Set<string>> {
  try {
    const entries = await fs.readdir(YJS_DIR);
    const names = new Set<string>();
    for (const entry of entries) {
      const docName = docNameFromPersistedFilename(entry);
      if (docName) names.add(docName);
    }
    return names;
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "ENOENT") {
      return new Set();
    }
    throw err;
  }
}

async function countPersistedUpdateLogEntries(docName: string): Promise<number> {
  try {
    const buf = await fs.readFile(docLogPath(docName));
    return countUpdateLogEntriesFromBuffer(new Uint8Array(buf));
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "ENOENT") {
      return 0;
    }
    throw err;
  }
}

const persistTimers = new Map<string, NodeJS.Timeout>();
const persistWrites = new Map<string, Promise<void>>();
const finalizingDocs = new Map<string, Promise<void>>();
const lastBootstrapPayloadBytes = new Map<string, number>();

function enqueuePersistTask(docName: string, task: () => Promise<void>): Promise<void> {
  const previous = persistWrites.get(docName) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(task)
    .finally(() => {
      if (persistWrites.get(docName) === next) {
        persistWrites.delete(docName);
      }
    });

  persistWrites.set(docName, next);
  return next;
}

function enqueueAppendUpdate(docName: string, update: Uint8Array): Promise<void> {
  return enqueuePersistTask(docName, async () => {
    const startedAt = highResNowMs();
    await appendPersistedUpdate(docName, update);
    recordServerDiagnostic({
      operation: "persist.append",
      status: "success",
      durationMs: elapsedHighResMs(startedAt),
      ids: {
        docName,
      },
      bytes: {
        payload: update.length,
      },
    });
  });
}

function enqueueCheckpointWrite(doc: WSSharedDoc, cause: string): Promise<void> {
  return enqueuePersistTask(doc.name, async () => {
    const startedAt = highResNowMs();
    const state = encodeDocState(doc, cause);
    await writePersistedState(doc.name, state);
    await clearPersistedUpdateLog(doc.name);
    recordServerDiagnostic({
      operation: "persist.flush",
      status: "success",
      durationMs: elapsedHighResMs(startedAt),
      ids: {
        docName: doc.name,
      },
      bytes: {
        payload: state.length,
      },
      cause,
    });
  });
}

async function flushPersistNow(doc: WSSharedDoc): Promise<void> {
  const pending = persistTimers.get(doc.name);
  if (pending) {
    clearTimeout(pending);
    persistTimers.delete(doc.name);
  }

  await enqueueCheckpointWrite(doc, "flush-now");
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
    void enqueueCheckpointWrite(doc, "debounced-checkpoint").catch((err) => {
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

function updateHandler(update: Uint8Array, origin: unknown, doc: WSSharedDoc): void {
  if (origin === SERVER_LOAD_ORIGIN) return;

  doc.updateGeneration += 1;
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, messageSync);
  syncProtocol.writeUpdate(encoder, update);
  const message = encoding.toUint8Array(encoder);
  doc.conns.forEach((_, conn) => send(doc, conn, message));
  void enqueueAppendUpdate(doc.name, update).catch((err) => {
    console.error("[Tabber] Failed to append Yjs update:", doc.name, err);
    recordServerDiagnostic({
      operation: "persist.append",
      status: "error",
      ids: {
        docName: doc.name,
      },
      detail: {
        message: err instanceof Error ? err.message : String(err),
      },
    });
  });
  schedulePersist(doc);
}

export class WSSharedDoc extends Y.Doc {
  name: string;
  conns: Map<any, Set<number>>;
  awareness: awarenessProtocol.Awareness;
  updateGeneration: number;

  constructor(name: string) {
    super({ gc: true });
    this.name = name;
    this.conns = new Map();
    this.updateGeneration = 0;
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

  const checkpoint = readPersistedCheckpointSync(docName);
  if (checkpoint) {
    Y.applyUpdate(doc, checkpoint, SERVER_LOAD_ORIGIN);
  }
  const updates = readPersistedUpdateLogSync(docName);
  for (const update of updates) {
    Y.applyUpdate(doc, update, SERVER_LOAD_ORIGIN);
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
      const checkpoint = await readPersistedCheckpoint(docName);
      const log = await readPersistedUpdateLog(docName);
      const startedAt = highResNowMs();
      const merged = mergePersistedUpdates(checkpoint, log.updates);
      recordServerDiagnostic({
        operation: "persist.merge",
        profileKey: "persist.merge.bootstrap",
        status: "success",
        durationMs: elapsedHighResMs(startedAt),
        ids: {
          docName,
        },
        bytes: {
          checkpoint: checkpoint?.length ?? 0,
          log: log.bytes,
          payload: merged?.length ?? 0,
        },
        counts: {
          updates: log.updates.length,
        },
        noOp: merged === null,
      });
      return merged;
    }
  );
}

async function getActivePersistedYjsUpdate(doc: WSSharedDoc): Promise<Uint8Array | null> {
  for (let attempt = 1; attempt <= ACTIVE_BOOTSTRAP_PERSISTED_ATTEMPTS; attempt += 1) {
    const observedGeneration = doc.updateGeneration;
    const pendingWrite = persistWrites.get(doc.name);
    if (pendingWrite) await pendingWrite.catch(() => undefined);

    const persisted = await getPersistedYjsUpdate(doc.name);
    const pendingAfterRead = persistWrites.get(doc.name);
    const persistedCoversActiveDoc = persisted ? persistedUpdateCoversDoc(persisted, doc) : false;
    if (doc.updateGeneration === observedGeneration && !pendingAfterRead && (!persisted || persistedCoversActiveDoc)) {
      if (persisted) {
        recordServerDiagnostic({
          operation: "bootstrap.load",
          profileKey: "bootstrap.load.active-doc-persisted",
          status: "success",
          cause: "active-persisted",
          ids: {
            docName: doc.name,
          },
          bytes: {
            payload: persisted.length,
          },
          counts: {
            connections: doc.conns.size,
            generation: doc.updateGeneration,
            attempt,
          },
        });
      }
      return persisted;
    }

    recordServerDiagnostic({
      operation: "bootstrap.load",
      profileKey: "bootstrap.load.active-doc-persisted-retry",
      status: "deferred",
      cause: "active-persisted-race",
      ids: {
        docName: doc.name,
      },
      counts: {
        observedGeneration,
        currentGeneration: doc.updateGeneration,
        pendingWrite: pendingAfterRead ? 1 : 0,
        stalePersisted: persisted && !persistedCoversActiveDoc ? 1 : 0,
        attempt,
      },
    });

    if (pendingAfterRead) await pendingAfterRead.catch(() => undefined);
  }

  return null;
}

export async function getLatestYjsUpdate(docName: string): Promise<Uint8Array | null> {
  const active = docs.get(docName);
  if (active) {
    const persisted = await getActivePersistedYjsUpdate(active);
    if (persisted) {
      lastBootstrapPayloadBytes.set(docName, persisted.length);
      return persisted;
    }

    const activeFallback = await profileServerDiagnosticStep(
      {
        operation: "bootstrap.load",
        profileKey: "bootstrap.load.active-doc-fallback",
        cause: "active-fallback",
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
      () => encodeDocState(active, "bootstrap-active-fallback")
    );
    lastBootstrapPayloadBytes.set(docName, activeFallback.length);
    return activeFallback;
  }

  await waitForDocFinalization(docName);

  const persisted = await getPersistedYjsUpdate(docName);
  lastBootstrapPayloadBytes.set(docName, persisted?.length ?? 0);
  return persisted;
}

export function getYjsActiveHealthStats(): YjsActiveHealthStats {
  let connections = 0;
  for (const doc of docs.values()) connections += doc.conns.size;
  return {
    activeDocuments: docs.size,
    connections,
  };
}

export async function getYjsHealthStats(options: { includeDocuments?: boolean } = {}): Promise<YjsHealthStats> {
  const persistedDocNames = await listPersistedDocNames();
  const docNames = new Set([...persistedDocNames, ...docs.keys()]);
  const now = Date.now();
  const documents: YjsDocumentHealthStats[] = [];

  for (const docName of docNames) {
    const activeDoc = docs.get(docName);
    const [checkpointStats, updateLogStats, updateLogEntries] = await Promise.all([
      statFileOrNull(docPath(docName)),
      statFileOrNull(docLogPath(docName)),
      countPersistedUpdateLogEntries(docName),
    ]);

    documents.push({
      docName,
      active: !!activeDoc,
      connections: activeDoc?.conns.size ?? 0,
      updateGeneration: activeDoc?.updateGeneration ?? 0,
      checkpointBytes: checkpointStats?.size ?? 0,
      updateLogBytes: updateLogStats?.size ?? 0,
      updateLogEntries,
      checkpointAgeMs: checkpointStats ? Math.max(0, now - checkpointStats.mtimeMs) : null,
      pendingPersist: persistWrites.has(docName),
      pendingCheckpoint: persistTimers.has(docName),
      finalizing: finalizingDocs.has(docName),
      lastBootstrapPayloadBytes: lastBootstrapPayloadBytes.get(docName) ?? null,
    });
  }

  documents.sort((left, right) => left.docName.localeCompare(right.docName));

  const health: YjsHealthStats = {
    activeDocuments: docs.size,
    connections: documents.reduce((total, doc) => total + doc.connections, 0),
    persistedDocuments: persistedDocNames.size,
    updateLogBytes: documents.reduce((total, doc) => total + doc.updateLogBytes, 0),
    updateLogEntries: documents.reduce((total, doc) => total + doc.updateLogEntries, 0),
  };

  if (options.includeDocuments) health.documents = documents;
  return health;
}
