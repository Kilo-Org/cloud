/* eslint-disable max-lines -- one cohesive reconciliation module: the read, clean and write of one per-account record store share the same invariants */
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import {
  awaitActivityCleanupSettled,
  hasLogoutCleanupObligation,
  type LogoutCleanupRecord,
  readLogoutCleanupStore,
  writeLogoutCleanupRecords,
} from '@/lib/auth/logout-cleanup';
import { chainSave } from '@/lib/hooks/save-chain';
import { type ObservedRegistrationVersion } from '@/lib/glanceable/unregister-session';
import { getDevicePushTokenOutcome } from '@/lib/notifications';
import { LOGOUT_CLEANUP_TOMBSTONE_KEY } from '@/lib/storage-keys';
import { trpcClient } from '@/lib/trpc';

/**
 * Reconciliation for remote cleanup that failed at logout ("next authenticated
 * opportunity"). The `(app)` layout mounts the trigger: once `user.getMe` has
 * resolved and on each AppState return to `active` while authenticated.
 *
 * Each account owns its record, so an attempt reconciles only the records that
 * can belong to the signed-in account: its own and the identity-unknown one.
 * Records of other known accounts need their auth, which this session does not
 * have; they are left untouched and purged once older than the refresh-token
 * lifetime (30 days), which also bounds how long an id and device token are
 * held.
 *
 * The records are rewritten only when the auth epoch has not moved: a sign-out
 * or sign-in during the attempt owns them, so a stale reconciliation never
 * rewrites them. A storage failure keeps them for the next attempt instead of
 * surfacing an unhandled rejection.
 */

const MIN_ATTEMPT_SPACING_MS = 60_000;
export const TOMBSTONE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

let attemptInFlight: Promise<ReconciliationAttemptOutcome> | null = null;
let lastAttemptAtMs = 0;

let upgradeCleanupInFlight: Promise<void> | null = null;

/**
 * Runs legacy-upgrade push cleanup inside this module's fence: the cleanup
 * deletes the device push row with the legacy credential, so a same-account
 * sign-in must not register a fresh Expo token (or reconcile) until it
 * settles, or the in-flight legacy delete could retire the new row.
 * `awaitLogoutReconciliationSettled` and reconciliation attempts wait it out.
 */
export function fenceLegacyUpgradeCleanup(work: () => Promise<void>): Promise<void> {
  if (upgradeCleanupInFlight !== null) {
    return upgradeCleanupInFlight;
  }
  upgradeCleanupInFlight = (async () => {
    try {
      await work();
    } finally {
      upgradeCleanupInFlight = null;
    }
  })();
  return upgradeCleanupInFlight;
}

/** Awaits a fenced legacy-upgrade cleanup, if one is running. */
async function awaitUpgradeCleanupSettled(): Promise<void> {
  if (upgradeCleanupInFlight !== null) {
    try {
      await upgradeCleanupInFlight;
    } catch {
      // The cleanup reports its own failures; settling is all this wait owes.
    }
  }
}

export type ReconciliationAttemptOutcome =
  | { kind: 'in-flight' }
  | { kind: 'spacing-skipped' }
  | { kind: 'no-tombstone' }
  | { kind: 'expired-discarded' }
  | { kind: 'expired-retained' }
  | { kind: 'different-user-retained' }
  /** The store could not be read, or holds a payload this build cannot interpret. */
  | { kind: 'unreadable-store' }
  | { kind: 'corrupt-repaired' }
  | { kind: 'corrupt-retained' }
  | { kind: 'attempted'; tombstoneDeleted: boolean };

/** Test-only: clears the single-flight and spacing state between tests. */
export function resetLogoutReconciliationForTests(): void {
  attemptInFlight = null;
  lastAttemptAtMs = 0;
  upgradeCleanupInFlight = null;
}

/**
 * Single-flight, minimum-60s-spaced reconciliation attempt for `userId`.
 * Returns the in-flight outcome when an attempt is already running, and skips
 * without any network call when one ran within the spacing window — so
 * foreground flaps do not hammer the server and a transient failure retries on
 * the next foreground without waiting for a remount.
 */
