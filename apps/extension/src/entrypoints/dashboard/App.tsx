import {
    IconAlertTriangle,
    IconChevronRight,
    IconDeviceFloppy,
    IconExternalLink,
    IconFolder,
    IconPencil,
    IconLink,
    IconLinkOff,
    IconPlus,
    IconRestore,
    IconSettings,
    IconTrash,
    IconWindowMaximize,
} from "@tabler/icons-react";
import React, { useEffect, useRef, useState } from "react";

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
    createTabGroupSnapshot,
    createEmptyLinkedTabGroupInNewWindow,
    createWorkspace,
    deleteTabGroupSnapshot,
    deleteTabGroup,
    deleteWorkspace,
    getTabGroup,
    getWindowMappingByBrowserId,
    getNextTabGroupName,
    applyTabGroupToWindow,
    openTabGroup,
    openWorkspace,
    restoreTabGroupFromSnapshot,
    saveCurrentWindow,
    updateWorkspace,
    updateTabGroup,
    useSnapshotCounts,
    useTabEntriesByGroup,
    useTabGroup,
    useTabGroups,
    useWorkspaces,
    useAppSettings,
    useWorkspaceVisits,
    useWindowMappings,
    type TabGroupRecord,
    type WorkspaceRecord,
    useTabGroupSnapshots,
    unlinkWindowByBrowserId,
    type WindowMapping,
    useWindowMappingByBrowserId,
} from "@/lib";
import { setYjsMaterializerActive } from "@/lib/db";
import { startTabberSyncOwnerLease } from "@/lib/syncOwner";
import { cn } from "@/lib/utils";
import { setTabberSyncConfig, setTabberSyncOwnerActive, tabberWsSyncBaseUrlFromServerBaseUrl } from "@/lib/yjs";
import { SettingsPanel } from "./SettingsPanel";
import type { TabEntry } from "@tabber/shared";

const TEST_HOOKS_ENABLED = import.meta.env.VITE_TABBER_ENABLE_TEST_HOOKS === "1";

interface CurrentTab {
  id: number;
  title: string;
  url: string;
  favIconUrl?: string;
  pinned: boolean;
}

interface PendingLinkConfirmation {
  group: TabGroupRecord;
  existingTabCount: number;
}

interface PendingDeleteConfirmation {
  title: string;
  message: string;
  onConfirm: () => void | Promise<void>;
}

interface AlertInfo {
  title: string;
  message: string;
}

type ShowAlert = (info: AlertInfo) => void;

