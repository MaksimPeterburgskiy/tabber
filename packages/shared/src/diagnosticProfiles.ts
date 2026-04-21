import type {
  TabberDiagnosticsEventFields,
  TabberDiagnosticsNumericProfile,
  TabberDiagnosticsProfileSummary,
  TabberDiagnosticsStatus,
} from "./types";

export const TABBER_DIAGNOSTIC_PROFILE_VERSION = 1;
export const TABBER_DIAGNOSTIC_PROFILE_STATE_VERSION = 1;

const TABBER_DIAGNOSTIC_STATUSES: ReadonlySet<TabberDiagnosticsStatus> = new Set([
  "start",
  "success",
  "error",
  "scheduled",
  "deferred",
  "suppressed",
  "info",
]);
const TABBER_DIAGNOSTIC_COMPONENTS = new Set(["extension", "server"]);

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isDiagnosticsTimestamp(value: unknown): value is number {
  return isNonNegativeInteger(value);
}

function isDiagnosticsComponent(value: unknown): value is TabberDiagnosticsEventFields["component"] {
  return typeof value === "string" && TABBER_DIAGNOSTIC_COMPONENTS.has(value);
}

function isDiagnosticsStatus(value: unknown): value is TabberDiagnosticsStatus {
  return typeof value === "string" && TABBER_DIAGNOSTIC_STATUSES.has(value as TabberDiagnosticsStatus);
}

function numbersAreConsistent(left: number, right: number): boolean {
  const scale = Math.max(1, Math.abs(left), Math.abs(right));
  return Math.abs(left - right) <= Number.EPSILON * scale * 8;
}

function isDiagnosticScalar(
  value: unknown
): value is string | number | boolean | null {
  return value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function sanitizeDiagnosticScalarRecord(
  value: unknown
): Record<string, string | number | boolean | null> | undefined {
  if (!value || typeof value !== "object") return undefined;

  const sanitized: Record<string, string | number | boolean | null> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!isDiagnosticScalar(entry)) continue;
    sanitized[key] = entry;
  }

  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

function sanitizeDiagnosticNumericRecord(
  value: unknown
): Record<string, number> | undefined {
  if (!value || typeof value !== "object") return undefined;

  const sanitized: Record<string, number> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!isFiniteNumber(entry) || entry < 0) continue;
    sanitized[key] = entry;
  }

  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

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

function cloneNumericProfile(
  profile: TabberDiagnosticsNumericProfile | undefined
): TabberDiagnosticsNumericProfile | undefined {
  return profile
    ? {
        count: profile.count,
        total: profile.total,
        min: profile.min,
        max: profile.max,
        last: profile.last,
        average: profile.average,
      }
    : undefined;
}

function cloneNamedNumericProfiles(
  profiles: Record<string, TabberDiagnosticsNumericProfile> | undefined
): Record<string, TabberDiagnosticsNumericProfile> | undefined {
  if (!profiles) return undefined;

  const cloned: Record<string, TabberDiagnosticsNumericProfile> = {};
  for (const [key, profile] of Object.entries(profiles)) {
    const nextProfile = cloneNumericProfile(profile);
    if (nextProfile) {
      cloned[key] = nextProfile;
    }
  }

  return cloned;
}

function cloneDiagnosticProfileSummary(
  profile: TabberDiagnosticsProfileSummary
): TabberDiagnosticsProfileSummary {
  return {
    profileKey: profile.profileKey,
    operation: profile.operation,
    samples: profile.samples,
    noOpCount: profile.noOpCount,
    lastTimestamp: profile.lastTimestamp,
    statuses: { ...profile.statuses },
    durationMs: cloneNumericProfile(profile.durationMs),
    counts: cloneNamedNumericProfiles(profile.counts),
    bytes: cloneNamedNumericProfiles(profile.bytes),
  };
}