export async function attemptLogoutReconciliation(
  userId: string
): Promise<ReconciliationAttemptOutcome> {
  if (attemptInFlight) {
    return { kind: 'in-flight' };
  }
  const now = Date.now();
  if (now - lastAttemptAtMs < MIN_ATTEMPT_SPACING_MS) {
    return { kind: 'spacing-skipped' };
  }
  lastAttemptAtMs = now;
  const epoch = currentAuthEpoch();
  // Await the upgrade fence BEFORE joining the tombstone chain: a failed
  // legacy unregister merges its record through that same chain, so holding
  // it while waiting on the fence would deadlock both. The assignment stays
  // synchronous, so the attempt is still single-flight.
  // Serialize the whole read/cleanup/write attempt with scope-cleanup merges.
  // Capture auth before queueing so a later account change still fences it.
  // The attempt spans three phases: a short snapshot read under the chain, the
  // remote cleanup outside it, and an epoch-fenced merge back under the chain.
  attemptInFlight = (async () => {
    await awaitUpgradeCleanupSettled();
    // Phase 1: read the store and settle fast paths under the tombstone chain.
    const snapshot = await chainSave(LOGOUT_CLEANUP_TOMBSTONE_KEY, () =>
      readReconciliationSnapshot(userId, epoch)
    );
    if (snapshot.kind === 'settled') {
      return snapshot.outcome;
    }
    // Phase 2: run remote lookups and deletes without holding the chain, so
    // concurrent store writers are not stalled behind network latency.
    const deltas = await Promise.all(snapshot.owned.map(record => reconcileRecord(record, epoch)));
    if (!isCurrentAuthEpoch(epoch)) {
      // A sign-out or sign-in during the attempt owns the records now.
      return { kind: 'attempted', tombstoneDeleted: false };
    }
    // Phase 3: reacquire the chain, re-read the latest store and merge the
    // deltas so obligations written during remote I/O survive.
    return chainSave(LOGOUT_CLEANUP_TOMBSTONE_KEY, async () => {
      const merged = await mergeReconciliationDeltas(epoch, deltas);
      return { kind: 'attempted', tombstoneDeleted: merged.persisted && merged.allDone };
    });
  })();
  try {
    return await attemptInFlight;
  } finally {
    attemptInFlight = null;
  }
}

/**
 * Awaits the in-flight logout reconciliation attempt, if any, without
 * throwing. Callers that must not race the unregister (push-token
 * registration) trigger `attemptLogoutReconciliation` first and then await
 * this, so registration cannot start until any in-flight unregister for the
 * current sign-in has settled.
 */
export async function awaitLogoutReconciliationSettled(): Promise<void> {
  await awaitUpgradeCleanupSettled();
  if (attemptInFlight) {
    await attemptInFlight;
  }
}

/**
 * True while activity-token registration stays parked for a record that can
 * belong to this session. A pending reconciliation retry owns those recorded
 * tokens, so a new session keeps them unregistered until that retry settles.
 * This covers the spacing-skipped case where `attemptLogoutReconciliation`
 * made no new in-flight attempt to await. Wait for scope cleanup to finish its
 * write.
 *
 * A store that could not be read answers as parked: the read failed (a locked
 * device or a keychain error), so a record may still be stored and registration
 * waits for a later read to decide. Every caller retries registration on the
 * next token event, publish or foreground, so the wait ends as soon as a read
 * succeeds.
 *
 * A store of an unsupported shape answers as free: it holds no records this
 * build can decode, and its payload stays until the build that wrote it
 * replaces it, so registration continues while it exists.
 *
 * Only the record of the signed-in account parks registration: a record of
 * another account, or of an unknown owner, cannot be retried under this
 * session's auth and never blocks it.
 */
