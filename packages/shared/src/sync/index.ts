// Sync protocol types and message envelopes

export type SyncMessageType =
  | "sync_request"
  | "sync_response"
  | "sync_update"
  | "sync_ack"
  | "error";

export interface SyncEnvelope<T = unknown> {
  type: SyncMessageType;
  messageId: string;
  timestamp: number;
  payload: T;
}

export interface SyncRequest {
  workspaceId: string;
  since?: number;
}

export interface SyncUpdate {
  workspaceId: string;
  changes: SyncChange[];
}

export interface SyncChange {
  entity: "workspace" | "group" | "tab";
  action: "create" | "update" | "delete";
  id: string;
  data?: Record<string, unknown>;
  timestamp: number;
}

export interface SyncAck {
  messageId: string;
  success: boolean;
}

export interface SyncError {
  code: string;
  message: string;
}

// Yjs sync helpers (Phase 3+)
export * from "./yjs";

