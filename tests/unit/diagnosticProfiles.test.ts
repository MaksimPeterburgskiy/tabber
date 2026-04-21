import { describe, expect, it } from "vitest";
import { addDiagnosticEventToProfiles, buildDiagnosticProfiles } from "../../packages/shared/src/diagnosticProfiles";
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
});
