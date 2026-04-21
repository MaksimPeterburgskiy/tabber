export type TabberSyncOwnerRole = "background" | "dashboard";

interface SyncOwnerLease {
  ownerId: string;
  role: TabberSyncOwnerRole;
  updatedAt: number;
  expiresAt: number;
}

interface StartSyncOwnerLeaseParams {
  role: TabberSyncOwnerRole;
  onOwnershipChange: (isOwner: boolean) => void | Promise<void>;
}

interface SyncOwnerLeaseController {
  stop: () => Promise<void>;
}

const SYNC_OWNER_LEASE_KEY = "tabber:sync-owner-lease";
const LEASE_TTL_MS = 15_000;
const LEASE_RENEW_MS = 5_000;
const LEASE_CHECK_MS = 4_000;
const SAME_ROLE_STALE_MS = LEASE_RENEW_MS * 2;

type StorageAreaLike = Pick<Browser.storage.StorageArea, "get" | "set" | "remove">;

function getLeaseStorageArea(): StorageAreaLike {
  const sessionArea = (browser.storage as unknown as {
    session?: Browser.storage.StorageArea;
  }).session;
  return sessionArea ?? browser.storage.local;
}

export async function clearTabberSyncOwnerLeaseForTests(): Promise<void> {
  await getLeaseStorageArea().remove(SYNC_OWNER_LEASE_KEY);
}

function createOwnerId(role: TabberSyncOwnerRole): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `tabber:${role}:${rand}`;
}

function rolePriority(role: TabberSyncOwnerRole): number {
  return role === "dashboard" ? 2 : 1;
}

function isLeaseExpired(lease: SyncOwnerLease | null | undefined, now = Date.now()): boolean {
  if (!lease) return true;
  return lease.expiresAt <= now;
}

function isSameRoleLeaseStale(
  lease: SyncOwnerLease | null | undefined,
  role: TabberSyncOwnerRole,
  now = Date.now()
): boolean {
  if (!lease) return false;
  if (lease.role !== role) return false;
  return now - lease.updatedAt >= SAME_ROLE_STALE_MS;
}

function parseLease(raw: unknown): SyncOwnerLease | null {
  if (!raw || typeof raw !== "object") return null;

  const value = raw as Partial<SyncOwnerLease>;
  if (value.role !== "background" && value.role !== "dashboard") return null;
  if (typeof value.ownerId !== "string" || !value.ownerId) return null;
  if (typeof value.updatedAt !== "number" || !Number.isFinite(value.updatedAt)) return null;
  if (typeof value.expiresAt !== "number" || !Number.isFinite(value.expiresAt)) return null;

  return {
    ownerId: value.ownerId,
    role: value.role,
    updatedAt: value.updatedAt,
    expiresAt: value.expiresAt,
  };
}

async function readLease(storageArea: StorageAreaLike): Promise<SyncOwnerLease | null> {
  const raw = await storageArea.get(SYNC_OWNER_LEASE_KEY);
  return parseLease(raw[SYNC_OWNER_LEASE_KEY]);
}

async function writeLease(
  storageArea: StorageAreaLike,
  ownerId: string,
  role: TabberSyncOwnerRole
): Promise<SyncOwnerLease> {
  const now = Date.now();
  const lease: SyncOwnerLease = {
    ownerId,
    role,
    updatedAt: now,
    expiresAt: now + LEASE_TTL_MS,
  };
  await storageArea.set({ [SYNC_OWNER_LEASE_KEY]: lease });
  return lease;
}

export async function startTabberSyncOwnerLease(
  params: StartSyncOwnerLeaseParams
): Promise<SyncOwnerLeaseController> {
  const storageArea = getLeaseStorageArea();
  const ownerId = createOwnerId(params.role);
  let stopped = false;
  let isOwner = false;
  let renewTimer: number | undefined;
  let checkTimer: number | undefined;
  let syncPromise: Promise<void> | null = null;

  async function emitOwnership(next: boolean): Promise<void> {
    if (isOwner === next) return;
    await params.onOwnershipChange(next);
    isOwner = next;
  }

  function clearRenewTimer(): void {
    if (renewTimer === undefined) return;
    clearInterval(renewTimer);
    renewTimer = undefined;
  }

  function ensureRenewTimer(): void {
    if (renewTimer !== undefined || stopped || !isOwner) return;
    renewTimer = setInterval(() => {
      void syncLease();
    }, LEASE_RENEW_MS) as unknown as number;
  }

  async function releaseIfOwned(): Promise<void> {
    const lease = await readLease(storageArea);
    if (lease?.ownerId === ownerId) {
      await storageArea.remove(SYNC_OWNER_LEASE_KEY);
    }
  }

  async function syncLeaseOnce(): Promise<void> {
    if (stopped) return;

    const current = await readLease(storageArea);
    if (stopped) return;
    const now = Date.now();
    const currentExpired = isLeaseExpired(current, now);
    const currentIsSelf = current?.ownerId === ownerId;
    const currentSameRoleStale = isSameRoleLeaseStale(current, params.role, now);
    const canPreempt =
      current &&
      !currentExpired &&
      (rolePriority(params.role) > rolePriority(current.role) || currentSameRoleStale);

    if (currentIsSelf || currentExpired || canPreempt) {
      await writeLease(storageArea, ownerId, params.role);
      if (stopped) {
        await releaseIfOwned().catch(() => undefined);
        return;
      }
      const confirmed = await readLease(storageArea);
      if (stopped) {
        await releaseIfOwned().catch(() => undefined);
        return;
      }
      if (confirmed?.ownerId === ownerId) {
        await emitOwnership(true);
        if (stopped) {
          clearRenewTimer();
          await releaseIfOwned().catch(() => undefined);
          await emitOwnership(false).catch(() => undefined);
          return;
        }
        ensureRenewTimer();
        return;
      }

      clearRenewTimer();
      await emitOwnership(false);
      return;
    }

    clearRenewTimer();
    await emitOwnership(false);
  }

  async function syncLease(): Promise<void> {
    if (syncPromise) {
      await syncPromise;
      return;
    }

    syncPromise = syncLeaseOnce().finally(() => {
      syncPromise = null;
    });
    await syncPromise;
  }

  const onStorageChanged = (
    changes: Record<string, Browser.storage.StorageChange>,
    areaName: string
  ) => {
    if (areaName !== "session" && areaName !== "local") return;
    if (!(SYNC_OWNER_LEASE_KEY in changes)) return;
    void syncLease();
  };

  browser.storage.onChanged.addListener(onStorageChanged);
  checkTimer = setInterval(() => {
    void syncLease();
  }, LEASE_CHECK_MS) as unknown as number;

  try {
    await syncLease();
  } catch (error) {
    stopped = true;
    clearRenewTimer();
    if (checkTimer !== undefined) {
      clearInterval(checkTimer);
      checkTimer = undefined;
    }
    browser.storage.onChanged.removeListener(onStorageChanged);
    await releaseIfOwned().catch(() => undefined);
    await emitOwnership(false).catch(() => undefined);
    throw error;
  }

  return {
    stop: async () => {
      if (stopped) return;
      stopped = true;
      clearRenewTimer();
      if (checkTimer !== undefined) {
        clearInterval(checkTimer);
        checkTimer = undefined;
      }
      browser.storage.onChanged.removeListener(onStorageChanged);
      await releaseIfOwned().catch(() => undefined);
      await emitOwnership(false);
    },
  };
}
