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

export interface RebasedReconcileOrderState {
  nextOrder: string[];
  closedEntryIds: string[];
}

export interface AppliedRebasedReconcileOrderState {
  rebasedOrderState: RebasedReconcileOrderState;
  orderPlan: ReconcileOrderPlan;
  orderChanged: boolean;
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

function filterUniqueRetainableEntryIds(
  entryIds: readonly string[],
  retainableEntryIds: ReadonlySet<string>,
  excludedEntryIds: ReadonlySet<string> = new Set()
): string[] {
  const filtered: string[] = [];
  const seen = new Set<string>();

  for (const entryId of entryIds) {
    if (seen.has(entryId) || excludedEntryIds.has(entryId) || !retainableEntryIds.has(entryId)) {
      continue;
    }
    seen.add(entryId);
    filtered.push(entryId);
  }

  return filtered;
}

function appendOrderSegment(target: Map<string, string[]>, anchorEntryId: string, values: readonly string[]): void {
  if (values.length === 0) {
    return;
  }

  const existing = target.get(anchorEntryId);
  if (existing) {
    existing.push(...values);
    return;
  }

  target.set(anchorEntryId, [...values]);
}

function mergePlannedAndLiveOrderPreservingLiveGaps(params: {
  liveOrder: readonly string[];
  plannedNextOrder: readonly string[];
  plannedAnchorOrder: readonly string[];
  retainableEntryIds: ReadonlySet<string>;
  closedEntryIds: ReadonlySet<string>;
}): string[] | null {
  const plannedNextOrder = filterUniqueRetainableEntryIds(
    params.plannedNextOrder,
    params.retainableEntryIds,
    params.closedEntryIds
  );
  const plannedAnchorOrder = filterUniqueRetainableEntryIds(
    params.plannedAnchorOrder,
    params.retainableEntryIds,
    params.closedEntryIds
  );
  const liveOrder = filterUniqueRetainableEntryIds(params.liveOrder, params.retainableEntryIds, params.closedEntryIds);
  const liveEntryIds = new Set(liveOrder);
  const plannedEntryIds = new Set(plannedNextOrder);
  const commonOrder = plannedAnchorOrder.filter((entryId) => liveEntryIds.has(entryId));
  const commonEntryIds = new Set(commonOrder);
  const beforeAnchorLiveOnlyBuckets = new Map<string, string[]>();
  const beforeAnchorFreshPlannedBuckets = new Map<string, string[]>();
  const trailingLiveOnlyEntries: string[] = [];
  const trailingFreshPlannedEntries: string[] = [];

  let pendingLiveOnlyEntries: string[] = [];

  for (const entryId of liveOrder) {
    if (commonEntryIds.has(entryId)) {
      appendOrderSegment(beforeAnchorLiveOnlyBuckets, entryId, pendingLiveOnlyEntries);
      pendingLiveOnlyEntries = [];
      continue;
    }

    pendingLiveOnlyEntries.push(entryId);
  }

  trailingLiveOnlyEntries.push(...pendingLiveOnlyEntries);

  let pendingFreshPlannedEntries: string[] = [];

  for (const entryId of plannedNextOrder) {
    if (commonEntryIds.has(entryId)) {
      appendOrderSegment(beforeAnchorFreshPlannedBuckets, entryId, pendingFreshPlannedEntries);
      pendingFreshPlannedEntries = [];
      continue;
    }

    if (liveEntryIds.has(entryId)) {
      continue;
    }

    pendingFreshPlannedEntries.push(entryId);
  }

  trailingFreshPlannedEntries.push(...pendingFreshPlannedEntries);

  if (commonOrder.length === 0) {
    return plannedNextOrder.concat(liveOrder.filter((entryId) => !plannedEntryIds.has(entryId)));
  }

  const mergedOrder: string[] = [];

  for (const entryId of commonOrder) {
    mergedOrder.push(
      ...(beforeAnchorFreshPlannedBuckets.get(entryId) ?? []),
      ...(beforeAnchorLiveOnlyBuckets.get(entryId) ?? []),
      entryId
    );
  }

  mergedOrder.push(...trailingFreshPlannedEntries, ...trailingLiveOnlyEntries);
  return mergedOrder;
}

export function rebaseReconcileOrderState(params: {
  liveOrder: readonly string[];
  plannedNextOrder: readonly string[];
  plannedAnchorOrder?: readonly string[];
  plannedClosedEntryIds: readonly string[];
  retainableEntryIds: ReadonlySet<string>;
}): RebasedReconcileOrderState {
  const closedEntryIds = filterUniqueRetainableEntryIds(params.plannedClosedEntryIds, params.retainableEntryIds);
  const closedSet = new Set(closedEntryIds);
  const plannedAnchorOrder = params.plannedAnchorOrder ?? params.plannedNextOrder;
  const preservedLiveOrder = mergePlannedAndLiveOrderPreservingLiveGaps({
    liveOrder: params.liveOrder,
    plannedNextOrder: params.plannedNextOrder,
    plannedAnchorOrder,
    retainableEntryIds: params.retainableEntryIds,
    closedEntryIds: closedSet,
  });
  const nextOrderBase =
    preservedLiveOrder ??
    filterUniqueRetainableEntryIds(params.plannedNextOrder, params.retainableEntryIds, closedSet).concat(
      filterUniqueRetainableEntryIds(params.liveOrder, params.retainableEntryIds, new Set([
        ...closedSet,
        ...params.plannedNextOrder,
      ]))
    );
  const nextOrder = nextOrderBase.concat(
    filterUniqueRetainableEntryIds(params.plannedNextOrder, params.retainableEntryIds, new Set([
      ...closedSet,
      ...nextOrderBase,
    ]))
  );

  return {
    nextOrder,
    closedEntryIds,
  };
}

export function rebaseReconcileOrderStateForTarget(params: {
  target: Y.Array<string>;
  plannedNextOrder: readonly string[];
  plannedAnchorOrder?: readonly string[];
  plannedClosedEntryIds: readonly string[];
  upsertEntryIds: ReadonlySet<string>;
  hasEntry: (entryId: string) => boolean;
}): RebasedReconcileOrderState {
  const liveOrder = params.target.toArray();
  const retainableEntryIds = new Set<string>(params.upsertEntryIds);

  for (const entryId of new Set([...params.plannedNextOrder, ...params.plannedClosedEntryIds, ...liveOrder])) {
    if (params.hasEntry(entryId)) {
      retainableEntryIds.add(entryId);
    }
  }

  return rebaseReconcileOrderState({
    liveOrder,
    plannedNextOrder: params.plannedNextOrder,
    plannedAnchorOrder: params.plannedAnchorOrder,
    plannedClosedEntryIds: params.plannedClosedEntryIds,
    retainableEntryIds,
  });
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

export function planReconcileOrderMutationsForTarget(
  target: Y.Array<string>,
  nextOrder: readonly string[]
): ReconcileOrderPlan {
  return planReconcileOrderMutations(target.toArray(), nextOrder);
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

export function applyReconcileOrderMutationsForTarget(
  target: Y.Array<string>,
  nextOrder: readonly string[]
): ReconcileOrderPlan {
  const plan = planReconcileOrderMutationsForTarget(target, nextOrder);
  applyReconcileOrderMutations(target, plan);
  return plan;
}

export function rebaseAndApplyReconcileOrderStateForTarget(params: {
  target: Y.Array<string>;
  plannedNextOrder: readonly string[];
  plannedAnchorOrder?: readonly string[];
  plannedClosedEntryIds: readonly string[];
  upsertEntryIds: ReadonlySet<string>;
  hasEntry: (entryId: string) => boolean;
}): AppliedRebasedReconcileOrderState {
  const rebasedOrderState = rebaseReconcileOrderStateForTarget(params);
  const orderPlan = applyReconcileOrderMutationsForTarget(params.target, rebasedOrderState.nextOrder);

  return {
    rebasedOrderState,
    orderPlan,
    orderChanged: orderPlan.operations.length > 0,
  };
}
