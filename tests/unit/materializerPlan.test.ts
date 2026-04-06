import { describe, expect, it } from "vitest";
import { DEFAULT_UPDATE_CAUSE, diffWorkspaceListenerIds, mergeMaterializerCause } from "../../apps/extension/src/lib/materializerPlan";

describe("materializerPlan", () => {
  it("prefers linked-window causes and higher priority sources", () => {
    expect(
      mergeMaterializerCause(DEFAULT_UPDATE_CAUSE, {
        source: "remote",
        applyToLinkedWindows: true,
      })
    ).toEqual({
      source: "remote",
      applyToLinkedWindows: true,
    });

    expect(
      mergeMaterializerCause(
        {
          source: "remote",
          applyToLinkedWindows: true,
        },
        {
          source: "local-generic",
          applyToLinkedWindows: false,
        }
      )
    ).toEqual({
      source: "remote",
      applyToLinkedWindows: true,
    });
  });

  it("diffs workspace listener ids", () => {
    expect(diffWorkspaceListenerIds(["a", "b"], ["b", "c"])).toEqual({
      added: ["c"],
      removed: ["a"],
    });
  });
});
