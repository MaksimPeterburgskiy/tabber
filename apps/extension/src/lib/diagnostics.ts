import { addDiagnosticEventToProfiles, buildDiagnosticProfiles, highResNowMs } from "@tabber/shared";
import type { TabberDiagnosticsEventFields, TabberDiagnosticsSnapshot } from "@tabber/shared";

const DIAGNOSTICS_STORAGE_KEY = "tabber:diagnostics";
const MAX_EVENTS = 400;
const TEST_HOOKS_ENABLED = import.meta.env.VITE_TABBER_ENABLE_TEST_HOOKS === "1";
export const TABBER_INTERNAL_RECORD_DIAGNOSTIC_MESSAGE_TYPE = "tabber:internal:diagnostics:record";

export type ExtensionDiagnosticEventInput =
  Omit<TabberDiagnosticsEventFields, "component" | "runId" | "timestamp"> &
  Partial<Pick<TabberDiagnosticsEventFields, "runId" | "timestamp">>;

export interface TabberInternalRecordDiagnosticMessage {
  type: typeof TABBER_INTERNAL_RECORD_DIAGNOSTIC_MESSAGE_TYPE;
  event: ExtensionDiagnosticEventInput;
}

type StorageAreaLike = Pick<Browser.storage.StorageArea, "get" | "set">;

function getStorageArea(): StorageAreaLike {
  const sessionArea = (browser.storage as unknown as {
    session?: Browser.storage.StorageArea;
  }).session;
  return sessionArea ?? browser.storage.local;
}

function createEmptySnapshot(runId: string | null = null): TabberDiagnosticsSnapshot {
  return {
    enabled: TEST_HOOKS_ENABLED,
    runId,
    updatedAt: Date.now(),
    droppedEvents: 0,
    counters: {},
    events: [],
    profiles: {},
  };
}

let updateQueue: Promise<void> = Promise.resolve();

async function runSerializedSnapshotOperation<T>(operation: () => Promise<T>): Promise<T> {
  const resultPromise = updateQueue.catch(() => undefined).then(operation);
  updateQueue = resultPromise.then(
    () => undefined,
    () => undefined
  );
  return resultPromise;
}

async function readSnapshot(): Promise<TabberDiagnosticsSnapshot> {
  if (!TEST_HOOKS_ENABLED) return createEmptySnapshot();

  const storageArea = getStorageArea();
  const raw = await storageArea.get(DIAGNOSTICS_STORAGE_KEY);
  const value = raw[DIAGNOSTICS_STORAGE_KEY];

  if (!value || typeof value !== "object") {
    return createEmptySnapshot();
  }

  const snapshot = value as Partial<TabberDiagnosticsSnapshot>;
  return {
    enabled: TEST_HOOKS_ENABLED,
    runId: typeof snapshot.runId === "string" ? snapshot.runId : null,
    updatedAt: typeof snapshot.updatedAt === "number" ? snapshot.updatedAt : Date.now(),
    droppedEvents: typeof snapshot.droppedEvents === "number" ? snapshot.droppedEvents : 0,
    counters: snapshot.counters && typeof snapshot.counters === "object" ? snapshot.counters : {},
    events: Array.isArray(snapshot.events) ? snapshot.events : [],
    profiles:
      snapshot.profiles && typeof snapshot.profiles === "object"
        ? (snapshot.profiles as TabberDiagnosticsSnapshot["profiles"])
        : buildDiagnosticProfiles(Array.isArray(snapshot.events) ? snapshot.events : []),
  };
}

async function writeSnapshot(snapshot: TabberDiagnosticsSnapshot): Promise<void> {
  if (!TEST_HOOKS_ENABLED) return;
  const storageArea = getStorageArea();
  await storageArea.set({
    [DIAGNOSTICS_STORAGE_KEY]: {
      ...snapshot,
      enabled: true,
      updatedAt: Date.now(),
    } satisfies TabberDiagnosticsSnapshot,
  });
}

function bumpCounter(counters: Record<string, number>, key: string): void {
  counters[key] = (counters[key] ?? 0) + 1;
}

function isServiceWorkerContext(): boolean {
  return typeof window === "undefined" && typeof document === "undefined";
}

async function updateSnapshot(
  updater: (snapshot: TabberDiagnosticsSnapshot) => TabberDiagnosticsSnapshot | Promise<TabberDiagnosticsSnapshot>
): Promise<void> {
  if (!TEST_HOOKS_ENABLED) return;

  await runSerializedSnapshotOperation(async () => {
      const snapshot = await readSnapshot();
      const next = await updater(snapshot);
      await writeSnapshot(next);
    });
}

