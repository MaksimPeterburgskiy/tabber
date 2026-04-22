import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  applyReconcileOrderMutations,
  planReconcileOrderMutations,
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
});
