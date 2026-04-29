import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { selectBootstrapUpdate, shouldFinalizeDocAfterDisconnect } from "../../apps/server/src/bootstrap";

describe("selectBootstrapUpdate", () => {
  it("returns a diff when a valid state vector is provided", () => {
    const doc = new Y.Doc();
    doc.getMap("root").set("a", "1");
    const firstUpdate = Y.encodeStateAsUpdate(doc);
    const stateVector = Buffer.from(Y.encodeStateVector(doc)).toString("base64");

    doc.getMap("root").set("b", "2");
    const latestUpdate = Y.encodeStateAsUpdate(doc);

    const result = selectBootstrapUpdate(latestUpdate, stateVector);
    expect(result.mode).toBe("diff");
    expect(result.returnedBytes).toBeGreaterThan(0);
    expect(result.fullBytes).toBe(latestUpdate.length);
    expect(result.returnedBytes).toBeLessThan(latestUpdate.length);
    expect(firstUpdate.length).toBeGreaterThan(0);
  });

  it("falls back to full update on invalid state vectors", () => {
    const doc = new Y.Doc();
    doc.getMap("root").set("a", "1");
    const latestUpdate = Y.encodeStateAsUpdate(doc);

    const result = selectBootstrapUpdate(latestUpdate, "not-base64");
    expect(result.mode).toBe("full");
    expect(result.invalidStateVector).toBe(true);
  });

  it("preserves requested diff diagnostics for empty documents", () => {
    const result = selectBootstrapUpdate(null, "c3RhdGUtdmVjdG9y");
    expect(result.mode).toBe("empty");
    expect(result.requestedDiff).toBe(true);
    expect(result.update).toBeNull();
  });

  it("returns a tiny diff when the client state vector is already current", () => {
    const doc = new Y.Doc();
    doc.getMap("root").set("a", "1");
    doc.getMap("root").set("b", "2");
    const latestUpdate = Y.encodeStateAsUpdate(doc);
    const stateVector = Buffer.from(Y.encodeStateVector(doc)).toString("base64");

    const result = selectBootstrapUpdate(latestUpdate, stateVector);
    expect(result.mode).toBe("diff");
    expect(result.requestedDiff).toBe(true);
    expect(result.invalidStateVector).toBe(false);
    expect(result.returnedBytes).toBeLessThan(result.fullBytes);
  });
});

describe("shouldFinalizeDocAfterDisconnect", () => {
  it("only finalizes when the last connection closes and no finalization is in flight", () => {
    expect(shouldFinalizeDocAfterDisconnect(0, false)).toBe(true);
    expect(shouldFinalizeDocAfterDisconnect(1, false)).toBe(false);
    expect(shouldFinalizeDocAfterDisconnect(0, true)).toBe(false);
  });
});
