import { describe, expect, it } from "vitest";
import {
  createWorkspaceMaterializeInvalidation,
  DEFAULT_UPDATE_CAUSE,
  describeWorkspaceMaterializeInvalidation,
  diffWorkspaceListenerIds,
  hasWorkspaceMaterializeInvalidationWork,
  mergeMaterializerCause,
  mergeWorkspaceMaterializeInvalidation,
} from "../../apps/extension/src/lib/materializerPlan";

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

  it("merges workspace invalidations without dropping dirty groups", () => {
    const merged = mergeWorkspaceMaterializeInvalidation(
      createWorkspaceMaterializeInvalidation({
        rematerializeGroups: true,
        dirtyTabGroupIds: ["group-a"],
        dirtyTabEntryIds: ["tab-a"],
      }),
      createWorkspaceMaterializeInvalidation({
        rematerializeAllTabs: true,
        dirtyTabGroupIds: ["group-b", "group-a"],
        dirtyTabEntryIds: ["tab-b", "tab-a"],
      })
    );

    expect(hasWorkspaceMaterializeInvalidationWork(merged)).toBe(true);
    expect(merged.rematerializeGroups).toBe(true);
    expect(merged.rematerializeAllTabs).toBe(true);
    expect(Array.from(merged.dirtyTabGroupIds).sort()).toEqual(["group-a", "group-b"]);
    expect(Array.from(merged.dirtyTabEntryIds).sort()).toEqual(["tab-a", "tab-b"]);
    expect(describeWorkspaceMaterializeInvalidation(merged)).toEqual({
      rematerializeGroups: 1,
      rematerializeAllTabs: 1,
      dirtyTabGroups: 2,
      dirtyTabEntries: 2,
    });
  });

  it("treats an empty invalidation as no work", () => {
    const invalidation = createWorkspaceMaterializeInvalidation();

    expect(hasWorkspaceMaterializeInvalidationWork(invalidation)).toBe(false);
    expect(describeWorkspaceMaterializeInvalidation(invalidation)).toEqual({
      rematerializeGroups: 0,
      rematerializeAllTabs: 0,
      dirtyTabGroups: 0,
      dirtyTabEntries: 0,
    });
  });
});
