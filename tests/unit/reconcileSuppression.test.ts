import { describe, expect, it } from "vitest";
import {
  clearWindowReconcileSuppression,
  getWindowReconcileSuppressionStatus,
  restoreWindowReconcileSuppression,
  setWindowReconcileSuppression,
  type WindowReconcileSuppressionState,
} from "../../apps/extension/src/lib/reconcileSuppression";

function createState(): WindowReconcileSuppressionState {
  return {
    untilMsByWindowId: new Map<number, number>(),
    activeWindowIds: new Set<number>(),
  };
}

describe("reconcile suppression", () => {
  it("keeps active suppression bounded by the fallback deadline", () => {
    const state = createState();

    setWindowReconcileSuppression(state, 7, {
      fallbackMs: 5_000,
      nowMs: 1_000,
    });

    expect(getWindowReconcileSuppressionStatus(state, 7, 5_999)).toEqual({
      untilMs: 6_000,
      expiredTimedSuppression: false,
      expiredActiveSuppression: false,
    });

    expect(getWindowReconcileSuppressionStatus(state, 7, 6_001)).toEqual({
      expiredTimedSuppression: true,
      expiredActiveSuppression: true,
    });
    expect(state.untilMsByWindowId.has(7)).toBe(false);
    expect(state.activeWindowIds.has(7)).toBe(false);
  });

  it("converts active suppression into a short timed tail", () => {
    const state = createState();

    setWindowReconcileSuppression(state, 11, {
      fallbackMs: 5_000,
      nowMs: 1_000,
    });
    setWindowReconcileSuppression(state, 11, {
      fallbackMs: 5_000,
      durationMs: 300,
      nowMs: 1_200,
    });

    expect(state.activeWindowIds.has(11)).toBe(false);
    expect(getWindowReconcileSuppressionStatus(state, 11, 1_499)).toEqual({
      untilMs: 1_500,
      expiredTimedSuppression: false,
      expiredActiveSuppression: false,
    });
  });

  it("clears both timed and active suppression state together", () => {
    const state = createState();

    setWindowReconcileSuppression(state, 23, {
      fallbackMs: 5_000,
      nowMs: 10,
    });

    expect(clearWindowReconcileSuppression(state, 23)).toEqual({
      removedTimedSuppression: true,
      removedActiveSuppression: true,
    });
    expect(getWindowReconcileSuppressionStatus(state, 23, 11)).toEqual({
      expiredTimedSuppression: false,
      expiredActiveSuppression: false,
    });
  });

  it("restores active suppression when session-backed storage is available", () => {
    const state = createState();

    restoreWindowReconcileSuppression(state, {
      timedEntries: [[31, 6_000]],
      activeWindowIds: [31],
      canRestoreActiveSuppression: true,
      nowMs: 1_000,
    });

    expect(getWindowReconcileSuppressionStatus(state, 31, 5_999)).toEqual({
      untilMs: 6_000,
      expiredTimedSuppression: false,
      expiredActiveSuppression: false,
    });
  });

  it("drops restored active fallback suppression when only local storage is available", () => {
    const state = createState();

    restoreWindowReconcileSuppression(state, {
      timedEntries: [
        [41, 6_000],
        [42, 1_500],
      ],
      activeWindowIds: [41],
      canRestoreActiveSuppression: false,
      nowMs: 1_000,
    });

    expect(getWindowReconcileSuppressionStatus(state, 41, 1_001)).toEqual({
      expiredTimedSuppression: false,
      expiredActiveSuppression: false,
    });
    expect(getWindowReconcileSuppressionStatus(state, 42, 1_001)).toEqual({
      untilMs: 1_500,
      expiredTimedSuppression: false,
      expiredActiveSuppression: false,
    });
  });
});
