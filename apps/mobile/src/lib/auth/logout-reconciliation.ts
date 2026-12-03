import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import {
  awaitActivityCleanupSettled,
  hasLogoutCleanupObligation,
  type LogoutCleanupRecord,
  readLogoutCleanupStore,
  writeLogoutCleanupRecords,
} from '@/lib/auth/logout-cleanup';
import { chainSave } from '@/lib/hooks/save-chain';
import { getDevicePushTokenOutcome } from '@/lib/notifications';
import { LOGOUT_CLEANUP_TOMBSTONE_KEY } from '@/lib/storage-keys';
import { trpcClient } from '@/lib/trpc';
import { type DeliveryVersion, journalDeliveryVersions } from './delivery-journal';
import {
  type ActivityRegistration,
  currentDeliveryOwner,
  type DeliveryOwner,
  readActivityRegistrations,
  retireJournaledVersions,
} from './delivery-versions';
import { MOBILE_USES_UTS } from './token-issuer';

/**
 * Reconciliation for remote cleanup that failed at logout ("next authenticated
 * opportunity"). The `(app)` layout mounts the trigger: once `user.getMe` has
 * resolved and on each AppState return to `active` while authenticated.
 *
 * Each account owns its record, so an attempt reconciles only the records that
 * can belong to the signed-in account: its own and, outside a managed session,
 * the identity-unknown one. A managed session converts its own record into
 * exact journal entries and drops an identity-unknown one.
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
  // A managed session retires only as the signed-in account, captured here
  // before anything is queued or read and fenced to its auth epoch.
  const managed = MOBILE_USES_UTS ? currentDeliveryOwner() : null;
  const owner = managed?.userId === userId ? managed : null;
  // Serialize the whole read/cleanup/write attempt with scope-cleanup merges.
  // Capture auth before queueing so a later account change still fences it.
  attemptInFlight = chainSave(LOGOUT_CLEANUP_TOMBSTONE_KEY, async () => {
    const outcome = await runReconciliation(userId, epoch, owner);
    return outcome;
  });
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
 * A different known owner cannot retry under this user's auth; unknown
 * ownership remains conservative.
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
  return records.some(
    record =>
      record.needsActivityUnregister &&
      (userId === null || record.userId === null || record.userId === userId)
  );
}

/**
 * True while a managed push registration must wait for this account's record:
 * a record that still owes a push unregister is converted by an owned lookup,
 * and a registration made before that lookup would hand it a newer row than the
 * one the record meant. An unreadable store answers as parked, like the
 * activity check above.
 */
export async function hasPendingPushUnregister(userId: string): Promise<boolean> {
  const read = await readLogoutCleanupStore();
  if (read.status === 'unreadable') {
    return true;
  }
  return (
    read.status === 'records' &&
    read.records.some(
      record =>
        record.userId === userId && (record.pushLookupPending || record.pushTokens.length > 0)
    )
  );
}

