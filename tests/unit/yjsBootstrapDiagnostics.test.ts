import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { recordExtensionDiagnosticMock } = vi.hoisted(() => ({
  recordExtensionDiagnosticMock: vi.fn(async () => undefined),
}));

vi.mock("../../apps/extension/src/lib/diagnostics", () => ({
  recordExtensionDiagnostic: recordExtensionDiagnosticMock,
}));

describe("yjs bootstrap diagnostics", () => {
  beforeEach(() => {
    vi.resetModules();
    recordExtensionDiagnosticMock.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("records timeout failures before rethrowing the bootstrap timeout", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new DOMException("The operation was aborted.", "AbortError");
      })
    );

    const { bootstrapHandleFromServerForTests } = await import("../../apps/extension/src/lib/yjs");

    await expect(
      bootstrapHandleFromServerForTests({
        docName: "ws-workspace-1",
        config: {
          enabled: true,
          serverUrl: "ws://localhost:3000/sync",
          token: "test-token",
        },
      })
    ).rejects.toThrow("Bootstrap timed out after 5000ms for ws-workspace-1");

    expect(recordExtensionDiagnosticMock).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "sync.bootstrap",
        status: "error",
        ids: {
          docName: "ws-workspace-1",
        },
        detail: {
          message: "Bootstrap timed out after 5000ms for ws-workspace-1",
        },
      })
    );
  });
});