export function areExtensionTestHooksEnabled(): boolean {
  return TEST_HOOKS_ENABLED;
}

export async function startExtensionDiagnostics(runId: string): Promise<TabberDiagnosticsSnapshot> {
  if (!TEST_HOOKS_ENABLED) return createEmptySnapshot(runId);

  return runSerializedSnapshotOperation(async () => {
    const snapshot = createEmptySnapshot(runId);
    await writeSnapshot(snapshot);
    return snapshot;
  });
}

export async function resetExtensionDiagnostics(): Promise<TabberDiagnosticsSnapshot> {
  if (!TEST_HOOKS_ENABLED) return createEmptySnapshot();

  return runSerializedSnapshotOperation(async () => {
    const current = await readSnapshot();
    const next = createEmptySnapshot(current.runId);
    await writeSnapshot(next);
    return next;
  });
}

export async function recordExtensionDiagnosticLocally(event: ExtensionDiagnosticEventInput): Promise<void> {
  if (!TEST_HOOKS_ENABLED) return;

  await updateSnapshot((snapshot) => {
    const runId = event.runId ?? snapshot.runId ?? "extension-local";
    const nextEvent: TabberDiagnosticsEventFields = {
      ...event,
      runId,
      timestamp: event.timestamp ?? Date.now(),
      component: "extension",
    };

    const events = snapshot.events.slice();
    let droppedEvents = snapshot.droppedEvents;
    if (events.length >= MAX_EVENTS) {
      events.shift();
      droppedEvents += 1;
    }
    events.push(nextEvent);

    const counters = { ...snapshot.counters };
    bumpCounter(counters, `${nextEvent.operation}:${nextEvent.status}`);
    if (nextEvent.noOp) {
      bumpCounter(counters, `${nextEvent.operation}:no-op`);
    }

    return {
      enabled: true,
      runId,
      updatedAt: Date.now(),
      droppedEvents,
      counters,
      events,
      profiles: addDiagnosticEventToProfiles(snapshot.profiles, nextEvent),
    };
  });
}

export async function recordExtensionDiagnostic(event: ExtensionDiagnosticEventInput): Promise<void> {
  if (!TEST_HOOKS_ENABLED) return;

  if (isServiceWorkerContext()) {
    await recordExtensionDiagnosticLocally(event);
    return;
  }

  try {
    await browser.runtime.sendMessage({
      type: TABBER_INTERNAL_RECORD_DIAGNOSTIC_MESSAGE_TYPE,
      event,
    } satisfies TabberInternalRecordDiagnosticMessage);
  } catch {
    // Fall back to a local write when runtime messaging is unavailable.
    await recordExtensionDiagnosticLocally(event);
  }
}

export async function exportExtensionDiagnostics(): Promise<TabberDiagnosticsSnapshot> {
  await updateQueue.catch(() => undefined);
  return readSnapshot();
}

function mergeDetail(
  base: Record<string, string | number | boolean | null> | undefined,
  extra: Record<string, string | number | boolean | null> | undefined
): Record<string, string | number | boolean | null> | undefined {
  if (!base && !extra) return undefined;
  return {
    ...(base ?? {}),
    ...(extra ?? {}),
  };
}

export async function profileExtensionDiagnosticStep<T>(
  event: Omit<ExtensionDiagnosticEventInput, "status" | "durationMs"> & {
    onSuccess?: (result: T) => Partial<Omit<ExtensionDiagnosticEventInput, "status" | "durationMs">>;
    onError?: (error: unknown) => Partial<Omit<ExtensionDiagnosticEventInput, "status" | "durationMs">>;
  },
  run: () => Promise<T> | T
): Promise<T> {
  const { onSuccess, onError, ...baseEvent } = event;
  const startedAt = highResNowMs();

  try {
    const result = await run();
    const successFields = onSuccess?.(result);
    await recordExtensionDiagnostic({
      ...baseEvent,
      ...successFields,
      detail: mergeDetail(baseEvent.detail, successFields?.detail),
      status: "success",
      durationMs: highResNowMs() - startedAt,
    });
    return result;
  } catch (error) {
    const errorFields = onError?.(error);
    await recordExtensionDiagnostic({
      ...baseEvent,
      ...errorFields,
      detail: mergeDetail(errorFields?.detail, {
        message: error instanceof Error ? error.message : String(error),
      }),
      status: "error",
      durationMs: highResNowMs() - startedAt,
    });
    throw error;
  }
}
