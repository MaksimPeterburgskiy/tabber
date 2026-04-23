import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  applyReconcileOrderMutations,
  applyReconcileOrderMutationsForTarget,
  planReconcileOrderMutations,
  planReconcileOrderMutationsForTarget,
  rebaseAndApplyReconcileOrderStateForTarget,
  rebaseReconcileOrderState,
  rebaseReconcileOrderStateForTarget,
} from "../../apps/extension/src/lib/reconcileOrder";

function createOrder(values: string[]): Y.Array<string> {
  const doc = new Y.Doc();
  const order = doc.getArray<string>("order");
  if (values.length > 0) order.insert(0, values);
  return order;
}

describe("planReconcileOrderMutations", () => {
  it("returns no operations for an unchanged order", () => {
    const plan = planReconcileOrderMutations(["a", "b"], ["a", "b"]);

    expect(plan.operations).toEqual([]);
    expect(plan.counts).toEqual({
      moved: 0,
      inserted: 0,
      deleted: 0,
      affected: 0,
    });
  });

  it("treats moving the first item to the end as one delete plus one insert", () => {
    const plan = planReconcileOrderMutations(["a", "b", "c", "d"], ["b", "c", "d", "a"]);

    expect(plan.operations).toEqual([
      {
        type: "delete",
        index: 0,
        length: 1,
      },
      {
        type: "insert",
        index: 3,
        values: ["a"],
      },
    ]);
    expect(plan.counts).toEqual({
      moved: 1,
      inserted: 0,
      deleted: 0,
      affected: 1,
    });
  });

  it("compresses consecutive inserts into one operation", () => {
    const plan = planReconcileOrderMutations(["a", "d"], ["a", "b", "c", "d"]);

    expect(plan.operations).toEqual([
      {
        type: "insert",
        index: 1,
        values: ["b", "c"],
      },
    ]);
    expect(plan.counts).toEqual({
      moved: 0,
      inserted: 2,
      deleted: 0,
      affected: 2,
    });
  });

  it("compresses consecutive deletes into one operation", () => {
    const plan = planReconcileOrderMutations(["a", "b", "c", "d"], ["a", "d"]);

    expect(plan.operations).toEqual([
      {
        type: "delete",
        index: 1,
        length: 2,
      },
    ]);
    expect(plan.counts).toEqual({
      moved: 0,
      inserted: 0,
      deleted: 2,
      affected: 2,
    });
  });
});

describe("applyReconcileOrderMutations", () => {
  it("applies a mixed reorder/insert/delete plan onto a Y.Array", () => {
    const order = createOrder(["a", "b", "c", "d"]);
    const plan = planReconcileOrderMutations(["a", "b", "c", "d"], ["b", "e", "c"]);

    applyReconcileOrderMutations(order, plan);

    expect(order.toArray()).toEqual(["b", "e", "c"]);
    expect(plan.operations).toEqual([
      {
        type: "delete",
        index: 0,
        length: 1,
      },
      {
        type: "insert",
        index: 1,
        values: ["e"],
      },
      {
        type: "delete",
        index: 3,
        length: 1,
      },
    ]);
  });

  it("plans against the live Y.Array contents when the order changed after an earlier read", () => {
    const order = createOrder(["a", "b", "c"]);
    const stalePreviousOrder = order.toArray();

    order.delete(1, 1);
    order.insert(0, ["b"]);

    const plan = planReconcileOrderMutationsForTarget(order, ["b", "c", "a"]);

    expect(stalePreviousOrder).toEqual(["a", "b", "c"]);
    expect(order.toArray()).toEqual(["b", "a", "c"]);

    applyReconcileOrderMutations(order, plan);

    expect(order.toArray()).toEqual(["b", "c", "a"]);
    expect(plan.operations).toEqual([
      {
        type: "delete",
        index: 1,
        length: 1,
      },
      {
        type: "insert",
        index: 2,
        values: ["a"],
      },
    ]);
  });

  it("re-plans against the live Y.Array before applying mutations", () => {
    const order = createOrder(["a", "b", "c"]);
    const stalePlan = planReconcileOrderMutations(order.toArray(), ["b", "c", "a"]);

    order.delete(1, 1);
    order.insert(0, ["b"]);

    const unsafeOrder = createOrder(["b", "a", "c"]);
    applyReconcileOrderMutations(unsafeOrder, stalePlan);

    applyReconcileOrderMutationsForTarget(order, ["b", "c", "a"]);

    expect(stalePlan.operations).toEqual([
      {
        type: "delete",
        index: 0,
        length: 1,
      },
      {
        type: "insert",
        index: 2,
        values: ["a"],
      },
    ]);
    expect(unsafeOrder.toArray()).toEqual(["a", "c", "a"]);
    expect(order.toArray()).toEqual(["b", "c", "a"]);
  });
});

