/* oxlint-disable max-lines -- consent storage, migration, cache, and queue fencing share one record module */
import { z } from 'zod';

import * as SecureStore from '@/lib/auth/secure-store';
import { currentAuthEpoch } from '@/lib/auth/auth-epoch';

import {
  captureEvent,
  CONSENT_OUTCOME_EVENT,
  flushLastPostHogEvent,
  isPostHogReady,
  subscribeToPostHogReady,
} from '@/lib/analytics/posthog';
import { awaitSaveChain, chainSave } from '@/lib/hooks/save-chain';
import { assertProtectedDataAvailable, subscribeToProtectedDataChange } from '@/lib/protected-data';
import { CONSENT_USER_KEY_PREFIX, encodeStorageKey } from '@/lib/storage-keys';

// Bumping this re-opens the consent screen once for every existing user, which
// is how an updated disclosure reaches them: `readConsent` accepts only a
// record written by the current version. Version 3 adds the feature-rollout
// disclosure (the account email PostHog receives). A record from an older
// version still carries the user's optional-analytics choice, and the screen
// starts from it — an update must never re-enable analytics for someone who
// turned it off.
export const CURRENT_CONSENT_VERSION = 3;

type ConsentChange = {
  readonly userId: string;
  readonly hasAccepted: boolean;
  readonly optional: boolean;
};

type ConsentChangeListener = (change: ConsentChange) => void;

const listeners = new Set<ConsentChangeListener>();

type PendingConsentOutcome = {
  action: 'accepted' | 'optional_changed' | 'revoked';
  optional: boolean;
};

// A consent outcome queued before PostHog became ready. The ready listener
// below captures it once (and only once) the client exists. `revokeConsent`
// clears it so a queued enable can never fire after a revoke.
let pendingConsentOutcome: PendingConsentOutcome | null = null;

// Register once at module load. A not-ready transition leaves the pending
// outcome in place for the next ready transition.
subscribeToPostHogReady(() => {
  if (isPostHogReady() && pendingConsentOutcome) {
    captureEvent(CONSENT_OUTCOME_EVENT, pendingConsentOutcome);
    pendingConsentOutcome = null;
  }
});

// Clear a queued outcome so it cannot survive sign-out and drain onto a later
// account's client. `revokeConsent` clears it for the revoke path; sign-out
// calls this during its telemetry teardown.
export function clearPendingConsentOutcome(): void {
  pendingConsentOutcome = null;
}

function keyFor(userId: string): string {
  return encodeStorageKey(CONSENT_USER_KEY_PREFIX, userId);
}

// Legacy strip-based key — kept for migration only. Non-injective, so a hit
// forces re-consent and the record is removed.
function legacyKeyFor(userId: string): string {
  return `${CONSENT_USER_KEY_PREFIX}${userId.replaceAll(/[^A-Za-z0-9]/g, '')}`;
}

function notifyConsentChange(change: ConsentChange) {
  for (const listener of listeners) {
    listener(change);
  }
}

/*
 * Every consent write below runs through `chainSave(keyFor(userId), ...)`: one
 * SecureStore record per user, serialized per key (DEC-01 class
 * `account-metadata (persistent)`). Consent deliberately SURVIVES sign-out, so
 * these writes carry NO auth-epoch fence: a consent choice made before a
 * sign-out must still land after it. Serialization prevents concurrent
 * mutations of one user's record (e.g. `setOptionalConsent` racing
 * `revokeConsent`) from interleaving, and the chain's result tells the caller
 * whether the write ran.
 */

export function subscribeToConsentChanges(listener: ConsentChangeListener): () => void {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}

// The stored record is untrusted JSON from the device keychain, so it is
// parsed once at this boundary. `optional` is required: a record without it is
// unusable and forces re-consent rather than inventing a choice.
const ConsentRecordSchema = z.object({ v: z.number(), optional: z.boolean() });

function parseConsentRecord(raw: string): z.infer<typeof ConsentRecordSchema> | null {
  try {
    const parsed = ConsentRecordSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    // Corrupt record — treated as absent.
    return null;
  }
}

// Reads only the current-version record for `userId` — no legacy-key
// migration and no chainSave. Safe to run inside a per-user chain, where
// `readConsent`'s legacy cleanup would re-enter the chain and deadlock.
// Callers inside a chain observe the state left by the previous serialized
// write for that user.
async function readCurrentConsent(
  userId: string
): Promise<{ mandatory: boolean; optional: boolean }> {
  const raw = await SecureStore.getItemAsync(keyFor(userId));
  const record = raw ? parseConsentRecord(raw) : null;
  if (record?.v === CURRENT_CONSENT_VERSION) {
    return { mandatory: true, optional: record.optional };
  }

  return { mandatory: false, optional: false };
}

