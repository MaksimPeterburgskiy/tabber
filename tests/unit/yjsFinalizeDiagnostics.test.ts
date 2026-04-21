import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

class FakeConn extends EventEmitter {
  OPEN = 1;
  readyState = 1;
  binaryType = "arraybuffer";

  send(_message: Uint8Array, _options: object, callback?: (error?: unknown) => void): void {
    callback?.();
  }

  ping(): void {
    // no-op
  }

  close(): void {
    this.readyState = 3;
    this.emit("close");
  }
}

describe("persist.finalize-on-disconnect diagnostics", () => {
  let tempDir: string;

  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv("TABBER_ENABLE_TEST_HOOKS", "1");
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tabber-yjs-test-"));
    vi.stubEnv("TABBER_DATA_DIR", tempDir);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("keeps lifecycle start events out of the terminal finalize profile aggregate", async () => {
    const { getServerDiagnosticsSnapshot } = await import("../../apps/server/src/diagnostics");
    const { docs, setupWSConnection } = await import("../../apps/server/src/yjs");

    const conn = new FakeConn();
    const docName = "workspace:test";

    await setupWSConnection(conn, docName);
    conn.close();

    await vi.waitFor(() => {
      expect(docs.has(docName)).toBe(false);
    });

    const snapshot = getServerDiagnosticsSnapshot();
    const finalizeProfile = snapshot.profiles["persist.finalize-on-disconnect"];
    const finalizeStartProfile = snapshot.profiles["persist.finalize-on-disconnect.start"];

    expect(finalizeProfile?.samples).toBe(1);
    expect(finalizeProfile?.statuses).toEqual({ success: 1 });
    expect(finalizeStartProfile?.samples).toBe(1);
    expect(finalizeStartProfile?.statuses).toEqual({ start: 1 });
  });
});
