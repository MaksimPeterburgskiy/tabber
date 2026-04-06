import * as Y from "yjs";

export interface BootstrapSelectionResult {
  mode: "empty" | "full" | "diff";
  invalidStateVector: boolean;
  requestedDiff: boolean;
  fullBytes: number;
  returnedBytes: number;
  update: Uint8Array | null;
}

export function selectBootstrapUpdate(
  latestUpdate: Uint8Array | null,
  stateVectorBase64?: string
): BootstrapSelectionResult {
  if (!latestUpdate || latestUpdate.length === 0) {
    return {
      mode: "empty",
      invalidStateVector: false,
      requestedDiff: false,
      fullBytes: 0,
      returnedBytes: 0,
      update: null,
    };
  }

  const requestedDiff = typeof stateVectorBase64 === "string" && stateVectorBase64.length > 0;
  let invalidStateVector = false;
  let update = latestUpdate;
  let mode: BootstrapSelectionResult["mode"] = "full";

  if (requestedDiff) {
    try {
      const stateVector = new Uint8Array(Buffer.from(stateVectorBase64, "base64"));
      update = Y.diffUpdate(latestUpdate, stateVector);
      mode = "diff";
    } catch {
      invalidStateVector = true;
      update = latestUpdate;
      mode = "full";
    }
  }

  return {
    mode,
    invalidStateVector,
    requestedDiff,
    fullBytes: latestUpdate.length,
    returnedBytes: update.length,
    update,
  };
}

export function shouldFinalizeDocAfterDisconnect(connectionCount: number, finalizationInFlight: boolean): boolean {
  return connectionCount === 0 && !finalizationInFlight;
}