export async function hasPendingActivityUnregister(userId: string | null): Promise<boolean> {
  await awaitActivityCleanupSettled();
  const read = await readLogoutCleanupStore();
  if (read.status === 'unreadable') {
    return true;
  }
  if (read.status === 'unsupported') {
    return false;
  }
  const records = read.status === 'records' ? read.records : [];
  return records.some(record => record.needsActivityUnregister && record.userId === userId);
}

/**
 * True while Expo push registration stays parked for `token`: a record that can
 * belong to this session still owes that token an unregister (a recorded token,
 * or a pending lookup that may resolve to it). Registering now would let the
 * later retry read the fresh row's current version and delete the row this
 * session just wrote. Only the record of the signed-in account parks the
 * token: an unknown-owner record may belong to another account, and parking
 * on it would block this account's registration until the 30-day expiry. The
 * store answers follow `hasPendingActivityUnregister`.
 */
export async function hasPendingPushUnregister(userId: string, token: string): Promise<boolean> {
  const read = await readLogoutCleanupStore();
  if (read.status === 'unreadable') {
    return true;
  }
  if (read.status === 'unsupported') {
    return false;
  }
  const records = read.status === 'records' ? read.records : [];
  return records.some(
    record =>
      record.userId === userId && (record.pushLookupPending || record.pushTokens.includes(token))
  );
}

type ReconciliationSnapshot =
  | { readonly kind: 'settled'; readonly outcome: ReconciliationAttemptOutcome }
  | { readonly kind: 'reconcile'; readonly owned: LogoutCleanupRecord[] };

/**
 * Phase 1: reads the store inside the tombstone chain and settles every path
 * that needs no remote work: unreadable stores, no-record and other-account
 * outcomes, and expired or corrupt repair. When owned records need remote
 * reconciliation, returns their snapshot and releases the chain.
 */
async function readReconciliationSnapshot(
  userId: string,
  epoch: number
): Promise<ReconciliationSnapshot> {
  const stored = await readLogoutCleanupStore();
  if (stored.status === 'unreadable' || stored.status === 'unsupported') {
    // Nothing safe to retry or rewrite: keep the stored value for the build
    // that wrote it.
    return { kind: 'settled', outcome: { kind: 'unreadable-store' } };
  }
  // A corrupt payload has nothing recoverable, so this attempt repairs it.
  const corrupt = stored.status === 'corrupt';
  const records = stored.status === 'records' ? stored.records : [];
  const now = Date.now();
  const live = records.filter(record => now - record.failedAt <= TOMBSTONE_MAX_AGE_MS);
  const expiredPurged = live.length !== records.length;

  const owned = live.filter(record => record.userId === null || record.userId === userId);
  if (owned.length === 0) {
    if (!expiredPurged && !corrupt) {
      return {
        kind: 'settled',
        outcome: live.length > 0 ? { kind: 'different-user-retained' } : { kind: 'no-tombstone' },
      };
    }
    const persisted = await persistRecords(epoch, live);
    if (corrupt) {
      return {
        kind: 'settled',
        outcome: { kind: persisted ? 'corrupt-repaired' : 'corrupt-retained' },
      };
    }
    return {
      kind: 'settled',
      outcome: { kind: persisted ? 'expired-discarded' : 'expired-retained' },
    };
  }

  return { kind: 'reconcile', owned };
}

/**
 * What one record's remote attempt changed, expressed as deltas Phase 3 can
 * apply to the latest stored record without overwriting concurrent writes.
 */
type ReconciliationDelta = {
  readonly snapshot: LogoutCleanupRecord;
  readonly retiredPushTokens: readonly string[];
  readonly failedNewPushTokens: readonly string[];
  readonly pushLookupResolved: boolean;
  readonly retiredActivityTokens: readonly string[];
  readonly reportedPendingRegistrations: readonly ObservedRegistrationVersion[];
};

/**
 * Attempts every outstanding remote part of one record and reports what
 * changed. An auth-epoch move during the attempt reports no changes: its owner
 * owns the records now, so this attempt stops dispatching and touches nothing.
 */