function applyDiagnosticEventToProfileSummary(
  current: TabberDiagnosticsProfileSummary | undefined,
  event: TabberDiagnosticsEventFields,
  profileKey: string
): TabberDiagnosticsProfileSummary {
  const statuses = { ...(current?.statuses ?? {}) };
  statuses[event.status] = (statuses[event.status] ?? 0) + 1;

  return {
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

function applyDiagnosticEventToProfilesInPlace(
  profiles: Record<string, TabberDiagnosticsProfileSummary>,
  event: TabberDiagnosticsEventFields
): void {
  const profileKey = event.profileKey ?? event.operation;
  profiles[profileKey] = applyDiagnosticEventToProfileSummary(profiles[profileKey], event, profileKey);
}

export function addDiagnosticEventToProfiles(
  profiles: Record<string, TabberDiagnosticsProfileSummary>,
  event: TabberDiagnosticsEventFields
): Record<string, TabberDiagnosticsProfileSummary> {
  const next = { ...profiles };
  applyDiagnosticEventToProfilesInPlace(next, event);
  return next;
}

export function buildDiagnosticProfiles(
  events: TabberDiagnosticsEventFields[]
): Record<string, TabberDiagnosticsProfileSummary> {
  const profiles: Record<string, TabberDiagnosticsProfileSummary> = {};

  for (const event of events) {
    applyDiagnosticEventToProfilesInPlace(profiles, event);
  }

  return profiles;
}

function isNumericProfile(value: unknown): value is TabberDiagnosticsNumericProfile {
  if (!value || typeof value !== "object") return false;

  const candidate = value as Partial<TabberDiagnosticsNumericProfile>;
  if (
    !isFiniteNumber(candidate.count) ||
    !Number.isInteger(candidate.count) ||
    candidate.count <= 0 ||
    !isFiniteNumber(candidate.total) ||
    !isFiniteNumber(candidate.min) ||
    !isFiniteNumber(candidate.max) ||
    !isFiniteNumber(candidate.last) ||
    !isFiniteNumber(candidate.average)
  ) {
    return false;
  }

  if (candidate.min > candidate.max || candidate.last < candidate.min || candidate.last > candidate.max) {
    return false;
  }

  if (candidate.total < candidate.min * candidate.count || candidate.total > candidate.max * candidate.count) {
    return false;
  }

  return numbersAreConsistent(candidate.average, candidate.total / candidate.count);
}

function getStatusSampleCount(
  statuses: Partial<Record<TabberDiagnosticsStatus, number>>
): number {
  return Object.values(statuses).reduce((total, count) => total + count, 0);
}

function numericProfileFitsSampleCount(
  profile: TabberDiagnosticsNumericProfile | undefined,
  samples: number
): boolean {
  return !profile || profile.count <= samples;
}

function namedNumericProfilesFitSampleCount(
  profiles: Record<string, TabberDiagnosticsNumericProfile> | undefined,
  samples: number
): boolean {
  if (!profiles) return true;

  return Object.values(profiles).every((profile) => numericProfileFitsSampleCount(profile, samples));
}

function sanitizeStoredStatuses(
  value: unknown
): Partial<Record<TabberDiagnosticsStatus, number>> | undefined {
  if (!value || typeof value !== "object") return undefined;

  const sanitized: Partial<Record<TabberDiagnosticsStatus, number>> = {};
  for (const [status, count] of Object.entries(value)) {
    if (!isDiagnosticsStatus(status)) continue;
    if (!isNonNegativeInteger(count)) continue;
    sanitized[status] = count;
  }

  return sanitized;
}

function sanitizeNamedNumericProfiles(
  value: unknown
): Record<string, TabberDiagnosticsNumericProfile> | undefined {
  if (!value || typeof value !== "object") return undefined;

  const sanitized: Record<string, TabberDiagnosticsNumericProfile> = {};
  for (const [key, profile] of Object.entries(value)) {
    if (!isNumericProfile(profile)) continue;
    sanitized[key] = cloneNumericProfile(profile)!;
  }

  return sanitized;
}

function sanitizeStoredDiagnosticProfileSummary(value: unknown): TabberDiagnosticsProfileSummary | undefined {
  if (!value || typeof value !== "object") return undefined;

  const candidate = value as Partial<TabberDiagnosticsProfileSummary>;
  if (
    typeof candidate.profileKey !== "string" ||
    typeof candidate.operation !== "string" ||
    !isNonNegativeInteger(candidate.samples) ||
    candidate.samples <= 0 ||
    !isNonNegativeInteger(candidate.noOpCount) ||
    !isNonNegativeInteger(candidate.lastTimestamp)
  ) {
    return undefined;
  }

  const statuses = sanitizeStoredStatuses(candidate.statuses);
  if (!statuses) {
    return undefined;
  }

  const durationMs = isNumericProfile(candidate.durationMs) ? cloneNumericProfile(candidate.durationMs) : undefined;
  const counts = sanitizeNamedNumericProfiles(candidate.counts);
  const bytes = sanitizeNamedNumericProfiles(candidate.bytes);
  const statusSamples = getStatusSampleCount(statuses);

  if (
    candidate.noOpCount > candidate.samples ||
    statusSamples !== candidate.samples ||
    !numericProfileFitsSampleCount(durationMs, candidate.samples) ||
    !namedNumericProfilesFitSampleCount(counts, candidate.samples) ||
    !namedNumericProfilesFitSampleCount(bytes, candidate.samples)
  ) {
    return undefined;
  }

  return {
    profileKey: candidate.profileKey,
    operation: candidate.operation,
    samples: candidate.samples,
    noOpCount: candidate.noOpCount,
    lastTimestamp: candidate.lastTimestamp,
    statuses,
    durationMs,
    counts,
    bytes,
  };
}

export function sanitizeDiagnosticEvent(
  value: unknown
): TabberDiagnosticsEventFields | undefined {
  if (!value || typeof value !== "object") return undefined;

  const candidate = value as Partial<TabberDiagnosticsEventFields>;
  if (
    typeof candidate.runId !== "string" ||
    !isDiagnosticsTimestamp(candidate.timestamp) ||
    !isDiagnosticsComponent(candidate.component) ||
    typeof candidate.operation !== "string" ||
    !isDiagnosticsStatus(candidate.status)
  ) {
    return undefined;
  }

  return {
    runId: candidate.runId,
    timestamp: candidate.timestamp,
    component: candidate.component,
    operation: candidate.operation,
    profileKey: typeof candidate.profileKey === "string" ? candidate.profileKey : undefined,
    status: candidate.status,
    durationMs:
      isFiniteNumber(candidate.durationMs) && candidate.durationMs >= 0
        ? candidate.durationMs
        : undefined,
    cause: typeof candidate.cause === "string" ? candidate.cause : undefined,
    ids: sanitizeDiagnosticScalarRecord(candidate.ids),
    counts: sanitizeDiagnosticNumericRecord(candidate.counts),
    bytes: sanitizeDiagnosticNumericRecord(candidate.bytes),
    noOp: candidate.noOp === true ? true : undefined,
    detail: sanitizeDiagnosticScalarRecord(candidate.detail),
  };
}

export function sanitizeDiagnosticEvents(
  values: unknown
): TabberDiagnosticsEventFields[] {
  if (!Array.isArray(values)) return [];

  const sanitized: TabberDiagnosticsEventFields[] = [];
  for (const value of values) {
    const event = sanitizeDiagnosticEvent(value);
    if (event) {
      sanitized.push(event);
    }
  }

  return sanitized;
}

function sanitizeStoredDiagnosticProfiles(
  profiles: unknown
): Record<string, TabberDiagnosticsProfileSummary> {
  if (!profiles || typeof profiles !== "object") return {};

  const sanitized: Record<string, TabberDiagnosticsProfileSummary> = {};
  for (const [profileKey, profile] of Object.entries(profiles)) {
    const sanitizedProfile = sanitizeStoredDiagnosticProfileSummary(profile);
    if (!sanitizedProfile) continue;
    if (sanitizedProfile.profileKey !== profileKey) continue;
    sanitized[profileKey] = sanitizedProfile;
  }

  return sanitized;
}

function restoreLegacyProfileSummary(
  profile: TabberDiagnosticsProfileSummary,
  events: TabberDiagnosticsEventFields[]
): TabberDiagnosticsProfileSummary {
  let restored = cloneDiagnosticProfileSummary(profile);
  const baselineTimestamp = profile.lastTimestamp;

  const laterEvents = events
    .filter((event) => {
      const eventProfileKey = event.profileKey ?? event.operation;
      return eventProfileKey === profile.profileKey && event.timestamp > baselineTimestamp;
    })
    .sort((left, right) => left.timestamp - right.timestamp);

  for (const event of laterEvents) {
    restored = applyDiagnosticEventToProfileSummary(restored, event, profile.profileKey);
  }

  return restored;
}

function storedNumericProfileCoversRetainedProfile(
  storedProfile: TabberDiagnosticsNumericProfile | undefined,
  rebuiltProfile: TabberDiagnosticsNumericProfile | undefined
): boolean {
  if (!rebuiltProfile) return true;
  if (!storedProfile) return false;

  return (
    storedProfile.count >= rebuiltProfile.count &&
    storedProfile.total >= rebuiltProfile.total &&
    storedProfile.min <= rebuiltProfile.min &&
    storedProfile.max >= rebuiltProfile.max &&
    storedProfile.last === rebuiltProfile.last
  );
}

function storedNamedNumericProfilesCoverRetainedProfiles(
  storedProfiles: Record<string, TabberDiagnosticsNumericProfile> | undefined,
  rebuiltProfiles: Record<string, TabberDiagnosticsNumericProfile> | undefined
): boolean {
  if (!rebuiltProfiles) return true;
  if (!storedProfiles) return false;

  for (const [key, rebuiltProfile] of Object.entries(rebuiltProfiles)) {
    if (!storedNumericProfileCoversRetainedProfile(storedProfiles[key], rebuiltProfile)) {
      return false;
    }
  }

  return true;
}

function storedProfileCoversRetainedProfile(
  storedProfile: TabberDiagnosticsProfileSummary | undefined,
  rebuiltProfile: TabberDiagnosticsProfileSummary,
  expectedLastTimestamp: number = rebuiltProfile.lastTimestamp
): boolean {
  if (!storedProfile) return false;
  if (storedProfile.profileKey !== rebuiltProfile.profileKey || storedProfile.operation !== rebuiltProfile.operation) {
    return false;
  }

  if (
    storedProfile.samples < rebuiltProfile.samples ||
    storedProfile.noOpCount < rebuiltProfile.noOpCount ||
    storedProfile.lastTimestamp !== expectedLastTimestamp
  ) {
    return false;
  }

  for (const [status, retainedCount] of Object.entries(rebuiltProfile.statuses)) {
    if ((storedProfile.statuses[status as TabberDiagnosticsStatus] ?? 0) < retainedCount) {
      return false;
    }
  }

  return (
    storedNumericProfileCoversRetainedProfile(storedProfile.durationMs, rebuiltProfile.durationMs) &&
    storedNamedNumericProfilesCoverRetainedProfiles(storedProfile.counts, rebuiltProfile.counts) &&
    storedNamedNumericProfilesCoverRetainedProfiles(storedProfile.bytes, rebuiltProfile.bytes)
  );
}

function storedProfilesCoverRetainedProfiles(
  storedProfiles: Record<string, TabberDiagnosticsProfileSummary>,
  rebuiltProfiles: Record<string, TabberDiagnosticsProfileSummary>
): boolean {
  for (const [profileKey, rebuiltProfile] of Object.entries(rebuiltProfiles)) {
    if (!storedProfileCoversRetainedProfile(storedProfiles[profileKey], rebuiltProfile)) {
      return false;
    }
  }

  return true;
}

function restoreCurrentProfileSummaries(
  storedProfiles: Record<string, TabberDiagnosticsProfileSummary>,
  rebuiltProfiles: Record<string, TabberDiagnosticsProfileSummary>
): Record<string, TabberDiagnosticsProfileSummary> {
  const restoredProfiles: Record<string, TabberDiagnosticsProfileSummary> = {};

  for (const [profileKey, storedProfile] of Object.entries(storedProfiles)) {
    if (!(profileKey in rebuiltProfiles)) {
      restoredProfiles[profileKey] = storedProfile;
    }
  }

  for (const [profileKey, rebuiltProfile] of Object.entries(rebuiltProfiles)) {
    restoredProfiles[profileKey] = storedProfileCoversRetainedProfile(storedProfiles[profileKey], rebuiltProfile)
      ? storedProfiles[profileKey]
      : rebuiltProfile;
  }

  return restoredProfiles;
}

function currentVersionStoredProfileLooksHealthy(
  storedProfile: TabberDiagnosticsProfileSummary | undefined,
  event: TabberDiagnosticsEventFields,
  expectedLastTimestamp: number
): boolean {
  if (!storedProfile) return false;

  if (
    storedProfile.operation !== event.operation ||
    storedProfile.lastTimestamp !== expectedLastTimestamp ||
    storedProfile.samples < 1 ||
    (storedProfile.statuses[event.status] ?? 0) < 1
  ) {
    return false;
  }

  if (event.noOp && storedProfile.noOpCount < 1) {
    return false;
  }

  if (
    typeof event.durationMs === "number" &&
    !storedNumericProfileCoversRetainedProfile(storedProfile.durationMs, updateNumericProfile(undefined, event.durationMs))
  ) {
    return false;
  }

  if (
    event.counts &&
    !storedNamedNumericProfilesCoverRetainedProfiles(
      storedProfile.counts,
      updateNamedNumericProfiles(undefined, event.counts)
    )
  ) {
    return false;
  }

  if (
    event.bytes &&
    !storedNamedNumericProfilesCoverRetainedProfiles(
      storedProfile.bytes,
      updateNamedNumericProfiles(undefined, event.bytes)
    )
  ) {
    return false;
  }

  return true;
}

function getLatestRetainedTimestampsByProfile(
  events: TabberDiagnosticsEventFields[]
): Record<string, number> {
  const latestTimestamps: Record<string, number> = {};

  for (const event of events) {
    const profileKey = event.profileKey ?? event.operation;
    latestTimestamps[profileKey] = event.timestamp;
  }

  return latestTimestamps;
}

function currentVersionStoredProfilesCoverRetainedEvents(
  params: Pick<Parameters<typeof restoreDiagnosticProfiles>[0], "events" | "droppedEvents">,
  storedProfiles: Record<string, TabberDiagnosticsProfileSummary>
): boolean {
  const retainedProfiles: Record<string, TabberDiagnosticsProfileSummary> = {};
  const latestRetainedTimestamps = getLatestRetainedTimestampsByProfile(params.events);

  for (const event of params.events) {
    const profileKey = event.profileKey ?? event.operation;
    const storedProfile = storedProfiles[profileKey];
    const expectedLastTimestamp = latestRetainedTimestamps[profileKey];
    if (
      typeof expectedLastTimestamp !== "number" ||
      !currentVersionStoredProfileLooksHealthy(storedProfile, event, expectedLastTimestamp)
    ) {
      return false;
    }

    retainedProfiles[profileKey] = applyDiagnosticEventToProfileSummary(
      retainedProfiles[profileKey],
      event,
      profileKey
    );

    if (
      !storedProfileCoversRetainedProfile(
        storedProfile,
        retainedProfiles[profileKey],
        expectedLastTimestamp
      )
    ) {
      return false;
    }
  }

  if ((params.droppedEvents ?? 0) <= 0) {
    return Object.keys(storedProfiles).length === Object.keys(retainedProfiles).length;
  }

  return true;
}

function canPreferCurrentVersionStoredProfiles(
  params: Pick<
    Parameters<typeof restoreDiagnosticProfiles>[0],
    "events" | "droppedEvents" | "mode" | "profileStateVersion" | "storedProfiles"
  >,
  storedProfiles: Record<string, TabberDiagnosticsProfileSummary>
): boolean {
  if (params.mode !== "prefer-current-version") {
    return false;
  }

  if (params.profileStateVersion !== TABBER_DIAGNOSTIC_PROFILE_STATE_VERSION) {
    return false;
  }

  const rawStoredProfiles = params.storedProfiles;
  if (!rawStoredProfiles || typeof rawStoredProfiles !== "object") {
    return Object.keys(storedProfiles).length === 0;
  }

  if (Object.keys(rawStoredProfiles).length !== Object.keys(storedProfiles).length) {
    return false;
  }

  const latestRetainedEvent = params.events.at(-1);
  if (!latestRetainedEvent) {
    return (params.droppedEvents ?? 0) > 0 || Object.keys(storedProfiles).length === 0;
  }

  return currentVersionStoredProfilesCoverRetainedEvents(params, storedProfiles);
}

export function restoreDiagnosticProfiles(params: {
  events: TabberDiagnosticsEventFields[];
  droppedEvents?: number;
  storedProfiles?: unknown;
  profileVersion?: number;
  profileStateVersion?: number;
  mode?: "full" | "prefer-current-version";
}): Record<string, TabberDiagnosticsProfileSummary> {
  const storedProfiles = sanitizeStoredDiagnosticProfiles(params.storedProfiles);
  const droppedEvents = params.droppedEvents ?? 0;

  if (params.profileVersion === TABBER_DIAGNOSTIC_PROFILE_VERSION) {
    if (canPreferCurrentVersionStoredProfiles(params, storedProfiles)) {
      return storedProfiles;
    }

    const rebuiltProfiles = buildDiagnosticProfiles(params.events);

    if (droppedEvents <= 0) {
      return rebuiltProfiles;
    }

    if (storedProfilesCoverRetainedProfiles(storedProfiles, rebuiltProfiles)) {
      return storedProfiles;
    }

    return restoreCurrentProfileSummaries(storedProfiles, rebuiltProfiles);
  }

  const rebuiltProfiles = buildDiagnosticProfiles(params.events);

  if (droppedEvents <= 0) {
    return rebuiltProfiles;
  }

  const mergedProfiles: Record<string, TabberDiagnosticsProfileSummary> = {};
  const allProfileKeys = new Set([...Object.keys(storedProfiles), ...Object.keys(rebuiltProfiles)]);

  for (const profileKey of allProfileKeys) {
    const storedProfile = storedProfiles[profileKey];
    if (!storedProfile) {
      const rebuiltProfile = rebuiltProfiles[profileKey];
      if (rebuiltProfile) {
        mergedProfiles[profileKey] = rebuiltProfile;
      }
      continue;
    }

    mergedProfiles[profileKey] = restoreLegacyProfileSummary(storedProfile, params.events);
  }

  return mergedProfiles;
}
