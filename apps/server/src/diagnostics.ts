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
  };
}
