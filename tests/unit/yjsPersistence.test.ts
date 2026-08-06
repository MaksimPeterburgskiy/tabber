import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

describe("server Yjs append-log persistence", () => {
  let tempDir: string;

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.stubEnv("TABBER_ENABLE_TEST_HOOKS", "1");
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tabber-yjs-persist-test-"));
    vi.stubEnv("TABBER_DATA_DIR", tempDir);
  });

  afterEach(async () => {
    await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 10 });
  });

  it("serves active-doc bootstrap from appended updates instead of re-encoding the active doc", async () => {
    const { getServerDiagnosticsSnapshot } = await import("../../apps/server/src/diagnostics");
    const { getLatestYjsUpdate, getYDoc } = await import("../../apps/server/src/yjs");
    const docName = "workspace:append-log";
    const doc = await getYDoc(docName);

    doc.getMap("root").set("a", "1");
    const latestUpdate = await getLatestYjsUpdate(docName);

    expect(latestUpdate?.length).toBeGreaterThan(0);

    const snapshot = getServerDiagnosticsSnapshot();
    expect(snapshot.events.some((event) => event.operation === "persist.append" && event.status === "success")).toBe(
      true
    );
    expect(
      snapshot.events.some(
        (event) => event.operation === "bootstrap.load" && event.profileKey === "bootstrap.load.active-doc-persisted"
      )
    ).toBe(true);
    expect(
      snapshot.events.some(
        (event) => event.operation === "persist.encode" && event.profileKey === "persist.encode.bootstrap-active-fallback"
      )
    ).toBe(false);
  });

  it("reports operational document stats for Phase 4D scaling diagnostics", async () => {
    const { getLatestYjsUpdate, getYDoc, getYjsActiveHealthStats, getYjsHealthStats } = await import(
      "../../apps/server/src/yjs"
    );
    const docName = "workspace:health-stats";
    const doc = await getYDoc(docName);

    doc.getMap("root").set("a", "1");
    const latestUpdate = await getLatestYjsUpdate(docName);
    const activeHealth = getYjsActiveHealthStats();
    const health = await getYjsHealthStats({ includeDocuments: true });
    const docStats = health.documents?.find((entry) => entry.docName === docName);

    expect(latestUpdate?.length).toBeGreaterThan(0);
    expect(activeHealth).toEqual({
      activeDocuments: 1,
      connections: 0,
    });
    expect(health.activeDocuments).toBe(1);
    expect(health.persistedDocuments).toBe(1);
    expect(health.updateLogBytes).toBeGreaterThan(0);
    expect(health.updateLogEntries).toBe(1);
    expect(docStats).toMatchObject({
      docName,
      active: true,
      connections: 0,
      updateGeneration: 1,
      updateLogEntries: 1,
      pendingPersist: false,
      pendingCheckpoint: true,
      finalizing: false,
      lastBootstrapPayloadBytes: latestUpdate?.length,
    });
    expect(docStats?.updateLogBytes).toBeGreaterThan(0);
    expect(docStats?.checkpointBytes).toBe(0);

    await vi.runOnlyPendingTimersAsync();
    await getLatestYjsUpdate(docName);
    const flushedHealth = await getYjsHealthStats({ includeDocuments: true });
    const flushedDocStats = flushedHealth.documents?.find((entry) => entry.docName === docName);

    expect(flushedDocStats?.checkpointBytes).toBeGreaterThan(0);
    expect(flushedDocStats?.updateLogBytes).toBe(0);
    expect(flushedDocStats?.updateLogEntries).toBe(0);
    expect(flushedDocStats?.pendingCheckpoint).toBe(false);
    expect(typeof flushedDocStats?.checkpointAgeMs).toBe("number");
  });

  it("falls back to the active doc when an update races with active bootstrap", async () => {
    const { getServerDiagnosticsSnapshot } = await import("../../apps/server/src/diagnostics");
    const { getLatestYjsUpdate, getYDoc } = await import("../../apps/server/src/yjs");
    const docName = "workspace:append-log-race";
    const doc = await getYDoc(docName);

    doc.getMap("root").set("a", "1");
    await getLatestYjsUpdate(docName);

    let mutatedDuringBootstrap = false;
    const originalReadFile = fs.readFile;
    const readFileSpy = vi.spyOn(fs, "readFile").mockImplementation(async (...args) => {
      const filePath = String(args[0]);
      if (!mutatedDuringBootstrap && filePath.endsWith(".updates")) {
        mutatedDuringBootstrap = true;
        doc.getMap("root").set("b", "2");
      }
      return originalReadFile(...args);
    });

    const latestUpdate = await getLatestYjsUpdate(docName);
    readFileSpy.mockRestore();

    const restored = new Y.Doc();
    if (latestUpdate) Y.applyUpdate(restored, latestUpdate);

    expect(restored.getMap("root").get("b")).toBe("2");

    const snapshot = getServerDiagnosticsSnapshot();
    expect(
      snapshot.events.some(
        (event) =>
          event.operation === "bootstrap.load" &&
          event.profileKey === "bootstrap.load.active-doc-persisted-retry" &&
          event.status === "deferred"
      )
    ).toBe(true);
  });

  it("rejects mixed checkpoint and log reads that do not cover the active doc", async () => {
    const { getServerDiagnosticsSnapshot } = await import("../../apps/server/src/diagnostics");
    const { getLatestYjsUpdate, getYDoc } = await import("../../apps/server/src/yjs");
    const docName = "workspace:checkpoint-log-race";
    const doc = await getYDoc(docName);

    doc.getMap("root").set("a", "1");
    await getLatestYjsUpdate(docName);
    await vi.runOnlyPendingTimersAsync();

    doc.getMap("root").set("b", "2");

    let flushedBetweenReads = false;
    const originalReadFile = fs.readFile;
    const readFileSpy = vi.spyOn(fs, "readFile").mockImplementation(async (...args) => {
      const filePath = String(args[0]);
      if (!flushedBetweenReads && filePath.endsWith(".updates")) {
        flushedBetweenReads = true;
        await vi.runOnlyPendingTimersAsync();
      }
      return originalReadFile(...args);
    });

    const latestUpdate = await getLatestYjsUpdate(docName);
    readFileSpy.mockRestore();

    const restored = new Y.Doc();
    if (latestUpdate) Y.applyUpdate(restored, latestUpdate);

    expect(restored.getMap("root").get("b")).toBe("2");

    const snapshot = getServerDiagnosticsSnapshot();
    expect(
      snapshot.events.some(
        (event) =>
          event.operation === "bootstrap.load" &&
          event.profileKey === "bootstrap.load.active-doc-persisted-retry" &&
          event.status === "deferred"
      )
    ).toBe(true);
  });
});
