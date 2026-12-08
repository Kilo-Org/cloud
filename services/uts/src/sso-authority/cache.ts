import type { UtsSsoResolveRequest, UtsSsoResolveResponse } from '@kilocode/uts-contracts';
import type { SsoAuthority } from './ports';

/** How long a definite answer serves without another Web call. */
const POSITIVE_TTL_MS = 60_000;
/** How long an absence serves; a policy may appear while the user is on the page. */
const ABSENT_TTL_MS = 15_000;
/**
 * How long a failed read serves the last definite answer. Beyond it a gated action refuses:
 * org-bound refreshes stop while account-only tokens keep working.
 */
const STALE_GRACE_MS = 300_000;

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

/** Empties the cache; only a test needs it, because the store lives for the isolate. */
export function resetSsoAuthorityCache(): void {
  entries.clear();
  inFlight.clear();
}

/**
 * Memoizes the authority port: one Web answer per organization per minute, one absence per
 * fifteen seconds, one call at a time per key, and the last definite answer for five minutes
 * after a failed read. A failure with no earlier answer returns `unavailable`, so every caller
 * refuses instead of failing open.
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
        entries.set(key, { response, at: Date.now() });
        return response;
      }
      const previous = entries.get(key);
      if (previous !== undefined && Date.now() - previous.at < STALE_GRACE_MS) {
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
