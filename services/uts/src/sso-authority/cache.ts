import type {
  UtsOrgsListResponse,
  UtsSsoResolveRequest,
  UtsSsoResolveResponse,
} from '@kilocode/uts-contracts';
import type { OrgsDirectory, SsoAuthority } from './ports';

/** How long a definite answer serves without another Web call. */
const POSITIVE_TTL_MS = 60_000;
/** How long an absence serves; a policy may appear while the user is on the page. */
const ABSENT_TTL_MS = 15_000;
/**
 * The most answers one isolate keeps. A key is an address domain, a WorkOS connection or an app
 * organization, so a busy isolate could otherwise grow without bound.
 */
const MAX_CACHE_ENTRIES = 1024;

type Entry = { response: UtsSsoResolveResponse; at: number };

/**
 * `staleGraceMs` is how long a failed read may serve the last definite answer past its TTL. It
 * defaults to zero, because every authorization decision refuses on an outage; only a
 * non-authorizing UI hint may ask for a positive grace.
 */
export type SsoAuthorityCacheOptions = { staleGraceMs?: number };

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
 * again; only a definite success outlives its TTL, so a caller that opted into a stale grace can
 * still fall back to it.
 */
function retentionOf(response: UtsSsoResolveResponse, staleGraceMs: number): number {
  if (response.outcome === 'ok') return Math.max(POSITIVE_TTL_MS, staleGraceMs);
  return response.outcome === 'not_found' ? ABSENT_TTL_MS : POSITIVE_TTL_MS;
}

/** Forgets every answer past its retention, then the oldest while the cache is over its cap. */
function prune(now: number, staleGraceMs: number): void {
  for (const [key, entry] of entries) {
    if (now - entry.at >= retentionOf(entry.response, staleGraceMs)) entries.delete(key);
  }
  while (entries.size > MAX_CACHE_ENTRIES) {
    const oldest = entries.keys().next();
    if (oldest.done === true) return;
    entries.delete(oldest.value);
  }
}

/** Stores one definite answer as the newest entry, moving a refreshed key to the back. */
function remember(
  key: string,
  response: UtsSsoResolveResponse,
  now: number,
  staleGraceMs: number
): void {
  entries.delete(key);
  entries.set(key, { response, at: now });
  prune(now, staleGraceMs);
}

/** Empties the cache; only a test needs it, because the store lives for the isolate. */
export function resetSsoAuthorityCache(): void {
  entries.clear();
  inFlight.clear();
}

/**
 * Memoizes the authority port: one Web answer per organization per minute, one absence per
 * fifteen seconds, and one call at a time per key. A failed read is the caller's answer unless
 * this cache was built with a stale grace, which only a non-authorizing hint may choose. A
 * failure with no usable earlier answer returns `unavailable`, so every caller refuses instead of
 * failing open. An expired absence is never extended: a `retry` after one is the caller's answer,
 * never the stale `not_found`.
 */
export function memoizeSsoAuthority(
  inner: SsoAuthority,
  options: SsoAuthorityCacheOptions = {}
): SsoAuthority {
  const staleGraceMs = Math.max(0, options.staleGraceMs ?? 0);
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
        remember(key, response, Date.now(), staleGraceMs);
        return response;
      }
      const previous = entries.get(key);
      if (
        staleGraceMs > 0 &&
        previous !== undefined &&
        previous.response.outcome === 'ok' &&
        Date.now() - previous.at < staleGraceMs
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

/**
 * How long one organization's membership answer serves. Shorter than the SSO authority's minute:
 * a role change or a removal must take effect quickly, and a stale answer cannot be served at all
 * past this point.
 */
const ORGS_TTL_MS = 30_000;

type OrgsEntry = { response: UtsOrgsListResponse; at: number };

/**
 * Per isolate. The membership and role of an account in an organization changes rarely, and every
 * org-bound mint and refresh asks the same question, so one answer serves those requests for half
 * a minute.
 */
const orgEntries = new Map<string, OrgsEntry>();
const orgsInFlight = new Map<string, Promise<UtsOrgsListResponse>>();

/** Forgets every answer past its retention, then the oldest while the cache is over its cap. */
function pruneOrgs(now: number): void {
  for (const [key, entry] of orgEntries) {
    if (now - entry.at >= ORGS_TTL_MS) orgEntries.delete(key);
  }
  while (orgEntries.size > MAX_CACHE_ENTRIES) {
    const oldest = orgEntries.keys().next();
    if (oldest.done === true) return;
    orgEntries.delete(oldest.value);
  }
}

/** Empties the membership cache; only a test needs it, because the store lives for the isolate. */
export function resetOrgsDirectoryCache(): void {
  orgEntries.clear();
  orgsInFlight.clear();
}

/**
 * Memoizes the organization port for the single-organization checks only: one Web answer per
 * account and organization for thirty seconds, one call at a time per key. Nothing else is kept:
 * an empty list or a `not_found` is asked again on the next request, so a newly added member works
 * at once, and a failed read is answered at once, never with a stale membership or role.
 */
export function memoizeOrgsDirectory(inner: OrgsDirectory): OrgsDirectory {
  return async request => {
    const { appOrganizationId } = request;
    if (appOrganizationId === undefined) return await inner(request);
    const key = `${request.appUserId}:${appOrganizationId.toLowerCase()}`;
    const now = Date.now();
    const entry = orgEntries.get(key);
    if (entry !== undefined && now - entry.at < ORGS_TTL_MS) return entry.response;
    const pending = orgsInFlight.get(key);
    if (pending !== undefined) return await pending;
    const call = (async (): Promise<UtsOrgsListResponse> => {
      const response = await inner(request);
      if (response.outcome === 'ok' && response.organizations.length === 1) {
        orgEntries.delete(key);
        orgEntries.set(key, { response, at: Date.now() });
        pruneOrgs(Date.now());
      }
      return response;
    })();
    orgsInFlight.set(key, call);
    try {
      return await call;
    } finally {
      orgsInFlight.delete(key);
    }
  };
}
