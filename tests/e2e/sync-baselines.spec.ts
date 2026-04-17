import fs from "node:fs";
import path from "node:path";
import { test, expect } from "@playwright/test";
import type {
  TabberDiagnosticsSnapshot,
  TabberSyncBaselineScenarioDefinition,
  TabberSyncBaselineThresholds,
} from "@tabber/shared";
import { sendRuntimeMessage, startHarness } from "./support/harness";
import { writeSyncBaselineArtifact } from "./support/artifacts";

const ROOT_DIR = process.cwd();

const scenarioDefinitions = JSON.parse(
  fs.readFileSync(path.join(ROOT_DIR, "tests/sync-baselines/scenarios.json"), "utf8")
) as TabberSyncBaselineScenarioDefinition[];
let harness: Awaited<ReturnType<typeof startHarness>>;

function scenario(name: string): TabberSyncBaselineScenarioDefinition {
  const found = scenarioDefinitions.find((entry) => entry.name === name);
  if (!found) throw new Error(`Missing scenario definition: ${name}`);
  return found;
}

function tabsForGroup(state: any, groupId: string) {
  return state.tabs
    .filter((tab: any) => tab.groupId === groupId)
    .sort((left: any, right: any) => left.position - right.position)
    .map((tab: any) => ({ url: tab.url, pinned: tab.pinned }));
}

async function startDiagnostics(page: any, runId: string): Promise<void> {
  await sendRuntimeMessage(page, { type: "tabber:test:diagnostics:start", runId });
}

async function resetDiagnostics(page: any): Promise<void> {
  await sendRuntimeMessage(page, { type: "tabber:test:diagnostics:reset" });
}

async function exportDiagnostics(page: any): Promise<TabberDiagnosticsSnapshot> {
  return sendRuntimeMessage(page, { type: "tabber:test:diagnostics:export" });
}

async function waitIdle(page: any, timeoutMs = 15_000): Promise<void> {
  await sendRuntimeMessage(page, { type: "tabber:test:idle:wait", timeoutMs });
}

async function exportWindowTabs(page: any, windowId: number): Promise<Array<{ url: string; pinned: boolean }>> {
  return sendRuntimeMessage(page, { type: "tabber:test:window:tabs", windowId });
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) {
    throw new Error("Cannot calculate a percentile from an empty set of values.");
  }

  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[index];
}

function filterSnapshotToWindow(
  snapshot: TabberDiagnosticsSnapshot,
  startedAt: number,
  finishedAt: number
): TabberDiagnosticsSnapshot {
  const events = snapshot.events.filter(
    (event) => event.timestamp >= startedAt && event.timestamp <= finishedAt
  );
  const counters: Record<string, number> = {};

  for (const event of events) {
    counters[`${event.operation}:${event.status}`] = (counters[`${event.operation}:${event.status}`] ?? 0) + 1;
    if (event.noOp) {
      counters[`${event.operation}:no-op`] = (counters[`${event.operation}:no-op`] ?? 0) + 1;
    }
  }

  return {
    ...snapshot,
    updatedAt: finishedAt,
    droppedEvents: snapshot.droppedEvents,
    counters,
    events,
  };
}

function collectMeasuredMetrics(snapshots: TabberDiagnosticsSnapshot[], extraMetrics: Record<string, number>) {
  const reconcileDurations = snapshots.flatMap((snapshot) =>
    snapshot.events
      .filter((event) => event.operation === "reconcile.run" && typeof event.durationMs === "number")
      .map((event) => event.durationMs as number)
  );
  const applyPasses = snapshots.reduce(
    (count, snapshot) =>
      count +
      snapshot.events.filter((event) => event.operation === "apply.sync-window" && event.status === "success").length,
    0
  );
  const remoteChangeCount = snapshots.reduce(
    (count, snapshot) =>
      count +
      snapshot.events.filter((event) => {
        if (event.status !== "success") return false;
        if (event.operation === "sync.bootstrap") {
          return event.noOp !== true;
        }
        return (
          (event.operation === "materialize.workspace" || event.operation === "materialize.root") &&
          event.cause === "remote"
        );
      }).length,
    0
  );

  const metrics: Record<string, number> = {
    ...extraMetrics,
    maxApplyPassesPerRemoteChange:
      remoteChangeCount > 0 ? applyPasses / remoteChangeCount : applyPasses,
  };

  if (reconcileDurations.length > 0) {
    metrics.localReconcileP95Ms = percentile(reconcileDurations, 0.95);
  }

  return metrics;
}

