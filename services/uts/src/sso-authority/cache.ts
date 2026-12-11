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
 * Per isolate. The SSO authority of an organization changes rarely, and a cold login or a grant
 * binding asks for it on the same organization repeatedly, so one answer serves every request
 * until it expires; a failed read is the caller's answer, never a stale one.
 */
const entries = new Map<string, Entry>();

/**
 * The newest read started per key, as plain data only: a read that finishes after a newer read
 * for the same key started must not overwrite the newer answer, because requests in one isolate
 * run concurrently and can complete out of order.
 */
const ssoGenerations = new Map<string, number>();
let ssoSeq = 0;

/** Records `gen` as the newest read for `key`, keeping the generation store bounded. */
function claimGeneration(generations: Map<string, number>, key: string, gen: number): void {
  generations.delete(key);
  generations.set(key, gen);
  while (generations.size > MAX_CACHE_ENTRIES * 2) {
    const oldest = generations.keys().next();
    if (oldest.done === true) return;
    generations.delete(oldest.value);
  }
}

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

/** Forgets every answer past its TTL, then the oldest while the cache is over its cap. */
function prune(now: number): void {
  for (const [key, entry] of entries) {
    const ttl = entry.response.outcome === 'not_found' ? ABSENT_TTL_MS : POSITIVE_TTL_MS;
    if (now - entry.at >= ttl) entries.delete(key);
  }
  while (entries.size > MAX_CACHE_ENTRIES) {
    const oldest = entries.keys().next();
    if (oldest.done === true) return;
    entries.delete(oldest.value);
  }
}

/** Stores one answer, asked at `askedAt`, as the newest entry, moving a refreshed key to the back. */
function remember(key: string, response: UtsSsoResolveResponse, askedAt: number): void {
  entries.delete(key);
  entries.set(key, { response, at: askedAt });
  prune(Date.now());
}

/** Empties the cache; only a test needs it, because the store lives for the isolate. */
export function resetSsoAuthorityCache(): void {
  entries.clear();
  ssoGenerations.clear();
}

/**
 * Memoizes the authority port: one Web answer per organization per minute, one absence per
 * fifteen seconds. A failed read is the caller's answer: it is never cached, so every caller
 * refuses instead of failing open. An expired absence is never extended: a `retry` after one is
 * the caller's answer, never the stale `not_found`. The cache holds plain data only, never a
 * promise a request would have to wait on: a Worker isolates requests from each other.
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
    const gen = ++ssoSeq;
    claimGeneration(ssoGenerations, key, gen);
    const response = await inner(request);
    if (ssoGenerations.get(key) !== gen) return response;
    // Stamped with the request's start, not its finish: a slow upstream call must not extend the
    // answer's lifetime past the TTL counted from when it was asked.
    if (response.outcome !== 'retry') remember(key, response, now);
    return response;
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

/** The newest read started per key; see `ssoGenerations`. */
const orgGenerations = new Map<string, number>();
let orgSeq = 0;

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
  orgGenerations.clear();
}

/**
 * Memoizes the organization port for the single-organization checks only: one Web answer per
 * account and organization for thirty seconds. Nothing else is kept: an empty list or a
 * `not_found` is asked again on the next request, so a newly added member works at once, and a
 * failed read is answered at once, never with a stale membership or role. The cache holds plain
 * data only, never a promise a request would have to wait on: a Worker isolates requests from
 * each other.
 */
export function memoizeOrgsDirectory(inner: OrgsDirectory): OrgsDirectory {
  return async request => {
    const { appOrganizationId } = request;
    if (appOrganizationId === undefined) return await inner(request);
    const key = `${request.appUserId}:${appOrganizationId.toLowerCase()}`;
    const now = Date.now();
    const entry = orgEntries.get(key);
    if (entry !== undefined && now - entry.at < ORGS_TTL_MS) return entry.response;
    const gen = ++orgSeq;
    claimGeneration(orgGenerations, key, gen);
    const response = await inner(request);
    if (orgGenerations.get(key) !== gen) return response;
    if (response.outcome === 'ok' && response.organizations.length > 0) {
      orgEntries.delete(key);
      orgEntries.set(key, { response, at: now });
      pruneOrgs(Date.now());
    } else if (response.outcome === 'ok') {
      orgEntries.delete(key);
    }
    return response;
  };
}
