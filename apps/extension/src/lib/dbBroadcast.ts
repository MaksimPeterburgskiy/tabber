import type { TabberDocUpdateCause } from "./yjs";

type DbInvalidatedMessage = {
  type: "tabber:db-invalidated";
  scope: "root" | "workspace";
  workspaceId?: string;
  cause?: TabberDocUpdateCause;
  materializationId?: string;
  at: number;
};

const CHANNEL_NAME = "tabber:db";

let channel: BroadcastChannel | null = null;
const localSubscribers = new Set<(message: DbInvalidatedMessage) => void>();

function getChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === "undefined") return null;
  if (!channel) channel = new BroadcastChannel(CHANNEL_NAME);
  return channel;
}

export function broadcastDbInvalidated(message: Omit<DbInvalidatedMessage, "type" | "at">): void {
  const payload = {
    type: "tabber:db-invalidated",
    ...message,
    at: Date.now(),
  } satisfies DbInvalidatedMessage;

  for (const subscriber of localSubscribers) {
    subscriber(payload);
  }

  try {
    getChannel()?.postMessage(payload);
  } catch {
    // ignore
  }
}

export function subscribeDbInvalidated(handler: (message: DbInvalidatedMessage) => void): () => void {
  localSubscribers.add(handler);
  const ch = getChannel();
  if (!ch) {
    return () => {
      localSubscribers.delete(handler);
    };
  }

  const onMessage = (event: MessageEvent) => {
    const data = event.data as unknown;
    if (!data || typeof data !== "object") return;
    const msg = data as Partial<DbInvalidatedMessage>;
    if (msg.type !== "tabber:db-invalidated") return;
    if (msg.scope !== "root" && msg.scope !== "workspace") return;
    handler(msg as DbInvalidatedMessage);
  };

  ch.addEventListener("message", onMessage);
  return () => {
    localSubscribers.delete(handler);
    ch.removeEventListener("message", onMessage);
  };
}