async function reconcileRecord(
  record: LogoutCleanupRecord,
  epoch: number
): Promise<ReconciliationDelta> {
  if (!isCurrentAuthEpoch(epoch)) {
    return {
      snapshot: record,
      retiredPushTokens: [],
      failedNewPushTokens: [],
      pushLookupResolved: false,
      retiredActivityTokens: [],
      reportedPendingRegistrations: [],
    };
  }
  const [push, activity] = await Promise.all([
    reconcilePushUnregister(record, epoch),
    reconcileActivityUnregister(record, epoch),
  ]);
  return {
    snapshot: record,
    retiredPushTokens: push.retiredTokens,
    failedNewPushTokens: push.failedNewTokens,
    pushLookupResolved: push.lookupResolved,
    retiredActivityTokens: activity.retiredTokens,
    reportedPendingRegistrations: activity.reportedPendingRegistrations,
  };
}

/**
 * Phase 3: re-reads the latest store inside the tombstone chain, applies each
 * owner's delta to the live record and persists the merged list. Concurrent
 * obligations for the same owner and records of other accounts are preserved;
 * a store that cannot be read or interpreted is left untouched. Never throws:
 * a storage failure keeps the records for the next attempt.
 */
async function mergeReconciliationDeltas(
  epoch: number,
  deltas: readonly ReconciliationDelta[]
): Promise<{ persisted: boolean; allDone: boolean }> {
  if (!isCurrentAuthEpoch(epoch)) {
    return { persisted: false, allDone: false };
  }
  const stored = await readLogoutCleanupStore();
  if (stored.status === 'unreadable' || stored.status === 'unsupported') {
    // Nothing safe to merge into: keep the stored value for the build that
    // wrote it.
    return { persisted: false, allDone: false };
  }
  if (!isCurrentAuthEpoch(epoch)) {
    return { persisted: false, allDone: false };
  }
  const now = Date.now();
  const latest = (stored.status === 'records' ? stored.records : []).filter(
    record => now - record.failedAt <= TOMBSTONE_MAX_AGE_MS
  );
  const deltaByOwner = new Map<string | null, ReconciliationDelta>();
  for (const delta of deltas) {
    deltaByOwner.set(delta.snapshot.userId, delta);
  }
  const latestOwned = new Map<string | null, LogoutCleanupRecord>();
  const next: LogoutCleanupRecord[] = [];
  for (const record of latest) {
    if (deltaByOwner.has(record.userId)) {
      if (!latestOwned.has(record.userId)) {
        latestOwned.set(record.userId, record);
      }
    } else {
      next.push(record);
    }
  }
  const mergedOwned: (LogoutCleanupRecord | null)[] = [];
  for (const delta of deltas) {
    const owner = delta.snapshot.userId;
    const latestRecord = latestOwned.get(owner);
    const merged = mergeReconciliationDelta(latestRecord, delta);
    mergedOwned.push(merged);
    if (merged !== null) {
      next.push(merged);
    }
  }
  const allDone = mergedOwned.every(record => record === null);
  try {
    await writeLogoutCleanupRecords(next);
    return { persisted: true, allDone };
  } catch {
    return { persisted: false, allDone };
  }
}

/**
 * Applies one owner's delta to its latest record: subtracts only the push and
 * activity tokens this attempt retired, clears a pending push lookup only when
 * it resolved, replaces activity registrations only for tokens the server
 * reported pending, and appends newly discovered push tokens whose unregister
 * failed. Every concurrent obligation and other field of the latest record
 * survives.
 */
