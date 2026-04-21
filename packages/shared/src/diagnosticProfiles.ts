import type {
  TabberDiagnosticsEventFields,
  TabberDiagnosticsNumericProfile,
  TabberDiagnosticsProfileSummary,
} from "./types";

function updateNumericProfile(
  current: TabberDiagnosticsNumericProfile | undefined,
  value: number
): TabberDiagnosticsNumericProfile {
  if (!Number.isFinite(value)) {
    return (
      current ?? {
        count: 0,
        total: 0,
        min: 0,
        max: 0,
        last: 0,
        average: 0,
      }
    );
  }

  const count = (current?.count ?? 0) + 1;
  const total = (current?.total ?? 0) + value;
  const min = current ? Math.min(current.min, value) : value;
  const max = current ? Math.max(current.max, value) : value;

  return {
    count,
    total,
    min,
    max,
    last: value,
    average: total / count,
  };
}

function updateNamedNumericProfiles(
  current: Record<string, TabberDiagnosticsNumericProfile> | undefined,
  values: Record<string, number> | undefined
): Record<string, TabberDiagnosticsNumericProfile> | undefined {
  if (!values) return current;

  const next = { ...(current ?? {}) };
  let changed = false;
  for (const [key, value] of Object.entries(values)) {
    next[key] = updateNumericProfile(next[key], value);
    changed = true;
  }

  return changed ? next : current;
}

function applyDiagnosticEventToProfilesInPlace(
  profiles: Record<string, TabberDiagnosticsProfileSummary>,
  event: TabberDiagnosticsEventFields
): void {
  const profileKey = event.profileKey ?? event.operation;
  const current = profiles[profileKey];
  const statuses = { ...(current?.statuses ?? {}) };
  statuses[event.status] = (statuses[event.status] ?? 0) + 1;

  profiles[profileKey] = {
    profileKey,
    operation: event.operation,
    samples: (current?.samples ?? 0) + 1,
    noOpCount: (current?.noOpCount ?? 0) + (event.noOp ? 1 : 0),
    lastTimestamp: event.timestamp,
    statuses,
    durationMs:
      typeof event.durationMs === "number"
        ? updateNumericProfile(current?.durationMs, event.durationMs)
        : current?.durationMs,
    counts: updateNamedNumericProfiles(current?.counts, event.counts),
    bytes: updateNamedNumericProfiles(current?.bytes, event.bytes),
  };
}

export function addDiagnosticEventToProfiles(
  profiles: Record<string, TabberDiagnosticsProfileSummary>,
  event: TabberDiagnosticsEventFields
): Record<string, TabberDiagnosticsProfileSummary> {
  const next = { ...profiles };
  applyDiagnosticEventToProfilesInPlace(next, event);
  return next;
}

export function buildDiagnosticProfiles(events: TabberDiagnosticsEventFields[]): Record<string, TabberDiagnosticsProfileSummary> {
  const profiles: Record<string, TabberDiagnosticsProfileSummary> = {};

  for (const event of events) {
    applyDiagnosticEventToProfilesInPlace(profiles, event);
  }

  return profiles;
}
