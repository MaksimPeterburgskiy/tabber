import * as Y from "yjs";

export interface ReconcileOrderMutationDelete {
  type: "delete";
  index: number;
  length: number;
}

export interface ReconcileOrderMutationInsert {
  type: "insert";
  index: number;
  values: string[];
}

export type ReconcileOrderMutation = ReconcileOrderMutationDelete | ReconcileOrderMutationInsert;

export interface ReconcileOrderPlan {
  operations: ReconcileOrderMutation[];
  counts: {
    moved: number;
    inserted: number;
    deleted: number;
    affected: number;
  };
}

function areStringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function buildLcsLengths(previousOrder: readonly string[], nextOrder: readonly string[]): number[][] {
  const lengths = Array.from({ length: previousOrder.length + 1 }, () => Array(nextOrder.length + 1).fill(0));

  for (let previousIndex = previousOrder.length - 1; previousIndex >= 0; previousIndex -= 1) {
    for (let nextIndex = nextOrder.length - 1; nextIndex >= 0; nextIndex -= 1) {
      lengths[previousIndex][nextIndex] =
        previousOrder[previousIndex] === nextOrder[nextIndex]
          ? lengths[previousIndex + 1][nextIndex + 1] + 1
          : Math.max(lengths[previousIndex + 1][nextIndex], lengths[previousIndex][nextIndex + 1]);
    }
  }

  return lengths;
}

function compressMutations(mutations: ReconcileOrderMutation[]): ReconcileOrderMutation[] {
  const compressed: ReconcileOrderMutation[] = [];

  for (const mutation of mutations) {
    const previous = compressed[compressed.length - 1];
    if (!previous) {
      compressed.push(mutation);
      continue;
    }

    if (previous.type === "delete" && mutation.type === "delete" && previous.index === mutation.index) {
      previous.length += mutation.length;
      continue;
    }

    if (
      previous.type === "insert" &&
      mutation.type === "insert" &&
      mutation.index === previous.index + previous.values.length
    ) {
      previous.values.push(...mutation.values);
      continue;
    }

    compressed.push(mutation);
  }

  return compressed;
}

export function planReconcileOrderMutations(
  previousOrder: readonly string[],
  nextOrder: readonly string[]
): ReconcileOrderPlan {
  if (areStringArraysEqual(previousOrder, nextOrder)) {
    return {
      operations: [],
      counts: {
        moved: 0,
        inserted: 0,
        deleted: 0,
        affected: 0,
      },
    };
  }

  const previousIds = new Set(previousOrder);
  const nextIds = new Set(nextOrder);

  let inserted = 0;
  for (const id of nextIds) {
    if (!previousIds.has(id)) inserted += 1;
  }

  let deleted = 0;
  let common = 0;
  for (const id of previousIds) {
    if (!nextIds.has(id)) {
      deleted += 1;
      continue;
    }
    common += 1;
  }

  const lengths = buildLcsLengths(previousOrder, nextOrder);
  const moved = common - lengths[0][0];
  const mutations: ReconcileOrderMutation[] = [];

  let previousIndex = 0;
  let nextIndex = 0;
  let transformedIndex = 0;

  while (previousIndex < previousOrder.length && nextIndex < nextOrder.length) {
    if (previousOrder[previousIndex] === nextOrder[nextIndex]) {
      previousIndex += 1;
      nextIndex += 1;
      transformedIndex += 1;
      continue;
    }

    if (lengths[previousIndex + 1][nextIndex] >= lengths[previousIndex][nextIndex + 1]) {
      mutations.push({
        type: "delete",
        index: transformedIndex,
        length: 1,
      });
      previousIndex += 1;
      continue;
    }

    mutations.push({
      type: "insert",
      index: transformedIndex,
      values: [nextOrder[nextIndex]],
    });
    nextIndex += 1;
    transformedIndex += 1;
  }

  while (previousIndex < previousOrder.length) {
    mutations.push({
      type: "delete",
      index: transformedIndex,
      length: 1,
    });
    previousIndex += 1;
  }

  while (nextIndex < nextOrder.length) {
    mutations.push({
      type: "insert",
      index: transformedIndex,
      values: [nextOrder[nextIndex]],
    });
    nextIndex += 1;
    transformedIndex += 1;
  }

  return {
    operations: compressMutations(mutations),
    counts: {
      moved,
      inserted,
      deleted,
      affected: moved + inserted + deleted,
    },
  };
}

export function applyReconcileOrderMutations(target: Y.Array<string>, plan: ReconcileOrderPlan): void {
  for (const operation of plan.operations) {
    if (operation.type === "delete") {
      target.delete(operation.index, operation.length);
      continue;
    }

    if (operation.values.length > 0) {
      target.insert(operation.index, operation.values);
    }
  }
}
