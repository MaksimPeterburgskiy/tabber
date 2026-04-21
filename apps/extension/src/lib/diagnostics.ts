import {
  TABBER_DIAGNOSTIC_PROFILE_VERSION,
  TABBER_DIAGNOSTIC_PROFILE_STATE_VERSION,
  addDiagnosticEventToProfiles,
  elapsedHighResMs,
  highResNowMs,
  restoreDiagnosticProfiles,
  sanitizeDiagnosticEvents,
} from "@tabber/shared";
import type { TabberDiagnosticsEventFields, TabberDiagnosticsSnapshot } from "@tabber/shared";

const DIAGNOSTICS_STORAGE_KEY = "tabber:diagnostics";
const DIAGNOSTICS_STORAGE_LOCK_NAME = "tabber:diagnostics:snapshot";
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
type LockManagerLike = {
  request<T>(name: string, callback: () => Promise<T> | T): Promise<T>;
};

function sanitizeDiagnosticCounters(value: unknown): Record<string, number> {
  if (!value || typeof value !== "object") {
    return {};
  }

  const sanitized: Record<string, number> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "number" || !Number.isFinite(entry) || !Number.isInteger(entry) || entry < 0) {
      continue;
    }
    sanitized[key] = entry;
  }

  return sanitized;
}

function sanitizeDroppedEvents(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0 ? value : 0;
}

function sanitizeUpdatedAt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0 ? value : fallback;
}

function sanitizePersistedDiagnosticEvents(value: unknown): Pick<TabberDiagnosticsSnapshot, "events" | "droppedEvents"> {
  if (!Array.isArray(value)) {
    return {
      events: [],
      droppedEvents: 0,
    };
  }

  const events = sanitizeDiagnosticEvents(value);
  return {
    events,
    droppedEvents: value.length - events.length,
  };
}

function clampDiagnosticEventsWindow(
  events: TabberDiagnosticsEventFields[],
  droppedEvents: number
): Pick<TabberDiagnosticsSnapshot, "events" | "droppedEvents"> {
  if (events.length <= MAX_EVENTS) {
    return { events, droppedEvents };
  }

  const overflow = events.length - MAX_EVENTS;
  return {
    events: events.slice(-MAX_EVENTS),
    droppedEvents: droppedEvents + overflow,
  };
}

function arePlainSnapshotValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) {
    return true;
  }

  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }

    return left.every((entry, index) => arePlainSnapshotValuesEqual(entry, right[index]));
  }

  if (!left || !right || typeof left !== "object" || typeof right !== "object") {
    return false;
  }

  const leftEntries = Object.entries(left);
  const rightEntries = Object.entries(right);
  if (leftEntries.length !== rightEntries.length) {
    return false;
  }

  for (const [key, value] of leftEntries) {
    if (!(key in right)) {
      return false;
    }
    if (!arePlainSnapshotValuesEqual(value, (right as Record<string, unknown>)[key])) {
      return false;
    }
  }

  return true;
}

function shouldRepairPersistedSnapshot(
  snapshot: Partial<TabberDiagnosticsSnapshot>,
  normalizedSnapshot: TabberDiagnosticsSnapshot
): boolean {
  return !arePlainSnapshotValuesEqual(
    {
      enabled: snapshot.enabled,
      runId: snapshot.runId,
      updatedAt: snapshot.updatedAt,
      droppedEvents: snapshot.droppedEvents,
      counters: snapshot.counters,
      events: snapshot.events,
      profileVersion: snapshot.profileVersion,
      profileStateVersion: snapshot.profileStateVersion,
      profiles: snapshot.profiles,
    },
    normalizedSnapshot
  );
}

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
    profileVersion: TABBER_DIAGNOSTIC_PROFILE_VERSION,
    profileStateVersion: TABBER_DIAGNOSTIC_PROFILE_STATE_VERSION,
    profiles: {},
  };
}

let updateQueue: Promise<void> = Promise.resolve();

function logExtensionDiagnosticFailure(error: unknown): void {
  console.warn(
    "[Tabber] Failed to record extension diagnostic:",
    error instanceof Error ? error.message : String(error)
  );
}

async function bestEffortExtensionDiagnosticWrite(write: () => Promise<void>): Promise<void> {
  try {
    await write();
  } catch (error) {
    logExtensionDiagnosticFailure(error);
  }
}

async function runSerializedSnapshotOperation<T>(operation: () => Promise<T>): Promise<T> {
  const resultPromise = updateQueue.catch(() => undefined).then(operation);
  updateQueue = resultPromise.then(
    () => undefined,
    () => undefined
  );
  return resultPromise;
}

function getLockManager(): LockManagerLike | undefined {
  const navigatorLike = globalThis as typeof globalThis & {
    navigator?: {
      locks?: LockManagerLike;
    };
  };
  return navigatorLike.navigator?.locks;
}

async function runSharedSnapshotOperation<T>(operation: () => Promise<T>): Promise<T> {
  return runSerializedSnapshotOperation(async () => {
    const lockManager = getLockManager();
    if (!lockManager) {
      return operation();
    }

    return lockManager.request(DIAGNOSTICS_STORAGE_LOCK_NAME, operation);
  });
}

