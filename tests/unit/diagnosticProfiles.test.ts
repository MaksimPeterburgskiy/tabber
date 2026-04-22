import { describe, expect, it } from "vitest";
import {
  TABBER_DIAGNOSTIC_PROFILE_VERSION,
  TABBER_DIAGNOSTIC_PROFILE_STATE_VERSION,
  addDiagnosticEventToProfiles,
  buildDiagnosticProfiles,
  restoreDiagnosticProfiles,
  sanitizeDiagnosticEvents,
} from "../../packages/shared/src/diagnosticProfiles";
import type { TabberDiagnosticsEventFields } from "@tabber/shared";

function createEvent(
  overrides: Partial<TabberDiagnosticsEventFields> = {}
): TabberDiagnosticsEventFields {
  return {
    runId: "run-1",
    timestamp: 1_000,
    component: "extension",
    operation: "reconcile.sync-window",
    status: "success",
    durationMs: 10,
    ...overrides,
  };
}

describe("diagnosticProfiles", () => {
  it("updates profile aggregates incrementally", () => {
    const events = [
      createEvent({
        durationMs: 10,
        counts: { tabsScanned: 3 },
      }),
      createEvent({
        timestamp: 1_100,
        durationMs: 20,
        counts: { tabsScanned: 5 },
      }),
      createEvent({
        timestamp: 1_200,
        status: "error",
        durationMs: 30,
        counts: { tabsScanned: 7 },
      }),
    ];

    let profiles = {};
    for (const event of events) {
      profiles = addDiagnosticEventToProfiles(profiles, event);
    }

    expect(profiles).toEqual(buildDiagnosticProfiles(events));
  });

  it("preserves prior aggregate samples even when later events represent a trimmed window", () => {
    const older = createEvent({
      timestamp: 1_000,
      durationMs: 10,
      counts: { tabsScanned: 3 },
    });
    const newer = createEvent({
      timestamp: 1_100,
      durationMs: 30,
      counts: { tabsScanned: 9 },
    });

    const cumulative = addDiagnosticEventToProfiles(addDiagnosticEventToProfiles({}, older), newer);
    const trimmedWindowOnly = buildDiagnosticProfiles([newer]);

    expect(cumulative["reconcile.sync-window"]?.samples).toBe(2);
    expect(cumulative["reconcile.sync-window"]?.durationMs?.average).toBe(20);
    expect(trimmedWindowOnly["reconcile.sync-window"]?.samples).toBe(1);
    expect(trimmedWindowOnly["reconcile.sync-window"]?.durationMs?.average).toBe(30);
  });

  it("rebuilds legacy stored profiles from retained events when the full event window is available", () => {
    const events = [
      createEvent({
        timestamp: 2_000,
        durationMs: 25,
      }),
    ];

    const restored = restoreDiagnosticProfiles({
      events,
      droppedEvents: 0,
      storedProfiles: {
        "reconcile.sync-window": {
          profileKey: "reconcile.sync-window",
          operation: "reconcile.sync-window",
          samples: 99,
          noOpCount: 12,
          lastTimestamp: 1_000,
          statuses: { error: 99 },
        },
      },
    });

    expect(restored).toEqual(buildDiagnosticProfiles(events));
  });

  it("preserves legacy historical-only profiles when earlier events have already been dropped", () => {
    const retainedEvent = createEvent({
      timestamp: 2_000,
      durationMs: 25,
    });

    const restored = restoreDiagnosticProfiles({
      events: [retainedEvent],
      droppedEvents: 3,
      storedProfiles: {
        "reconcile.sync-window": {
          profileKey: "reconcile.sync-window",
          operation: "reconcile.sync-window",
          samples: 88,
          noOpCount: 7,
          lastTimestamp: 1_900,
          statuses: { success: 87, error: 1 },
          durationMs: {
            count: 88,
            total: 1_760,
            min: 10,
            max: 30,
            last: 20,
            average: 20,
          },
        },
        "persist.flush": {
          profileKey: "persist.flush",
          operation: "persist.flush",
          samples: 2,
          noOpCount: 0,
          lastTimestamp: 1_500,
          statuses: { success: 2 },
        },
      },
    });

    expect(restored["reconcile.sync-window"]).toEqual({
      profileKey: "reconcile.sync-window",
      operation: "reconcile.sync-window",
      samples: 89,
      noOpCount: 7,
      lastTimestamp: 2_000,
      statuses: { success: 88, error: 1 },
      durationMs: {
        count: 89,
        total: 1_785,
        min: 10,
        max: 30,
        last: 25,
        average: 1_785 / 89,
      },
    });
    expect(restored["persist.flush"]).toEqual({
      profileKey: "persist.flush",
      operation: "persist.flush",
      samples: 2,
      noOpCount: 0,
      lastTimestamp: 1_500,
      statuses: { success: 2 },
    });
  });

  it("keeps legacy overlapping aggregates when retained events were already trimmed", () => {
    const retainedEvents = [
      createEvent({
        timestamp: 1_950,
        durationMs: 18,
      }),
      createEvent({
        timestamp: 2_000,
        durationMs: 25,
      }),
    ];

    const restored = restoreDiagnosticProfiles({
      events: retainedEvents,
      droppedEvents: 6,
      storedProfiles: {
        "reconcile.sync-window": {
          profileKey: "reconcile.sync-window",
          operation: "reconcile.sync-window",
          samples: 90,
          noOpCount: 8,
          lastTimestamp: 1_950,
          statuses: { success: 89, error: 1 },
          durationMs: {
            count: 90,
            total: 1_818,
            min: 10,
            max: 30,
            last: 18,
            average: 20.2,
          },
        },
      },
    });

    expect(restored["reconcile.sync-window"]).toEqual({
      profileKey: "reconcile.sync-window",
      operation: "reconcile.sync-window",
      samples: 91,
      noOpCount: 8,
      lastTimestamp: 2_000,
      statuses: { success: 90, error: 1 },
      durationMs: {
        count: 91,
        total: 1_843,
        min: 10,
        max: 30,
        last: 25,
        average: 1_843 / 91,
      },
    });
  });

  it("rebuilds incomplete current-version retained profiles from events", () => {
    const restored = restoreDiagnosticProfiles({
      events: [
        createEvent({
          timestamp: 2_000,
          durationMs: 25,
          noOp: true,
        }),
      ],
      droppedEvents: 4,
      storedProfiles: {
        "reconcile.sync-window": {
          profileKey: "reconcile.sync-window",
          operation: "reconcile.sync-window",
          samples: 5,
          noOpCount: 0,
          lastTimestamp: 2_000,
          statuses: { success: 5 },
        },
      },
      profileVersion: TABBER_DIAGNOSTIC_PROFILE_VERSION,
    });

    expect(restored).toEqual(buildDiagnosticProfiles([
      createEvent({
        timestamp: 2_000,
        durationMs: 25,
        noOp: true,
      }),
    ]));
  });

  it("can reuse current-version stored profiles without rebuilding retained events", () => {
    const restored = restoreDiagnosticProfiles({
      events: [
        createEvent({
          timestamp: 2_000,
          durationMs: 25,
          noOp: true,
        }),
      ],
      droppedEvents: 4,
      storedProfiles: {
        "reconcile.sync-window": {
          profileKey: "reconcile.sync-window",
          operation: "reconcile.sync-window",
          samples: 5,
          noOpCount: 1,
          lastTimestamp: 2_000,
          statuses: { success: 5 },
          durationMs: {
            count: 5,
            total: 100,
            min: 10,
            max: 30,
            last: 25,
            average: 20,
          },
        },
      },
      profileVersion: TABBER_DIAGNOSTIC_PROFILE_VERSION,
      mode: "prefer-current-version",
    });

    expect(restored).toEqual({
      "reconcile.sync-window": {
        profileKey: "reconcile.sync-window",
        operation: "reconcile.sync-window",
        samples: 5,
        noOpCount: 1,
        lastTimestamp: 2_000,
        statuses: { success: 5 },
        durationMs: {
          count: 5,
          total: 100,
          min: 10,
          max: 30,
          last: 25,
          average: 20,
        },
      },
    });
  });

  it("trusts certified current-version profiles on the prefer-current-version fast path", () => {
    const restored = restoreDiagnosticProfiles({
      events: [
        createEvent({
          timestamp: 2_000,
          durationMs: 25,
        }),
      ],
      droppedEvents: 0,
      storedProfiles: {
        "reconcile.sync-window": {
          profileKey: "reconcile.sync-window",
          operation: "reconcile.sync-window",
          samples: 5,
          noOpCount: 1,
          lastTimestamp: 2_000,
          statuses: { success: 5 },
          durationMs: {
            count: 5,
            total: 100,
            min: 10,
            max: 30,
            last: 25,
            average: 20,
          },
        },
      },
      profileVersion: TABBER_DIAGNOSTIC_PROFILE_VERSION,
      profileStateVersion: TABBER_DIAGNOSTIC_PROFILE_STATE_VERSION,
      mode: "prefer-current-version",
    });

    expect(restored).toEqual({
      "reconcile.sync-window": {
        profileKey: "reconcile.sync-window",
        operation: "reconcile.sync-window",
        samples: 5,
        noOpCount: 1,
        lastTimestamp: 2_000,
        statuses: { success: 5 },
        durationMs: {
          count: 5,
          total: 100,
          min: 10,
          max: 30,
          last: 25,
          average: 20,
        },
      },
    });
  });

  it("keeps the prefer-current-version fast path usable with multiple retained events for one profile", () => {
    const storedProfiles = {
      "reconcile.sync-window": {
        profileKey: "reconcile.sync-window",
        operation: "reconcile.sync-window",
        samples: 12,
        noOpCount: 1,
        lastTimestamp: 2_050,
        statuses: { success: 11, error: 1 },
        durationMs: {
          count: 12,
          total: 210,
          min: 10,
          max: 30,
          last: 15,
          average: 17.5,
        },
      },
    };

    const restored = restoreDiagnosticProfiles({
      events: [
        createEvent({
          timestamp: 2_000,
          durationMs: 18,
        }),
        createEvent({
          timestamp: 2_050,
          durationMs: 15,
        }),
      ],
      droppedEvents: 4,
      storedProfiles,
      profileVersion: TABBER_DIAGNOSTIC_PROFILE_VERSION,
      profileStateVersion: TABBER_DIAGNOSTIC_PROFILE_STATE_VERSION,
      mode: "prefer-current-version",
    });

    expect(restored).toEqual(storedProfiles);
  });

  it("rebuilds stale retained current-version siblings before taking the prefer-current-version fast path", () => {
    const events = [
      createEvent({
        timestamp: 2_000,
        operation: "persist.flush",
        durationMs: 20,
      }),
      createEvent({
        timestamp: 2_100,
        durationMs: 15,
      }),
    ];

    const restored = restoreDiagnosticProfiles({
      events,
      droppedEvents: 4,
      storedProfiles: {
        "reconcile.sync-window": {
          profileKey: "reconcile.sync-window",
          operation: "reconcile.sync-window",
          samples: 12,
          noOpCount: 1,
          lastTimestamp: 2_100,
          statuses: { success: 12 },
          durationMs: {
            count: 12,
            total: 240,
            min: 10,
            max: 30,
            last: 15,
            average: 20,
          },
        },
        "persist.flush": {
          profileKey: "persist.flush",
          operation: "persist.flush",
          samples: 3,
          noOpCount: 0,
          lastTimestamp: 1_500,
          statuses: { success: 3 },
          durationMs: {
            count: 3,
            total: 45,
            min: 10,
            max: 20,
            last: 15,
            average: 15,
          },
        },
      },
      profileVersion: TABBER_DIAGNOSTIC_PROFILE_VERSION,
      profileStateVersion: TABBER_DIAGNOSTIC_PROFILE_STATE_VERSION,
      mode: "prefer-current-version",
    });

    expect(restored["persist.flush"]).toEqual(buildDiagnosticProfiles([events[0]])["persist.flush"]);
    expect(restored["reconcile.sync-window"]).toEqual({
      profileKey: "reconcile.sync-window",
      operation: "reconcile.sync-window",
      samples: 12,
      noOpCount: 1,
      lastTimestamp: 2_100,
      statuses: { success: 12 },
      durationMs: {
        count: 12,
        total: 240,
        min: 10,
        max: 30,
        last: 15,
        average: 20,
      },
    });
  });

  it("drops phantom current-version stored-only profiles before taking the prefer-current-version fast path", () => {
    const events = [
      createEvent({
        timestamp: 2_300,
        durationMs: 12,
      }),
    ];

    const restored = restoreDiagnosticProfiles({
      events,
      droppedEvents: 0,
      storedProfiles: {
        "reconcile.sync-window": {
          profileKey: "reconcile.sync-window",
          operation: "reconcile.sync-window",
          samples: 8,
          noOpCount: 0,
          lastTimestamp: 2_300,
          statuses: { success: 8 },
          durationMs: {
            count: 8,
            total: 96,
            min: 10,
            max: 14,
            last: 12,
            average: 12,
          },
        },
        "persist.flush": {
          profileKey: "persist.flush",
          operation: "persist.flush",
          samples: 3,
          noOpCount: 0,
          lastTimestamp: 1_500,
          statuses: { success: 3 },
        },
      },
      profileVersion: TABBER_DIAGNOSTIC_PROFILE_VERSION,
      profileStateVersion: TABBER_DIAGNOSTIC_PROFILE_STATE_VERSION,
      mode: "prefer-current-version",
    });

    expect(restored).toEqual(buildDiagnosticProfiles(events));
  });

  it("rebuilds retained statuses before reusing a current-version profile", () => {
    const rebuiltEvent = createEvent({
      timestamp: 2_100,
      durationMs: 15,
    });

    const restored = restoreDiagnosticProfiles({
      events: [rebuiltEvent],
      droppedEvents: 4,
      storedProfiles: {
        "reconcile.sync-window": {
          profileKey: "reconcile.sync-window",
          operation: "reconcile.sync-window",
          samples: 12,
          noOpCount: 1,
          lastTimestamp: 2_100,
          statuses: { error: 2 },
        },
      },
      profileVersion: TABBER_DIAGNOSTIC_PROFILE_VERSION,
      mode: "prefer-current-version",
    });

    expect(restored["reconcile.sync-window"]).toEqual(buildDiagnosticProfiles([rebuiltEvent])["reconcile.sync-window"]);
  });

  it("rebuilds retained current-version siblings before taking the prefer-current-version fast path", () => {
    const rebuiltEvent = createEvent({
      timestamp: 2_100,
      durationMs: 15,
    });

    const restored = restoreDiagnosticProfiles({
      events: [rebuiltEvent],
      droppedEvents: 4,
      storedProfiles: {
        "reconcile.sync-window": {
          profileKey: "reconcile.sync-window",
          operation: "reconcile.sync-window",
          samples: 12,
          noOpCount: 1,
          lastTimestamp: 2_000,
          statuses: "broken",
        },
        "persist.flush": {
          profileKey: "persist.flush",
          operation: "persist.flush",
          samples: 3,
          noOpCount: 0,
          lastTimestamp: 1_500,
          statuses: { success: 3 },
        },
      },
      profileVersion: TABBER_DIAGNOSTIC_PROFILE_VERSION,
      mode: "prefer-current-version",
    });

    expect(restored["reconcile.sync-window"]).toEqual(buildDiagnosticProfiles([rebuiltEvent])["reconcile.sync-window"]);
    expect(restored["persist.flush"]).toEqual({
      profileKey: "persist.flush",
      operation: "persist.flush",
      samples: 3,
      noOpCount: 0,
      lastTimestamp: 1_500,
      statuses: { success: 3 },
    });
  });

  it("rebuilds missing current-version profiles from retained events without dropping valid stored history", () => {
    const rebuiltEvent = createEvent({
      timestamp: 2_100,
      durationMs: 15,
    });

    const restored = restoreDiagnosticProfiles({
      events: [rebuiltEvent],
      droppedEvents: 4,
      storedProfiles: {
        "reconcile.sync-window": {
          profileKey: "reconcile.sync-window",
          operation: "reconcile.sync-window",
          samples: 12,
          noOpCount: 1,
          lastTimestamp: 2_000,
          statuses: "broken",
        },
        "persist.flush": {
          profileKey: "persist.flush",
          operation: "persist.flush",
          samples: 3,
          noOpCount: 0,
          lastTimestamp: 1_500,
          statuses: { success: 3 },
        },
      },
      profileVersion: TABBER_DIAGNOSTIC_PROFILE_VERSION,
    });

    expect(restored["reconcile.sync-window"]).toEqual(buildDiagnosticProfiles([rebuiltEvent])["reconcile.sync-window"]);
    expect(restored["persist.flush"]).toEqual({
      profileKey: "persist.flush",
      operation: "persist.flush",
      samples: 3,
      noOpCount: 0,
      lastTimestamp: 1_500,
      statuses: { success: 3 },
    });
  });

  it("rebuilds current-version retained profiles when numeric aggregates are missing", () => {
    const rebuiltEvent = createEvent({
      timestamp: 2_200,
      durationMs: 18,
      counts: { tabsScanned: 4 },
      bytes: { payload: 128 },
      noOp: true,
    });

    const restored = restoreDiagnosticProfiles({
      events: [rebuiltEvent],
      droppedEvents: 4,
      storedProfiles: {
        "reconcile.sync-window": {
          profileKey: "reconcile.sync-window",
          operation: "reconcile.sync-window",
          samples: 12,
          noOpCount: 1,
          lastTimestamp: 2_200,
          statuses: {},
        },
      },
      profileVersion: TABBER_DIAGNOSTIC_PROFILE_VERSION,
    });

    expect(restored["reconcile.sync-window"]).toEqual(buildDiagnosticProfiles([rebuiltEvent])["reconcile.sync-window"]);
  });

  it("rebuilds malformed numeric current-version summaries instead of reusing impossible averages", () => {
    const rebuiltEvent = createEvent({
      timestamp: 2_240,
      durationMs: 18,
      counts: { tabsScanned: 4 },
      bytes: { payload: 128 },
    });

    const restored = restoreDiagnosticProfiles({
      events: [rebuiltEvent],
      droppedEvents: 4,
      storedProfiles: {
        "reconcile.sync-window": {
          profileKey: "reconcile.sync-window",
          operation: "reconcile.sync-window",
          samples: 12,
          noOpCount: 0,
          lastTimestamp: 2_240,
          statuses: { success: 12 },
          durationMs: {
            count: 12,
            total: 216,
            min: 10,
            max: 30,
            last: 18,
            average: 99,
          },
          counts: {
            tabsScanned: {
              count: 12,
              total: 48,
              min: 2,
              max: 6,
              last: 4,
              average: 99,
            },
          },
          bytes: {
            payload: {
              count: 12,
              total: 1_536,
              min: 64,
              max: 256,
              last: 128,
              average: 99,
            },
          },
        },
      },
      profileVersion: TABBER_DIAGNOSTIC_PROFILE_VERSION,
      profileStateVersion: TABBER_DIAGNOSTIC_PROFILE_STATE_VERSION,
      mode: "prefer-current-version",
    });

    expect(restored).toEqual(buildDiagnosticProfiles([rebuiltEvent]));
  });

  it("rebuilds current-version retained profiles when stored status totals exceed samples", () => {
    const rebuiltEvent = createEvent({
      timestamp: 2_260,
      durationMs: 16,
    });

    const restored = restoreDiagnosticProfiles({
      events: [rebuiltEvent],
      droppedEvents: 4,
      storedProfiles: {
        "reconcile.sync-window": {
          profileKey: "reconcile.sync-window",
          operation: "reconcile.sync-window",
          samples: 3,
          noOpCount: 0,
          lastTimestamp: 2_260,
          statuses: { success: 9, error: 1 },
          durationMs: {
            count: 3,
            total: 48,
            min: 12,
            max: 20,
            last: 16,
            average: 16,
          },
        },
      },
      profileVersion: TABBER_DIAGNOSTIC_PROFILE_VERSION,
      profileStateVersion: TABBER_DIAGNOSTIC_PROFILE_STATE_VERSION,
      mode: "prefer-current-version",
    });

    expect(restored).toEqual(buildDiagnosticProfiles([rebuiltEvent]));
  });

  it("rebuilds current-version retained profiles when stored status totals fall short of samples", () => {
    const rebuiltEvent = createEvent({
      timestamp: 2_280,
      durationMs: 14,
    });

    const restored = restoreDiagnosticProfiles({
      events: [rebuiltEvent],
      droppedEvents: 4,
      storedProfiles: {
        "reconcile.sync-window": {
          profileKey: "reconcile.sync-window",
          operation: "reconcile.sync-window",
          samples: 3,
          noOpCount: 0,
          lastTimestamp: 2_280,
          statuses: { success: 2 },
          durationMs: {
            count: 3,
            total: 42,
            min: 12,
            max: 16,
            last: 14,
            average: 14,
          },
        },
      },
      profileVersion: TABBER_DIAGNOSTIC_PROFILE_VERSION,
      profileStateVersion: TABBER_DIAGNOSTIC_PROFILE_STATE_VERSION,
      mode: "prefer-current-version",
    });

    expect(restored).toEqual(buildDiagnosticProfiles([rebuiltEvent]));
  });

  it("drops phantom current-version stored-only profiles when the full retained window is available", () => {
    const rebuiltEvent = createEvent({
      timestamp: 2_300,
      durationMs: 12,
    });

    const restored = restoreDiagnosticProfiles({
      events: [rebuiltEvent],
      droppedEvents: 0,
      storedProfiles: {
        "reconcile.sync-window": {
          profileKey: "reconcile.sync-window",
          operation: "reconcile.sync-window",
          samples: 8,
          noOpCount: 0,
          lastTimestamp: 2_200,
          statuses: { success: 8 },
        },
        "persist.flush": {
          profileKey: "persist.flush",
          operation: "persist.flush",
          samples: 3,
          noOpCount: 0,
          lastTimestamp: 1_500,
          statuses: { success: 3 },
        },
      },
      profileVersion: TABBER_DIAGNOSTIC_PROFILE_VERSION,
    });

    expect(restored).toEqual(buildDiagnosticProfiles([rebuiltEvent]));
  });

  it("drops malformed stored status counters before legacy aggregation", () => {
    const retainedEvent = createEvent({
      timestamp: 2_000,
      durationMs: 25,
    });

    const restored = restoreDiagnosticProfiles({
      events: [retainedEvent],
      droppedEvents: 2,
      storedProfiles: {
        "reconcile.sync-window": {
          profileKey: "reconcile.sync-window",
          operation: "reconcile.sync-window",
          samples: 5,
          noOpCount: 0,
          lastTimestamp: 1_900,
          statuses: {
            success: "5",
            error: 1,
            bogus: 9,
          },
        },
      },
    });

    expect(restored).toEqual(buildDiagnosticProfiles([retainedEvent]));
  });

  it("drops malformed legacy replay cutoffs before restoring retained aggregates", () => {
    const retainedEvents = [
      createEvent({
        timestamp: 1_950,
        durationMs: 18,
      }),
      createEvent({
        timestamp: 2_000,
        durationMs: 25,
      }),
    ];

    const restored = restoreDiagnosticProfiles({
      events: retainedEvents,
      droppedEvents: 6,
      storedProfiles: {
        "reconcile.sync-window": {
          profileKey: "reconcile.sync-window",
          operation: "reconcile.sync-window",
          samples: 90,
          noOpCount: 8,
          lastTimestamp: 1_949.5,
          statuses: { success: 89, error: 1 },
          durationMs: {
            count: 90,
            total: 1_818,
            min: 10,
            max: 30,
            last: 18,
            average: 20.2,
          },
        },
      },
    });

    expect(restored).toEqual(buildDiagnosticProfiles(retainedEvents));
  });

  it("drops malformed retained event timestamps before current-version restore can diverge", () => {
    const storedProfiles = {
      "reconcile.sync-window": {
        profileKey: "reconcile.sync-window",
        operation: "reconcile.sync-window",
        samples: 12,
        noOpCount: 1,
        lastTimestamp: 2_000,
        statuses: { success: 12 },
        durationMs: {
          count: 12,
          total: 240,
          min: 10,
          max: 30,
          last: 20,
          average: 20,
        },
      },
    };
    const retainedEvents = sanitizeDiagnosticEvents([
      createEvent({
        timestamp: 2_000.5,
        durationMs: 18,
      }),
      createEvent({
        timestamp: -1,
        durationMs: 21,
      }),
    ]);

    const restored = restoreDiagnosticProfiles({
      events: retainedEvents,
      droppedEvents: 4,
      storedProfiles,
      profileVersion: TABBER_DIAGNOSTIC_PROFILE_VERSION,
      profileStateVersion: TABBER_DIAGNOSTIC_PROFILE_STATE_VERSION,
      mode: "prefer-current-version",
    });

    expect(retainedEvents).toEqual([]);
    expect(restored).toEqual(storedProfiles);
  });
});