export type ConsentState = {
  readonly mandatory: boolean;
  readonly optional: boolean;
  /**
   * The optional choice on a record written by an older consent version. That
   * record cannot satisfy the current screen, but its choice seeds the new one,
   * so an updated disclosure cannot change what someone already decided.
   * Undefined when there is no readable older record.
   */
  readonly previousOptional: boolean | undefined;
};

// Successful reads are cached for a short, non-sliding window. Consent changes
// rarely, while startup and later consumers read it repeatedly, so repeating
// the keychain read and JSON parse is pure waste. The cache is bounded and its
// entries are fenced by per-user and global invalidation tokens: a read begun
// before a mutation, lock transition, or auth-epoch change cannot repopulate
// the cache or return a stale snapshot.
const CONSENT_READ_CACHE_TTL_MS = 1_000;
const CONSENT_READ_CACHE_MAX_ENTRIES = 32;
const CONSENT_READ_MAX_IN_FLIGHT = 32;
// Shorter than the consent card's 15s stored-load timeout so a retry after a
// stalled keychain read can start a fresh attempt instead of joining the
// never-settling call.
const CONSENT_READ_IN_FLIGHT_TTL_MS = 10_000;

type ConsentReadToken = {
  readonly userVersion: number;
  readonly globalVersion: number;
};

type CachedConsentRead = {
  readonly state: ConsentState;
  readonly storedAt: number;
  readonly expiresAt: number;
  readonly token: ConsentReadToken;
};

type InFlightConsentRead = {
  readonly promise: Promise<ConsentState>;
  readonly token: ConsentReadToken;
  readonly startedAt: number;
};

const consentReadCache = new Map<string, CachedConsentRead>();
const consentReadInFlight = new Map<string, InFlightConsentRead>();
const consentUserReadVersions = new Map<string, number>();
let consentGlobalReadVersion = 0;
let observedAuthEpoch = currentAuthEpoch();

function userReadVersion(userId: string): number {
  return consentUserReadVersions.get(userId) ?? 0;
}

function currentReadToken(userId: string): ConsentReadToken {
  return { userVersion: userReadVersion(userId), globalVersion: consentGlobalReadVersion };
}

function isReadTokenCurrent(token: ConsentReadToken, userId: string): boolean {
  return (
    token.userVersion === userReadVersion(userId) &&
    token.globalVersion === consentGlobalReadVersion &&
    currentAuthEpoch() === observedAuthEpoch
  );
}

function invalidateAllConsentReads(): void {
  consentGlobalReadVersion += 1;
  consentReadCache.clear();
  consentReadInFlight.clear();
  consentUserReadVersions.clear();
}

function invalidateConsentReadsForUser(userId: string): void {
  consentReadCache.delete(userId);
  consentUserReadVersions.set(userId, userReadVersion(userId) + 1);
  consentReadInFlight.delete(userId);
}

function syncAuthEpochFence(): void {
  const epoch = currentAuthEpoch();
  if (epoch !== observedAuthEpoch) {
    observedAuthEpoch = epoch;
    invalidateAllConsentReads();
  }
}

// A lock transition can make a cached snapshot unreadable; drop it and fence
// any read that was already in flight. Unlock is treated the same way so a
// read that overlapped the transition cannot survive it either.
subscribeToProtectedDataChange(() => {
  invalidateAllConsentReads();
});

function isCachedConsentReadExpired(
  entry: CachedConsentRead,
  userId: string,
  now: number
): boolean {
  return !isReadTokenCurrent(entry.token, userId) || now < entry.storedAt || now >= entry.expiresAt;
}

function pruneExpiredCachedConsentReads(now: number): void {
  for (const [userId, entry] of consentReadCache) {
    if (isCachedConsentReadExpired(entry, userId, now)) {
      consentReadCache.delete(userId);
    }
  }
}

function readCachedConsent(userId: string): ConsentState | undefined {
  const entry = consentReadCache.get(userId);
  if (!entry) {
    return undefined;
  }
  if (isCachedConsentReadExpired(entry, userId, Date.now())) {
    consentReadCache.delete(userId);
    return undefined;
  }
  return { ...entry.state };
}

