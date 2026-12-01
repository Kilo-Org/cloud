'use client';

/**
 * Kilo Chat token management.
 *
 * Fetches a short-lived JWT from /api/kilo-chat/token (session-cookie-authed)
 * and caches it in module scope. Refreshes automatically when near expiry.
 * Concurrent callers share the same inflight request.
 */

import { kiloChatTokenResponseSchema } from '@/lib/kilo-chat/token-schema';

let cachedToken: string | null = null;
let tokenRefreshAt: number = 0;
let inflightRequest: Promise<string> | null = null;
let lastFailedAt: number = 0;
const RETRY_BACKOFF_MS = 5_000;
/**
 * Refresh this fraction of the issued token's lifetime before it expires, bounded by five
 * minutes. The legacy one-hour token keeps its five-minute buffer; a ten-minute UTS token renews
 * 100 seconds before expiry instead of on nearly every call.
 */
const EARLY_REFRESH_FRACTION = 1 / 6;
const MAX_EARLY_REFRESH_MS = 5 * 60 * 1000;

/** When to renew a token received at `receivedAt` that expires at `expiresAt`. */
export function kiloChatRefreshAt(receivedAt: number, expiresAt: number): number {
  const lifetime = Math.max(0, expiresAt - receivedAt);
  return expiresAt - Math.min(MAX_EARLY_REFRESH_MS, lifetime * EARLY_REFRESH_FRACTION);
}

async function fetchToken(): Promise<string> {
  const res = await fetch('/api/kilo-chat/token', { method: 'POST' });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Failed to fetch kilo-chat token: ${res.status} ${body}`);
  }
  const data: unknown = await res.json();
  const parsed = kiloChatTokenResponseSchema.parse(data);
  const receivedAt = Date.now();
  cachedToken = parsed.token;
  tokenRefreshAt = kiloChatRefreshAt(receivedAt, new Date(parsed.expiresAt).getTime());
  return parsed.token;
}

/**
 * Clears the in-memory token cache so the next getKiloChatToken() call
 * refetches from /api/kilo-chat/token. Call this when the server has
 * rejected the token (e.g. 401/403 from a dependent service).
 */
export function clearKiloChatToken(): void {
  cachedToken = null;
  tokenRefreshAt = 0;
  lastFailedAt = 0;
  inflightRequest = null;
}

export async function getKiloChatToken(): Promise<string> {
  // Return the cached token until its lifetime-derived refresh point.
  if (cachedToken && Date.now() < tokenRefreshAt) {
    return cachedToken;
  }
  // Enforce minimum retry interval after failures to prevent tight retry loops
  if (lastFailedAt && Date.now() - lastFailedAt < RETRY_BACKOFF_MS) {
    throw new Error('Token fetch on cooldown after recent failure');
  }
  // Deduplicate concurrent requests
  if (!inflightRequest) {
    inflightRequest = fetchToken()
      .then(token => {
        lastFailedAt = 0;
        inflightRequest = null;
        return token;
      })
      .catch(err => {
        lastFailedAt = Date.now();
        inflightRequest = null;
        throw err;
      });
  }
  return inflightRequest;
}