describe("rebaseReconcileOrderState", () => {
  it("preserves concurrent live-only entries in their current gap so a stale order plan does not churn them to the tail", () => {
    const rebased = rebaseReconcileOrderState({
      liveOrder: ["entry-a", "entry-remote", "entry-c"],
      plannedNextOrder: ["entry-a", "entry-c"],
      plannedClosedEntryIds: [],
      retainableEntryIds: new Set(["entry-a", "entry-remote", "entry-c"]),
    });

    expect(rebased).toEqual({
      nextOrder: ["entry-a", "entry-remote", "entry-c"],
      closedEntryIds: [],
    });

    const order = createOrder(["entry-a", "entry-remote", "entry-c"]);
    applyReconcileOrderMutationsForTarget(order, rebased.nextOrder);

    expect(order.toArray()).toEqual(["entry-a", "entry-remote", "entry-c"]);
  });

  it("preserves a concurrent live-only entry inserted ahead of the planned tabs", () => {
    const rebased = rebaseReconcileOrderState({
      liveOrder: ["entry-remote", "entry-a", "entry-b"],
      plannedNextOrder: ["entry-a", "entry-b"],
      plannedClosedEntryIds: [],
      retainableEntryIds: new Set(["entry-remote", "entry-a", "entry-b"]),
    });

    expect(rebased).toEqual({
      nextOrder: ["entry-remote", "entry-a", "entry-b"],
      closedEntryIds: [],
    });
  });

  it("keeps a concurrent live-only entry attached to its remaining live anchor when another shared tab moves ahead", () => {
    const rebased = rebaseReconcileOrderState({
      liveOrder: ["entry-remote", "entry-a", "entry-b"],
      plannedNextOrder: ["entry-b", "entry-a"],
      plannedClosedEntryIds: [],
      retainableEntryIds: new Set(["entry-remote", "entry-a", "entry-b"]),
    });

    expect(rebased).toEqual({
      nextOrder: ["entry-b", "entry-remote", "entry-a"],
      closedEntryIds: [],
    });

    const order = createOrder(["entry-remote", "entry-a", "entry-b"]);
    applyReconcileOrderMutationsForTarget(order, rebased.nextOrder);

    expect(order.toArray()).toEqual(["entry-b", "entry-remote", "entry-a"]);
  });

  it("keeps a live-only entry attached to its real anchor tabs when a later shared tab moves ahead", () => {
    const rebased = rebaseReconcileOrderState({
      liveOrder: ["entry-a", "entry-remote", "entry-b", "entry-c"],
      plannedNextOrder: ["entry-c", "entry-a", "entry-b"],
      plannedClosedEntryIds: [],
      retainableEntryIds: new Set(["entry-a", "entry-remote", "entry-b", "entry-c"]),
    });

    expect(rebased).toEqual({
      nextOrder: ["entry-c", "entry-a", "entry-remote", "entry-b"],
      closedEntryIds: [],
    });

    const order = createOrder(["entry-a", "entry-remote", "entry-b", "entry-c"]);
    applyReconcileOrderMutationsForTarget(order, rebased.nextOrder);

    expect(order.toArray()).toEqual(["entry-c", "entry-a", "entry-remote", "entry-b"]);
  });

  it("drops stale planned entries that no longer exist in Yjs unless this reconcile is about to upsert them", () => {
    const rebased = rebaseReconcileOrderState({
      liveOrder: ["entry-a"],
      plannedNextOrder: ["entry-a", "entry-stale", "entry-new"],
      plannedClosedEntryIds: ["entry-closed"],
      retainableEntryIds: new Set(["entry-a", "entry-new"]),
    });

    expect(rebased).toEqual({
      nextOrder: ["entry-a", "entry-new"],
      closedEntryIds: [],
    });
  });
});

