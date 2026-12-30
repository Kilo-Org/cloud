/* eslint-disable max-lines -- batched teardown keeps request limits and per-token reconciliation together */
import { canonicalizeApnsDeviceToken } from '@kilocode/notifications/schemas';
import { kiloApiAccessToken } from '@/lib/auth/uts-api';
import { PROFILE_SCOPE } from '@/lib/auth/uts-config';
import { isUnauthorizedTrpcError } from '@/lib/auth/trpc-unauthorized';
import { trpcClient } from '@/lib/trpc';

/**
 * Session gate for activity-token deletes. The server deletes a row only for
 * the authenticated owner, so a delete without a session (signed out, or the
 * sign-in teardown window) or with a token the server already refused can only
 * answer 401. The caller keeps its tokens for the next authorized cleanup
 * instead of sending a call that cannot succeed.
 */

// The access token the server refused (context-level 401) for a delete. A
// refresh or a sign-in publishes a different token, which lifts the block.
let refusedToken: string | null = null;

/** The row a registration answered for one token: the exact version a delete may retire. */
export type ObservedRegistration = { id: string; updatedAt: string };

/**
 * One Android device shares its push token across every session it follows, so a token names one
 * row per session. The observation is keyed by both: a delete that retires one session's row must
 * not speak for another session's.
 */
function observationKey(token: string, sessionId: string | undefined): string {
  return `${token}\u0000${sessionId ?? ''}`;
}

const observedRegistrations = new Map<string, ObservedRegistration>();

/**
 * Record the registration row the server answered, so a later delete names the version it
 * observed instead of the token form a UTS delivery grant may not use.
 */
export function noteObservedRegistration(
  token: string,
  sessionId: string | undefined,
  registration: ObservedRegistration | undefined
): void {
  if (registration !== undefined) {
    observedRegistrations.set(observationKey(token, sessionId), registration);
  }
}

/** A registration version as it is persisted beside the token it belongs to. */
export type ObservedRegistrationVersion = {
  token: string;
  sessionId: string | null;
  id: string;
  updatedAt: string;
};

/**
 * The versions observed for `tokens`, keyed back to their token and session. The logout record
 * persists them so a retry names the exact row this grant may retire, even after a restart.
 */
export function observedRegistrationVersions(
  tokens: readonly string[]
): ObservedRegistrationVersion[] {
  const versions: ObservedRegistrationVersion[] = [];
  for (const token of tokens) {
    const prefix = `${token}\u0000`;
    for (const [key, registration] of observedRegistrations.entries()) {
      if (key.startsWith(prefix)) {
        const sessionId = key.slice(prefix.length);
        versions.push({
          token,
          sessionId: sessionId === '' ? null : sessionId,
          ...registration,
        });
      }
    }
  }
  return versions;
}

/**
 * The observed version of one session's row. A cleanup of the whole token names no session, and the
 * observations of this process may cover only some of its rows, so it answers none.
 */
function observationFor(token: string, sessionId: string | undefined): ObservedRegistration[] {
  if (sessionId === undefined) {
    return [];
  }
  const exact = observedRegistrations.get(observationKey(token, sessionId));
  return exact === undefined ? [] : [exact];
}

/** Forgets the versions a delete retired, or was refused for. */
function forgetObservations(token: string, sessionId: string | undefined): void {
  if (sessionId !== undefined) {
    observedRegistrations.delete(observationKey(token, sessionId));
    return;
  }
  const prefix = `${token}\u0000`;
  const retired: string[] = [];
  for (const key of observedRegistrations.keys()) {
    if (key.startsWith(prefix)) {
      retired.push(key);
    }
  }
  for (const key of retired) {
    observedRegistrations.delete(key);
  }
}

/** The token a delete would send now, or null when the delete cannot authorize. */
export async function readUnregisterAuthToken(): Promise<string | null> {
  try {
    const token = await kiloApiAccessToken(PROFILE_SCOPE, undefined, {
      allowSignOutTeardown: true,
    });
    return token === refusedToken ? null : token;
  } catch {
    // A missing grant or a locked keychain cannot supply a token now; a later cleanup retries.
    return null;
  }
}

/** Blocks further deletes with `token` when the server refused its session. */
function noteUnregisterFailure(token: string, error: unknown): void {
  if (isUnauthorizedTrpcError(error)) {
    refusedToken = token;
  }
}

