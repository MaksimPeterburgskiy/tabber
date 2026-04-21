export interface WindowReconcileSuppressionState {
  untilMsByWindowId: Map<number, number>;
  activeWindowIds: Set<number>;
}

export interface WindowReconcileSuppressionStatus {
  untilMs?: number;
  expiredTimedSuppression: boolean;
  expiredActiveSuppression: boolean;
}

export interface RestoreWindowReconcileSuppressionOptions {
  timedEntries?: Array<[number, number]>;
  activeWindowIds?: number[];
  canRestoreActiveSuppression: boolean;
  nowMs?: number;
}

export function setWindowReconcileSuppression(
  state: WindowReconcileSuppressionState,
  windowId: number,
  options: { fallbackMs: number; durationMs?: number; nowMs?: number }
): void {
  const nowMs = options.nowMs ?? Date.now();

  if (options.durationMs === undefined) {
    state.activeWindowIds.add(windowId);
    state.untilMsByWindowId.set(windowId, nowMs + options.fallbackMs);
    return;
  }

  state.activeWindowIds.delete(windowId);
  state.untilMsByWindowId.set(windowId, nowMs + options.durationMs);
}

export function clearWindowReconcileSuppression(
  state: WindowReconcileSuppressionState,
  windowId: number
): { removedTimedSuppression: boolean; removedActiveSuppression: boolean } {
  return {
    removedTimedSuppression: state.untilMsByWindowId.delete(windowId),
    removedActiveSuppression: state.activeWindowIds.delete(windowId),
  };
}

export function restoreWindowReconcileSuppression(
  state: WindowReconcileSuppressionState,
  options: RestoreWindowReconcileSuppressionOptions
): void {
  state.untilMsByWindowId.clear();
  state.activeWindowIds.clear();

  for (const [windowId, untilMs] of options.timedEntries ?? []) {
    if (typeof windowId !== "number" || !Number.isFinite(windowId)) continue;
    if (typeof untilMs !== "number" || !Number.isFinite(untilMs)) continue;
    state.untilMsByWindowId.set(windowId, untilMs);
  }

  const activeWindowIds = new Set(
    (options.activeWindowIds ?? []).filter((windowId) => typeof windowId === "number" && Number.isFinite(windowId))
  );
  if (options.canRestoreActiveSuppression) {
    for (const windowId of activeWindowIds) {
      if (state.untilMsByWindowId.has(windowId)) {
        state.activeWindowIds.add(windowId);
      }
    }
  } else {
    for (const windowId of activeWindowIds) {
      state.untilMsByWindowId.delete(windowId);
    }
  }

  const nowMs = options.nowMs ?? Date.now();
  for (const [windowId, untilMs] of state.untilMsByWindowId.entries()) {
    if (untilMs <= nowMs) {
      state.untilMsByWindowId.delete(windowId);
      state.activeWindowIds.delete(windowId);
    }
  }
}

export function getWindowReconcileSuppressionStatus(
  state: WindowReconcileSuppressionState,
  windowId: number,
  nowMs = Date.now()
): WindowReconcileSuppressionStatus {
  const untilMs = state.untilMsByWindowId.get(windowId);

  if (state.activeWindowIds.has(windowId)) {
    if (untilMs !== undefined && nowMs <= untilMs) {
      return {
        untilMs,
        expiredTimedSuppression: false,
        expiredActiveSuppression: false,
      };
    }

    state.activeWindowIds.delete(windowId);
    const expiredTimedSuppression =
      untilMs !== undefined ? state.untilMsByWindowId.delete(windowId) : false;

    return {
      expiredTimedSuppression,
      expiredActiveSuppression: true,
    };
  }

  if (untilMs === undefined) {
    return {
      expiredTimedSuppression: false,
      expiredActiveSuppression: false,
    };
  }

  if (nowMs > untilMs) {
    state.untilMsByWindowId.delete(windowId);
    return {
      expiredTimedSuppression: true,
      expiredActiveSuppression: false,
    };
  }

  return {
    untilMs,
    expiredTimedSuppression: false,
    expiredActiveSuppression: false,
  };
}
