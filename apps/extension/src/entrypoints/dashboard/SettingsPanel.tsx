import { IconArrowLeft, IconRefresh, IconServer, IconSettings, IconTestPipe } from "@tabler/icons-react";
import React, { useEffect, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { resetAppSettings, updateAppSettings, useAppSettings, type AppSettings } from "@/lib";
import { cn } from "@/lib/utils";
import { setTabberSyncConfig, tabberWsSyncBaseUrlFromServerBaseUrl } from "@/lib/yjs";

function msToMinutes(ms: number): number {
  return Math.max(1, Math.round(ms / 60_000));
}

function minutesToMs(minutes: number): number {
  return Math.max(60_000, Math.trunc(minutes) * 60_000);
}

function safeNumber(value: string): number | undefined {
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

export function SettingsPanel(props: { onBack: () => void }) {
  const settings = useAppSettings();
  const [draft, setDraft] = useState<AppSettings | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [serverTest, setServerTest] = useState<
    | { status: "idle" }
    | { status: "testing" }
    | { status: "ok"; message: string }
    | { status: "error"; message: string }
  >({ status: "idle" });

  useEffect(() => {
    if (!settings) return;
    setDraft(settings);
  }, [settings]);

  const isDirty = useMemo(() => {
    if (!settings || !draft) return false;
    return JSON.stringify(settings) !== JSON.stringify(draft);
  }, [settings, draft]);

  const effectiveServerUrl = useMemo(() => {
    if (!draft) return "";
    if (!draft.selfHostMode) return "";
    return draft.selfHostServerUrl.trim();
  }, [draft]);

  async function handleSave() {
    if (!draft) return;
    setIsSaving(true);
    setServerTest({ status: "idle" });
    try {
      await updateAppSettings(draft);
      const serverUrl = draft.selfHostMode ? tabberWsSyncBaseUrlFromServerBaseUrl(draft.selfHostServerUrl) : "";
      await setTabberSyncConfig({
        enabled: draft.selfHostMode && !!serverUrl,
        serverUrl,
        token: draft.selfHostAuthToken,
      });
      try {
        await browser.runtime.sendMessage({ type: "tabber:settings-updated" });
      } catch {
        // ignore
      }
    } finally {
      setIsSaving(false);
    }
  }

  async function handleReset() {
    setIsSaving(true);
    setServerTest({ status: "idle" });
    try {
      await resetAppSettings();
      await setTabberSyncConfig({ enabled: false, serverUrl: "", token: "" });
      try {
        await browser.runtime.sendMessage({ type: "tabber:settings-updated" });
      } catch {
        // ignore
      }
    } finally {
      setIsSaving(false);
    }
  }

  async function testServer() {
    const baseUrl = effectiveServerUrl.replace(/\/+$/, "");
    if (!baseUrl) return;

    setServerTest({ status: "testing" });
    try {
      const res = await fetch(`${baseUrl}/healthz`, { method: "GET" });
      if (!res.ok) {
        setServerTest({ status: "error", message: `HTTP ${res.status}` });
        return;
      }
      setServerTest({ status: "ok", message: "Connected" });
    } catch (err) {
      setServerTest({
        status: "error",
        message: err instanceof Error ? err.message : "Failed to connect",
      });
    }
  }

  if (!draft) {
    return (
      <div className="p-6">
        <div className="text-sm text-muted-foreground">Loading settings...</div>
      </div>
    );
  }

  return (
    <div className="p-6 h-full flex flex-col min-h-0">
      <div className="flex items-center justify-between mb-6">
        <div className="flex items-center gap-3">
          <div className="flex size-10 items-center justify-center rounded-xl bg-primary/15 text-primary">
            <IconSettings className="size-5" />
          </div>
          <div>
            <h2 className="text-2xl font-bold text-foreground">Settings</h2>
            <p className="text-sm text-muted-foreground">Configure Tabber behavior on this device</p>
          </div>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={props.onBack}>
            <IconArrowLeft className="size-4" />
            Back
          </Button>
          <Button variant="outline" onClick={() => void handleReset()} disabled={isSaving}>
            <IconRefresh className="size-4" />
            Reset
          </Button>
          <Button onClick={() => void handleSave()} disabled={!isDirty || isSaving}>
            Save
          </Button>
        </div>
      </div>

      <div className="flex-1 min-h-0 w-full">
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        <Card className="xl:col-span-2">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-lg">
              <IconServer className="size-5" />
              Sync server
            </CardTitle>
            <CardDescription>Self-hosting is supported; hosted sync is not wired up yet.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            <div className="flex items-center justify-between gap-4">
              <div className="space-y-1">
                <Label htmlFor="selfHostMode" className="text-sm">
                  Self-host mode
                </Label>
                <p className="text-xs text-muted-foreground">
                  Enable to use your own server URL and token.
                </p>
              </div>
              <Checkbox
                id="selfHostMode"
                checked={draft.selfHostMode}
                onCheckedChange={(checked) => {
                  setDraft((s) => (s ? { ...s, selfHostMode: checked === true } : s));
                  setServerTest({ status: "idle" });
                }}
              />
            </div>

            <div className={cn("grid grid-cols-1 md:grid-cols-2 gap-4", !draft.selfHostMode && "opacity-60")}>
              <div className="space-y-2">
                <Label htmlFor="serverUrl">Server URL</Label>
                <Input
                  id="serverUrl"
                  placeholder="http://localhost:3000"
                  value={draft.selfHostServerUrl}
                  disabled={!draft.selfHostMode}
                  onChange={(e) => {
                    setDraft((s) => (s ? { ...s, selfHostServerUrl: e.target.value } : s));
                    setServerTest({ status: "idle" });
                  }}
                />
                <p className="text-xs text-muted-foreground">Example: `http://localhost:3000`</p>
              </div>

              <div className="space-y-2">
                <Label htmlFor="serverToken">Sync token</Label>
                <Input
                  id="serverToken"
                  placeholder="TABBER_SYNC_TOKEN"
                  value={draft.selfHostAuthToken}
                  disabled={!draft.selfHostMode}
                  onChange={(e) => setDraft((s) => (s ? { ...s, selfHostAuthToken: e.target.value } : s))}
                />
                <p className="text-xs text-muted-foreground">Used for `Authorization: Bearer &lt;token&gt;` and `?token=`.</p>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                onClick={() => void testServer()}
                disabled={!draft.selfHostMode || !effectiveServerUrl || serverTest.status === "testing"}
              >
                <IconTestPipe className="size-4" />
                Test connection
              </Button>
              {serverTest.status === "testing" ? (
                <span className="text-sm text-muted-foreground">Testing...</span>
              ) : serverTest.status === "ok" ? (
                <span className="text-sm text-emerald-500">{serverTest.message}</span>
              ) : serverTest.status === "error" ? (
                <span className="text-sm text-destructive">{serverTest.message}</span>
              ) : null}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-lg">History</CardTitle>
            <CardDescription>Controls how long visited pages are kept per workspace.</CardDescription>
          </CardHeader>
          <CardContent className="flex items-start justify-between gap-6">
            <div className="space-y-1">
              <Label htmlFor="historyRetention">Retention (days)</Label>
              <p className="text-xs text-muted-foreground">Older visits are deleted automatically on write.</p>
            </div>
            <Input
              id="historyRetention"
              className="w-28"
              type="number"
              min={1}
              max={365}
              value={draft.historyRetentionDays}
              onChange={(e) => {
                const n = safeNumber(e.target.value);
                if (n === undefined) return;
                setDraft((s) => (s ? { ...s, historyRetentionDays: n } : s));
              }}
            />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-lg">Snapshots</CardTitle>
            <CardDescription>Automatic restore points for linked tab groups.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            <div className="flex items-center justify-between gap-4">
              <div className="space-y-1">
                <Label htmlFor="snapshotsEnabled" className="text-sm">
                  Enable automatic snapshots
                </Label>
                <p className="text-xs text-muted-foreground">Manual “Save Session” snapshots are always created.</p>
              </div>
              <Checkbox
                id="snapshotsEnabled"
                checked={draft.snapshotsEnabled}
                onCheckedChange={(checked) => setDraft((s) => (s ? { ...s, snapshotsEnabled: checked === true } : s))}
              />
            </div>

            <div className={cn("space-y-2", !draft.snapshotsEnabled && "opacity-60")}>
              <Label htmlFor="snapshotInterval">Interval (minutes)</Label>
              <Input
                id="snapshotInterval"
                className="w-32"
                type="number"
                min={1}
                max={1440}
                disabled={!draft.snapshotsEnabled}
                value={msToMinutes(draft.snapshotIntervalMs)}
                onChange={(e) => {
                  const n = safeNumber(e.target.value);
                  if (n === undefined) return;
                  setDraft((s) => (s ? { ...s, snapshotIntervalMs: minutesToMs(n) } : s));
                }}
              />
              <p className="text-xs text-muted-foreground">Applied when the window is linked and changes occur.</p>
            </div>
          </CardContent>
        </Card>
        </div>
      </div>
    </div>
  );
}
