const RECENT_TAB_REPLACEMENT_TTL_MS = 60_000;
const RECENT_TAB_REPLACEMENTS_STORAGE_KEY = "tabber:recent-tab-replacements";

interface RecentTabReplacement {
  addedTabId: number;
  recordedAt: number;
}

type StorageAreaLike = Pick<Browser.storage.StorageArea, "get" | "set" | "remove">;

const recentTabReplacementByRemovedTabId = new Map<number, RecentTabReplacement>();

let recentTabReplacementLoadPromise: Promise<void> | null = null;
let recentTabReplacementPersistPromise: Promise<void> | null = null;
let recentTabReplacementPersistDirty = false;
let recentTabReplacementLoaded = false;

function getRecentTabReplacementStorage(): StorageAreaLike {
  const sessionArea = (browser.storage as unknown as {
    session?: Browser.storage.StorageArea;
  }).session;

  return sessionArea ?? browser.storage.local;
}

function setRecentTabReplacementEntries(
  entries: Array<[number, RecentTabReplacement]> | undefined
): void {
  recentTabReplacementByRemovedTabId.clear();
  if (!entries) return;

  for (const [removedTabId, replacement] of entries) {
    if (
      typeof removedTabId !== "number" ||
      !Number.isFinite(removedTabId) ||
      !replacement ||
      typeof replacement.addedTabId !== "number" ||
      !Number.isFinite(replacement.addedTabId) ||
      typeof replacement.recordedAt !== "number" ||
      !Number.isFinite(replacement.recordedAt)
    ) {
      continue;
    }

    recentTabReplacementByRemovedTabId.set(removedTabId, replacement);
  }
}

function pruneRecentTabReplacements(now = Date.now()): boolean {
  let pruned = false;
  for (const [removedTabId, replacement] of recentTabReplacementByRemovedTabId) {
    if (now - replacement.recordedAt > RECENT_TAB_REPLACEMENT_TTL_MS) {
      recentTabReplacementByRemovedTabId.delete(removedTabId);
      pruned = true;
    }
  }

  return pruned;
}

function snapshotRecentTabReplacementEntries(now = Date.now()): Array<[number, RecentTabReplacement]> {
  pruneRecentTabReplacements(now);
  return Array.from(recentTabReplacementByRemovedTabId.entries());
}

async function persistRecentTabReplacements(): Promise<void> {
  recentTabReplacementPersistDirty = true;
  if (recentTabReplacementPersistPromise) {
    await recentTabReplacementPersistPromise;
    return;
  }

  recentTabReplacementPersistPromise = Promise.resolve()
    .then(async () => {
      const storageArea = getRecentTabReplacementStorage();

      while (recentTabReplacementPersistDirty) {
        recentTabReplacementPersistDirty = false;
        const entries = snapshotRecentTabReplacementEntries();
        if (entries.length === 0) {
          await storageArea.remove(RECENT_TAB_REPLACEMENTS_STORAGE_KEY);
          continue;
        }

        await storageArea.set({
          [RECENT_TAB_REPLACEMENTS_STORAGE_KEY]: entries,
        });
      }
    })
    .finally(() => {
      recentTabReplacementPersistPromise = null;
    });

  await recentTabReplacementPersistPromise;
}

async function ensureRecentTabReplacementsLoaded(): Promise<void> {
  if (recentTabReplacementLoaded) return;
  if (recentTabReplacementLoadPromise) {
    await recentTabReplacementLoadPromise;
    return;
  }

  recentTabReplacementLoadPromise = Promise.resolve()
    .then(async () => {
      const storageArea = getRecentTabReplacementStorage();
      const raw = await storageArea.get(RECENT_TAB_REPLACEMENTS_STORAGE_KEY);
      const entries = raw[RECENT_TAB_REPLACEMENTS_STORAGE_KEY] as Array<[number, RecentTabReplacement]> | undefined;
      setRecentTabReplacementEntries(entries);
      recentTabReplacementLoaded = true;

      if (pruneRecentTabReplacements()) {
        await persistRecentTabReplacements();
      }
    })
    .finally(() => {
      recentTabReplacementLoadPromise = null;
    });

  await recentTabReplacementLoadPromise;
}

export async function getReplacementBrowserTabIdsByOriginalId(
  browserTabIds: readonly number[]
): Promise<Map<number, number>> {
  await ensureRecentTabReplacementsLoaded();

  if (pruneRecentTabReplacements()) {
    await persistRecentTabReplacements();
  }

  const replacements = new Map<number, number>();
  for (const browserTabId of new Set(browserTabIds)) {
    let currentTabId = browserTabId;
    const seenTabIds = new Set<number>([browserTabId]);

    while (true) {
      const replacement = recentTabReplacementByRemovedTabId.get(currentTabId);
      if (!replacement) break;
      if (seenTabIds.has(replacement.addedTabId)) break;

      replacements.set(browserTabId, replacement.addedTabId);
      seenTabIds.add(replacement.addedTabId);
      currentTabId = replacement.addedTabId;
    }
  }

  return replacements;
}

export async function recordRecentTabReplacement(addedTabId: number, removedTabId: number): Promise<void> {
  await ensureRecentTabReplacementsLoaded();

  pruneRecentTabReplacements();
  recentTabReplacementByRemovedTabId.set(removedTabId, {
    addedTabId,
    recordedAt: Date.now(),
  });

  await persistRecentTabReplacements();
}

export async function resetRecentTabReplacementStateForTests(): Promise<void> {
  await recentTabReplacementLoadPromise?.catch(() => undefined);
  await recentTabReplacementPersistPromise?.catch(() => undefined);
  recentTabReplacementLoadPromise = null;
  recentTabReplacementPersistPromise = null;
  recentTabReplacementLoaded = true;
  recentTabReplacementPersistDirty = false;
  recentTabReplacementByRemovedTabId.clear();
  await getRecentTabReplacementStorage().remove(RECENT_TAB_REPLACEMENTS_STORAGE_KEY).catch(() => undefined);
}
