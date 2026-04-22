export type TabberDiagnosticsComponent = "extension" | "server";

export type TabberDiagnosticsStatus =
  | "start"
  | "success"
  | "error"
  | "scheduled"
  | "deferred"
  | "suppressed"
  | "info";

export interface TabberDiagnosticsEventFields {
  runId: string;
  timestamp: number;
  component: TabberDiagnosticsComponent;
  operation: string;
  profileKey?: string;
  status: TabberDiagnosticsStatus;
  durationMs?: number;
  cause?: string;
  ids?: Record<string, string | number | boolean | null>;
  counts?: Record<string, number>;
  bytes?: Record<string, number>;
  noOp?: boolean;
  detail?: Record<string, string | number | boolean | null>;
}

export interface TabberDiagnosticsNumericProfile {
  count: number;
  total: number;
  min: number;
  max: number;
  last: number;
  average: number;
}

export interface TabberDiagnosticsProfileSummary {
  profileKey: string;
  operation: string;
  samples: number;
  noOpCount: number;
  lastTimestamp: number;
  statuses: Partial<Record<TabberDiagnosticsStatus, number>>;
  durationMs?: TabberDiagnosticsNumericProfile;
  counts?: Record<string, TabberDiagnosticsNumericProfile>;
  bytes?: Record<string, TabberDiagnosticsNumericProfile>;
}

export interface TabberDiagnosticsSnapshot {
  enabled: boolean;
  runId: string | null;
  updatedAt: number;
  droppedEvents: number;
  counters: Record<string, number>;
  events: TabberDiagnosticsEventFields[];
  profileVersion?: number;
  profileStateVersion?: number;
  profiles: Record<string, TabberDiagnosticsProfileSummary>;
}

export interface TabberSyncBaselineThresholds {
  localReconcileP95Ms?: number;
  convergenceP95Ms?: number;
  reconnectVisibleMs?: number;
  maxApplyPassesPerRemoteChange?: number;
}

export interface TabberSyncBaselineScenarioDefinition {
  name: string;
  description: string;
  tags: string[];
  thresholds?: TabberSyncBaselineThresholds;
}

export interface TabberSyncBaselineScenarioArtifact {
  name: string;
  startedAt: number;
  finishedAt: number;
  status: "passed" | "failed";
  thresholds?: TabberSyncBaselineThresholds;
  metrics: Record<string, number>;
  notes?: string[];
}

export interface TabberSyncBaselineRunArtifact {
  schemaVersion: 1;
  runId: string;
  recordedAt: number;
  worktreeName: string;
  scenario: TabberSyncBaselineScenarioArtifact;
  extension: Record<string, TabberDiagnosticsSnapshot>;
  server?: TabberDiagnosticsSnapshot;
}