async function readSnapshot(options?: {
  restoreMode?: "full" | "prefer-current-version";
  repairPersistedSnapshot?: boolean;
}): Promise<TabberDiagnosticsSnapshot> {
  if (!TEST_HOOKS_ENABLED) return createEmptySnapshot();

  const storageArea = getStorageArea();
  const raw = await storageArea.get(DIAGNOSTICS_STORAGE_KEY);
  const value = raw[DIAGNOSTICS_STORAGE_KEY];

  if (value === undefined) {
    return createEmptySnapshot();
  }

  if (!value || typeof value !== "object") {
    const emptySnapshot = createEmptySnapshot();
    if (options?.repairPersistedSnapshot === true) {
      await writeSnapshot(emptySnapshot);
    }
    return emptySnapshot;
  }

  const snapshot = value as Partial<TabberDiagnosticsSnapshot>;
  const fallbackUpdatedAt = Date.now();
  const { events: sanitizedEvents, droppedEvents: malformedDroppedEvents } = sanitizePersistedDiagnosticEvents(
    snapshot.events
  );
  const sanitizedDroppedEvents = sanitizeDroppedEvents(snapshot.droppedEvents);
  const { events, droppedEvents } = clampDiagnosticEventsWindow(
    sanitizedEvents,
    sanitizedDroppedEvents + malformedDroppedEvents
  );
  const normalizedSnapshot = {
    enabled: TEST_HOOKS_ENABLED,
    runId: typeof snapshot.runId === "string" ? snapshot.runId : null,
    updatedAt: sanitizeUpdatedAt(snapshot.updatedAt, fallbackUpdatedAt),
    droppedEvents,
    counters: sanitizeDiagnosticCounters(snapshot.counters),
    events,
    profileVersion: TABBER_DIAGNOSTIC_PROFILE_VERSION,
    profileStateVersion: TABBER_DIAGNOSTIC_PROFILE_STATE_VERSION,
    profiles: restoreDiagnosticProfiles({
      events,
      droppedEvents,
      storedProfiles: snapshot.profiles,
      profileVersion: snapshot.profileVersion,
      profileStateVersion: snapshot.profileStateVersion,
      mode: options?.restoreMode,
    }),
  };

  if (options?.repairPersistedSnapshot === true && shouldRepairPersistedSnapshot(snapshot, normalizedSnapshot)) {
    await writeSnapshot(normalizedSnapshot);
  }

  return normalizedSnapshot;
}

async function writeSnapshot(snapshot: TabberDiagnosticsSnapshot): Promise<void> {
  if (!TEST_HOOKS_ENABLED) return;
  const storageArea = getStorageArea();
  await storageArea.set({
    [DIAGNOSTICS_STORAGE_KEY]: {
      ...snapshot,
      enabled: true,
      profileVersion: TABBER_DIAGNOSTIC_PROFILE_VERSION,
      profileStateVersion: TABBER_DIAGNOSTIC_PROFILE_STATE_VERSION,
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

  await runSharedSnapshotOperation(async () => {
    const snapshot = await readSnapshot({
      // Keep the common append path incremental when the stored profile version is current.
      restoreMode: "prefer-current-version",
    });
    const next = await updater(snapshot);
    await writeSnapshot(next);
  });
}

export function areExtensionTestHooksEnabled(): boolean {
  return TEST_HOOKS_ENABLED;
}

export async function startExtensionDiagnostics(runId: string): Promise<TabberDiagnosticsSnapshot> {
  if (!TEST_HOOKS_ENABLED) return createEmptySnapshot(runId);

  return runSharedSnapshotOperation(async () => {
    const snapshot = createEmptySnapshot(runId);
    await writeSnapshot(snapshot);
    return snapshot;
  });
}

export async function resetExtensionDiagnostics(): Promise<TabberDiagnosticsSnapshot> {
  if (!TEST_HOOKS_ENABLED) return createEmptySnapshot();

  return runSharedSnapshotOperation(async () => {
    const current = await readSnapshot();
    const next = createEmptySnapshot(current.runId);
    await writeSnapshot(next);
    return next;
  });
}

export async function recordExtensionDiagnosticLocally(event: ExtensionDiagnosticEventInput): Promise<void> {
  if (!TEST_HOOKS_ENABLED) return;

  await bestEffortExtensionDiagnosticWrite(() =>
    updateSnapshot((snapshot) => {
      const runId = event.runId ?? snapshot.runId ?? "extension-local";
      const nextEvent: TabberDiagnosticsEventFields = {
        ...event,
        runId,
        timestamp: event.timestamp ?? Date.now(),
        component: "extension",
      };

      const { events, droppedEvents } = clampDiagnosticEventsWindow(
        [...snapshot.events, nextEvent],
        snapshot.droppedEvents
      );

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
    })
  );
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
  } catch (error) {
    logExtensionDiagnosticFailure(error);
    // Fall back to a local write when runtime messaging is unavailable.
    await recordExtensionDiagnosticLocally(event);
  }
}

export async function exportExtensionDiagnostics(): Promise<TabberDiagnosticsSnapshot> {
  await updateQueue.catch(() => undefined);
  return runSharedSnapshotOperation(() =>
    readSnapshot({
      repairPersistedSnapshot: true,
    })
  );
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
      durationMs: elapsedHighResMs(startedAt),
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
      durationMs: elapsedHighResMs(startedAt),
    });
    throw error;
  }
}