function cacheConsentRead(userId: string, state: ConsentState, token: ConsentReadToken): void {
  if (!isReadTokenCurrent(token, userId)) {
    return;
  }
  const storedAt = Date.now();
  if (!consentReadCache.has(userId) && consentReadCache.size >= CONSENT_READ_CACHE_MAX_ENTRIES) {
    pruneExpiredCachedConsentReads(storedAt);
    if (consentReadCache.size >= CONSENT_READ_CACHE_MAX_ENTRIES) {
      // Bypass caching at capacity; never evict a live entry just to admit
      // this one.
      return;
    }
  }
  consentReadCache.set(userId, {
    state: { ...state },
    storedAt,
    expiresAt: storedAt + CONSENT_READ_CACHE_TTL_MS,
    token,
  });
}

function isInFlightConsentReadExpired(entry: InFlightConsentRead, now: number): boolean {
  return now < entry.startedAt || now - entry.startedAt >= CONSENT_READ_IN_FLIGHT_TTL_MS;
}

function pruneExpiredInFlightConsentReads(now: number): void {
  for (const [userId, entry] of consentReadInFlight) {
    if (isInFlightConsentReadExpired(entry, now)) {
      consentReadInFlight.delete(userId);
    }
  }
}

type UncachedConsentRead = {
  readonly state: ConsentState;
  readonly cacheable: boolean;
};

async function loadUncachedConsent(userId: string): Promise<UncachedConsentRead> {
  const raw = await SecureStore.getItemAsync(keyFor(userId));
  const record = raw ? parseConsentRecord(raw) : null;
  if (record?.v === CURRENT_CONSENT_VERSION) {
    return {
      state: { mandatory: true, optional: record.optional, previousOptional: undefined },
      cacheable: true,
    };
  }

  const legacyRaw = await SecureStore.getItemAsync(legacyKeyFor(userId));
  let cacheable = true;
  if (legacyRaw) {
    // Ambiguous legacy key — cannot be attributed to one user id.
    // Delete it and force re-consent. Best-effort: a failed delete must not
    // throw or block the consent check, but its result is not cached so the
    // next read retries the cleanup.
    try {
      await chainSave(keyFor(userId), async () => {
        await SecureStore.deleteItemAsync(legacyKeyFor(userId));
      });
    } catch {
      cacheable = false;
    }
  }

  return {
    state: {
      mandatory: false,
      optional: false,
      previousOptional: record?.optional,
    },
    cacheable,
  };
}

async function loadConsentForToken(userId: string, token: ConsentReadToken): Promise<ConsentState> {
  const outcome = await loadUncachedConsent(userId);
  if (isReadTokenCurrent(token, userId) && outcome.cacheable) {
    cacheConsentRead(userId, outcome.state, token);
  }
  return { ...outcome.state };
}

export async function readConsent(userId: string): Promise<ConsentState> {
  // The cache must not mask the locked-device behavior of SecureStore reads.
  assertProtectedDataAvailable();
  syncAuthEpochFence();

  const token = currentReadToken(userId);
  const cached = readCachedConsent(userId);
  if (cached) {
    return cached;
  }

  const pending = consentReadInFlight.get(userId);
  if (pending) {
    if (isInFlightConsentReadExpired(pending, Date.now())) {
      consentReadInFlight.delete(userId);
    } else {
      const result = await pending.promise;
      if (isReadTokenCurrent(pending.token, userId)) {
        return result;
      }
      return readConsent(userId);
    }
  }

  // Reads overlapping queued writes must observe the settled chain, but the
  // read itself must not occupy the write chain.
  const waitToken = token;
  await awaitSaveChain(keyFor(userId));
  if (
    waitToken.userVersion !== userReadVersion(userId) ||
    waitToken.globalVersion !== consentGlobalReadVersion ||
    currentAuthEpoch() !== observedAuthEpoch
  ) {
    return readConsent(userId);
  }

  const cachedAfterWait = readCachedConsent(userId);
  if (cachedAfterWait) {
    return cachedAfterWait;
  }
  if (consentReadInFlight.has(userId)) {
    return readConsent(userId);
  }

  const loadToken = currentReadToken(userId);
  const startedAt = Date.now();
  if (consentReadInFlight.size >= CONSENT_READ_MAX_IN_FLIGHT) {
    pruneExpiredInFlightConsentReads(startedAt);
    if (consentReadInFlight.size >= CONSENT_READ_MAX_IN_FLIGHT) {
      const result = await loadConsentForToken(userId, loadToken);
      if (isReadTokenCurrent(loadToken, userId)) {
        return result;
      }
      return readConsent(userId);
    }
  }

  const entry: InFlightConsentRead = {
    token: loadToken,
    startedAt,
    promise: loadConsentForToken(userId, loadToken),
  };
  consentReadInFlight.set(userId, entry);
  try {
    const result = await entry.promise;
    if (isReadTokenCurrent(loadToken, userId)) {
      return result;
    }
    return await readConsent(userId);
  } finally {
    if (consentReadInFlight.get(userId) === entry) {
      consentReadInFlight.delete(userId);
    }
  }
}