describe("rebaseReconcileOrderStateForTarget", () => {
  it("keeps a concurrent live entry that appeared after an earlier snapshot", () => {
    const staleRebased = rebaseReconcileOrderState({
      liveOrder: ["entry-a", "entry-c"],
      plannedNextOrder: ["entry-a", "entry-c"],
      plannedClosedEntryIds: [],
      retainableEntryIds: new Set(["entry-a", "entry-c"]),
    });
    const order = createOrder(["entry-a", "entry-remote", "entry-c"]);

    const rebased = rebaseReconcileOrderStateForTarget({
      target: order,
      plannedNextOrder: ["entry-a", "entry-c"],
      plannedClosedEntryIds: [],
      upsertEntryIds: new Set(),
      hasEntry: (entryId) => new Set(["entry-a", "entry-remote", "entry-c"]).has(entryId),
    });

    expect(staleRebased.nextOrder).toEqual(["entry-a", "entry-c"]);
    expect(rebased).toEqual({
      nextOrder: ["entry-a", "entry-remote", "entry-c"],
      closedEntryIds: [],
    });
  });

  it("keeps planner-carried live entries in place when the full planned order already appended them", () => {
    const order = createOrder(["entry-a", "entry-remote", "entry-c"]);

    const rebased = rebaseReconcileOrderStateForTarget({
      target: order,
      plannedNextOrder: ["entry-a", "entry-c", "entry-remote"],
      plannedAnchorOrder: ["entry-a", "entry-c"],
      plannedClosedEntryIds: [],
      upsertEntryIds: new Set(),
      hasEntry: (entryId) => new Set(["entry-a", "entry-remote", "entry-c"]).has(entryId),
    });

    expect(rebased).toEqual({
      nextOrder: ["entry-a", "entry-remote", "entry-c"],
      closedEntryIds: [],
    });
  });

  it("keeps a freshly inserted planned tab ahead of a concurrent live-only gap in the same trailing segment", () => {
    const order = createOrder(["entry-a", "entry-remote"]);

    const rebased = rebaseReconcileOrderStateForTarget({
      target: order,
      plannedNextOrder: ["entry-a", "entry-new", "entry-remote"],
      plannedAnchorOrder: ["entry-a", "entry-new"],
      plannedClosedEntryIds: [],
      upsertEntryIds: new Set(["entry-new"]),
      hasEntry: (entryId) => new Set(["entry-a", "entry-new", "entry-remote"]).has(entryId),
    });

    applyReconcileOrderMutationsForTarget(order, rebased.nextOrder);

    expect(rebased).toEqual({
      nextOrder: ["entry-a", "entry-new", "entry-remote"],
      closedEntryIds: [],
    });
    expect(order.toArray()).toEqual(["entry-a", "entry-new", "entry-remote"]);
  });

  it("keeps a concurrent live entry at the front when the window snapshot does not include it yet", () => {
    const order = createOrder(["entry-remote", "entry-a", "entry-c"]);

    const rebased = rebaseReconcileOrderStateForTarget({
      target: order,
      plannedNextOrder: ["entry-a", "entry-c"],
      plannedClosedEntryIds: [],
      upsertEntryIds: new Set(),
      hasEntry: (entryId) => new Set(["entry-remote", "entry-a", "entry-c"]).has(entryId),
    });

    applyReconcileOrderMutationsForTarget(order, rebased.nextOrder);

    expect(rebased).toEqual({
      nextOrder: ["entry-remote", "entry-a", "entry-c"],
      closedEntryIds: [],
    });
    expect(order.toArray()).toEqual(["entry-remote", "entry-a", "entry-c"]);
  });

  it("does not reinsert an entry that disappeared before the transaction runs", () => {
    const order = createOrder(["entry-a"]);

    const rebased = rebaseReconcileOrderStateForTarget({
      target: order,
      plannedNextOrder: ["entry-a", "entry-removed"],
      plannedClosedEntryIds: [],
      upsertEntryIds: new Set(),
      hasEntry: (entryId) => entryId === "entry-a",
    });

    applyReconcileOrderMutationsForTarget(order, rebased.nextOrder);

    expect(rebased).toEqual({
      nextOrder: ["entry-a"],
      closedEntryIds: [],
    });
    expect(order.toArray()).toEqual(["entry-a"]);
  });
});