export function _resetUnregisterSessionForTests(): void {
  refusedToken = null;
  observedRegistrations.clear();
}

/** Every token in the given record sets, once, in first-seen order. */
export function unionTokens(records: readonly Set<string>[]): string[] {
  const merged = new Set<string>();
  for (const record of records) {
    for (const token of record) {
      merged.add(token);
    }
  }
  return [...merged];
}

/** One exact row to retire: the device token form and the session it names. */
export type SessionActivityTokenTarget = {
  token: string;
  sessionId: string;
};

function targetKey(target: SessionActivityTokenTarget): string {
  return `${target.token}\u0000${target.sessionId}`;
}

/** The server's per-request limits for the batched lookup and versioned delete. */
const LOOKUP_TOKENS_PER_REQUEST = 100;
const REGISTRATIONS_PER_REQUEST = 200;

function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    chunks.push(items.slice(start, start + size));
  }
  return chunks;
}

type Registration = {
  id: string;
  updatedAt: string;
  owners: Set<string>;
  conflict: boolean;
};

type LookupRow = {
  id: string;
  updatedAt: string;
  token: string;
  sessionId?: string | null;
};

function registrationsByToken(
  chunkTokens: readonly string[],
  activity: readonly LookupRow[],
  sessionId: string | undefined
): Map<string, ObservedRegistration[]> {
  const tokensByCanonical = new Map<string, string[]>();
  for (const token of chunkTokens) {
    const canonical = canonicalizeApnsDeviceToken(token);
    const matches = tokensByCanonical.get(canonical);
    if (matches === undefined) {
      tokensByCanonical.set(canonical, [token]);
    } else {
      matches.push(token);
    }
  }
  const rowsByToken = new Map<string, ObservedRegistration[]>(
    chunkTokens.map(token => [token, []])
  );
  for (const row of activity) {
    if (sessionId === undefined || row.sessionId === sessionId) {
      const matches = tokensByCanonical.get(canonicalizeApnsDeviceToken(row.token));
      if (matches !== undefined) {
        const registration = { id: row.id, updatedAt: row.updatedAt };
        for (const token of matches) {
          rowsByToken.get(token)?.push(registration);
        }
      }
    }
  }
  return rowsByToken;
}

function removeResolvedRegistrations(
  chunkRegistrations: readonly Registration[],
  pendingIdsByToken: Map<string, Set<string>>
): void {
  for (const registration of chunkRegistrations) {
    for (const token of registration.owners) {
      pendingIdsByToken.get(token)?.delete(registration.id);
    }
  }
}

function reconcilePendingRegistrations(
  chunkRegistrations: readonly Registration[],
  pendingIds: readonly string[],
  pendingIdsByToken: Map<string, Set<string>>
): void {
  const chunkIds = new Set(chunkRegistrations.map(registration => registration.id));
  if (pendingIds.some(id => !chunkIds.has(id))) {
    return;
  }
  const pending = new Set(pendingIds);
  for (const registration of chunkRegistrations) {
    if (!pending.has(registration.id)) {
      for (const token of registration.owners) {
        pendingIdsByToken.get(token)?.delete(registration.id);
      }
    }
  }
}

/**
 * Delete each token for the authenticated owner and drop every deleted token
 * from the given record sets. Returns the tokens whose delete failed, so the
 * caller keeps them for a later cleanup.
 */
