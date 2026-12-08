import type { UtsSsoResolveRequest, UtsSsoResolveResponse } from '@kilocode/uts-contracts';
import type { SsoAuthority } from './ports';

/** How long a definite answer serves without another Web call. */
const POSITIVE_TTL_MS = 60_000;
/** How long an absence serves; a policy may appear while the user is on the page. */
const ABSENT_TTL_MS = 15_000;
/**
 * How long a failed read serves the last definite success. Beyond it a gated action refuses:
 * org-bound refreshes stop while account-only tokens keep working.
 */
const STALE_GRACE_MS = 300_000;
/**
 * The most answers one isolate keeps. A key is an address domain, a WorkOS connection or an app
 * organization, so a busy isolate could otherwise grow without bound.
 */
const MAX_CACHE_ENTRIES = 1024;

type Entry = { response: UtsSsoResolveResponse; at: number };

/**
 * Per isolate. The SSO authority of an organization changes rarely, and a cold login or a grant
 * binding asks for it on the same organization repeatedly, so one answer serves every request
 * until it expires; a failed read falls back to the last good answer inside the grace window.
 */
const entries = new Map<string, Entry>();
const inFlight = new Map<string, Promise<UtsSsoResolveResponse>>();

/** The cache key of a request: its kind and the one value the answer depends on. */
function keyOf(request: UtsSsoResolveRequest): string {
  switch (request.kind) {
    case 'domain':
      return `domain:${request.domain.toLowerCase()}`;
    case 'connection':
      return `connection:${request.workosConnectionId}`;
    case 'organization':
      return `organization:${request.appOrganizationId.toLowerCase()}`;
  }
}

/**
 * How long one answer stays worth keeping. An absence is only a hint that the next request asks
 * again; only a definite success outlives its TTL, so a failed read can still fall back to it.
 */
function retentionOf(response: UtsSsoResolveResponse): number {
  if (response.outcome === 'ok') return STALE_GRACE_MS;
  return response.outcome === 'not_found' ? ABSENT_TTL_MS : POSITIVE_TTL_MS;
}

/** Forgets every answer past its retention, then the oldest while the cache is over its cap. */
function prune(now: number): void {
  for (const [key, entry] of entries) {
    if (now - entry.at >= retentionOf(entry.response)) entries.delete(key);
  }
  while (entries.size > MAX_CACHE_ENTRIES) {
    const oldest = entries.keys().next();
    if (oldest.done === true) return;
    entries.delete(oldest.value);
  }
}

/** Stores one definite answer as the newest entry, moving a refreshed key to the back. */
function remember(key: string, response: UtsSsoResolveResponse, now: number): void {
  entries.delete(key);
  entries.set(key, { response, at: now });
  prune(now);
}

/** Empties the cache; only a test needs it, because the store lives for the isolate. */
export function resetSsoAuthorityCache(): void {
  entries.clear();
  inFlight.clear();
}

/**
 * Memoizes the authority port: one Web answer per organization per minute, one absence per
 * fifteen seconds, one call at a time per key, and the last definite success for five minutes
 * after a failed read. A failure with no usable earlier answer returns `unavailable`, so every
 * caller refuses instead of failing open. An expired absence is never extended: a `retry` after
 * one is the caller's answer, never the stale `not_found`.
 */
export function memoizeSsoAuthority(inner: SsoAuthority): SsoAuthority {
  return async request => {
    const key = keyOf(request);
    const now = Date.now();
    const entry = entries.get(key);
    if (entry !== undefined) {
      const ttl = entry.response.outcome === 'not_found' ? ABSENT_TTL_MS : POSITIVE_TTL_MS;
      if (now - entry.at < ttl) return entry.response;
    }
    const pending = inFlight.get(key);
    if (pending !== undefined) return await pending;
    const call = (async (): Promise<UtsSsoResolveResponse> => {
      const response = await inner(request);
      if (response.outcome !== 'retry') {
        remember(key, response, Date.now());
        return response;
      }
      const previous = entries.get(key);
      if (
        previous !== undefined &&
        previous.response.outcome === 'ok' &&
        Date.now() - previous.at < STALE_GRACE_MS
      ) {
        return previous.response;
      }
      return response;
    })();
    inFlight.set(key, call);
    try {
      return await call;
    } finally {
      inFlight.delete(key);
    }
  };
}