async function runReconciliation(
  userId: string,
  epoch: number,
  owner: DeliveryOwner | null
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

  // A managed session applies only its own record. One of no known account is
  // never applied under an account: nothing proves which account's rows it
  // meant, so it is dropped.
  const owned = live.filter(record =>
    MOBILE_USES_UTS
      ? owner !== null && record.userId === owner.userId
      : record.userId === null || record.userId === userId
  );
  const kept = live.filter(
    record =>
      !owned.includes(record) && !(MOBILE_USES_UTS && owner !== null && record.userId === null)
  );
  if (owned.length === 0) {
    if (!expiredPurged && !corrupt && kept.length === live.length) {
      return live.length > 0 ? { kind: 'different-user-retained' } : { kind: 'no-tombstone' };
    }
    const persisted = await persistRecords(epoch, kept);
    if (corrupt) {
      return { kind: persisted ? 'corrupt-repaired' : 'corrupt-retained' };
    }
    if (kept.length !== live.length) {
      return { kind: 'attempted', tombstoneDeleted: persisted };
    }
    return { kind: persisted ? 'expired-discarded' : 'expired-retained' };
  }
  if (MOBILE_USES_UTS && owner !== null) {
    return convertManagedRecords(epoch, owner, { owned, kept });
  }

  const outcomes = await Promise.all(
    owned.map(async record => {
      const reconciled = await reconcileRecord(record);
      return reconciled;
    })
  );
  const next: LogoutCleanupRecord[] = [];
  for (const record of kept) {
    next.push(record);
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
 * Converts the account's records into exact journal entries once: one owned
 * lookup of their tokens, the versions it observed journaled, and the records
 * deleted in the same queued run, all before any retire is sent. The retire
 * then names only those versions, and a journaled version that does not land
 * is retried from the journal, never from a raw token. Until the records are
 * deleted the account's registrations stay parked, so a retried lookup
 * observes the same rows.
 */
async function convertManagedRecords(
  epoch: number,
  owner: DeliveryOwner,
  records: { owned: readonly LogoutCleanupRecord[]; kept: LogoutCleanupRecord[] }
): Promise<ReconciliationAttemptOutcome> {
  const versions = await journalRecords(records.owned, owner).catch(() => null);
  if (versions === null) {
    // Nothing was journaled or sent: the records stay for the next attempt.
    return { kind: 'attempted', tombstoneDeleted: false };
  }
  const persisted = await persistRecords(epoch, records.kept);
  if (persisted) {
    await retireJournaledVersions(trpcClient.user, owner, versions).catch(() => undefined);
  }
  return { kind: 'attempted', tombstoneDeleted: persisted };
}

/**
 * Journals the owner's rows that the records' tokens name now, as one owned
 * lookup observes them, and answers those versions. Rejects, having journaled
 * nothing, when that cannot be known yet or the journal cannot hold them.
 */
async function journalRecords(
  records: readonly LogoutCleanupRecord[],
  owner: DeliveryOwner
): Promise<{ expo: DeliveryVersion[]; activity: ActivityRegistration[] }> {
  const pushTokens = new Set(records.flatMap(record => record.pushTokens));
  if (records.some(record => record.pushLookupPending)) {
    const outcome = await getDevicePushTokenOutcome();
    if (outcome.kind === 'lookup-failed') {
      throw new Error('The device push token could not be read');
    }
    if (outcome.kind === 'token') {
      pushTokens.add(outcome.token);
    }
  }
  const activityTokens = [
    ...new Set(
      records.flatMap(record => (record.needsActivityUnregister ? record.activityTokens : []))
    ),
  ];
  const client = trpcClient.user;
  owner.assertCurrent();
  const [expo, activity] = await Promise.all([
    Promise.all(
      [...pushTokens].map(async expoToken => {
        const found = await client.lookupDeliveryRegistrations.query({ expoToken });
        return found.expo;
      })
    ),
    activityTokens.length === 0 ? [] : readActivityRegistrations(client, activityTokens),
  ]);
  const versions = { expo: expo.filter(row => row !== null), activity };
  owner.assertCurrent();
  await journalDeliveryVersions(owner.userId, versions);
  return versions;
}

/**
 * Attempts every outstanding part of one record. Returns the record with its
 * remaining obligations, or null when nothing is left to retry.
 */
async function reconcileRecord(record: LogoutCleanupRecord): Promise<LogoutCleanupRecord | null> {
  const [push, activityDone] = await Promise.all([
    reconcilePushUnregister(record),
    reconcileActivityUnregister(record),
  ]);
  const next: LogoutCleanupRecord = {
    ...record,
    pushTokens: push.outstandingTokens,
    pushLookupPending: push.lookupPending,
    needsActivityUnregister: !activityDone,
    activityTokens: activityDone ? [] : record.activityTokens,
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

/** Unregisters one push token. Throws on a retryable failure. */
async function unregisterPushToken(token: string): Promise<boolean> {
  await trpcClient.user.unregisterPushToken.mutate({ token });
  return true;
}

/**
 * Attempts the outstanding push unregisters. A retryable failure (network,
 * 5xx, deadline) keeps the token or the pending lookup for the next attempt.
 */
async function reconcilePushUnregister(record: LogoutCleanupRecord): Promise<{
  lookupPending: boolean;
  outstandingTokens: string[];
}> {
  let lookupPending = record.pushLookupPending;
  if (lookupPending) {
    try {
      const outcome = await getDevicePushTokenOutcome();
      if (outcome.kind === 'token') {
        try {
          lookupPending = !(await unregisterPushToken(outcome.token));
        } catch {
          // Retryable failure keeps the lookup pending.
        }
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

  const settled = await Promise.all(
    record.pushTokens.map(async token => {
      try {
        const ok = await unregisterPushToken(token);
        return { token, ok };
      } catch {
        return { token, ok: false };
      }
    })
  );
  return {
    lookupPending,
    outstandingTokens: settled.filter(entry => !entry.ok).map(entry => entry.token),
  };
}

/**
 * Attempts the outstanding activity-token unregisters recorded at logout.
 * Returns true when every recorded token unregistered. Only the record's
 * `activityTokens` are retried — never the current session's live tokens,
 * which a later sign-in re-registers under its own ownership. A retryable
 * failure keeps the part and the record.
 */
async function reconcileActivityUnregister(record: LogoutCleanupRecord): Promise<boolean> {
  if (!record.needsActivityUnregister || record.activityTokens.length === 0) {
    return true;
  }
  try {
    await Promise.all(
      record.activityTokens.map(async token => {
        await trpcClient.user.unregisterActivityToken.mutate({ token });
      })
    );
    return true;
  } catch {
    // Retryable failure keeps the part.
    return false;
  }
}