// eslint-disable-next-line max-params -- the token, the session gate, and the record sets a delete reconciles
export async function deleteActivityTokens(
  tokens: readonly string[],
  authToken: string,
  records: readonly Set<string>[],
  sessionId?: string
): Promise<string[]> {
  const uniqueTokens = [...new Set(tokens)];
  const failed = new Set<string>();
  const retired = new Set<string>();
  const removeToken = (token: string): void => {
    for (const record of records) {
      record.delete(token);
    }
  };

  const observed = new Map<string, ObservedRegistration[]>();
  const lookupTokens: string[] = [];
  for (const token of uniqueTokens) {
    const versions = observationFor(token, sessionId);
    if (versions.length > 0) {
      observed.set(token, versions);
    } else {
      lookupTokens.push(token);
    }
  }

  const lookedUp = new Map<string, ObservedRegistration[]>();
  for (const chunkTokens of chunk(lookupTokens, LOOKUP_TOKENS_PER_REQUEST)) {
    try {
      // A UTS delivery grant retires only the registration version it names,
      // and this process may not have observed every row: a restart empties
      // the map, and one device token names a row per followed session. Read
      // the current versions, so a token's cleanup retires every row the
      // server holds for it.
      // eslint-disable-next-line no-await-in-loop -- bounded chunks keep request order deterministic
      const { activity } = await trpcClient.user.lookupDeliveryRegistrations.query({
        activityTokens: [...chunkTokens],
      });
      const rowsByToken = registrationsByToken(chunkTokens, activity, sessionId);
      for (const token of chunkTokens) {
        const rows = rowsByToken.get(token) ?? [];
        if (rows.length === 0) {
          // The server holds no row for it: already retired.
          removeToken(token);
          retired.add(token);
        } else {
          lookedUp.set(token, rows);
        }
      }
    } catch (error) {
      noteUnregisterFailure(authToken, error);
      for (const token of chunkTokens) {
        failed.add(token);
      }
    }
  }

  /* A token may name one row per followed session, and an APNs token may come
     back in another spelling of the same hex value. Reconcile rows back to
     every matching input token, deduplicating identical registrations. */
  const registrationsById = new Map<string, Registration>();
  for (const token of uniqueTokens) {
    if (!failed.has(token) && !retired.has(token)) {
      for (const row of observed.get(token) ?? lookedUp.get(token) ?? []) {
        const existing = registrationsById.get(row.id);
        if (existing === undefined) {
          registrationsById.set(row.id, {
            id: row.id,
            updatedAt: row.updatedAt,
            owners: new Set([token]),
            conflict: false,
          });
        } else {
          existing.conflict = existing.conflict || existing.updatedAt !== row.updatedAt;
          existing.owners.add(token);
        }
      }
    }
  }
  for (const registration of registrationsById.values()) {
    if (registration.conflict) {
      for (const token of registration.owners) {
        failed.add(token);
        forgetObservations(token, sessionId);
      }
    }
  }

  const registrations: Registration[] = [];
  const seenIds = new Set<string>();
  for (const token of uniqueTokens) {
    if (!failed.has(token) && !retired.has(token)) {
      for (const row of observed.get(token) ?? lookedUp.get(token) ?? []) {
        const registration = registrationsById.get(row.id);
        if (registration !== undefined && !registration.conflict && !seenIds.has(registration.id)) {
          seenIds.add(registration.id);
          registrations.push(registration);
        }
      }
    }
  }

  // Each token stays outstanding until every one of its registrations is confirmed retired.
  const pendingIdsByToken = new Map<string, Set<string>>();
  for (const registration of registrations) {
    for (const token of registration.owners) {
      let pendingIds = pendingIdsByToken.get(token);
      if (pendingIds === undefined) {
        pendingIds = new Set();
        pendingIdsByToken.set(token, pendingIds);
      }
      pendingIds.add(registration.id);
    }
  }

  for (const chunkRegistrations of chunk(registrations, REGISTRATIONS_PER_REQUEST)) {
    const affectedTokens = new Set<string>();
    for (const registration of chunkRegistrations) {
      for (const token of registration.owners) {
        affectedTokens.add(token);
      }
    }
    try {
      // eslint-disable-next-line no-await-in-loop -- bounded chunks retire tokens in input order
      const answer = await trpcClient.user.unregisterActivityToken.mutate({
        registrations: chunkRegistrations.map(({ id, updatedAt }) => ({ id, updatedAt })),
      });
      /* A versioned delete answers `success: false` when rows moved since they
         were observed. The affected tokens' observations are stale, so a retry
         reads the current versions instead of sending the refused ones again. */
      for (const token of affectedTokens) {
        forgetObservations(token, sessionId);
      }
      if (answer.success) {
        removeResolvedRegistrations(chunkRegistrations, pendingIdsByToken);
      } else {
        const pendingIds =
          'pendingRegistrationIds' in answer && Array.isArray(answer.pendingRegistrationIds)
            ? answer.pendingRegistrationIds
            : null;
        if (pendingIds !== null) {
          reconcilePendingRegistrations(chunkRegistrations, pendingIds, pendingIdsByToken);
        }
      }
    } catch (error) {
      noteUnregisterFailure(authToken, error);
      // A failed mutation leaves its affected tokens outstanding and keeps observations.
    }
  }

  for (const token of uniqueTokens) {
    if (!failed.has(token) && !retired.has(token)) {
      const pendingIds = pendingIdsByToken.get(token);
      if (pendingIds === undefined || pendingIds.size === 0) {
        removeToken(token);
        retired.add(token);
      } else {
        failed.add(token);
      }
    }
  }

  return tokens.filter(token => failed.has(token));
}

