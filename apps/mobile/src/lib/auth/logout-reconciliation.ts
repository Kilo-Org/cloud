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
  attemptInFlight = (async () => {
    await awaitUpgradeCleanupSettled();
    return chainSave(LOGOUT_CLEANUP_TOMBSTONE_KEY, async () => {
      const outcome = await runReconciliation(userId, epoch);
      return outcome;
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

async function runReconciliation(
  userId: string,
  epoch: number
): Promise<ReconciliationAttemptOutcome> {
  const stored = await readLogoutCleanupStore();
  if (stored.status === 'unreadable' || stored.status === 'unsupported') {
    // Nothing safe to retry or rewrite: keep the payload for the build that
    // wrote it.
    return { kind: 'unreadable-store' };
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
      return live.length > 0 ? { kind: 'different-user-retained' } : { kind: 'no-tombstone' };
    }
    const persisted = await persistRecords(epoch, live);
    if (corrupt) {
      return { kind: persisted ? 'corrupt-repaired' : 'corrupt-retained' };
    }
    return { kind: persisted ? 'expired-discarded' : 'expired-retained' };
  }

  const outcomes = await Promise.all(
    owned.map(async record => {
      const reconciled = await reconcileRecord(record, epoch);
      return reconciled;
    })
  );
  const next: LogoutCleanupRecord[] = [];
  for (const record of live) {
    if (!owned.includes(record)) {
      next.push(record);
    }
  }
  for (const record of outcomes) {
    if (record !== null) {
      next.push(record);
    }
  }
  const allDone = outcomes.every(record => record === null);
  const persisted = await persistRecords(epoch, next);
  return { kind: 'attempted', tombstoneDeleted: persisted && allDone };
}

/**
 * Attempts every outstanding part of one record. Returns the record with its
 * remaining obligations, or null when nothing is left to retry.
 *
 * A sign-out or sign-in that moves the auth epoch during the attempt owns the
 * records now: this attempt stops dispatching and leaves the record untouched
 * for its owner.
 */
async function reconcileRecord(
  record: LogoutCleanupRecord,
  epoch: number
): Promise<LogoutCleanupRecord | null> {
  if (!isCurrentAuthEpoch(epoch)) {
    return record;
  }
  const [push, activity] = await Promise.all([
    reconcilePushUnregister(record, epoch),
    reconcileActivityUnregister(record, epoch),
  ]);
  const next: LogoutCleanupRecord = {
    ...record,
    pushTokens: push.outstandingTokens,
    pushLookupPending: push.lookupPending,
    needsActivityUnregister: !activity.done,
    activityTokens: activity.tokens,
    activityRegistrations: activity.registrations,
  };
  return hasLogoutCleanupObligation(next) ? next : null;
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

/**
 * Attempts the outstanding push unregisters. A retryable failure (network,
 * 5xx, deadline) keeps the token or the pending lookup for the next attempt.
 *
 * A UTS delivery grant refuses the token form and retires exactly the row version it names, so
 * each attempt reads the token's current row first. A row the server no longer holds means the
 * token is already retired; a `success: false` answer keeps the token for the next attempt.
 * Only a record with a known owner reaches this: a null-owned record is never looked up.
 *
 * Every remote step is fenced by the auth epoch captured at the start: once a sign-out or
 * sign-in moves it, this attempt must not look up or delete a row under the new owner's auth.
 */
async function reconcilePushUnregister(
  record: LogoutCleanupRecord,
  epoch: number
): Promise<{
  lookupPending: boolean;
  outstandingTokens: string[];
}> {
  // A null-owned record may belong to any account, and the lookup below is
  // owner-scoped to the signed-in one: the row it finds for the device token
  // can be the UTS row this session just registered. Never look it up or
  // delete it. The pending lookup is dropped because re-reading the device
  // token would target whatever token is live now; a recorded token stays
  // until the 30-day expiry retires the record.
  if (record.userId === null) {
    return { lookupPending: false, outstandingTokens: record.pushTokens };
  }
  let lookupPending = record.pushLookupPending;
  const tokens = new Set(record.pushTokens);
  if (lookupPending) {
    try {
      const outcome = await getDevicePushTokenOutcome();
      if (outcome.kind === 'token') {
        tokens.add(outcome.token);
        lookupPending = false;
      } else if (outcome.kind === 'none') {
        // The device holds no token: nothing actionable, terminal for the
        // part (recorded residual, bounded by the 30-day expiry).
        lookupPending = false;
      }
      // 'lookup-failed' keeps the part for the next attempt.
    } catch {
      // Defensive: keeps the part.
    }
  }

  // Only this session's own record reaches here, so an absent row is already
  // retired: the lookup is owner-scoped and the row cannot belong to another
  // account.
  const settled = await Promise.all(
    [...tokens].map(async token => ({ token, ok: await retirePushRegistration(token, epoch) }))
  );
  return {
    lookupPending,
    outstandingTokens: settled.filter(entry => !entry.ok).map(entry => entry.token),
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

/** What one attempt left of a record's activity part, and the versions it still names. */
type ActivityReconciliation = {
  done: boolean;
  tokens: string[];
  registrations: ObservedRegistrationVersion[];
};

/** The server's per-request token limit for both the lookup and the versioned delete. */
const ACTIVITY_TOKENS_PER_REQUEST = 100;

/** The record's activity tokens in at-most-limit chunks: the server refuses more per request. */
function activityTokenChunks(tokens: readonly string[]): string[][] {
  const chunks: string[][] = [];
  for (let start = 0; start < tokens.length; start += ACTIVITY_TOKENS_PER_REQUEST) {
    chunks.push(tokens.slice(start, start + ACTIVITY_TOKENS_PER_REQUEST));
  }
  return chunks;
}

/** What one chunk attempt left outstanding, and the versions it still names. */
type ActivityChunkRetention = {
  tokens: string[];
  registrations: ObservedRegistrationVersion[];
};

/**
 * Retires one at-most-100-token chunk, returning only the part that stays outstanding. Both the
 * owner-scoped lookup and the versioned delete run only while the attempt's auth epoch is current:
 * a sign-out or sign-in during the attempt stops it before either dispatch.
 */
async function reconcileActivityChunk(
  tokens: readonly string[],
  recorded: readonly ObservedRegistrationVersion[],
  epoch: number
): Promise<ActivityChunkRetention> {
  const retained = (): ActivityChunkRetention => ({
    tokens: [...tokens],
    registrations: recorded.filter(version => tokens.includes(version.token)),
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
      return { tokens: [], registrations: [] };
    }
    if (!isCurrentAuthEpoch(epoch)) {
      return retained();
    }
    const answer = await trpcClient.user.unregisterActivityToken.mutate({
      registrations: activity.map(({ id, updatedAt }) => ({ id, updatedAt })),
    });
    if (answer.success) {
      return { tokens: [], registrations: [] };
    }
    // Only the versioned arm answers `success: false`, and it names the rows it still holds.
    const pending = new Set(
      'pendingRegistrationIds' in answer ? answer.pendingRegistrationIds : []
    );
    const pendingRows = activity.filter(version => pending.has(version.id));
    return {
      tokens: [...new Set(pendingRows.map(version => version.token))],
      registrations: pendingRows,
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
    return { done: true, tokens: [], registrations: [] };
  }
  // The activity lookup is owner-scoped to the signed-in account, so it can
  // return that account's freshly registered rows for the same tokens. An
  // unknown-owner record is never looked up or deleted; it stays outstanding
  // until the 30-day expiry retires it.
  if (record.userId === null) {
    return {
      done: false,
      tokens: record.activityTokens,
      registrations: record.activityRegistrations,
    };
  }
  if (!isCurrentAuthEpoch(epoch)) {
    return {
      done: false,
      tokens: record.activityTokens,
      registrations: record.activityRegistrations,
    };
  }
  const retained = await Promise.all(
    activityTokenChunks(record.activityTokens).map(chunk =>
      reconcileActivityChunk(chunk, record.activityRegistrations, epoch)
    )
  );
  const tokens = retained.flatMap(chunk => chunk.tokens);
  const registrations = retained.flatMap(chunk => chunk.registrations);
  return { done: tokens.length === 0, tokens, registrations };
}
