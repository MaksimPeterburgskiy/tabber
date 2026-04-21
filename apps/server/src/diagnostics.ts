import { buildDiagnosticProfiles } from "@tabber/shared";
import type { TabberDiagnosticsEventFields, TabberDiagnosticsSnapshot } from "@tabber/shared";

const TEST_HOOKS_ENABLED = process.env.TABBER_ENABLE_TEST_HOOKS === "1";
const MAX_EVENTS = 600;

const state: TabberDiagnosticsSnapshot = {
  enabled: TEST_HOOKS_ENABLED,
  runId: process.env.TABBER_DIAGNOSTICS_RUN_ID ?? null,
  updatedAt: Date.now(),
  droppedEvents: 0,
  counters: {},
  events: [],
  profiles: {},
};

function bumpCounter(key: string): void {
  state.counters[key] = (state.counters[key] ?? 0) + 1;
}

export function areServerTestHooksEnabled(): boolean {
  return TEST_HOOKS_ENABLED;
}

export function recordServerDiagnostic(
  event: Omit<TabberDiagnosticsEventFields, "component" | "runId" | "timestamp"> &
    Partial<Pick<TabberDiagnosticsEventFields, "runId" | "timestamp">>
): void {
  if (!TEST_HOOKS_ENABLED) return;

  const nextEvent: TabberDiagnosticsEventFields = {
    ...event,
    component: "server",
    runId: event.runId ?? state.runId ?? "server-local",
    timestamp: event.timestamp ?? Date.now(),
  };

  if (state.events.length >= MAX_EVENTS) {
    state.events.shift();
    state.droppedEvents += 1;
  }
  state.events.push(nextEvent);
  state.updatedAt = Date.now();
  state.runId = nextEvent.runId;
  state.profiles = buildDiagnosticProfiles(state.events);

  bumpCounter(`${nextEvent.operation}:${nextEvent.status}`);
  if (nextEvent.noOp) {
    bumpCounter(`${nextEvent.operation}:no-op`);
  }
}

export function getServerDiagnosticsSnapshot(): TabberDiagnosticsSnapshot {
  return {
    enabled: state.enabled,
    runId: state.runId,
    updatedAt: state.updatedAt,
    droppedEvents: state.droppedEvents,
    counters: { ...state.counters },
    events: state.events.slice(),
    profiles: { ...state.profiles },
  };
}

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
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

export function profileServerDiagnosticStep<T>(
  event: Omit<TabberDiagnosticsEventFields, "component" | "runId" | "timestamp" | "status" | "durationMs"> & {
    onSuccess?: (
      result: T
    ) => Partial<Omit<TabberDiagnosticsEventFields, "component" | "runId" | "timestamp" | "status" | "durationMs">>;
    onError?: (
      error: unknown
    ) => Partial<Omit<TabberDiagnosticsEventFields, "component" | "runId" | "timestamp" | "status" | "durationMs">>;
  },
  run: () => Promise<T> | T
): Promise<T> {
  const startedAt = nowMs();

  const emitError = (error: unknown): never => {
    const errorFields = event.onError?.(error);
    recordServerDiagnostic({
      ...event,
      ...errorFields,
      detail: mergeDetail(errorFields?.detail, {
        message: error instanceof Error ? error.message : String(error),
      }),
      status: "error",
      durationMs: nowMs() - startedAt,
    });
    throw error;
  };

  try {
    const result = run();
    if (result instanceof Promise) {
      return result
        .then((value) => {
          const successFields = event.onSuccess?.(value);
          recordServerDiagnostic({
            ...event,
            ...successFields,
            detail: mergeDetail(event.detail, successFields?.detail),
            status: "success",
            durationMs: nowMs() - startedAt,
          });
          return value;
        })
        .catch((error) => emitError(error));
    }

    const successFields = event.onSuccess?.(result);
    recordServerDiagnostic({
      ...event,
      ...successFields,
      detail: mergeDetail(event.detail, successFields?.detail),
      status: "success",
      durationMs: nowMs() - startedAt,
    });
    return Promise.resolve(result);
  } catch (error) {
    return Promise.reject(emitError(error));
  }
}