type SessionTargetRegistration = {
  id: string;
  updatedAt: string;
  owners: Set<string>;
  conflict: boolean;
};

function addOwnerRegistration(
  registrationsById: Map<string, SessionTargetRegistration>,
  owner: string,
  row: ObservedRegistration
): void {
  const existing = registrationsById.get(row.id);
  if (existing === undefined) {
    registrationsById.set(row.id, {
      id: row.id,
      updatedAt: row.updatedAt,
      owners: new Set([owner]),
      conflict: false,
    });
  } else {
    existing.conflict = existing.conflict || existing.updatedAt !== row.updatedAt;
    existing.owners.add(owner);
  }
}

function addTargetRow(
  rowsByTarget: Map<string, ObservedRegistration[]>,
  owner: string,
  registration: ObservedRegistration
): void {
  const rows = rowsByTarget.get(owner);
  if (rows === undefined) {
    rowsByTarget.set(owner, [registration]);
  } else {
    rows.push(registration);
  }
}

function addTargetKeys(
  targetsByCanonical: Map<string, Map<string, string[]>>,
  target: SessionActivityTokenTarget,
  key: string
): void {
  const canonical = canonicalizeApnsDeviceToken(target.token);
  let bySession = targetsByCanonical.get(canonical);
  if (bySession === undefined) {
    bySession = new Map();
    targetsByCanonical.set(canonical, bySession);
  }
  const keys = bySession.get(target.sessionId);
  if (keys === undefined) {
    bySession.set(target.sessionId, [key]);
  } else {
    keys.push(key);
  }
}

/**
 * Index one lookup answer by canonical token and session, and record every row
 * id each requested token still has so a shared token stays tracked.
 */
// eslint-disable-next-line max-params -- chunk tokens, indexed targets, and the shared row-id map
function indexActivityRows(
  chunkTokens: readonly string[],
  activity: readonly LookupRow[],
  targetsByCanonical: Map<string, Map<string, string[]>>,
  remainingRowIdsByToken: Map<string, Set<string>>
): Map<string, ObservedRegistration[]> {
  const rowsByTarget = new Map<string, ObservedRegistration[]>();
  const tokensByCanonical = new Map<string, string[]>();
  for (const token of chunkTokens) {
    const canonical = canonicalizeApnsDeviceToken(token);
    const aliases = tokensByCanonical.get(canonical);
    if (aliases === undefined) {
      tokensByCanonical.set(canonical, [token]);
    } else {
      aliases.push(token);
    }
    remainingRowIdsByToken.set(token, new Set());
  }
  for (const row of activity) {
    const canonical = canonicalizeApnsDeviceToken(row.token);
    for (const token of tokensByCanonical.get(canonical) ?? []) {
      remainingRowIdsByToken.get(token)?.add(row.id);
    }
    const keys =
      row.sessionId === null || row.sessionId === undefined
        ? undefined
        : targetsByCanonical.get(canonical)?.get(row.sessionId);
    if (keys !== undefined) {
      const registration = { id: row.id, updatedAt: row.updatedAt };
      for (const key of keys) {
        addTargetRow(rowsByTarget, key, registration);
      }
    }
  }
  return rowsByTarget;
}

// eslint-disable-next-line max-params -- the registration list, dedup set, index, and row id
function pushTargetRegistration(
  registrations: SessionTargetRegistration[],
  seenIds: Set<string>,
  registrationsById: Map<string, SessionTargetRegistration>,
  id: string
): void {
  const registration = registrationsById.get(id);
  if (registration !== undefined && !registration.conflict && !seenIds.has(id)) {
    seenIds.add(id);
    registrations.push(registration);
  }
}

