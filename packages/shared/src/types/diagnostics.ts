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
  status: TabberDiagnosticsStatus;
  durationMs?: number;
  cause?: string;
  ids?: Record<string, string | number | boolean | null>;
  counts?: Record<string, number>;
  bytes?: Record<string, number>;
  noOp?: boolean;
  detail?: Record<string, string | number | boolean | null>;
}

export interface TabberDiagnosticsSnapshot {
  enabled: boolean;
  runId: string | null;
  updatedAt: number;
  droppedEvents: number;
  counters: Record<string, number>;
  events: TabberDiagnosticsEventFields[];
}

export interface TabberPhase4BThresholds {
  localReconcileP95Ms?: number;
  convergenceP95Ms?: number;
  reconnectVisibleMs?: number;
  maxApplyPassesPerRemoteChange?: number;
}

export interface TabberPhase4BScenarioDefinition {
  name: string;
  description: string;
  tags: string[];
  thresholds?: TabberPhase4BThresholds;
}

export interface TabberPhase4BScenarioArtifact {
  name: string;
  startedAt: number;
  finishedAt: number;
  status: "passed" | "failed";
  thresholds?: TabberPhase4BThresholds;
  metrics: Record<string, number>;
  notes?: string[];
}

export interface TabberPhase4BRunArtifact {
  schemaVersion: 1;
  runId: string;
  recordedAt: number;
  worktreeName: string;
  scenario: TabberPhase4BScenarioArtifact;
  extension: Record<string, TabberDiagnosticsSnapshot>;
  server?: TabberDiagnosticsSnapshot;
}