function mergeReconciliationDelta(
  latest: LogoutCleanupRecord | undefined,
  delta: ReconciliationDelta
): LogoutCleanupRecord | null {
  const snapshot = delta.snapshot;
  const base = latest ?? snapshot;
  const retiredPush = new Set(delta.retiredPushTokens);
  const pushTokens = [
    ...new Set([
      ...base.pushTokens.filter(token => !retiredPush.has(token)),
      ...delta.failedNewPushTokens,
    ]),
  ];
  const pushLookupPending = base.pushLookupPending && !delta.pushLookupResolved;

  const retiredActivity = new Set(delta.retiredActivityTokens);
  const activityTokens = [
    ...new Set(base.activityTokens.filter(token => !retiredActivity.has(token))),
  ];
  const activityTokenSet = new Set(activityTokens);
  const reportedTokens = new Set(delta.reportedPendingRegistrations.map(version => version.token));
  const registrations = new Map<string, ObservedRegistrationVersion>();
  for (const version of base.activityRegistrations) {
    if (activityTokenSet.has(version.token) && !reportedTokens.has(version.token)) {
      registrations.set(`${version.token}\u0000${version.sessionId ?? ''}`, version);
    }
  }
  for (const version of delta.reportedPendingRegistrations) {
    if (activityTokenSet.has(version.token)) {
      registrations.set(`${version.token}\u0000${version.sessionId ?? ''}`, version);
    }
  }
  const needsActivityUnregister =
    activityTokens.length > 0 ||
    (base.needsActivityUnregister && !snapshot.needsActivityUnregister);
  const merged: LogoutCleanupRecord = {
    userId: base.userId,
    pushTokens,
    pushLookupPending,
    needsActivityUnregister,
    activityTokens,
    activityRegistrations: [...registrations.values()],
    failedAt: base.failedAt,
  };
  return hasLogoutCleanupObligation(merged) ? merged : null;
}

/**
 * Rewrites the records unless the auth epoch moved: a sign-out or sign-in
 * during the attempt owns them now, so a stale reconciliation must not touch
 * them.
 *
 * Never throws: a storage rejection keeps the records so the next attempt
 * retries them (the server treats the unregisters as idempotent). Returns
 * whether the rewrite landed.
 */
async function persistRecords(epoch: number, records: LogoutCleanupRecord[]): Promise<boolean> {
  if (!isCurrentAuthEpoch(epoch)) {
    return false;
  }
  try {
    await writeLogoutCleanupRecords(records);
    return true;
  } catch {
    return false;
  }
}

type PushReconciliation = {
  readonly retiredTokens: string[];
  readonly failedNewTokens: string[];
  readonly lookupResolved: boolean;
};

/**
 * Attempts the outstanding push unregisters. A retryable failure (network,
 * 5xx, deadline) keeps the token or the pending lookup for the next attempt.
 *
 * A UTS delivery grant refuses the token form and retires exactly the row version it names, so
 * each attempt reads the token's current row first. A row the server no longer holds means the
 * token is already retired; a `success: false` answer keeps the token for the next attempt.
 * Only a record with a known owner reaches this: a null-owned record is never looked up or
 * deleted.
 *
 * Every remote step is fenced by the auth epoch captured at the start: once a sign-out or
 * sign-in moves it, this attempt must not look up or delete a row under the new owner's auth.
 */
async function reconcilePushUnregister(
  record: LogoutCleanupRecord,
  epoch: number
): Promise<PushReconciliation> {
  // A null-owned record may belong to any account, and the lookup below is
  // owner-scoped to the signed-in one: the row it finds for the device token
  // can be the UTS row this session just registered. Never look it up or
  // delete it. The pending lookup is cleared because re-reading the device
  // token would target whatever token is live now; a recorded token stays
  // until the 30-day expiry retires the record.
  if (record.userId === null) {
    return { retiredTokens: [], failedNewTokens: [], lookupResolved: record.pushLookupPending };
  }
  if (!isCurrentAuthEpoch(epoch)) {
    return { retiredTokens: [], failedNewTokens: [], lookupResolved: false };
  }
  const initialTokens = new Set(record.pushTokens);
  let lookupResolved = false;
  let discoveredToken: string | null = null;
  if (record.pushLookupPending) {
    try {
      const outcome = await getDevicePushTokenOutcome();
      if (outcome.kind === 'token') {
        discoveredToken = outcome.token;
        lookupResolved = true;
      } else if (outcome.kind === 'none') {
        // The device holds no token: nothing actionable, terminal for the
        // part (recorded residual, bounded by the 30-day expiry).
        lookupResolved = true;
      }
      // 'lookup-failed' keeps the part for the next attempt.
    } catch {
      // Defensive: keeps the part.
    }
  }
  if (!isCurrentAuthEpoch(epoch)) {
    return { retiredTokens: [], failedNewTokens: [], lookupResolved: false };
  }

  // Only this session's own record reaches here, so an absent row is already
  // retired: the lookup is owner-scoped and the row cannot belong to another
  // account.
  const attempted = new Set(initialTokens);
  if (discoveredToken !== null) {
    attempted.add(discoveredToken);
  }
  const settled = await Promise.all(
    [...attempted].map(async token => ({ token, ok: await retirePushRegistration(token, epoch) }))
  );
  return {
    retiredTokens: settled.filter(entry => entry.ok).map(entry => entry.token),
    failedNewTokens:
      discoveredToken !== null && !initialTokens.has(discoveredToken)
        ? settled
            .filter(entry => !entry.ok && entry.token === discoveredToken)
            .map(entry => entry.token)
        : [],
    lookupResolved,
  };
}

