const SYNC_TOKEN = process.env.TABBER_SYNC_TOKEN;

/**
 * Verify the provided token against the configured sync token
 */
export function verifyToken(token: string | null | undefined): boolean {
  if (!SYNC_TOKEN) {
    console.warn("TABBER_SYNC_TOKEN is not set - auth disabled");
    return true;
  }

  return token === SYNC_TOKEN;
}