async function captureScenarioDiagnostics(
  pages: any[],
  startedAt: number,
  finishedAt: number
): Promise<TabberDiagnosticsSnapshot[]> {
  const snapshots = await Promise.all(pages.map((page) => exportDiagnostics(page)));
  return snapshots.map((snapshot) => filterSnapshotToWindow(snapshot, startedAt, finishedAt));
}

async function captureScenarioServerMetrics(startedAt: number, finishedAt: number): Promise<TabberDiagnosticsSnapshot> {
  const snapshot = (await harness.fetchServerMetrics()).metrics as TabberDiagnosticsSnapshot;
  return filterSnapshotToWindow(snapshot, startedAt, finishedAt);
}

function assertScenarioThresholds(
  scenarioName: string,
  thresholds: TabberSyncBaselineThresholds | undefined,
  metrics: Record<string, number>
): void {
  if (!thresholds) return;

  for (const [thresholdName, thresholdValue] of Object.entries(thresholds)) {
    const measuredValue = metrics[thresholdName];
    if (typeof measuredValue !== "number") {
      throw new Error(`Missing measured metric ${thresholdName} for scenario ${scenarioName}.`);
    }

    expect(measuredValue, `${scenarioName}.${thresholdName}`).toBeLessThanOrEqual(thresholdValue);
  }
}

test.beforeEach(async () => {
  harness = await startHarness();
});

test.afterEach(async () => {
  await harness?.close();
});

test("idle wait after reset without owner", async ({}, testInfo) => {
  const left = await harness.openSide("left", testInfo.title);
  try {
    await sendRuntimeMessage(left.page, { type: "tabber:test:fixture:reset-state" });
    await waitIdle(left.page, 5_000);
  } finally {
    await left.close();
  }
});

test("two-profile convergence", async ({}, testInfo) => {
    const browsers = await harness.withBrowsers(testInfo.title);
    try {
      const runId = `${harness.runId}-${sanitizeName(testInfo.title)}`;
      await Promise.all([startDiagnostics(browsers.left.page, runId), startDiagnostics(browsers.right.page, runId)]);

      const seeded = await sendRuntimeMessage<{ workspaceId: string }>(browsers.left.page, {
        type: "tabber:test:fixture:seed",
        workspaceName: "sync-baselines-convergence",
        groupCount: 0,
        tabsPerGroup: 0,
      });

      const leftLinked = await sendRuntimeMessage<{ group: { id: string }; windowId: number }>(browsers.left.page, {
        type: "tabber:test:fixture:create-linked-window",
        workspaceId: seeded.workspaceId,
        groupName: "Linked Group",
      });
      const rightLinked = await sendRuntimeMessage<{ windowId: number }>(browsers.right.page, {
        type: "tabber:test:fixture:link-window",
        groupId: leftLinked.group.id,
      });

      await Promise.all([waitIdle(browsers.left.page), waitIdle(browsers.right.page)]);

      const startedAt = Date.now();
      await sendRuntimeMessage(browsers.left.page, {
        type: "tabber:test:window:mutate",
        windowId: leftLinked.windowId,
        action: "add",
        url: "https://example.com/alpha",
      });
      await sendRuntimeMessage(browsers.left.page, {
        type: "tabber:test:window:mutate",
        windowId: leftLinked.windowId,
        action: "add",
        url: "https://example.com/beta",
      });
      await sendRuntimeMessage(browsers.left.page, {
        type: "tabber:test:window:mutate",
        windowId: leftLinked.windowId,
        action: "navigate",
        tabIndex: 0,
        url: "https://example.com/alpha-updated",
      });
      await sendRuntimeMessage(browsers.left.page, {
        type: "tabber:test:window:mutate",
        windowId: leftLinked.windowId,
        action: "pin",
        tabIndex: 0,
        pinned: true,
      });
      await sendRuntimeMessage(browsers.left.page, {
        type: "tabber:test:window:mutate",
        windowId: leftLinked.windowId,
        action: "move",
        tabIndex: 1,
        targetIndex: 0,
      });
      await sendRuntimeMessage(browsers.left.page, {
        type: "tabber:test:window:mutate",
        windowId: leftLinked.windowId,
        action: "close",
        tabIndex: 1,
      });

      await Promise.all([waitIdle(browsers.left.page), waitIdle(browsers.right.page)]);
      const convergenceMs = Date.now() - startedAt;

      const finishedAt = Date.now();
      const [leftState, rightState, diagnostics, serverMetrics] = await Promise.all([
        sendRuntimeMessage<any>(browsers.left.page, { type: "tabber:test:state:export" }),
        sendRuntimeMessage<any>(browsers.right.page, { type: "tabber:test:state:export" }),
        captureScenarioDiagnostics([browsers.left.page, browsers.right.page], startedAt, finishedAt),
        captureScenarioServerMetrics(startedAt, finishedAt),
      ]);
      const [leftDiagnostics, rightDiagnostics] = diagnostics;

      expect(tabsForGroup(leftState, leftLinked.group.id)).toEqual(tabsForGroup(rightState, leftLinked.group.id));
      expect(tabsForGroup(rightState, leftLinked.group.id)).toEqual([
        { url: "https://example.com/alpha-updated", pinned: true },
      ]);
      expect(rightState.windowMappings.some((mapping: any) => mapping.browserWindowId === rightLinked.windowId)).toBe(true);

      const thresholds = scenario("two-profile-convergence").thresholds;
      const metrics = collectMeasuredMetrics([leftDiagnostics, rightDiagnostics], {
        convergenceP95Ms: convergenceMs,
      });
      assertScenarioThresholds("two-profile-convergence", thresholds, metrics);

      await writeSyncBaselineArtifact(testInfo, {
        schemaVersion: 1,
        runId,
        recordedAt: finishedAt,
        worktreeName: harness.worktreeName,
        scenario: {
          name: scenario("two-profile-convergence").name,
          startedAt,
          finishedAt,
          status: "passed",
          thresholds,
          metrics: {
            ...metrics,
            leftEventCount: leftDiagnostics.events.length,
            rightEventCount: rightDiagnostics.events.length,
          },
        },
        extension: {
          left: leftDiagnostics,
          right: rightDiagnostics,
        },
        server: serverMetrics,
      });
    } finally {
      await browsers.close();
    }
});