// Test-only: drops every module-level cache entry and fences any outstanding
// read so suites that reuse user ids stay isolated.
export function _resetConsentReadCacheForTests(): void {
  consentReadCache.clear();
  consentReadInFlight.clear();
  consentUserReadVersions.clear();
  consentGlobalReadVersion += 1;
  observedAuthEpoch = currentAuthEpoch();
}

export async function hasAcceptedConsent(userId: string): Promise<boolean> {
  const consent = await readConsent(userId);
  return consent.mandatory;
}

export async function acceptConsent(userId: string, optional = false): Promise<void> {
  invalidateConsentReadsForUser(userId);
  await chainSave(keyFor(userId), async () => {
    try {
      const prior = await readCurrentConsent(userId);
      await SecureStore.setItemAsync(
        keyFor(userId),
        JSON.stringify({ v: CURRENT_CONSENT_VERSION, optional })
      );
      // Queue an enable-side outcome only for a real optional-accept change.
      // Duplicate accepts with the same optional value do not re-queue.
      const alreadyAcceptedWithSameOptional = prior.mandatory && prior.optional === optional;
      if (optional && !alreadyAcceptedWithSameOptional) {
        pendingConsentOutcome = { action: 'accepted', optional: true };
      }
    } finally {
      invalidateConsentReadsForUser(userId);
    }
  });
  notifyConsentChange({ userId, hasAccepted: true, optional });
}

export async function setOptionalConsent(userId: string, optional: boolean): Promise<void> {
  invalidateConsentReadsForUser(userId);
  // Read and write decision inside the same per-user chain: the update reads
  // the record left by the previous serialized write, so a concurrent revoke
  // queued ahead of it deletes first and cannot be undone by a stale update.
  const { wrote, priorOptional } = await chainSave(keyFor(userId), async () => {
    try {
      const stored = await readCurrentConsent(userId);
      if (!stored.mandatory) {
        return { wrote: false, priorOptional: false };
      }
      await SecureStore.setItemAsync(
        keyFor(userId),
        JSON.stringify({ v: CURRENT_CONSENT_VERSION, optional })
      );
      return { wrote: true, priorOptional: stored.optional };
    } finally {
      invalidateConsentReadsForUser(userId);
    }
  });
  if (!wrote) {
    return;
  }
  if (priorOptional === optional) {
    // No real change: notify as today and emit nothing.
    notifyConsentChange({ userId, hasAccepted: true, optional });
    return;
  }
  if (optional) {
    // Enable-side: queue the outcome and let the ready listener capture it.
    pendingConsentOutcome = { action: 'optional_changed', optional: true };
  } else {
    // Disable-side: clear a queued enable outcome so it can never fire after
    // the user disabled, then capture and flush before notifying so the
    // turn-off lands while optional telemetry is still allowed.
    pendingConsentOutcome = null;
    captureEvent(CONSENT_OUTCOME_EVENT, { action: 'optional_changed', optional: false });
    await flushLastPostHogEvent();
  }
  notifyConsentChange({ userId, hasAccepted: true, optional });
}

export async function revokeConsent(userId: string): Promise<void> {
  invalidateConsentReadsForUser(userId);
  await chainSave(keyFor(userId), async () => {
    try {
      await SecureStore.deleteItemAsync(keyFor(userId));
      await SecureStore.deleteItemAsync(legacyKeyFor(userId));
    } finally {
      invalidateConsentReadsForUser(userId);
    }
  });
  pendingConsentOutcome = null;
  captureEvent(CONSENT_OUTCOME_EVENT, { action: 'revoked', optional: false });
  await flushLastPostHogEvent();
  notifyConsentChange({ userId, hasAccepted: false, optional: false });
}
