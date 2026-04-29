import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createWorkspace,
  db,
  getAllWorkspaces,
  getRecentWorkspaceVisits,
  getTabEntriesForGroup,
  getTabGroupsForWorkspace,
  getWorkspaceStats,
  getWorkspaceStatsByWorkspaceIds,
  resetExtensionLocalStateForTests,
  seedWorkspaceFixtureForTests,
  updateWorkspace,
} from "../../apps/extension/src/lib/db";

vi.mock("../../apps/extension/src/lib/diagnostics", () => ({
  profileExtensionDiagnosticStep: async <T>(_event: unknown, run: () => Promise<T>) => run(),
  recordExtensionDiagnostic: vi.fn(async () => undefined),
}));

function createMockBrowser() {
  return {
    runtime: {
      getURL: vi.fn((path = "") => `chrome-extension://tabber/${path}`),
      sendMessage: vi.fn(async () => undefined),
    },
    storage: {
      local: {
        get: vi.fn(async () => ({})),
        set: vi.fn(async () => undefined),
        remove: vi.fn(async () => undefined),
      },
      session: {
        get: vi.fn(async () => ({})),
        set: vi.fn(async () => undefined),
        remove: vi.fn(async () => undefined),
      },
    },
  };
}

describe("db hot path queries", () => {
  beforeEach(async () => {
    (globalThis as typeof globalThis & { browser?: ReturnType<typeof createMockBrowser> }).browser =
      createMockBrowser();
    await resetExtensionLocalStateForTests();
  });

  afterEach(async () => {
    await resetExtensionLocalStateForTests();
    delete (globalThis as typeof globalThis & { browser?: ReturnType<typeof createMockBrowser> }).browser;
    vi.restoreAllMocks();
  });

  it("returns non-archived workspaces in sort order from the archived/order index", async () => {
    const third = await createWorkspace("Third", { sortOrder: 30 });
    const first = await createWorkspace("First", { sortOrder: 10 });
    const archived = await createWorkspace("Archived", { sortOrder: 5 });
    const second = await createWorkspace("Second", { sortOrder: 20 });

    await updateWorkspace(archived.id, { archived: true });

    await expect(getAllWorkspaces()).resolves.toEqual([
      expect.objectContaining({ id: first.id, archived: false, archivedSortKey: 0 }),
      expect.objectContaining({ id: second.id, archived: false, archivedSortKey: 0 }),
      expect.objectContaining({ id: third.id, archived: false, archivedSortKey: 0 }),
    ]);
  });

  it("returns groups and tabs in parent-scoped position order", async () => {
    const fixture = await seedWorkspaceFixtureForTests({
      workspaceName: "Ordered",
      groupCount: 3,
      tabsPerGroup: 3,
    });

    const groups = await getTabGroupsForWorkspace(fixture.workspaceId);
    expect(groups.map((group) => group.id)).toEqual(fixture.groupIds);

    const tabs = await getTabEntriesForGroup(fixture.groupIds[1]);
    expect(tabs.map((tab) => tab.position)).toEqual([0, 1, 2]);
    expect(tabs.map((tab) => tab.title)).toEqual(["Fixture 2-1", "Fixture 2-2", "Fixture 2-3"]);
  });

  it("computes workspace stats with one batched tab scan per workspace set", async () => {
    const first = await seedWorkspaceFixtureForTests({
      workspaceName: "Stats A",
      groupCount: 2,
      tabsPerGroup: 3,
    });
    const second = await seedWorkspaceFixtureForTests({
      workspaceName: "Stats B",
      groupCount: 1,
      tabsPerGroup: 4,
    });

    await expect(getWorkspaceStats(first.workspaceId)).resolves.toEqual({ groupCount: 2, tabCount: 6 });

    const statsByWorkspaceId = await getWorkspaceStatsByWorkspaceIds([first.workspaceId, second.workspaceId]);
    expect(statsByWorkspaceId.get(first.workspaceId)).toEqual({ groupCount: 2, tabCount: 6 });
    expect(statsByWorkspaceId.get(second.workspaceId)).toEqual({ groupCount: 1, tabCount: 4 });
  });

  it("returns recent workspace visits using workspace-scoped lastSeenAt order", async () => {
    const workspaceA = await createWorkspace("History A");
    const workspaceB = await createWorkspace("History B");

    await db.workspaceVisits.bulkAdd([
      {
        id: "visit-a-1",
        workspaceId: workspaceA.id,
        urlId: "a-1",
        url: "https://example.com/a1",
        title: "Older",
        hostname: "example.com",
        lastSeenAt: 100,
        visitCount: 1,
        createdAt: 100,
        updatedAt: 100,
      },
      {
        id: "visit-b-1",
        workspaceId: workspaceB.id,
        urlId: "b-1",
        url: "https://example.com/b1",
        title: "Other workspace",
        hostname: "example.com",
        lastSeenAt: 300,
        visitCount: 1,
        createdAt: 300,
        updatedAt: 300,
      },
      {
        id: "visit-a-2",
        workspaceId: workspaceA.id,
        urlId: "a-2",
        url: "https://example.com/a2",
        title: "Newest",
        hostname: "example.com",
        lastSeenAt: 200,
        visitCount: 1,
        createdAt: 200,
        updatedAt: 200,
      },
    ]);

    await expect(getRecentWorkspaceVisits(workspaceA.id, 2)).resolves.toEqual([
      expect.objectContaining({ id: "visit-a-2" }),
      expect.objectContaining({ id: "visit-a-1" }),
    ]);
  });
});