test("empty group link preserves empty saved group", async ({}, testInfo) => {
    const browser = await harness.openSide("left", testInfo.title);
    try {
      const seeded = await sendRuntimeMessage<{ workspaceId: string; groupIds: string[] }>(browser.page, {
        type: "tabber:test:fixture:seed",
        workspaceName: "sync-baselines-empty-group-link",
        groupCount: 1,
        tabsPerGroup: 0,
      });
      const groupId = seeded.groupIds[0];
      expect(groupId).toBeTruthy();

      const targetWindow = await sendRuntimeMessage<{ windowId: number }>(browser.page, {
        type: "tabber:test:fixture:create-window",
        url: "https://example.com/non-empty-window",
      });

      await sendRuntimeMessage(browser.page, {
        type: "tabber:test:fixture:apply-link-window",
        windowId: targetWindow.windowId,
        groupId,
      });
      await waitIdle(browser.page);

      const state = await sendRuntimeMessage<any>(browser.page, { type: "tabber:test:state:export" });
      expect(tabsForGroup(state, groupId)).toEqual([]);
      expect(
        state.windowMappings.some(
          (mapping: any) =>
            mapping.groupId === groupId && mapping.browserWindowId === targetWindow.windowId && mapping.isLinked
        )
      ).toBe(true);
    } finally {
      await browser.close();
    }
});