describe("rebaseAndApplyReconcileOrderStateForTarget", () => {
  it("collapses a stale preflight reorder back to a no-op when the live target already matches", () => {
    const stalePlan = planReconcileOrderMutations(["entry-a", "entry-b"], ["entry-b", "entry-a"]);
    const order = createOrder(["entry-b", "entry-a"]);

    expect(stalePlan.operations).toEqual([
      {
        type: "delete",
        index: 0,
        length: 1,
      },
      {
        type: "insert",
        index: 1,
        values: ["entry-a"],
      },
    ]);

    const result = rebaseAndApplyReconcileOrderStateForTarget({
      target: order,
      plannedNextOrder: ["entry-b", "entry-a"],
      plannedClosedEntryIds: [],
      upsertEntryIds: new Set(),
      hasEntry: (entryId) => entryId === "entry-a" || entryId === "entry-b",
    });

    expect(result.rebasedOrderState).toEqual({
      nextOrder: ["entry-b", "entry-a"],
      closedEntryIds: [],
    });
    expect(result.orderPlan.operations).toEqual([]);
    expect(result.orderChanged).toBe(false);
    expect(order.toArray()).toEqual(["entry-b", "entry-a"]);
  });

  it("re-applies a live reorder even when the earlier pre-transaction plan was a no-op", () => {
    const order = createOrder(["entry-a", "entry-b"]);
    const staleRebased = rebaseReconcileOrderStateForTarget({
      target: order,
      plannedNextOrder: ["entry-a", "entry-b"],
      plannedClosedEntryIds: [],
      upsertEntryIds: new Set(["entry-a"]),
      hasEntry: (entryId) => entryId === "entry-a" || entryId === "entry-b",
    });
    const stalePlan = planReconcileOrderMutationsForTarget(order, staleRebased.nextOrder);

    expect(stalePlan.operations).toEqual([]);

    order.delete(0, order.length);
    order.insert(0, ["entry-b", "entry-a"]);

    const result = rebaseAndApplyReconcileOrderStateForTarget({
      target: order,
      plannedNextOrder: ["entry-a", "entry-b"],
      plannedClosedEntryIds: [],
      upsertEntryIds: new Set(["entry-a"]),
      hasEntry: (entryId) => entryId === "entry-a" || entryId === "entry-b",
    });

    expect(result.rebasedOrderState).toEqual({
      nextOrder: ["entry-a", "entry-b"],
      closedEntryIds: [],
    });
    expect(result.orderChanged).toBe(true);
    expect(result.orderPlan.operations).toEqual([
      {
        type: "delete",
        index: 0,
        length: 1,
      },
      {
        type: "insert",
        index: 1,
        values: ["entry-b"],
      },
    ]);
    expect(order.toArray()).toEqual(["entry-a", "entry-b"]);
  });

  it("does not tail-move planner-carried live entries in the live apply path", () => {
    const order = createOrder(["entry-a", "entry-remote", "entry-c"]);

    const result = rebaseAndApplyReconcileOrderStateForTarget({
      target: order,
      plannedNextOrder: ["entry-a", "entry-c", "entry-remote"],
      plannedAnchorOrder: ["entry-a", "entry-c"],
      plannedClosedEntryIds: [],
      upsertEntryIds: new Set(),
      hasEntry: (entryId) => new Set(["entry-a", "entry-remote", "entry-c"]).has(entryId),
    });

    expect(result.rebasedOrderState).toEqual({
      nextOrder: ["entry-a", "entry-remote", "entry-c"],
      closedEntryIds: [],
    });
    expect(result.orderPlan.operations).toEqual([]);
    expect(result.orderChanged).toBe(false);
    expect(order.toArray()).toEqual(["entry-a", "entry-remote", "entry-c"]);
  });
});