/**
 * Retires one Expo push row by the version the server holds now. True when the
 * server holds none: the owner is known, so no row for that owner is retired.
 * A stale epoch stops before the delete, because the lookup may already have
 * run under the next owner's auth; the token stays for its own retry.
 */
async function retirePushRegistration(token: string, epoch: number): Promise<boolean> {
  if (!isCurrentAuthEpoch(epoch)) {
    return false;
  }
  try {
    const { expo } = await trpcClient.user.lookupDeliveryRegistrations.query({ expoToken: token });
    if (expo === null) {
      return true;
    }
    if (!isCurrentAuthEpoch(epoch)) {
      return false;
    }
    const answer = await trpcClient.user.unregisterPushToken.mutate({
      registration: { id: expo.id, updatedAt: expo.updatedAt },
    });
    return answer.success;
  } catch {
    return false;
  }
}

/** What one attempt retired from a record's activity part, and its server-reported pending rows. */
type ActivityReconciliation = {
  retiredTokens: string[];
  reportedPendingRegistrations: ObservedRegistrationVersion[];
};

/** The server's per-request token limit for both the lookup and the versioned delete. */
const ACTIVITY_TOKENS_PER_REQUEST = 100;

/** APNs device tokens are hexadecimal and the server matches them case-insensitively. */
const APNS_DEVICE_TOKEN_PATTERN = /^[a-fA-F0-9]{32,512}$/;

/** Lowercase an APNs hex token; leave every other activity token spelling untouched. */
function canonicalizeActivityToken(token: string): string {
  return APNS_DEVICE_TOKEN_PATTERN.test(token) ? token.toLowerCase() : token;
}

/** The record's activity tokens in at-most-limit chunks: the server refuses more per request. */
function activityTokenChunks(tokens: readonly string[]): string[][] {
  const chunks: string[][] = [];
  for (let start = 0; start < tokens.length; start += ACTIVITY_TOKENS_PER_REQUEST) {
    chunks.push(tokens.slice(start, start + ACTIVITY_TOKENS_PER_REQUEST));
  }
  return chunks;
}

/** What one chunk attempt left outstanding, and the versions the server reported pending. */
type ActivityChunkRetention = {
  tokens: string[];
  pendingRegistrations: ObservedRegistrationVersion[];
};

/**
 * Retires one at-most-100-token chunk, returning only the part that stays outstanding and any rows
 * the server still reports pending. Both the owner-scoped lookup and the versioned delete run only
 * while the attempt's auth epoch is current: a sign-out or sign-in during the attempt stops it
 * before either dispatch.
 */
