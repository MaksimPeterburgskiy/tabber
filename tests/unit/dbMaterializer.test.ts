import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  TABBER_YJS_ROOT_WORKSPACES_MAP_KEY,
  TABBER_YJS_WORKSPACE_GROUPS_MAP_KEY,
  TABBER_YJS_WORKSPACE_GROUP_TABS_MAP_KEY,
  TABBER_YJS_WORKSPACE_TABS_MAP_KEY,
} from "../../packages/shared/src/sync/yjs";
import {
  db,
  deleteTabGroup,
  getMaterializerDebugState,
  getSessionByBrowserWindowId,
  getTabEntriesForGroup,
  getTabGroup,
  getWorkspace,
  getTabMapping,
  getWindowMapping,
  openTabGroup,
  resetExtensionLocalStateForTests,
  seedWorkspaceFixtureForTests,
  setSessionLinkedGroup,
  setTabMapping,
  setWindowMapping,
  setYjsMaterializerActive,
  updateWorkspace,
  waitForMaterializerIdleForTests,
} from "../../apps/extension/src/lib/db";
import { subscribeDbInvalidated } from "../../apps/extension/src/lib/dbBroadcast";
import { recordExtensionDiagnostic } from "../../apps/extension/src/lib/diagnostics";
import { getRootDocHandle, getWorkspaceDocHandle } from "../../apps/extension/src/lib/yjs";

vi.mock("../../apps/extension/src/lib/diagnostics", () => ({
  profileExtensionDiagnosticStep: async <T>(_event: unknown, run: () => Promise<T>) => run(),
  recordExtensionDiagnostic: vi.fn(async () => undefined),
}));

function createMockBrowser() {
  const storage = new Map<string, unknown>();
  const area = {
    get: vi.fn(async (key?: string | string[] | Record<string, unknown>) => {
      if (typeof key === "string") {
        return storage.has(key) ? { [key]: storage.get(key) } : {};
      }
      if (Array.isArray(key)) {
        return Object.fromEntries(key.filter((entry) => storage.has(entry)).map((entry) => [entry, storage.get(entry)]));
      }
      if (key && typeof key === "object") {
        return Object.fromEntries(
          Object.keys(key).map((entry) => [entry, storage.has(entry) ? storage.get(entry) : key[entry]])
        );
      }
      return Object.fromEntries(storage.entries());
    }),
    set: vi.fn(async (value: Record<string, unknown>) => {
      for (const [key, entry] of Object.entries(value)) {
        storage.set(key, entry);
      }
    }),
    remove: vi.fn(async (key: string | string[]) => {
      for (const entry of Array.isArray(key) ? key : [key]) {
        storage.delete(entry);
      }
    }),
  };

  return {
    runtime: {
      getURL: vi.fn((path = "") => `chrome-extension://tabber/${path}`),
      sendMessage: vi.fn(async () => undefined),
    },
    storage: {
      local: area,
      session: area,
    },
  };
}

function getWorkspaceTypes(workspaceId: string): Promise<{
  yTabs: Y.Map<Record<string, unknown>>;
  yGroupTabsMap: Y.Map<Y.Array<string>>;
}> {
  return getWorkspaceDocHandle(workspaceId).then((ws) => ({
    yTabs: ws.doc.getMap<Record<string, unknown>>(TABBER_YJS_WORKSPACE_TABS_MAP_KEY),
    yGroupTabsMap: ws.doc.getMap<Y.Array<string>>(TABBER_YJS_WORKSPACE_GROUP_TABS_MAP_KEY),
  }));
}