// Error Boundary to catch React render errors
class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { hasError: boolean; error: Error | null }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo) {
    console.error("React Error Boundary caught an error:", error, errorInfo);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="dark min-h-screen bg-background p-6">
          <div className="mx-auto max-w-4xl">
            <h1 className="text-2xl font-bold text-destructive mb-4">Something went wrong</h1>
            <pre className="p-4 bg-muted rounded-lg text-sm overflow-auto">
              {this.state.error?.message}\n{this.state.error?.stack}
            </pre>
            <button
              className="mt-4 px-4 py-2 bg-primary text-primary-foreground rounded"
              onClick={() => window.location.reload()}
            >
              Reload
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export function App() {
  return (
    <ErrorBoundary>
      <AppContent />
    </ErrorBoundary>
  );
}

function AppContent() {
  const [activeView, setActiveView] = useState<"dashboard" | "settings">("dashboard");
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(null);
  const [showSaveSession, setShowSaveSession] = useState(false);
  const [saveSessionWorkspaceId, setSaveSessionWorkspaceId] = useState<string | null>(null);
  const [currentTabs, setCurrentTabs] = useState<CurrentTab[]>([]);
  const [currentWindowId, setCurrentWindowId] = useState<number | null>(null);
  const [hasLoadedCurrentWindow, setHasLoadedCurrentWindow] = useState(false);
  const [isCreatingWorkspace, setIsCreatingWorkspace] = useState(false);
  const [newWorkspaceName, setNewWorkspaceName] = useState("");
  const [pendingLinkConfirmation, setPendingLinkConfirmation] = useState<PendingLinkConfirmation | null>(null);
  const [pendingDeleteConfirmation, setPendingDeleteConfirmation] = useState<PendingDeleteConfirmation | null>(null);
  const [alertInfo, setAlertInfo] = useState<AlertInfo | null>(null);
  const [linkingGroupId, setLinkingGroupId] = useState<string | null>(null);
  const [syncConfigReady, setSyncConfigReady] = useState(false);

  const settings = useAppSettings();
  const workspaces = useWorkspaces();
  const selectedGroups = useTabGroups(selectedWorkspaceId ?? undefined);
  const selectedWorkspace = workspaces?.find((w) => w.id === selectedWorkspaceId);
  const saveSessionWorkspace = workspaces?.find((w) => w.id === saveSessionWorkspaceId);
  const windowMapping = useWindowMappingByBrowserId(currentWindowId ?? undefined);
  const linkedGroup = useTabGroup(windowMapping?.groupId);
  const linkedWorkspaceId =
    windowMapping?.isLinked && linkedGroup ? linkedGroup.workspaceId : undefined;
  const hasSettings = settings !== undefined;
  const syncEnabled = settings?.selfHostMode ?? false;
  const syncServerUrl = syncEnabled ? tabberWsSyncBaseUrlFromServerBaseUrl(settings?.selfHostServerUrl ?? "") : "";
  const syncToken = settings?.selfHostAuthToken ?? "";

  // Keep this dashboard page connected after reloads. The background service worker is not persistent in MV3,
  // so we need to configure sync in UI contexts too.
  useEffect(() => {
    let cancelled = false;
    if (!hasSettings) return;
    setSyncConfigReady(false);
    void setTabberSyncConfig({
      enabled: syncEnabled && !!syncServerUrl,
      serverUrl: syncServerUrl,
      token: syncToken,
    })
      .catch((error) => {
        console.warn("[Tabber] Failed to configure dashboard sync:", error);
      })
      .finally(() => {
        if (!cancelled) setSyncConfigReady(true);
      });

    return () => {
      cancelled = true;
    };
  }, [hasSettings, syncEnabled, syncServerUrl, syncToken]);

  useEffect(() => {
    if (!syncConfigReady) return;
    if (TEST_HOOKS_ENABLED) return;
    let cancelled = false;
    let stopLease: (() => Promise<void>) | null = null;

    void startTabberSyncOwnerLease({
      role: "dashboard",
      onOwnershipChange: async (isOwner) => {
        await setTabberSyncOwnerActive(isOwner);
        await setYjsMaterializerActive(isOwner);
      },
    })
      .then((controller) => {
        if (cancelled) {
          void controller.stop();
          return;
        }
        stopLease = controller.stop;
      })
      .catch((error) => {
        console.warn("[Tabber] Failed to start dashboard sync ownership:", error);
      });

    return () => {
      cancelled = true;
      if (stopLease) {
        void stopLease();
      }
    };
  }, [syncConfigReady]);

  useEffect(() => {
    loadCurrentTabs();
  }, []);

  async function getPreferredWorkspaceId(availableWorkspaces: WorkspaceRecord[]): Promise<string | null> {
    if (availableWorkspaces.length === 0) return null;

    if (currentWindowId !== null) {
      const mapping = await getWindowMappingByBrowserId(currentWindowId);
      if (mapping?.isLinked) {
        const group = await getTabGroup(mapping.groupId);
        if (group && availableWorkspaces.some((workspace) => workspace.id === group.workspaceId)) {
          return group.workspaceId;
        }
      }
    }

    return availableWorkspaces[0]?.id ?? null;
  }

  // Auto-select linked workspace (or first) when workspaces load and none selected
  useEffect(() => {
    if (!hasLoadedCurrentWindow) return;
    if (!workspaces || workspaces.length === 0) return;
    if (selectedWorkspaceId) return;

    let cancelled = false;

    void getPreferredWorkspaceId(workspaces).then((preferred) => {
      if (!cancelled && preferred) {
        setSelectedWorkspaceId(preferred);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [currentWindowId, hasLoadedCurrentWindow, selectedWorkspaceId, workspaces]);

  // Fallback when selected workspace is removed
  useEffect(() => {
    if (!hasLoadedCurrentWindow) return;
    if (!workspaces || workspaces.length === 0) return;
    if (selectedWorkspaceId && workspaces.some((w) => w.id === selectedWorkspaceId)) return;

    let cancelled = false;

    void getPreferredWorkspaceId(workspaces).then((preferred) => {
      if (!cancelled && preferred) {
        setSelectedWorkspaceId(preferred);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [currentWindowId, hasLoadedCurrentWindow, selectedWorkspaceId, workspaces]);

  useEffect(() => {
    if (!showSaveSession) return;
    if (!saveSessionWorkspaceId) return;
    if (!workspaces) return;
    if (saveSessionWorkspace) return;
    setShowSaveSession(false);
    setSaveSessionWorkspaceId(null);
  }, [showSaveSession, saveSessionWorkspaceId, workspaces, saveSessionWorkspace]);

  async function getSyncableTabsForWindow(windowId: number): Promise<CurrentTab[]> {
    const tabs = await browser.tabs.query({ windowId });
    return tabs
      .filter((tab) => tab.id !== undefined && tab.url)
      .filter((tab) => {
        const url = tab.url || "";
        return (
          !url.startsWith("chrome://") &&
          !url.startsWith("chrome-extension://") &&
          !url.startsWith("about:") &&
          !url.startsWith("moz-extension://")
        );
      })
      .map((tab) => ({
        id: tab.id!,
        title: tab.title || "Untitled",
        url: tab.url || "",
        favIconUrl: tab.favIconUrl,
        pinned: tab.pinned || false,
      }));
  }

  async function loadCurrentTabs() {
    try {
      const currentWindow = await browser.windows.getCurrent();
      if (!currentWindow.id) return;

      setCurrentWindowId(currentWindow.id);
      setCurrentTabs(await getSyncableTabsForWindow(currentWindow.id));
    } finally {
      setHasLoadedCurrentWindow(true);
    }
  }

  async function confirmAndLinkGroup(group: TabGroupRecord) {
    if (!currentWindowId) return;

    setLinkingGroupId(group.id);
    try {
      await applyTabGroupToWindow(currentWindowId, group.id, { link: true });
      await loadCurrentTabs();
      setPendingLinkConfirmation(null);
    } catch (err) {
      console.error("Failed to link tab group into current window:", err);
      setAlertInfo({
        title: "Failed to link",
        message: "Failed to link this tab group into the current window. Please try again.",
      });
    } finally {
      setLinkingGroupId(null);
    }
  }

  async function handleLinkGroup(group: TabGroupRecord) {
    if (!currentWindowId) return;

    const syncableTabs = await getSyncableTabsForWindow(currentWindowId);
    setCurrentTabs(syncableTabs);

    if (syncableTabs.length > 0) {
      setPendingLinkConfirmation({
        group,
        existingTabCount: syncableTabs.length,
      });
      return;
    }

    await confirmAndLinkGroup(group);
  }

  async function handleCreateWorkspace() {
    if (!newWorkspaceName.trim()) return;
    const ws = await createWorkspace(newWorkspaceName.trim());
    setNewWorkspaceName("");
    setIsCreatingWorkspace(false);
    if (ws) {
      setSelectedWorkspaceId(ws.id);
    }
  }

  async function handleDeleteWorkspace(ws: WorkspaceRecord) {
    setPendingDeleteConfirmation({
      title: `Delete "${ws.name}"?`,
      message: "This will permanently delete the workspace and all its tab groups.",
      onConfirm: async () => {
        await deleteWorkspace(ws.id);
        if (selectedWorkspaceId === ws.id) {
          const remaining = workspaces?.filter((w) => w.id !== ws.id);
          if (remaining && remaining.length > 0) {
            const fallback =
              linkedWorkspaceId && remaining.some((w) => w.id === linkedWorkspaceId)
                ? linkedWorkspaceId
                : remaining[0].id;
            setSelectedWorkspaceId(fallback);
          } else {
            setSelectedWorkspaceId(null);
          }
        }
        setPendingDeleteConfirmation(null);
      },
    });
  }

  const isLinked = windowMapping?.isLinked === true && !!linkedGroup;

  useEffect(() => {
    if (!currentWindowId) return;

    if (!isLinked) {
      document.title = "Tabber · Unlinked";
      return;
    }

    document.title = `Tabber · ${linkedGroup?.name ?? "Linked"} · Linked`;
  }, [currentWindowId, isLinked, linkedGroup?.name]);

  return (
    <div className="dark flex h-screen bg-background">
      {/* Left Sidebar - Workspaces List */}
      <aside className="w-64 flex-shrink-0 border-r border-border bg-sidebar flex flex-col">
        {/* Sidebar Header */}
        <div className="p-4 border-b border-sidebar-border">
          <h1 className="text-xl font-bold tracking-tight bg-gradient-to-r from-foreground to-primary bg-clip-text text-transparent">
            Tabber
          </h1>
          <p className="text-xs text-muted-foreground">Your tabs, organized</p>
          <SessionStatusBadge isLinked={isLinked} linkedGroupName={linkedGroup?.name} />
        </div>

        {/* New Workspace Button */}
        <div className="p-2">
          {isCreatingWorkspace ? (
            <div className="flex flex-col gap-2 p-2 rounded-lg bg-sidebar-accent">
              <Input
                value={newWorkspaceName}
                onChange={(e) => setNewWorkspaceName(e.target.value)}
                placeholder="Workspace name..."
                autoFocus
                className="h-8 text-sm"
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleCreateWorkspace();
                  if (e.key === "Escape") {
                    setIsCreatingWorkspace(false);
                    setNewWorkspaceName("");
                  }
                }}
              />
              <div className="flex gap-1">
                <Button size="sm" className="flex-1 h-7 text-xs" onClick={handleCreateWorkspace}>
                  Create
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 text-xs"
                  onClick={() => {
                    setIsCreatingWorkspace(false);
                    setNewWorkspaceName("");
                  }}
                >
                  Cancel
                </Button>
              </div>
            </div>
          ) : (
            <Button
              variant="ghost"
              className="w-full justify-start gap-2 text-muted-foreground hover:text-foreground"
              onClick={() => setIsCreatingWorkspace(true)}
            >
              <IconPlus className="size-4" />
              New Workspace
            </Button>
          )}
        </div>

        {/* Workspaces List */}
        <nav className="flex-1 overflow-y-auto p-2 space-y-1">
          {workspaces === undefined ? (
            <div className="flex items-center justify-center py-8 text-muted-foreground text-sm">
              Loading...
            </div>
          ) : workspaces.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-8 text-center px-4">
              <IconFolder className="size-8 text-muted-foreground/50 mb-2" />
              <p className="text-sm text-muted-foreground">No workspaces yet</p>
              <p className="text-xs text-muted-foreground/70">Create one to get started</p>
            </div>
          ) : (
            [...workspaces]
              .sort((a, b) => {
                if (a.id === linkedWorkspaceId) return -1;
                if (b.id === linkedWorkspaceId) return 1;
                return 0;
              })
              .map((workspace) => (
                <SidebarWorkspaceItem
                  key={workspace.id}
                  workspace={workspace}
                  isSelected={selectedWorkspaceId === workspace.id}
                  isLinkedWorkspace={workspace.id === linkedWorkspaceId}
                  onSelect={() => {
                    setActiveView("dashboard");
                    setSelectedWorkspaceId(workspace.id);
                  }}
                  onDelete={() => handleDeleteWorkspace(workspace)}
                />
              ))
          )}
        </nav>

        {/* Sidebar Footer */}
        <div className="p-2 border-t border-sidebar-border">
          <Button
            variant="ghost"
            className={cn(
              "w-full justify-start gap-2 text-muted-foreground hover:text-foreground",
              activeView === "settings" && "bg-sidebar-accent text-sidebar-accent-foreground"
            )}
            onClick={() => {
              setShowSaveSession(false);
              setSaveSessionWorkspaceId(null);
              setActiveView("settings");
            }}
          >
            <IconSettings className="size-4" />
            Settings
          </Button>
        </div>
      </aside>

      {/* Main Content - Tab Groups */}
      <main className="flex-1 overflow-y-auto">
        {activeView === "settings" ? (
          <SettingsPanel onBack={() => setActiveView("dashboard")} />
        ) : showSaveSession && currentWindowId && saveSessionWorkspace ? (
          <SaveSessionView
            currentTabs={currentTabs}
            currentWindowId={currentWindowId}
            workspace={saveSessionWorkspace}
            onShowAlert={setAlertInfo}
            onBack={() => {
              setShowSaveSession(false);
              setSaveSessionWorkspaceId(null);
            }}
            onSaved={() => {
              setShowSaveSession(false);
              setSaveSessionWorkspaceId(null);
            }}
          />
        ) : selectedWorkspace ? (
          <WorkspaceDetailPanel
            workspace={selectedWorkspace}
            groups={selectedGroups}
            currentWindowId={currentWindowId}
            linkedGroupId={isLinked ? windowMapping?.groupId : undefined}
            linkingGroupId={linkingGroupId}
            onOpenWorkspace={async () => {
              try {
                await openWorkspace(selectedWorkspace.id, {
                  link: true,
                  reuseWindowId: currentWindowId ?? undefined,
                });
              } catch (err) {
                console.error("Failed to open workspace:", err);
              }
            }}
            onCreateGroup={async () => {
              await createEmptyLinkedTabGroupInNewWindow({
                workspaceId: selectedWorkspace.id,
              });
            }}
            onShowAlert={setAlertInfo}
            onSaveSession={async () => {
              setSaveSessionWorkspaceId(selectedWorkspace.id);
              await loadCurrentTabs();
              setShowSaveSession(true);
            }}
            onOpenGroup={async (group) => {
              try {
                await openTabGroup(group.id, {
                  link: true,
                  reuseWindowId: currentWindowId ?? undefined,
                });
              } catch (err) {
                console.error("Failed to open group:", err);
              }
            }}
            onDeleteGroup={(group) => {
              setPendingDeleteConfirmation({
                title: `Delete "${group.name}"?`,
                message: "This will permanently delete the tab group and all its tabs.",
                onConfirm: async () => {
                  await deleteTabGroup(group.id);
                  setPendingDeleteConfirmation(null);
                },
              });
            }}
            onRequestDelete={(title, message, onConfirm) => {
              setPendingDeleteConfirmation({
                title,
                message,
                onConfirm: async () => {
                  await onConfirm();
                  setPendingDeleteConfirmation(null);
                },
              });
            }}
            onLinkGroup={handleLinkGroup}
          />
        ) : (
          <div className="flex flex-col items-center justify-center h-full text-center p-8">
            <IconFolder className="size-16 text-muted-foreground/30 mb-4" />
            <p className="text-lg font-medium text-muted-foreground">Select a workspace</p>
            <p className="text-sm text-muted-foreground/70">
              Choose a workspace from the sidebar or create a new one
            </p>
          </div>
        )}
      </main>

      <ConfirmLinkModal
        pending={pendingLinkConfirmation}
        isLinking={pendingLinkConfirmation?.group.id === linkingGroupId}
        onCancel={() => {
          if (linkingGroupId) return;
          setPendingLinkConfirmation(null);
        }}
        onConfirm={(group) => void confirmAndLinkGroup(group)}
      />

      <ConfirmDeleteModal
        pending={pendingDeleteConfirmation}
        onCancel={() => setPendingDeleteConfirmation(null)}
        onConfirm={() => pendingDeleteConfirmation?.onConfirm()}
      />

      <AlertModal
        info={alertInfo}
        onDismiss={() => setAlertInfo(null)}
      />
    </div>
  );
}

// ============================================
// Session Status Badge (sidebar header)
// ============================================

function SessionStatusBadge(props: { isLinked: boolean; linkedGroupName: string | undefined }) {
  if (props.isLinked) {
    return (
      <div className="flex items-center gap-1.5 mt-2">
        <div className="size-2 rounded-full bg-emerald-500 animate-pulse" />
        <p className="text-xs text-emerald-400 font-medium truncate">
          Linked: {props.linkedGroupName ?? "…"}
        </p>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-1.5 mt-2">
      <div className="size-2 rounded-full bg-amber-500" />
      <p className="text-xs text-muted-foreground">Unlinked</p>
    </div>
  );
}

function ConfirmLinkModal(props: {
  pending: PendingLinkConfirmation | null;
  isLinking: boolean;
  onCancel: () => void;
  onConfirm: (group: TabGroupRecord) => void;
}) {
  const { pending, isLinking, onCancel, onConfirm } = props;

  useEffect(() => {
    if (!pending) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isLinking) {
        onCancel();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isLinking, onCancel, pending]);

  if (!pending) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 animate-in fade-in duration-150"
      onClick={() => {
        if (!isLinking) onCancel();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="link-group-modal-title"
        className="w-full max-w-sm rounded-xl border border-border bg-card shadow-xl animate-in zoom-in-95 fade-in duration-150"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="p-5 space-y-3">
          <div className="flex items-center gap-2">
            <IconAlertTriangle className="size-5 text-amber-400 flex-shrink-0" />
            <h2 id="link-group-modal-title" className="text-base font-semibold text-foreground">
              Replace current tabs?
            </h2>
          </div>
          <p className="text-sm leading-relaxed text-muted-foreground">
            Linking <span className="font-medium text-foreground">{pending.group.name}</span> will
            replace {pending.existingTabCount === 1 ? "the current tab" : `all ${pending.existingTabCount} tabs`} in
            this window with the saved group. Tabber pages stay open.
          </p>
        </div>
        <div className="flex justify-end gap-2 border-t border-border px-5 py-3">
          <Button variant="ghost" size="sm" onClick={onCancel} disabled={isLinking}>
            Cancel
          </Button>
          <Button variant="destructive" size="sm" onClick={() => onConfirm(pending.group)} disabled={isLinking}>
            {isLinking ? "Linking\u2026" : "Replace & Link"}
          </Button>
        </div>
      </div>
    </div>
  );
}

// ============================================
// Confirm Delete Modal
// ============================================

function ConfirmDeleteModal(props: {
  pending: PendingDeleteConfirmation | null;
  onCancel: () => void;
  onConfirm: () => void | Promise<void>;
}) {
  const { pending, onCancel, onConfirm } = props;
  const [isDeleting, setIsDeleting] = useState(false);

  useEffect(() => {
    if (!pending) {
      setIsDeleting(false);
    }
  }, [pending]);

  useEffect(() => {
    if (!pending) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isDeleting) {
        onCancel();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isDeleting, onCancel, pending]);

  if (!pending) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 animate-in fade-in duration-150"
      onClick={() => {
        if (!isDeleting) onCancel();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-modal-title"
        className="w-full max-w-sm rounded-xl border border-border bg-card shadow-xl animate-in zoom-in-95 fade-in duration-150"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="p-5 space-y-3">
          <div className="flex items-center gap-2">
            <IconTrash className="size-5 text-destructive-foreground flex-shrink-0" />
            <h2 id="delete-modal-title" className="text-base font-semibold text-foreground">
              {pending.title}
            </h2>
          </div>
          <p className="text-sm leading-relaxed text-muted-foreground">
            {pending.message}
          </p>
        </div>
        <div className="flex justify-end gap-2 border-t border-border px-5 py-3">
          <Button variant="ghost" size="sm" onClick={onCancel} disabled={isDeleting}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            size="sm"
            onClick={() => {
              if (isDeleting) return;

              setIsDeleting(true);
              void Promise.resolve(onConfirm()).catch((error) => {
                console.error("Failed to complete delete confirmation:", error);
                setIsDeleting(false);
              });
            }}
            disabled={isDeleting}
          >
            {isDeleting ? "Deleting..." : "Delete"}
          </Button>
        </div>
      </div>
    </div>
  );
}

// ============================================
// Alert Modal
// ============================================

function AlertModal(props: {
  info: AlertInfo | null;
  onDismiss: () => void;
}) {
  const { info, onDismiss } = props;

  useEffect(() => {
    if (!info) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onDismiss();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onDismiss, info]);

  if (!info) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 animate-in fade-in duration-150"
      onClick={onDismiss}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="alert-modal-title"
        className="w-full max-w-sm rounded-xl border border-border bg-card shadow-xl animate-in zoom-in-95 fade-in duration-150"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="p-5 space-y-3">
          <div className="flex items-center gap-2">
            <IconAlertTriangle className="size-5 text-amber-400 flex-shrink-0" />
            <h2 id="alert-modal-title" className="text-base font-semibold text-foreground">
              {info.title}
            </h2>
          </div>
          <p className="text-sm leading-relaxed text-muted-foreground">
            {info.message}
          </p>
        </div>
        <div className="flex justify-end border-t border-border px-5 py-3">
          <Button size="sm" onClick={onDismiss}>
            OK
          </Button>
        </div>
      </div>
    </div>
  );
}

// ============================================
// Sidebar Workspace Item
// ============================================

interface SidebarWorkspaceItemProps {
  workspace: WorkspaceRecord;
  isSelected: boolean;
  isLinkedWorkspace: boolean;
  onSelect: () => void;
  onDelete: () => void;
}

function SidebarWorkspaceItem({
  workspace,
  isSelected,
  isLinkedWorkspace,
  onSelect,
  onDelete,
}: SidebarWorkspaceItemProps) {
  return (
    <div
      className={cn(
        "group flex items-center gap-2 px-2 py-2 rounded-lg cursor-pointer transition-colors",
        isSelected
          ? "bg-sidebar-accent text-sidebar-accent-foreground"
          : "text-sidebar-foreground hover:bg-sidebar-accent/50"
      )}
      onClick={onSelect}
    >
      <div className="relative flex-shrink-0">
        <div
          className="flex size-8 items-center justify-center rounded-md text-sm font-semibold text-primary-foreground"
          style={{ backgroundColor: workspace.color || "hsl(var(--primary))" }}
        >
          {workspace.icon || workspace.name.charAt(0).toUpperCase()}
        </div>
        {isLinkedWorkspace && (
          <div className="absolute -bottom-0.5 -right-0.5 flex size-3.5 items-center justify-center rounded-full bg-emerald-500 ring-1 ring-sidebar">
            <IconLink className="size-2 text-white" />
          </div>
        )}
      </div>
      <div className="flex-1 min-w-0">
        <p className="text-sm font-medium truncate">{workspace.name}</p>
        <p className="text-xs text-muted-foreground truncate">
          {formatDate(workspace.createdAt)}
        </p>
      </div>
      <Button
        variant="ghost"
        size="icon-sm"
        onClick={(e) => {
          e.stopPropagation();
          onDelete();
        }}
        title="Delete workspace"
        className="opacity-0 group-hover:opacity-100 text-destructive hover:text-destructive h-6 w-6"
      >
        <IconTrash className="size-3" />
      </Button>
    </div>
  );
}

// ============================================
// Workspace Detail Panel (Main Content)
// ============================================

interface WorkspaceDetailPanelProps {
  workspace: WorkspaceRecord;
  groups: TabGroupRecord[] | undefined;
  currentWindowId: number | null;
  linkedGroupId: string | undefined;
  linkingGroupId: string | null;
  onOpenWorkspace: () => void;
  onCreateGroup: () => void;
  onSaveSession: () => void;
  onOpenGroup: (group: TabGroupRecord) => void;
  onDeleteGroup: (group: TabGroupRecord) => void;
  onRequestDelete: (title: string, message: string, onConfirm: () => void | Promise<void>) => void;
  onLinkGroup: (group: TabGroupRecord) => void;
  onShowAlert: ShowAlert;
}

function WorkspaceDetailPanel({
  workspace,
  groups,
  currentWindowId,
  linkedGroupId,
  linkingGroupId,
  onOpenWorkspace,
  onCreateGroup,
  onSaveSession,
  onOpenGroup,
  onDeleteGroup,
  onRequestDelete,
  onLinkGroup,
  onShowAlert,
}: WorkspaceDetailPanelProps) {
  const [isEditingWorkspaceName, setIsEditingWorkspaceName] = useState(false);
  const [workspaceNameDraft, setWorkspaceNameDraft] = useState(workspace.name);
  const skipWorkspaceBlurCommitRef = useRef(false);
  const [historyQuery, setHistoryQuery] = useState("");
  const appSettings = useAppSettings();
  const visits = useWorkspaceVisits({ workspaceId: workspace.id, query: historyQuery, limit: 30 });
  const groupIds = groups?.map((group) => group.id);
  const tabsByGroup = useTabEntriesByGroup(groupIds);
  const snapshotCounts = useSnapshotCounts(groupIds);
  const mappingsByGroup = useWindowMappings(groupIds);

  useEffect(() => {
    setIsEditingWorkspaceName(false);
    setWorkspaceNameDraft(workspace.name);
    skipWorkspaceBlurCommitRef.current = false;
  }, [workspace.id, workspace.name]);

  async function commitWorkspaceName() {
    const nextName = workspaceNameDraft.trim();
    if (!nextName) {
      setIsEditingWorkspaceName(false);
      setWorkspaceNameDraft(workspace.name);
      return;
    }

    await updateWorkspace(workspace.id, { name: nextName });
    setIsEditingWorkspaceName(false);
  }

  return (
    <div className="p-6 h-full flex flex-col min-h-0">
      {/* Workspace Header */}
      <div className="flex items-center justify-between mb-6">
        <div className="flex items-center gap-3">
          <div
            className="flex size-12 items-center justify-center rounded-xl text-xl font-bold text-primary-foreground"
            style={{ backgroundColor: workspace.color || "hsl(var(--primary))" }}
          >
            {workspace.icon || workspace.name.charAt(0).toUpperCase()}
          </div>
          <div>
            <div className="flex items-center gap-2">
              {isEditingWorkspaceName ? (
                <Input
                  value={workspaceNameDraft}
                  onChange={(e) => setWorkspaceNameDraft(e.target.value)}
                  autoFocus
                  className="!text-2xl md:!text-2xl font-bold border-0 shadow-none h-auto p-0 py-0.5 px-1 -ml-1 focus-visible:ring-1 max-w-sm"
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void commitWorkspaceName();
                    if (e.key === "Escape") {
                      skipWorkspaceBlurCommitRef.current = true;
                      setIsEditingWorkspaceName(false);
                      setWorkspaceNameDraft(workspace.name);
                    }
                  }}
                  onBlur={() => {
                    if (skipWorkspaceBlurCommitRef.current) {
                      skipWorkspaceBlurCommitRef.current = false;
                      return;
                    }
                    void commitWorkspaceName();
                  }}
                />
              ) : (
                <h2 className="text-2xl font-bold text-foreground">{workspaceNameDraft}</h2>
              )}

              {!isEditingWorkspaceName && (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => setIsEditingWorkspaceName(true)}
                  title="Edit workspace name"
                >
                  <IconPencil className="size-4" />
                </Button>
              )}
            </div>
            <p className="text-sm text-muted-foreground">
              {groups?.length || 0} tab group{groups?.length !== 1 ? "s" : ""} · Created {formatDate(workspace.createdAt)}
            </p>
          </div>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={onCreateGroup}>
            <IconPlus className="size-4" />
            New Group
          </Button>
          <Button variant="outline" onClick={onSaveSession}>
            <IconDeviceFloppy className="size-4" />
            Save Session
          </Button>
          <Button onClick={onOpenWorkspace}>
            <IconExternalLink className="size-4" />
            Open All
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6 flex-1 min-h-0">
        {/* Tab Groups */}
        <div className="min-h-0 flex flex-col">
          {groups === undefined ? (
            <div className="flex-1 flex items-center justify-center py-12 text-muted-foreground">
              Loading tab groups...
            </div>
          ) : groups.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center py-16 text-center">
              <IconWindowMaximize className="size-16 text-muted-foreground/30 mb-4" />
              <p className="text-lg font-medium text-muted-foreground">No tab groups yet</p>
              <p className="text-sm text-muted-foreground/70">
                Save a session to this workspace to add tab groups
              </p>
            </div>
          ) : (
            <div className="flex-1 min-h-0 overflow-y-auto space-y-3 pr-1">
              {groups.map((group) => (
                <TabGroupCard
                  key={group.id}
                  group={group}
                  tabs={tabsByGroup?.[group.id]}
                  snapshotCount={snapshotCounts?.[group.id]}
                  groupMapping={mappingsByGroup?.[group.id]}
                  isLinkedToCurrentWindow={linkedGroupId === group.id}
                  currentWindowId={currentWindowId}
                  isCurrentWindowLinked={!!linkedGroupId}
                  isLinking={linkingGroupId === group.id}
                  onOpen={() => onOpenGroup(group)}
                  onDelete={() => onDeleteGroup(group)}
                  onRequestDelete={onRequestDelete}
                  onShowAlert={onShowAlert}
                  onLink={() => onLinkGroup(group)}
                />
              ))}
            </div>
          )}
        </div>

        {/* Workspace History */}
        <div className="min-h-0 flex flex-col">
          <div className="flex items-end justify-between gap-4 mb-3">
            <div>
              <h3 className="text-lg font-semibold text-foreground">History</h3>
              <p className="text-sm text-muted-foreground">
                Visited pages (last {appSettings?.historyRetentionDays ?? 30} days)
              </p>
            </div>
            <Input
              value={historyQuery}
              onChange={(e) => setHistoryQuery(e.target.value)}
              placeholder="Search history..."
              className="max-w-xs"
            />
          </div>

          {visits === undefined ? (
            <div className="text-sm text-muted-foreground">Loading history...</div>
          ) : visits.length === 0 ? (
            <div className="text-sm text-muted-foreground">No history yet.</div>
          ) : (
            <div className="flex-1 min-h-0 rounded-lg border bg-card overflow-hidden">
              <div className="h-full overflow-y-auto">
                {visits.map((v) => (
                  <a
                    key={v.id}
                    href={v.url}
                    target="_blank"
                    rel="noreferrer"
                    className="flex items-center justify-between gap-3 px-3 py-2 border-b last:border-b-0 hover:bg-accent/40"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-foreground truncate">{v.title || v.hostname}</p>
                      <p className="text-xs text-muted-foreground truncate">{v.url}</p>
                      <p className="text-xs text-muted-foreground/70">{formatRelativeTime(v.lastSeenAt)}</p>
                    </div>
                    <span className="text-xs text-muted-foreground font-mono flex-shrink-0">{v.hostname}</span>
                  </a>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ============================================
// Tab Group Card Component
// ============================================

interface TabGroupCardProps {
  group: TabGroupRecord;
  tabs: TabEntry[] | undefined;
  snapshotCount: number | undefined;
  groupMapping: WindowMapping | undefined;
  isLinkedToCurrentWindow: boolean;
  currentWindowId: number | null;
  isCurrentWindowLinked: boolean;
  isLinking: boolean;
  onOpen: () => void;
  onDelete: () => void;
  onRequestDelete: (title: string, message: string, onConfirm: () => void | Promise<void>) => void;
  onLink: () => void;
  onShowAlert: ShowAlert;
}

function TabGroupCard({
  group,
  tabs,
  snapshotCount,
  groupMapping,
  isLinkedToCurrentWindow,
  currentWindowId,
  isCurrentWindowLinked,
  isLinking,
  onOpen,
  onDelete,
  onRequestDelete,
  onLink,
  onShowAlert,
}: TabGroupCardProps) {
  const [isExpanded, setIsExpanded] = useState(true);
  const [isSnapshotsExpanded, setIsSnapshotsExpanded] = useState(false);
  const [isEditingName, setIsEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(group.name);
  const skipNameBlurCommitRef = useRef(false);
  const snapshots = useTabGroupSnapshots(isSnapshotsExpanded ? group.id : undefined, 10);

  useEffect(() => {
    setIsSnapshotsExpanded(false);
    setIsEditingName(false);
    setNameDraft(group.name);
    skipNameBlurCommitRef.current = false;
  }, [group.id, group.name]);

  useEffect(() => {
    if (isExpanded) return;
    setIsSnapshotsExpanded(false);
  }, [isExpanded]);

  async function commitName() {
    const nextName = nameDraft.trim();
    if (!nextName) {
      setIsEditingName(false);
      setNameDraft(group.name);
      return;
    }
    await updateTabGroup(group.id, { name: nextName });
    setIsEditingName(false);
  }

  const groupLinkedToAnotherWindow =
    groupMapping?.isLinked === true &&
    groupMapping.browserWindowId !== undefined &&
    currentWindowId !== null &&
    groupMapping.browserWindowId !== currentWindowId;

  const canLinkCurrentWindow =
    currentWindowId !== null && !isCurrentWindowLinked && groupMapping === undefined;

  return (
    <div
      className={cn(
        "rounded-lg border bg-card overflow-hidden",
        isLinkedToCurrentWindow && "border-emerald-500/40 bg-emerald-950/10"
      )}
    >
      <div className="flex items-center gap-3 p-3">
        <div className="flex flex-1 items-center gap-3 min-w-0">
          <button
            className="flex-shrink-0"
            onClick={() => setIsExpanded(!isExpanded)}
          >
            <IconChevronRight className={cn("size-4 text-muted-foreground transition-transform", isExpanded && "rotate-90")} />
          </button>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2">
              {isEditingName ? (
                <Input
                  value={nameDraft}
                  onChange={(e) => setNameDraft(e.target.value)}
                  autoFocus
                  className="!text-base md:!text-base font-medium border-0 shadow-none h-auto p-0 py-0.5 px-1 -ml-1 focus-visible:ring-1 max-w-xs"
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void commitName();
                    if (e.key === "Escape") {
                      skipNameBlurCommitRef.current = true;
                      setIsEditingName(false);
                      setNameDraft(group.name);
                    }
                  }}
                  onBlur={() => {
                    if (skipNameBlurCommitRef.current) {
                      skipNameBlurCommitRef.current = false;
                      return;
                    }
                    void commitName();
                  }}
                  onClick={(e) => e.stopPropagation()}
                />
              ) : (
                <h3
                  className="text-base font-medium truncate text-foreground cursor-pointer"
                  onClick={() => setIsExpanded(!isExpanded)}
                >
                  {nameDraft}
                </h3>
              )}
              {!isEditingName && (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={(e) => {
                    e.stopPropagation();
                    setIsEditingName(true);
                  }}
                  title="Edit group name"
                  className="h-6 w-6 flex-shrink-0"
                >
                  <IconPencil className="size-3" />
                </Button>
              )}
              {isLinkedToCurrentWindow ? (
                <span className="text-xs px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 flex-shrink-0">
                  Linked
                </span>
              ) : groupLinkedToAnotherWindow ? (
                <span className="text-xs px-1.5 py-0.5 rounded bg-muted text-muted-foreground flex-shrink-0">
                  Linked
                </span>
              ) : null}
              {group.autoUpdate ? (
                <span className="text-xs px-1.5 py-0.5 rounded bg-muted text-muted-foreground flex-shrink-0">
                  auto-update
                </span>
              ) : null}
            </div>
            <p className="text-xs text-muted-foreground">{tabs?.length || 0} tabs</p>
          </div>
        </div>
        <div className="flex gap-2">
          {isLinkedToCurrentWindow && currentWindowId !== null ? (
            <Button
              variant="outline"
              size="icon-sm"
              onClick={async () => {
                await unlinkWindowByBrowserId(currentWindowId);
              }}
              title="Unlink current window"
              aria-label="Unlink current window"
            >
              <IconLinkOff className="size-4" />
            </Button>
          ) : canLinkCurrentWindow ? (
            <Button
              variant="outline"
              size="icon-sm"
              onClick={onLink}
              disabled={isLinking}
              title="Link and open this tab group in the current window"
              aria-label="Link and open this tab group in the current window"
            >
              <IconLink className="size-4" />
            </Button>
          ) : null}
          <Button size="sm" onClick={onOpen}>
            <IconExternalLink className="size-4" />
            Open
          </Button>
          <Button variant="ghost" size="icon-sm" onClick={onDelete} title="Delete group" className="text-destructive hover:text-destructive">
            <IconTrash className="size-4" />
          </Button>
        </div>
      </div>

      {isExpanded && tabs && (
        <div className="border-t bg-muted/30 p-2 space-y-3">
          {tabs.map((tab) => (
            <div key={tab.id} className="flex items-center gap-2 px-2 py-1.5 rounded hover:bg-accent/50">
              {tab.favicon && (
                <img src={tab.favicon} alt="" className="size-4 rounded-sm bg-muted" />
              )}
              <span className="flex-1 text-sm truncate text-foreground">{tab.title}</span>
              <span className="text-xs text-muted-foreground font-mono">
                {(() => {
                  try {
                    return new URL(tab.url).hostname;
                  } catch {
                    return tab.url;
                  }
                })()}
              </span>
            </div>
          ))}

          <div className="rounded-lg border bg-card/40 overflow-hidden">
            <div
              className={cn(
                "flex items-center justify-between gap-3 px-3 py-2 cursor-pointer select-none",
                isSnapshotsExpanded && "border-b"
              )}
              role="button"
              tabIndex={0}
              aria-expanded={isSnapshotsExpanded}
              onClick={() => setIsSnapshotsExpanded((v) => !v)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  setIsSnapshotsExpanded((v) => !v);
                }
              }}
            >
              <div>
                <p className="text-sm font-medium text-foreground">Restore points</p>
                <p className="text-xs text-muted-foreground">
                  {snapshotCount ?? 0} snapshot{(snapshotCount ?? 0) === 1 ? "" : "s"}
                </p>
              </div>
              <div className="flex items-center gap-1">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={async (e) => {
                    e.stopPropagation();
                    await createTabGroupSnapshot({ groupId: group.id, reason: "manual" });
                  }}
                >
                  <IconDeviceFloppy className="size-4" />
                  Snapshot
                </Button>
                <div className="flex h-8 w-8 items-center justify-center">
                  <IconChevronRight
                    className={cn(
                      "size-4 text-muted-foreground transition-transform",
                      isSnapshotsExpanded && "rotate-90"
                    )}
                  />
                </div>
              </div>
            </div>

            {isSnapshotsExpanded ? (
              snapshots === undefined ? (
                <div className="px-3 py-3 text-sm text-muted-foreground">Loading snapshots...</div>
              ) : snapshots.length === 0 ? (
                <div className="px-3 py-3 text-sm text-muted-foreground">No snapshots yet.</div>
              ) : (
                <Accordion type="multiple" className="px-3">
                  {snapshots.map((s) => (
                    <AccordionItem key={s.id} value={s.id} className="border-b border-border/50 last:border-b-0">
                      <AccordionTrigger className="py-3 hover:no-underline">
                        <div className="flex w-full items-start justify-between gap-3 pr-2">
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="text-sm font-medium text-foreground truncate">{s.name}</span>
                              <span
                                className={cn(
                                  "text-xs px-1.5 py-0.5 rounded",
                                  s.reason === "periodic"
                                    ? "bg-muted text-muted-foreground"
                                    : "bg-primary/20 text-primary"
                                )}
                              >
                                {s.reason === "periodic" ? "auto" : "manual"}
                              </span>
                            </div>
                            <p className="text-xs text-muted-foreground">
                              {s.tabs.length} tabs · {formatRelativeTime(s.createdAt)}
                            </p>
                          </div>
                          <div className="flex items-center gap-2 flex-shrink-0">
                            <Button
                              size="sm"
                              onClick={async (e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                const restored = await restoreTabGroupFromSnapshot({ snapshotId: s.id });
                                onShowAlert({
                                  title: "Snapshot restored",
                                  message: `Restored snapshot into new tab group: ${restored.name}`,
                                });
                              }}
                            >
                              <IconRestore className="size-4" />
                              Restore
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              className="text-destructive hover:text-destructive"
                              onClick={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                onRequestDelete(
                                  "Delete snapshot?",
                                  `This will permanently delete the snapshot "${s.name}".`,
                                  async () => {
                                    await deleteTabGroupSnapshot(s.id);
                                  }
                                );
                              }}
                              title="Delete snapshot"
                            >
                              <IconTrash className="size-4" />
                            </Button>
                          </div>
                        </div>
                      </AccordionTrigger>
                      <AccordionContent className="pb-3">
                        <div className="space-y-1">
                          {s.tabs
                            .slice()
                            .sort((a, b) => a.position - b.position)
                            .map((t, idx) => (
                              <div key={idx} className="flex items-center gap-2 px-2 py-1.5 rounded hover:bg-accent/40">
                                {t.favicon ? (
                                  <img src={t.favicon} alt="" className="size-4 rounded-sm bg-muted" />
                                ) : (
                                  <div className="size-4 rounded-sm bg-muted" />
                                )}
                                <span className="flex-1 text-sm truncate text-foreground">{t.title}</span>
                                <span className="text-xs text-muted-foreground font-mono">
                                  {(() => {
                                    try {
                                      return new URL(t.url).hostname;
                                    } catch {
                                      return t.url;
                                    }
                                  })()}
                                </span>
                              </div>
                            ))}
                        </div>
                      </AccordionContent>
                    </AccordionItem>
                  ))}
                </Accordion>
              )
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}

// ============================================
// Save Session View
// ============================================

interface SaveSessionViewProps {
  currentTabs: CurrentTab[];
  currentWindowId: number;
  workspace: WorkspaceRecord;
  onShowAlert: ShowAlert;
  onBack: () => void;
  onSaved: () => void;
}

function SaveSessionView({
  currentTabs,
  currentWindowId,
  workspace,
  onShowAlert,
  onBack,
  onSaved,
}: SaveSessionViewProps) {
  const [groupName, setGroupName] = useState("");
  const [linkWindow, setLinkWindow] = useState(true);
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    if (groupName) return;
    getNextTabGroupName()
      .then((name) => setGroupName(name))
      .catch(() => setGroupName("Tab Group"));
  }, [groupName]);

  async function handleSave() {
    if (!groupName.trim()) return;

    setIsSaving(true);
    try {
      await saveCurrentWindow(currentWindowId, {
        workspaceId: workspace.id,
        groupName: groupName.trim(),
        link: linkWindow,
      });
      onSaved();
    } catch (err) {
      console.error("Failed to save session:", err);
      onShowAlert({
        title: "Failed to save session",
        message: "Failed to save session. Please try again.",
      });
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <div className="p-6">
      <div className="max-w-2xl">
        <div className="mb-6">
          <h2 className="text-2xl font-bold text-foreground">Save Current Session</h2>
          <p className="text-sm text-muted-foreground">
            {currentTabs.length} tabs in this window · Saving to {workspace.name}
          </p>
        </div>

        <div className="space-y-6">
          {/* Preview current tabs */}
          <div className="space-y-2">
            <Label>Current Window</Label>
            <div className="rounded-lg border bg-muted/30 p-2 max-h-40 overflow-y-auto">
              {currentTabs.length === 0 ? (
                <div className="px-2 py-6 text-center">
                  <p className="text-sm font-medium text-foreground">No tabs found in this window</p>
                  <p className="text-xs text-muted-foreground">
                    Open a few tabs (non-internal pages) and try again.
                  </p>
                </div>
              ) : (
                <>
                  {currentTabs.slice(0, 8).map((tab) => (
                    <div key={tab.id} className="flex items-center gap-2 px-2 py-1.5 rounded">
                      {tab.favIconUrl && (
                        <img src={tab.favIconUrl} alt="" className="size-4 rounded-sm bg-muted" />
                      )}
                      <span className="flex-1 text-sm truncate text-foreground">{tab.title}</span>
                    </div>
                  ))}
                  {currentTabs.length > 8 && (
                    <p className="px-2 py-1 text-sm text-muted-foreground italic">+{currentTabs.length - 8} more tabs</p>
                  )}
                </>
              )}
            </div>
          </div>

          {/* Tab group name */}
          <div className="space-y-2">
            <Label htmlFor="group-name">Tab group name</Label>
            <Input
              id="group-name"
              value={groupName}
              onChange={(e) => setGroupName(e.target.value)}
              placeholder="e.g., Research, Project X..."
            />
          </div>

          {/* Link option */}
          <div className="flex items-center space-x-2">
            <Checkbox
              id="link-window"
              checked={linkWindow}
              onCheckedChange={(checked) => setLinkWindow(checked === true)}
            />
            <Label htmlFor="link-window" className="font-normal cursor-pointer">
              Link this window (auto-update tab group as you work)
            </Label>
          </div>

          {/* Actions */}
          <div className="flex justify-end gap-3 pt-4 border-t">
            <Button variant="ghost" onClick={onBack}>Cancel</Button>
            <Button
              onClick={handleSave}
              disabled={
                isSaving ||
                !groupName.trim()
              }
            >
              {isSaving ? "Saving..." : "Save Session"}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ============================================
// Utility Functions
// ============================================

function formatDate(timestamp: number): string {
  const date = new Date(timestamp);
  const now = new Date();
  const diffDays = Math.floor((now.getTime() - date.getTime()) / (1000 * 60 * 60 * 24));

  if (diffDays === 0) return "today";
  if (diffDays === 1) return "yesterday";
  if (diffDays < 7) return `${diffDays} days ago`;
  return date.toLocaleDateString();
}

function formatRelativeTime(timestamp: number): string {
  const now = Date.now();
  const diff = now - timestamp;

  const minutes = Math.floor(diff / (1000 * 60));
  const hours = Math.floor(diff / (1000 * 60 * 60));
  const days = Math.floor(diff / (1000 * 60 * 60 * 24));

  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (hours < 24) return `${hours}h ago`;
  if (days < 7) return `${days}d ago`;
  return new Date(timestamp).toLocaleDateString();
}
