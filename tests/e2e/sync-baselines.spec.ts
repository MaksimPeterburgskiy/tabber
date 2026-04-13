import fs from "node:fs";
import path from "node:path";
import { test, expect } from "@playwright/test";
import type { TabberDiagnosticsSnapshot, TabberSyncBaselineScenarioDefinition } from "@tabber/shared";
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

async function exportDiagnostics(page: any): Promise<TabberDiagnosticsSnapshot> {
  return sendRuntimeMessage(page, { type: "tabber:test:diagnostics:export" });
}

async function waitIdle(page: any, timeoutMs = 15_000): Promise<void> {
  await sendRuntimeMessage(page, { type: "tabber:test:idle:wait", timeoutMs });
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

      const [leftState, rightState, leftDiagnostics, rightDiagnostics, serverMetrics] = await Promise.all([
        sendRuntimeMessage<any>(browsers.left.page, { type: "tabber:test:state:export" }),
        sendRuntimeMessage<any>(browsers.right.page, { type: "tabber:test:state:export" }),
        exportDiagnostics(browsers.left.page),
        exportDiagnostics(browsers.right.page),
        harness.fetchServerMetrics(),
      ]);

      expect(tabsForGroup(leftState, leftLinked.group.id)).toEqual(tabsForGroup(rightState, leftLinked.group.id));
      expect(tabsForGroup(rightState, leftLinked.group.id)).toEqual([
        { url: "https://example.com/alpha-updated", pinned: true },
      ]);
      expect(rightState.windowMappings.some((mapping: any) => mapping.browserWindowId === rightLinked.windowId)).toBe(true);

      await writeSyncBaselineArtifact(testInfo, {
        schemaVersion: 1,
        runId,
        recordedAt: Date.now(),
        worktreeName: harness.runId,
        scenario: {
          name: scenario("two-profile-convergence").name,
          startedAt,
          finishedAt: Date.now(),
          status: "passed",
          thresholds: scenario("two-profile-convergence").thresholds,
          metrics: {
            convergenceMs,
            leftEventCount: leftDiagnostics.events.length,
            rightEventCount: rightDiagnostics.events.length,
          },
        },
        extension: {
          left: leftDiagnostics,
          right: rightDiagnostics,
        },
        server: serverMetrics.metrics,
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
    let right = await harness.openSide("right", `${testInfo.title}-right`);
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

      const restartStartedAt = Date.now();
      right = await harness.openSide("right", `${testInfo.title}-reopened`);
      await startDiagnostics(right.page, runId);
      await sendRuntimeMessage(right.page, {
        type: "tabber:test:fixture:link-window",
        groupId: leftLinked.group.id,
      });
      await Promise.all([waitIdle(left.page), waitIdle(right.page)]);
      const reconnectVisibleMs = Date.now() - restartStartedAt;

      const [leftState, rightState, leftDiagnostics, rightDiagnostics, serverMetrics] = await Promise.all([
        sendRuntimeMessage<any>(left.page, { type: "tabber:test:state:export" }),
        sendRuntimeMessage<any>(right.page, { type: "tabber:test:state:export" }),
        exportDiagnostics(left.page),
        exportDiagnostics(right.page),
        harness.fetchServerMetrics(),
      ]);

      expect(tabsForGroup(leftState, leftLinked.group.id)).toEqual(tabsForGroup(rightState, leftLinked.group.id));
      expect(reconnectVisibleMs).toBeLessThanOrEqual(
        scenario("restart-reconnect-bootstrap").thresholds?.reconnectVisibleMs ?? 5_000
      );

      await writeSyncBaselineArtifact(testInfo, {
        schemaVersion: 1,
        runId,
        recordedAt: Date.now(),
        worktreeName: harness.runId,
        scenario: {
          name: scenario("restart-reconnect-bootstrap").name,
          startedAt: restartStartedAt,
          finishedAt: Date.now(),
          status: "passed",
          thresholds: scenario("restart-reconnect-bootstrap").thresholds,
          metrics: {
            reconnectVisibleMs,
            leftEventCount: leftDiagnostics.events.length,
            rightEventCount: rightDiagnostics.events.length,
          },
        },
        extension: {
          left: leftDiagnostics,
          right: rightDiagnostics,
        },
        server: serverMetrics.metrics,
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

      const startedAt = Date.now();
      const medium = await sendRuntimeMessage<{ workspaceId: string; groupIds: string[]; tabCount: number }>(
        browsers.left.page,
        {
          type: "tabber:test:fixture:seed",
          workspaceName: "sync-baselines-medium",
          groupCount: 50,
          tabsPerGroup: 2,
        }
      );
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

      await sendRuntimeMessage(browsers.right.page, {
        type: "tabber:test:fixture:link-window",
        groupId: medium.groupIds[0],
      });
      await sendRuntimeMessage(browsers.right.page, {
        type: "tabber:test:fixture:link-window",
        groupId: heavy.groupIds[0],
      });
      await Promise.all([waitIdle(browsers.left.page), waitIdle(browsers.right.page, 30_000)]);
      const reconnectVisibleMs = Date.now() - startedAt;

      const [leftDiagnostics, rightDiagnostics, serverMetrics] = await Promise.all([
        exportDiagnostics(browsers.left.page),
        exportDiagnostics(browsers.right.page),
        harness.fetchServerMetrics(),
      ]);

      expect(medium.tabCount).toBe(100);
      expect(heavy.tabCount).toBe(400);

      const finishedAt = Date.now();

      await writeSyncBaselineArtifact(
        testInfo,
        {
          schemaVersion: 1,
          runId,
          recordedAt: finishedAt,
          worktreeName: harness.runId,
          scenario: {
            name: scenario("large-bootstrap-medium").name,
            startedAt,
            finishedAt,
            status: "passed",
            thresholds: scenario("large-bootstrap-medium").thresholds,
            metrics: {
              reconnectVisibleMs,
              mediumGroups: medium.groupIds.length,
              mediumTabs: medium.tabCount,
            },
          },
          extension: {
            left: leftDiagnostics,
            right: rightDiagnostics,
          },
          server: serverMetrics.metrics,
        },
        { fileNameSuffix: "medium" }
      );

      await writeSyncBaselineArtifact(
        testInfo,
        {
          schemaVersion: 1,
          runId,
          recordedAt: finishedAt,
          worktreeName: harness.runId,
          scenario: {
            name: scenario("large-bootstrap-heavy").name,
            startedAt,
            finishedAt,
            status: "passed",
            thresholds: scenario("large-bootstrap-heavy").thresholds,
            metrics: {
              reconnectVisibleMs,
              heavyGroups: heavy.groupIds.length,
              heavyTabs: heavy.tabCount,
            },
          },
          extension: {
            left: leftDiagnostics,
            right: rightDiagnostics,
          },
          server: serverMetrics.metrics,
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
          tabIndex: 0,
          url: "https://example.com/from-left",
        }),
        sendRuntimeMessage(browsers.right.page, {
          type: "tabber:test:window:mutate",
          windowId: rightLinked.windowId,
          action: "pin",
          tabIndex: 1,
          pinned: true,
        }),
      ]);
      await Promise.all([waitIdle(browsers.left.page), waitIdle(browsers.right.page)]);
      const convergenceMs = Date.now() - startedAt;

      const [leftState, rightState, leftDiagnostics, rightDiagnostics, serverMetrics] = await Promise.all([
        sendRuntimeMessage<any>(browsers.left.page, { type: "tabber:test:state:export" }),
        sendRuntimeMessage<any>(browsers.right.page, { type: "tabber:test:state:export" }),
        exportDiagnostics(browsers.left.page),
        exportDiagnostics(browsers.right.page),
        harness.fetchServerMetrics(),
      ]);

      const convergedTabs = tabsForGroup(leftState, groupId);
      expect(convergedTabs).toEqual(tabsForGroup(rightState, groupId));
      expect(convergedTabs.length).toBeGreaterThanOrEqual(2);
      expect(convergedTabs.every((tab) => tab.url.length > 0)).toBe(true);

      await writeSyncBaselineArtifact(testInfo, {
        schemaVersion: 1,
        runId,
        recordedAt: Date.now(),
        worktreeName: harness.runId,
        scenario: {
          name: scenario("concurrent-edits").name,
          startedAt,
          finishedAt: Date.now(),
          status: "passed",
          thresholds: scenario("concurrent-edits").thresholds,
          metrics: {
            convergenceMs,
            leftEventCount: leftDiagnostics.events.length,
            rightEventCount: rightDiagnostics.events.length,
          },
        },
        extension: {
          left: leftDiagnostics,
          right: rightDiagnostics,
        },
        server: serverMetrics.metrics,
      });
    } finally {
      await browsers.close();
    }
});

function sanitizeName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