describe("db incremental materializer", () => {
  beforeEach(async () => {
    (globalThis as typeof globalThis & { browser?: ReturnType<typeof createMockBrowser> }).browser =
      createMockBrowser();
    vi.mocked(recordExtensionDiagnostic).mockReset();
    vi.mocked(recordExtensionDiagnostic).mockResolvedValue(undefined);
    await resetExtensionLocalStateForTests();
  });

  afterEach(async () => {
    await resetExtensionLocalStateForTests();
    delete (globalThis as typeof globalThis & { browser?: ReturnType<typeof createMockBrowser> }).browser;
    vi.restoreAllMocks();
  });

  it("materializes a tab move across groups when the tab and order arrays change in one transaction", async () => {
    const fixture = await seedWorkspaceFixtureForTests({
      workspaceName: "Incremental Move",
      groupCount: 2,
      tabsPerGroup: 2,
    });
    const [sourceGroupId, destinationGroupId] = fixture.groupIds;

    await setYjsMaterializerActive(true);
    await waitForMaterializerIdleForTests();

    const sourceTabsBefore = await getTabEntriesForGroup(sourceGroupId);
    const destinationTabsBefore = await getTabEntriesForGroup(destinationGroupId);
    const movingTab = sourceTabsBefore[0];
    const { yTabs, yGroupTabsMap } = await getWorkspaceTypes(fixture.workspaceId);
    const sourceOrder = yGroupTabsMap.get(sourceGroupId);
    const destinationOrder = yGroupTabsMap.get(destinationGroupId);

    expect(sourceOrder).toBeDefined();
    expect(destinationOrder).toBeDefined();

    const movingTabDoc = yTabs.get(movingTab.id);
    expect(movingTabDoc).toBeDefined();

    const sourceIndex = sourceOrder!.toArray().indexOf(movingTab.id);
    expect(sourceIndex).toBeGreaterThanOrEqual(0);

    const updatedAt =
      typeof movingTabDoc!.updatedAt === "number" ? movingTabDoc!.updatedAt + 1 : Date.now();

    const workspaceHandle = await getWorkspaceDocHandle(fixture.workspaceId);
    workspaceHandle.doc.transact(() => {
      sourceOrder!.delete(sourceIndex, 1);
      destinationOrder!.insert(1, [movingTab.id]);
      yTabs.set(movingTab.id, {
        ...movingTabDoc!,
        groupId: destinationGroupId,
        updatedAt,
      });
    });

    await waitForMaterializerIdleForTests();

    const sourceTabsAfter = await getTabEntriesForGroup(sourceGroupId);
    const destinationTabsAfter = await getTabEntriesForGroup(destinationGroupId);

    expect(sourceTabsAfter.map((tab) => tab.id)).toEqual(sourceTabsBefore.slice(1).map((tab) => tab.id));
    expect(destinationTabsAfter.map((tab) => tab.id)).toEqual([
      destinationTabsBefore[0].id,
      movingTab.id,
      destinationTabsBefore[1].id,
    ]);
    expect(destinationTabsAfter[1]).toMatchObject({
      id: movingTab.id,
      groupId: destinationGroupId,
      position: 1,
    });
  });

  it("does not resurrect deleted groups when a workspace materialize timer is already pending", async () => {
    const fixture = await seedWorkspaceFixtureForTests({
      workspaceName: "Pending Delete",
      groupCount: 1,
      tabsPerGroup: 2,
    });
    const [groupId] = fixture.groupIds;

    await setYjsMaterializerActive(true);
    await waitForMaterializerIdleForTests();

    const tabsBefore = await getTabEntriesForGroup(groupId);
    const trackedTab = tabsBefore[0];

    await setWindowMapping(groupId, 77, true);
    await setSessionLinkedGroup(77, groupId);
    await setTabMapping(trackedTab.id, 501, groupId);

    const { yTabs } = await getWorkspaceTypes(fixture.workspaceId);
    const trackedTabDoc = yTabs.get(trackedTab.id);
    expect(trackedTabDoc).toBeDefined();

    const workspaceHandle = await getWorkspaceDocHandle(fixture.workspaceId);
    workspaceHandle.doc.transact(() => {
      yTabs.set(trackedTab.id, {
        ...trackedTabDoc!,
        title: "queued-before-delete",
        updatedAt:
          typeof trackedTabDoc!.updatedAt === "number" ? trackedTabDoc!.updatedAt + 1 : Date.now(),
      });
    });

    expect(getMaterializerDebugState().pendingWorkspaceIds).toContain(fixture.workspaceId);

    await deleteTabGroup(groupId);
    await waitForMaterializerIdleForTests();

    expect(await getTabGroup(groupId)).toBeUndefined();
    expect(await getTabEntriesForGroup(groupId)).toEqual([]);
    expect(await getWindowMapping(groupId)).toBeUndefined();
    expect(await getTabMapping(trackedTab.id)).toBeUndefined();
    expect((await getSessionByBrowserWindowId(77))?.linkedGroupId).toBeUndefined();
  });

  it("re-attaches observers when a groupTabs array is replaced", async () => {
    const fixture = await seedWorkspaceFixtureForTests({
      workspaceName: "Replace Order Array",
      groupCount: 1,
      tabsPerGroup: 3,
    });
    const [groupId] = fixture.groupIds;

    await setYjsMaterializerActive(true);
    await waitForMaterializerIdleForTests();

    const tabsBefore = await getTabEntriesForGroup(groupId);
    const originalOrder = tabsBefore.map((tab) => tab.id);
    const replacementOrder = [originalOrder[2], originalOrder[0], originalOrder[1]];
    const { yGroupTabsMap } = await getWorkspaceTypes(fixture.workspaceId);
    const replacement = new Y.Array<string>();
    replacement.insert(0, replacementOrder);

    const workspaceHandle = await getWorkspaceDocHandle(fixture.workspaceId);
    workspaceHandle.doc.transact(() => {
      yGroupTabsMap.set(groupId, replacement);
    });

    await waitForMaterializerIdleForTests();
    expect((await getTabEntriesForGroup(groupId)).map((tab) => tab.id)).toEqual(replacementOrder);

    workspaceHandle.doc.transact(() => {
      replacement.delete(0, 1);
      replacement.insert(2, [replacementOrder[0]]);
    });

    await waitForMaterializerIdleForTests();
    expect((await getTabEntriesForGroup(groupId)).map((tab) => tab.id)).toEqual([
      replacementOrder[1],
      replacementOrder[2],
      replacementOrder[0],
    ]);
  });

  it("materializes tabs for a group when the group record arrives after its tab state", async () => {
    const fixture = await seedWorkspaceFixtureForTests({
      workspaceName: "Late Group Record",
      groupCount: 1,
      tabsPerGroup: 2,
    });
    const [groupId] = fixture.groupIds;

    await setYjsMaterializerActive(true);
    await waitForMaterializerIdleForTests();

    const tabsBefore = await getTabEntriesForGroup(groupId);
    const workspaceHandle = await getWorkspaceDocHandle(fixture.workspaceId);
    const yGroups = workspaceHandle.doc.getMap<Record<string, unknown>>(TABBER_YJS_WORKSPACE_GROUPS_MAP_KEY);
    const { yTabs, yGroupTabsMap } = await getWorkspaceTypes(fixture.workspaceId);
    const groupRecord = yGroups.get(groupId);
    const order = yGroupTabsMap.get(groupId);

    expect(groupRecord).toBeDefined();
    expect(order).toBeDefined();

    workspaceHandle.doc.transact(() => {
      yGroups.delete(groupId);
    });
    await waitForMaterializerIdleForTests();

    expect(await getTabGroup(groupId)).toBeUndefined();
    expect(await getTabEntriesForGroup(groupId)).toEqual([]);

    workspaceHandle.doc.transact(() => {
      yGroups.set(groupId, groupRecord!);
    });
    await waitForMaterializerIdleForTests();

    expect(await getTabGroup(groupId)).toBeDefined();
    expect((await getTabEntriesForGroup(groupId)).map((tab) => tab.id)).toEqual(
      tabsBefore.map((tab) => tab.id)
    );

    // Keep the order array in use so the scenario reflects an earlier tab/order update
    // that arrived before the group record was reintroduced.
    expect(order!.toArray()).toEqual(tabsBefore.map((tab) => tab.id));
    expect(yTabs.size).toBeGreaterThanOrEqual(tabsBefore.length);
  });

  it("materializes a one-tab metadata edit without rewriting the group", async () => {
    const fixture = await seedWorkspaceFixtureForTests({
      workspaceName: "One Tab Edit",
      groupCount: 1,
      tabsPerGroup: 3,
    });
    const [groupId] = fixture.groupIds;

    await setYjsMaterializerActive(true);
    await waitForMaterializerIdleForTests();

    const tabsBefore = await getTabEntriesForGroup(groupId);
    const editedTab = tabsBefore[1];
    const { yTabs } = await getWorkspaceTypes(fixture.workspaceId);
    const editedTabDoc = yTabs.get(editedTab.id);
    expect(editedTabDoc).toBeDefined();

    vi.mocked(recordExtensionDiagnostic).mockClear();
    const workspaceHandle = await getWorkspaceDocHandle(fixture.workspaceId);
    workspaceHandle.doc.transact(() => {
      yTabs.set(editedTab.id, {
        ...editedTabDoc!,
        title: "edited title",
        updatedAt:
          typeof editedTabDoc!.updatedAt === "number" ? editedTabDoc!.updatedAt + 1 : Date.now(),
      });
    });

    await waitForMaterializerIdleForTests();

    const tabsAfter = await getTabEntriesForGroup(groupId);
    expect(tabsAfter.map((tab) => tab.id)).toEqual(tabsBefore.map((tab) => tab.id));
    expect(tabsAfter[1]).toMatchObject({
      id: editedTab.id,
      title: "edited title",
      position: 1,
    });

    const workspaceMaterializeCalls = vi
      .mocked(recordExtensionDiagnostic)
      .mock.calls.map(([event]) => event)
      .filter((event) => event.operation === "materialize.workspace" && event.status === "success");
    expect(workspaceMaterializeCalls).toHaveLength(1);
    expect(workspaceMaterializeCalls[0].counts).toMatchObject({
      rowsWritten: 1,
      dirtyTabEntries: 1,
      dirtyTabGroups: 0,
      incrementalPass: 1,
      fullPass: 0,
    });
  });

  it("keeps the last safe row when synced state supplies an unsafe URL", async () => {
    const fixture = await seedWorkspaceFixtureForTests({
      workspaceName: "Unsafe Remote URL",
      groupCount: 1,
      tabsPerGroup: 1,
    });
    const [groupId] = fixture.groupIds;

    await setYjsMaterializerActive(true);
    await waitForMaterializerIdleForTests();

    const [tabBefore] = await getTabEntriesForGroup(groupId);
    const { yTabs } = await getWorkspaceTypes(fixture.workspaceId);
    const tabDoc = yTabs.get(tabBefore.id);
    expect(tabDoc).toBeDefined();

    const workspaceHandle = await getWorkspaceDocHandle(fixture.workspaceId);
    workspaceHandle.doc.transact(() => {
      yTabs.set(tabBefore.id, {
        ...tabDoc!,
        url: "data:text/html,<script>alert(1)</script>",
        updatedAt: typeof tabDoc!.updatedAt === "number" ? tabDoc!.updatedAt + 1 : Date.now(),
      });
    });

    await waitForMaterializerIdleForTests();

    expect(await getTabEntriesForGroup(groupId)).toEqual([tabBefore]);
  });

  it("rejects an unsafe stored URL before opening a tab group", async () => {
    const fixture = await seedWorkspaceFixtureForTests({
      workspaceName: "Unsafe Stored URL",
      groupCount: 1,
      tabsPerGroup: 1,
    });
    const [groupId] = fixture.groupIds;

    await setYjsMaterializerActive(true);
    await waitForMaterializerIdleForTests();

    const [tab] = await getTabEntriesForGroup(groupId);
    await db.tabEntries.update(tab.id, {
      url: "file:///tmp/payload.html",
    });

    await expect(openTabGroup(groupId)).rejects.toThrow(
      "Refusing to open a tab group containing a non-HTTP(S) URL"
    );
  });

  it("emits the same materialization id through runtime and broadcast notifications", async () => {
    const fixture = await seedWorkspaceFixtureForTests({
      workspaceName: "Materialization Token",
      groupCount: 1,
      tabsPerGroup: 2,
    });
    const [groupId] = fixture.groupIds;

    await setYjsMaterializerActive(true);
    await waitForMaterializerIdleForTests();

    const tabsBefore = await getTabEntriesForGroup(groupId);
    const editedTab = tabsBefore[0];
    const { yTabs } = await getWorkspaceTypes(fixture.workspaceId);
    const editedTabDoc = yTabs.get(editedTab.id);
    expect(editedTabDoc).toBeDefined();

    const broadcastMessages: Array<{ materializationId?: string }> = [];
    const unsubscribe = subscribeDbInvalidated((message) => {
      if (message.scope === "workspace" && message.workspaceId === fixture.workspaceId) {
        broadcastMessages.push(message);
      }
    });

    const browserMock = (globalThis as typeof globalThis & { browser: ReturnType<typeof createMockBrowser> }).browser;
    browserMock.runtime.sendMessage.mockClear();

    try {
      const workspaceHandle = await getWorkspaceDocHandle(fixture.workspaceId);
      workspaceHandle.doc.transact(() => {
        yTabs.set(editedTab.id, {
          ...editedTabDoc!,
          title: "tokenized edit",
          updatedAt:
            typeof editedTabDoc!.updatedAt === "number" ? editedTabDoc!.updatedAt + 1 : Date.now(),
        });
      });

      await waitForMaterializerIdleForTests();
    } finally {
      unsubscribe();
    }

    const runtimeMessages = browserMock.runtime.sendMessage.mock.calls
      .map(([message]) => message as { scope?: string; workspaceId?: string; materializationId?: string })
      .filter((message) => message.scope === "workspace" && message.workspaceId === fixture.workspaceId);

    expect(broadcastMessages.at(-1)?.materializationId).toMatch(/^workspace:/);
    expect(runtimeMessages.at(-1)?.materializationId).toBe(broadcastMessages.at(-1)?.materializationId);
  });

  it("updates root workspace metadata without rematerializing workspace docs", async () => {
    const fixture = await seedWorkspaceFixtureForTests({
      workspaceName: "Root Metadata",
      groupCount: 1,
      tabsPerGroup: 1,
    });

    await setYjsMaterializerActive(true);
    await waitForMaterializerIdleForTests();

    vi.mocked(recordExtensionDiagnostic).mockClear();
    await updateWorkspace(fixture.workspaceId, { name: "Root Metadata Renamed" });
    await waitForMaterializerIdleForTests();

    const diagnosticEvents = vi.mocked(recordExtensionDiagnostic).mock.calls.map(([event]) => event);
    expect(
      diagnosticEvents.filter((event) => event.operation === "materialize.workspace" && event.status === "success")
    ).toEqual([]);
    expect(
      diagnosticEvents.some((event) => event.operation === "materialize.root" && event.status === "success")
    ).toBe(true);
  });

  it("retries deferred workspace work after an active pass fails", async () => {
    const fixture = await seedWorkspaceFixtureForTests({
      workspaceName: "Workspace Retry",
      groupCount: 1,
      tabsPerGroup: 2,
    });
    const [groupId] = fixture.groupIds;

    await setYjsMaterializerActive(true);
    await waitForMaterializerIdleForTests();

    const tabsBefore = await getTabEntriesForGroup(groupId);
    const firstTab = tabsBefore[0];
    const secondTab = tabsBefore[1];
    const { yTabs } = await getWorkspaceTypes(fixture.workspaceId);
    const firstTabDoc = yTabs.get(firstTab.id);
    const secondTabDoc = yTabs.get(secondTab.id);
    expect(firstTabDoc).toBeDefined();
    expect(secondTabDoc).toBeDefined();

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let injectedDeferredWork = false;
    let threw = false;
    const workspaceHandle = await getWorkspaceDocHandle(fixture.workspaceId);
    vi.mocked(recordExtensionDiagnostic).mockImplementation(async (event) => {
      if (event.operation === "materialize.workspace" && event.status === "success" && !threw) {
        injectedDeferredWork = true;
        workspaceHandle.doc.transact(() => {
          yTabs.set(secondTab.id, {
            ...secondTabDoc!,
            title: "deferred retry title",
            updatedAt:
              typeof secondTabDoc!.updatedAt === "number" ? secondTabDoc!.updatedAt + 1 : Date.now(),
          });
        });
        threw = true;
        throw new Error("forced workspace materializer failure");
      }
    });

    workspaceHandle.doc.transact(() => {
      yTabs.set(firstTab.id, {
        ...firstTabDoc!,
        title: "first pass title",
        updatedAt:
          typeof firstTabDoc!.updatedAt === "number" ? firstTabDoc!.updatedAt + 1 : Date.now(),
      });
    });

    await waitForMaterializerIdleForTests();

    const tabsAfter = await getTabEntriesForGroup(groupId);
    expect(injectedDeferredWork).toBe(true);
    expect(warnSpy).toHaveBeenCalled();
    expect(tabsAfter.find((tab) => tab.id === firstTab.id)?.title).toBe("first pass title");
    expect(tabsAfter.find((tab) => tab.id === secondTab.id)?.title).toBe("deferred retry title");
  });

  it("retries deferred root work after an active pass fails", async () => {
    const fixture = await seedWorkspaceFixtureForTests({
      workspaceName: "Root Retry",
      groupCount: 1,
      tabsPerGroup: 1,
    });

    await setYjsMaterializerActive(true);
    await waitForMaterializerIdleForTests();

    const rootHandle = await getRootDocHandle();
    const yWorkspaces = rootHandle.doc.getMap<Record<string, unknown>>(TABBER_YJS_ROOT_WORKSPACES_MAP_KEY);
    const workspaceDoc = yWorkspaces.get(fixture.workspaceId);
    expect(workspaceDoc).toBeDefined();

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let injectedDeferredWork = false;
    let threw = false;
    vi.mocked(recordExtensionDiagnostic).mockImplementation(async (event) => {
      if (event.operation === "materialize.root" && event.status === "success" && !threw) {
        injectedDeferredWork = true;
        rootHandle.doc.transact(() => {
          yWorkspaces.set(fixture.workspaceId, {
            ...workspaceDoc!,
            name: "deferred root retry",
          });
        });
        threw = true;
        throw new Error("forced root materializer failure");
      }
    });

    rootHandle.doc.transact(() => {
      yWorkspaces.set(fixture.workspaceId, {
        ...workspaceDoc!,
        name: "first root pass",
      });
    });

    await waitForMaterializerIdleForTests();

    expect(injectedDeferredWork).toBe(true);
    expect(warnSpy).toHaveBeenCalled();
    expect((await getWorkspace(fixture.workspaceId))?.name).toBe("deferred root retry");
  });
});