test("restart reconnect bootstrap", async ({}, testInfo) => {
    const left = await harness.openSide("left", `${testInfo.title}-left`);
    const rightProfileName = `${testInfo.title}-right`;
    let right = await harness.openSide("right", rightProfileName);
    try {
      const runId = `${harness.runId}-${sanitizeName(testInfo.title)}`;
      await Promise.all([startDiagnostics(left.page, runId), startDiagnostics(right.page, runId)]);

      const seeded = await sendRuntimeMessage<{ workspaceId: string }>(left.page, {
        type: "tabber:test:fixture:seed",
        workspaceName: "sync-baselines-restart",
        groupCount: 1,
        tabsPerGroup: 5,
      });

      const leftLinked = await sendRuntimeMessage<{ group: { id: string }; windowId: number }>(left.page, {
        type: "tabber:test:fixture:create-linked-window",
        workspaceId: seeded.workspaceId,
      });
      await sendRuntimeMessage(right.page, {
        type: "tabber:test:fixture:link-window",
        groupId: leftLinked.group.id,
      });
      await Promise.all([waitIdle(left.page), waitIdle(right.page)]);

      await right.close();
      await sendRuntimeMessage(left.page, {
        type: "tabber:test:window:mutate",
        windowId: leftLinked.windowId,
        action: "add",
        url: "https://example.com/restarted",
      });
      await waitIdle(left.page);

      const restartStartedAt = Date.now();
      right = await harness.openSide("right", `${testInfo.title}-reopened`, {
        copyProfileFromTestName: rightProfileName,
      });
      await startDiagnostics(right.page, runId);
      await waitIdle(right.page);
      const leftStateBeforeRelink = await sendRuntimeMessage<any>(left.page, { type: "tabber:test:state:export" });
      const rightStateBeforeRelink = await sendRuntimeMessage<any>(right.page, { type: "tabber:test:state:export" });
      expect(tabsForGroup(rightStateBeforeRelink, leftLinked.group.id)).toEqual(
        tabsForGroup(leftStateBeforeRelink, leftLinked.group.id)
      );
      const rightLinked = await sendRuntimeMessage<{ windowId: number }>(right.page, {
        type: "tabber:test:fixture:link-window",
        groupId: leftLinked.group.id,
      });
      await Promise.all([waitIdle(left.page), waitIdle(right.page)]);
      const reconnectVisibleMs = Date.now() - restartStartedAt;

      const finishedAt = Date.now();
      const [leftState, rightState, rightWindowTabs, diagnostics, serverMetrics] = await Promise.all([
        sendRuntimeMessage<any>(left.page, { type: "tabber:test:state:export" }),
        sendRuntimeMessage<any>(right.page, { type: "tabber:test:state:export" }),
        exportWindowTabs(right.page, rightLinked.windowId),
        captureScenarioDiagnostics([left.page, right.page], restartStartedAt, finishedAt),
        captureScenarioServerMetrics(restartStartedAt, finishedAt),
      ]);
      const [leftDiagnostics, rightDiagnostics] = diagnostics;
      const expectedTabs = tabsForGroup(leftState, leftLinked.group.id);

      expect(expectedTabs).toEqual(tabsForGroup(rightState, leftLinked.group.id));
      expect(expectedTabs).toContainEqual({ url: "https://example.com/restarted", pinned: false });
      expect(rightWindowTabs).toEqual(expectedTabs);
      expect(reconnectVisibleMs).toBeLessThanOrEqual(
        scenario("restart-reconnect-bootstrap").thresholds?.reconnectVisibleMs ?? 5_000
      );

      const thresholds = scenario("restart-reconnect-bootstrap").thresholds;
      const metrics = collectMeasuredMetrics([leftDiagnostics, rightDiagnostics], {
        reconnectVisibleMs,
      });
      assertScenarioThresholds("restart-reconnect-bootstrap", thresholds, metrics);

      await writeSyncBaselineArtifact(testInfo, {
        schemaVersion: 1,
        runId,
        recordedAt: finishedAt,
        worktreeName: harness.worktreeName,
        scenario: {
          name: scenario("restart-reconnect-bootstrap").name,
          startedAt: restartStartedAt,
          finishedAt,
          status: "passed",
          thresholds,
          metrics: {
            ...metrics,
            leftEventCount: leftDiagnostics.events.length,
            rightEventCount: rightDiagnostics.events.length,
          },
        },
        extension: {
          left: leftDiagnostics,
          right: rightDiagnostics,
        },
        server: serverMetrics,
      });
    } finally {
      await Promise.allSettled([left.close(), right.close()]);
    }
});