function applyDeleteAnswer(
  answer: { success: boolean; pendingRegistrationIds?: readonly string[] },
  chunkRegistrations: readonly SessionTargetRegistration[],
  resolveOwner: (owner: string, registrationId: string) => void
): void {
  if (answer.success) {
    for (const registration of chunkRegistrations) {
      for (const owner of registration.owners) {
        resolveOwner(owner, registration.id);
      }
    }
    return;
  }
  const pendingIds = answer.pendingRegistrationIds;
  if (pendingIds === undefined) {
    return;
  }
  const chunkIds = new Set(chunkRegistrations.map(registration => registration.id));
  if (pendingIds.some(id => !chunkIds.has(id))) {
    return;
  }
  const pendingIdsSet = new Set(pendingIds);
  for (const registration of chunkRegistrations) {
    if (!pendingIdsSet.has(registration.id)) {
      for (const owner of registration.owners) {
        resolveOwner(owner, registration.id);
      }
    }
  }
}

/**
 * Delete the exact rows named by pairs of device token and session, leaving the
 * device's aggregate row and every other session sharing the token untouched.
 * Returns the targets whose row could not be confirmed retired.
 */
export async function deleteSessionActivityTokens(
  targets: readonly SessionActivityTokenTarget[],
  authToken: string,
  records: readonly Set<string>[]
): Promise<SessionActivityTokenTarget[]> {
  const uniqueTargets: SessionActivityTokenTarget[] = [];
  const seenTargets = new Set<string>();
  for (const target of targets) {
    const key = targetKey(target);
    if (!seenTargets.has(key)) {
      seenTargets.add(key);
      uniqueTargets.push(target);
    }
  }
  const removeTargetToken = (token: string): void => {
    for (const record of records) {
      record.delete(token);
    }
  };
  if (uniqueTargets.length === 0) {
    return [];
  }

  const observed = new Map<string, ObservedRegistration[]>();
  const lookupTokens = new Set<string>();
  for (const target of uniqueTargets) {
    const versions = observationFor(target.token, target.sessionId);
    if (versions.length > 0) {
      observed.set(targetKey(target), versions);
    } else {
      lookupTokens.add(target.token);
    }
  }

  const failedKeys = new Set<string>();
  const retiredKeys = new Set<string>();
  const lookedUp = new Map<string, ObservedRegistration[]>();
  /* Every row a lookup answered for a token, so a token stays recorded until
     no session row, aggregate row, or other follow of it remains. */
  const remainingRowIdsByToken = new Map<string, Set<string>>();
  const lookupTokenList = [...lookupTokens];
  for (const chunkTokens of chunk(lookupTokenList, LOOKUP_TOKENS_PER_REQUEST)) {
    const chunkSet = new Set(chunkTokens);
    const targetsByCanonical = new Map<string, Map<string, string[]>>();
    const chunkTargets: SessionActivityTokenTarget[] = [];
    for (const target of uniqueTargets) {
      const key = targetKey(target);
      if (
        chunkSet.has(target.token) &&
        !observed.has(key) &&
        !failedKeys.has(key) &&
        !retiredKeys.has(key)
      ) {
        chunkTargets.push(target);
        addTargetKeys(targetsByCanonical, target, key);
      }
    }
    try {
      // eslint-disable-next-line no-await-in-loop -- bounded chunks keep request order deterministic
      const { activity } = await trpcClient.user.lookupDeliveryRegistrations.query({
        activityTokens: [...chunkTokens],
      });
      const rowsByTarget = indexActivityRows(
        chunkTokens,
        activity,
        targetsByCanonical,
        remainingRowIdsByToken
      );
      for (const target of chunkTargets) {
        const key = targetKey(target);
        const rows = rowsByTarget.get(key);
        if (rows === undefined || rows.length === 0) {
          // The server holds no row for this exact pair: already retired.
          retiredKeys.add(key);
        } else {
          lookedUp.set(key, rows);
        }
      }
    } catch (error) {
      noteUnregisterFailure(authToken, error);
      for (const target of chunkTargets) {
        failedKeys.add(targetKey(target));
      }
    }
  }

  const registrationsById = new Map<string, SessionTargetRegistration>();
  for (const target of uniqueTargets) {
    const key = targetKey(target);
    if (!failedKeys.has(key) && !retiredKeys.has(key)) {
      for (const row of observed.get(key) ?? lookedUp.get(key) ?? []) {
        addOwnerRegistration(registrationsById, key, row);
      }
    }
  }
  for (const registration of registrationsById.values()) {
    if (registration.conflict) {
      for (const owner of registration.owners) {
        failedKeys.add(owner);
        const separator = owner.indexOf('\u0000');
        forgetObservations(owner.slice(0, separator), owner.slice(separator + 1));
      }
    }
  }

  const registrations: SessionTargetRegistration[] = [];
  const seenIds = new Set<string>();
  for (const target of uniqueTargets) {
    const key = targetKey(target);
    if (!failedKeys.has(key) && !retiredKeys.has(key)) {
      for (const row of observed.get(key) ?? lookedUp.get(key) ?? []) {
        pushTargetRegistration(registrations, seenIds, registrationsById, row.id);
      }
    }
  }

  const pendingIdsByOwner = new Map<string, Set<string>>();
  for (const registration of registrations) {
    for (const owner of registration.owners) {
      let pendingIds = pendingIdsByOwner.get(owner);
      if (pendingIds === undefined) {
        pendingIds = new Set();
        pendingIdsByOwner.set(owner, pendingIds);
      }
      pendingIds.add(registration.id);
    }
  }
  const resolveOwner = (owner: string, registrationId: string): void => {
    pendingIdsByOwner.get(owner)?.delete(registrationId);
    const separator = owner.indexOf('\u0000');
    remainingRowIdsByToken.get(owner.slice(0, separator))?.delete(registrationId);
  };

  for (const chunkRegistrations of chunk(registrations, REGISTRATIONS_PER_REQUEST)) {
    try {
      // eslint-disable-next-line no-await-in-loop -- bounded chunks retire rows in input order
      const answer = await trpcClient.user.unregisterActivityToken.mutate({
        registrations: chunkRegistrations.map(({ id, updatedAt }) => ({ id, updatedAt })),
      });
      for (const registration of chunkRegistrations) {
        for (const owner of registration.owners) {
          const separator = owner.indexOf('\u0000');
          forgetObservations(owner.slice(0, separator), owner.slice(separator + 1));
        }
      }
      applyDeleteAnswer(answer, chunkRegistrations, resolveOwner);
    } catch (error) {
      noteUnregisterFailure(authToken, error);
      // A failed mutation leaves its affected rows outstanding and keeps observations.
    }
  }

  const failedTargets: SessionActivityTokenTarget[] = [];
  const failedTokens = new Set<string>();
  for (const target of uniqueTargets) {
    const key = targetKey(target);
    if (failedKeys.has(key)) {
      failedTargets.push(target);
      failedTokens.add(target.token);
    } else if (!retiredKeys.has(key)) {
      const pendingIds = pendingIdsByOwner.get(key);
      if (pendingIds !== undefined && pendingIds.size > 0) {
        failedTargets.push(target);
        failedTokens.add(target.token);
      }
    }
  }
  for (const target of uniqueTargets) {
    if (!failedTokens.has(target.token)) {
      const remainingRows = remainingRowIdsByToken.get(target.token);
      /* A token whose lookup left an aggregate or another session row must stay
         recorded for the scope teardown. */
      if (remainingRows?.size === 0) {
        removeTargetToken(target.token);
      }
    }
  }
  /* Observed-only targets skip the lookup, so verify once that no other row
     (an aggregate or another session) still shares the token before dropping
     it from the record sets. */
  const verifyTokens = [...new Set(uniqueTargets.map(target => target.token))].filter(
    token => !failedTokens.has(token) && !remainingRowIdsByToken.has(token)
  );
  for (const chunkTokens of chunk(verifyTokens, LOOKUP_TOKENS_PER_REQUEST)) {
    try {
      // eslint-disable-next-line no-await-in-loop -- bounded chunks keep request order deterministic
      const { activity } = await trpcClient.user.lookupDeliveryRegistrations.query({
        activityTokens: [...chunkTokens],
      });
      const remainingTokens = new Set(activity.map(row => canonicalizeApnsDeviceToken(row.token)));
      for (const token of chunkTokens) {
        if (!remainingTokens.has(canonicalizeApnsDeviceToken(token))) {
          removeTargetToken(token);
        }
      }
    } catch {
      // Unable to confirm no rows remain: keep the token recorded for teardown.
    }
  }
  return failedTargets;
}