async function reconcileActivityChunk(
  tokens: readonly string[],
  epoch: number
): Promise<ActivityChunkRetention> {
  const retained = (): ActivityChunkRetention => ({
    tokens: [...tokens],
    pendingRegistrations: [],
  });
  if (!isCurrentAuthEpoch(epoch)) {
    return retained();
  }
  try {
    const { activity } = await trpcClient.user.lookupDeliveryRegistrations.query({
      activityTokens: [...tokens],
    });
    if (activity.length === 0) {
      // The server holds none for this account: an earlier attempt, or the
      // row's own retirement, already removed them.
      return { tokens: [], pendingRegistrations: [] };
    }
    if (!isCurrentAuthEpoch(epoch)) {
      return retained();
    }
    const answer = await trpcClient.user.unregisterActivityToken.mutate({
      registrations: activity.map(({ id, updatedAt }) => ({ id, updatedAt })),
    });
    if (answer.success) {
      return { tokens: [], pendingRegistrations: [] };
    }
    // Only the versioned arm answers `success: false`, and it names the rows it still holds.
    const pending = new Set(
      'pendingRegistrationIds' in answer ? answer.pendingRegistrationIds : []
    );
    // The server may return a legacy mixed-case spelling of a hex token while
    // the record holds its original spelling. Alias each pending row back to
    // the requested spelling so the merge keeps the still-pending obligation.
    const requestedByCanonical = new Map<string, string>();
    for (const token of tokens) {
      const canonical = canonicalizeActivityToken(token);
      if (!requestedByCanonical.has(canonical)) {
        requestedByCanonical.set(canonical, token);
      }
    }
    const pendingRows: ObservedRegistrationVersion[] = [];
    for (const version of activity) {
      if (pending.has(version.id)) {
        const requested = requestedByCanonical.get(canonicalizeActivityToken(version.token));
        pendingRows.push(
          requested === undefined || requested === version.token
            ? version
            : {
                token: requested,
                sessionId: version.sessionId,
                id: version.id,
                updatedAt: version.updatedAt,
              }
        );
      }
    }
    return {
      tokens: [...new Set(pendingRows.map(version => version.token))],
      pendingRegistrations: pendingRows,
    };
  } catch {
    // A failed lookup or delete is retryable: keep only this chunk as recorded.
    return retained();
  }
}

/**
 * Attempts the outstanding activity-token unregisters recorded at logout, returning the part that
 * stays outstanding. Only the record's `activityTokens` are retried — never the current session's
 * live tokens, which a later sign-in re-registers under its own ownership.
 *
 * A UTS delivery grant retires exactly the registration version it names and refuses the token
 * form, and a row's version moves on every update. The attempt therefore reads the current versions
 * before deleting, instead of trusting the ones captured at logout: that also covers a legacy
 * record written before versions were persisted, which has none. The server answers `success: false`
 * with the ids it still holds; those are kept, so the next attempt names them again. Requests carry
 * at most 100 tokens each, so a failed chunk keeps only its own tokens and versions.
 */
async function reconcileActivityUnregister(
  record: LogoutCleanupRecord,
  epoch: number
): Promise<ActivityReconciliation> {
  if (!record.needsActivityUnregister || record.activityTokens.length === 0) {
    return { retiredTokens: record.activityTokens, reportedPendingRegistrations: [] };
  }
  // The activity lookup is owner-scoped to the signed-in account, so it can
  // return that account's freshly registered rows for the same tokens. An
  // unknown-owner record is never looked up or deleted; it stays outstanding
  // until the 30-day expiry retires it.
  if (record.userId === null) {
    return { retiredTokens: [], reportedPendingRegistrations: [] };
  }
  if (!isCurrentAuthEpoch(epoch)) {
    return { retiredTokens: [], reportedPendingRegistrations: [] };
  }
  const chunks = await Promise.all(
    activityTokenChunks(record.activityTokens).map(chunk => reconcileActivityChunk(chunk, epoch))
  );
  const retainedTokens = new Set(chunks.flatMap(chunk => chunk.tokens));
  return {
    retiredTokens: record.activityTokens.filter(token => !retainedTokens.has(token)),
    reportedPendingRegistrations: chunks.flatMap(chunk => chunk.pendingRegistrations),
  };
}