test("large bootstrap medium and heavy", async ({}, testInfo) => {
    const browsers = await harness.withBrowsers(testInfo.title);
    try {
      const runId = `${harness.runId}-${sanitizeName(testInfo.title)}`;
      await Promise.all([startDiagnostics(browsers.left.page, runId), startDiagnostics(browsers.right.page, runId)]);
      await Promise.all([waitIdle(browsers.left.page), waitIdle(browsers.right.page)]);
      await Promise.all([resetDiagnostics(browsers.left.page), resetDiagnostics(browsers.right.page)]);

      const mediumStartedAt = Date.now();
      const medium = await sendRuntimeMessage<{ workspaceId: string; groupIds: string[]; tabCount: number }>(
        browsers.left.page,
        {
          type: "tabber:test:fixture:seed",
          workspaceName: "sync-baselines-medium",
          groupCount: 50,
          tabsPerGroup: 2,
        }
      );
      await Promise.all([waitIdle(browsers.left.page), waitIdle(browsers.right.page)]);

      const mediumLinked = await sendRuntimeMessage<{ windowId: number }>(browsers.right.page, {
        type: "tabber:test:fixture:link-window",
        groupId: medium.groupIds[0],
      });
      await Promise.all([waitIdle(browsers.left.page), waitIdle(browsers.right.page, 30_000)]);
      const mediumReconnectVisibleMs = Date.now() - mediumStartedAt;

      const mediumFinishedAt = Date.now();
      const [mediumState, mediumWindowTabs, mediumDiagnostics, mediumServerMetrics] = await Promise.all([
        sendRuntimeMessage<any>(browsers.right.page, { type: "tabber:test:state:export" }),
        exportWindowTabs(browsers.right.page, mediumLinked.windowId),
        captureScenarioDiagnostics([browsers.left.page, browsers.right.page], mediumStartedAt, mediumFinishedAt),
        captureScenarioServerMetrics(mediumStartedAt, mediumFinishedAt),
      ]);
      expect(mediumWindowTabs).toEqual(tabsForGroup(mediumState, medium.groupIds[0]));
      expect(mediumWindowTabs).toEqual([
        { url: "https://example.com/1/1", pinned: false },
        { url: "https://example.com/1/2", pinned: false },
      ]);

      const mediumThresholds = scenario("large-bootstrap-medium").thresholds;
      const mediumMetrics = collectMeasuredMetrics(mediumDiagnostics, {
        reconnectVisibleMs: mediumReconnectVisibleMs,
      });
      assertScenarioThresholds("large-bootstrap-medium", mediumThresholds, mediumMetrics);

      await writeSyncBaselineArtifact(
        testInfo,
        {
          schemaVersion: 1,
          runId,
          recordedAt: mediumFinishedAt,
          worktreeName: harness.worktreeName,
          scenario: {
            name: scenario("large-bootstrap-medium").name,
            startedAt: mediumStartedAt,
            finishedAt: mediumFinishedAt,
            status: "passed",
            thresholds: mediumThresholds,
            metrics: {
              ...mediumMetrics,
              mediumGroups: medium.groupIds.length,
              mediumTabs: medium.tabCount,
            },
          },
          extension: {
            left: mediumDiagnostics[0],
            right: mediumDiagnostics[1],
          },
          server: mediumServerMetrics,
        },
        { fileNameSuffix: "medium" }
      );

      await Promise.all([resetDiagnostics(browsers.left.page), resetDiagnostics(browsers.right.page)]);

      const heavyStartedAt = Date.now();
      const heavy = await sendRuntimeMessage<{ workspaceId: string; groupIds: string[]; tabCount: number }>(
        browsers.left.page,
        {
          type: "tabber:test:fixture:seed",
          workspaceName: "sync-baselines-heavy",
          groupCount: 200,
          tabsPerGroup: 2,
        }
      );
      await Promise.all([waitIdle(browsers.left.page), waitIdle(browsers.right.page)]);

      const heavyLinked = await sendRuntimeMessage<{ windowId: number }>(browsers.right.page, {
        type: "tabber:test:fixture:link-window",
        groupId: heavy.groupIds[0],
      });
      await Promise.all([waitIdle(browsers.left.page), waitIdle(browsers.right.page, 30_000)]);
      const heavyReconnectVisibleMs = Date.now() - heavyStartedAt;

      const finishedAt = Date.now();
      const [heavyState, heavyWindowTabs, diagnostics, heavyServerMetrics] = await Promise.all([
        sendRuntimeMessage<any>(browsers.right.page, { type: "tabber:test:state:export" }),
        exportWindowTabs(browsers.right.page, heavyLinked.windowId),
        captureScenarioDiagnostics([browsers.left.page, browsers.right.page], heavyStartedAt, finishedAt),
        captureScenarioServerMetrics(heavyStartedAt, finishedAt),
      ]);
      const [leftDiagnostics, rightDiagnostics] = diagnostics;

      expect(medium.tabCount).toBe(100);
      expect(heavy.tabCount).toBe(400);
      expect(heavyWindowTabs).toEqual(tabsForGroup(heavyState, heavy.groupIds[0]));
      expect(heavyWindowTabs).toEqual([
        { url: "https://example.com/1/1", pinned: false },
        { url: "https://example.com/1/2", pinned: false },
      ]);

      const heavyThresholds = scenario("large-bootstrap-heavy").thresholds;
      const heavyMetrics = collectMeasuredMetrics([leftDiagnostics, rightDiagnostics], {
        reconnectVisibleMs: heavyReconnectVisibleMs,
      });
      assertScenarioThresholds("large-bootstrap-heavy", heavyThresholds, heavyMetrics);
      await writeSyncBaselineArtifact(
        testInfo,
        {
          schemaVersion: 1,
          runId,
          recordedAt: finishedAt,
          worktreeName: harness.worktreeName,
          scenario: {
            name: scenario("large-bootstrap-heavy").name,
            startedAt: heavyStartedAt,
            finishedAt,
            status: "passed",
            thresholds: heavyThresholds,
            metrics: {
              ...heavyMetrics,
              heavyGroups: heavy.groupIds.length,
              heavyTabs: heavy.tabCount,
            },
          },
          extension: {
            left: leftDiagnostics,
            right: rightDiagnostics,
          },
          server: heavyServerMetrics,
        },
        { fileNameSuffix: "heavy" }
      );
    } finally {
      await browsers.close();
    }
  });

