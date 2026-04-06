// Core entity types for Tabber
export * from "./diagnostics";

export interface Workspace {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
}

export interface TabGroup {
  id: string;
  workspaceId: string;
  name: string;
  color?: string;
  collapsed: boolean;
  position: number;
  createdAt: number;
  updatedAt: number;
}

export interface TabEntry {
  id: string;
  groupId: string;
  url: string;
  title: string;
  favicon?: string;
  pinned: boolean;
  position: number;
  createdAt: number;
  updatedAt: number;
}

export interface WorkspaceVisit {
  id: string;
  workspaceId: string;
  urlId: string;
  url: string;
  title: string;
  hostname: string;
  lastSeenAt: number;
  lastGroupId?: string;
  visitCount: number;
  createdAt: number;
  updatedAt: number;
}

export type TabGroupSnapshotReason = "periodic" | "save-session" | "manual";

export interface TabGroupSnapshotTab {
  url: string;
  title: string;
  favicon?: string;
  pinned: boolean;
  position: number;
}

export interface TabGroupSnapshot {
  id: string;
  groupId: string;
  workspaceId: string;
  name: string;
  reason: TabGroupSnapshotReason;
  createdAt: number;
  tabs: TabGroupSnapshotTab[];
}

// ID types for type safety
export type WorkspaceId = string;
export type TabGroupId = string;
export type TabEntryId = string;
