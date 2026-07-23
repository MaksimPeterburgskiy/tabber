import { v4 as uuidv4 } from "uuid";

/**
 * Generate a new unique ID
 */
export function generateId(): string {
  return uuidv4();
}

/**
 * Get current timestamp in milliseconds
 */
export function now(): number {
  return Date.now();
}

export function highResNowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

export function elapsedHighResMs(startedAtMs: number, endedAtMs: number = highResNowMs()): number {
  return Math.max(endedAtMs - startedAtMs, 0);
}

export function isSyncableUrl(rawUrl: unknown): rawUrl is string {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) return false;

  try {
    const url = new URL(rawUrl);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export function normalizeUrl(rawUrl: string): string | null {
  try {
    if (!isSyncableUrl(rawUrl)) return null;
    const url = new URL(rawUrl);

    url.hash = "";
    url.hostname = url.hostname.toLowerCase();

    if ((url.protocol === "http:" && url.port === "80") || (url.protocol === "https:" && url.port === "443")) {
      url.port = "";
    }

    return url.toString();
  } catch {
    return null;
  }
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);

  const base64 =
    typeof btoa === "function"
      ? btoa(binary)
      : (globalThis as unknown as { Buffer: { from: (b: Uint8Array) => { toString: (enc: string) => string } } })
          .Buffer.from(bytes)
          .toString("base64");

  return base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function sha256Bytes(input: string): Promise<Uint8Array> {
  const data = new TextEncoder().encode(input);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", data);
  return new Uint8Array(digest);
}

export async function urlToUrlId(rawUrl: string): Promise<{
  normalizedUrl: string;
  urlId: string;
  hostname: string;
} | null> {
  const normalizedUrl = normalizeUrl(rawUrl);
  if (!normalizedUrl) return null;

  const hostname = new URL(normalizedUrl).hostname;
  const bytes = await sha256Bytes(normalizedUrl);
  const urlId = base64UrlEncode(bytes);

  return { normalizedUrl, urlId, hostname };
}

export function createEnvelope<T>(
  type: string,
  payload: T
): { type: string; messageId: string; timestamp: number; payload: T } {
  return {
    type,
    messageId: generateId(),
    timestamp: now(),
    payload,
  };
}