test("concurrent edits", async ({}, testInfo) => {
    const browsers = await harness.withBrowsers(testInfo.title);
    try {
      const runId = `${harness.runId}-${sanitizeName(testInfo.title)}`;
      await Promise.all([startDiagnostics(browsers.left.page, runId), startDiagnostics(browsers.right.page, runId)]);

      const seeded = await sendRuntimeMessage<{ workspaceId: string; groupIds: string[] }>(browsers.left.page, {
        type: "tabber:test:fixture:seed",
        workspaceName: "sync-baselines-concurrent",
        groupCount: 1,
        tabsPerGroup: 2,
      });
      const groupId = seeded.groupIds[0];
      const leftLinked = await sendRuntimeMessage<{ windowId: number }>(browsers.left.page, {
        type: "tabber:test:fixture:link-window",
        groupId,
      });
      const rightLinked = await sendRuntimeMessage<{ windowId: number }>(browsers.right.page, {
        type: "tabber:test:fixture:link-window",
        groupId,
      });
      await Promise.all([waitIdle(browsers.left.page), waitIdle(browsers.right.page)]);

      const startedAt = Date.now();
      await Promise.all([
        sendRuntimeMessage(browsers.left.page, {
          type: "tabber:test:window:mutate",
          windowId: leftLinked.windowId,
          action: "navigate",
          syncStrategy: "entry",
          tabIndex: 0,
          url: "https://example.com/from-left",
        }),
        sendRuntimeMessage(browsers.right.page, {
          type: "tabber:test:window:mutate",
          windowId: rightLinked.windowId,
          action: "pin",
          syncStrategy: "entry",
          tabIndex: 1,
          pinned: true,
        }),
      ]);
      await Promise.all([waitIdle(browsers.left.page), waitIdle(browsers.right.page)]);
      const convergenceMs = Date.now() - startedAt;

      const finishedAt = Date.now();
      const [leftState, rightState, diagnostics, serverMetrics] = await Promise.all([
        sendRuntimeMessage<any>(browsers.left.page, { type: "tabber:test:state:export" }),
        sendRuntimeMessage<any>(browsers.right.page, { type: "tabber:test:state:export" }),
        captureScenarioDiagnostics([browsers.left.page, browsers.right.page], startedAt, finishedAt),
        captureScenarioServerMetrics(startedAt, finishedAt),
      ]);
      const [leftDiagnostics, rightDiagnostics] = diagnostics;

      const convergedTabs = tabsForGroup(leftState, groupId);
      expect(convergedTabs).toEqual(tabsForGroup(rightState, groupId));
      expect(convergedTabs).toHaveLength(2);
      expect(convergedTabs).toEqual(
        expect.arrayContaining([
          { url: "https://example.com/from-left", pinned: false },
          { url: "https://example.com/1/2", pinned: true },
        ])
      );

      const thresholds = scenario("concurrent-edits").thresholds;
      const metrics = collectMeasuredMetrics([leftDiagnostics, rightDiagnostics], {
        convergenceP95Ms: convergenceMs,
      });
      assertScenarioThresholds("concurrent-edits", thresholds, metrics);

      await writeSyncBaselineArtifact(testInfo, {
        schemaVersion: 1,
        runId,
        recordedAt: finishedAt,
        worktreeName: harness.worktreeName,
        scenario: {
          name: scenario("concurrent-edits").name,
          startedAt,
          finishedAt,
          status: "passed",
          thresholds,
          metrics: {
            ...metrics,
            leftEventCount: leftDiagnostics.events.length,
            rightEventCount: rightDiagnostics.events.length,
          },
        },
        extension: {
          left: leftDiagnostics,
          right: rightDiagnostics,
        },
        server: serverMetrics,
      });
    } finally {
      await browsers.close();
    }
});

function sanitizeName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
