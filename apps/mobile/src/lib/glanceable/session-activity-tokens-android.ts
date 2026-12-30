/* eslint-disable max-lines -- batching and retry share the pending map and release protocol */
import { canonicalizeApnsDeviceToken } from '@kilocode/notifications/schemas';

import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import {
  attemptLogoutReconciliation,
  awaitLogoutReconciliationSettled,
  hasPendingActivityUnregister,
} from '@/lib/auth/logout-reconciliation';
import { trpcClient } from '@/lib/trpc';

import {
  forgetSessionTokenIdentity,
  readSessionTokenIdentity,
  rememberSessionTokenIdentity,
} from './session-token-identity';
import { enqueueTokenMutation, getTokenMutationVersion } from './token-mutation-queue';
import {
  deleteActivityTokens,
  deleteSessionActivityTokens,
  noteObservedRegistration,
  readUnregisterAuthToken,
  type SessionActivityTokenTarget,
} from './unregister-session';

/**
 * The push-token rows of the followed sessions on Android
 * (`android_session_ongoing`). One device's Expo push token carries one row per
 * followed session, plus its `android_ongoing` aggregate row, so every call
 * names the session: deleting by the token alone would take the device's other
 * rows with it.
 *
 * The register/delete lifecycle is the iOS session card's: the same FIFO and
 * logout fences, and a registration stays pending until the server accepts it.
 * `retryAndroidSessionTokens` runs it again at the next foreground and the next
 * publish, so a transient network failure cannot leave a followed session
 * invisible to the server. A scope teardown deletes every recorded token before
 * the device session is revoked, as it does for the aggregate card.
 *
 * The last call wins. Every register and release records the session's desired
 * state synchronously, when it is made (a follow in `pending`, and a new
 * `generations` number for both), and every server mutation runs in the FIFO
 * and acts on the desired state as it is when the mutation runs, not as it was
 * when it was queued: an upsert runs only while its follow is still the pending
 * one, and a delete only while its release is still the latest call. So an
 * upsert and a delete for one session commute: whichever call was made later
 * decides the row, however their awaits interleave.
 */

export type AndroidSessionScope = {
  sessionId: string;
  userId: string;
  organizationId: string | null;
};

/** Every session token until its delete succeeds. A scope teardown deletes these too. */
export const androidSessionActivityTokens = new Set<string>();

/** The token the server accepted for each followed session. */
const tokensBySession = new Map<string, string>();

/** One pending follow, with the auth epoch it was made in. */
type PendingRegistration = AndroidSessionScope & { authEpoch: number };

/**
 * The device token and logout reconciliation shared by one retry batch. The
 * scopes set keeps the prefetched context from leaking into a newer follow
 * that replaced an entry after the lookup started.
 */
type RetryBatch = {
  token: string | null;
  reconciledUserId: string | null;
  hasPendingUnregister: boolean;
  scopes: ReadonlySet<PendingRegistration>;
};

/** Every follow whose registration has not landed yet, by session id. */
const pending = new Map<string, PendingRegistration>();

/** Sessions with a registration attempt running now, so a retry cannot double it. */
const inFlight = new Set<string>();

/**
 * The number of the latest register or release call of each session. Numbers
 * come from one process-wide clock and never repeat, so an entry can be pruned
 * and recreated without an old queued delete ever matching a newer call.
 */
const generations = new Map<string, number>();
let generationClock = 0;

/** Release calls of each session whose delete has not settled yet. */
const releasesInFlight = new Map<string, number>();

function nextGeneration(sessionId: string): number {
  generationClock += 1;
  generations.set(sessionId, generationClock);
  return generationClock;
}

/**
 * Forget a session's generation once no call can still read it: nothing is
 * pending, no registration attempt runs, and no release's delete waits. Only a
 * queued delete compares generations (an upsert checks its own pending entry),
 * so the map then holds nothing any operation needs, and it stays bounded by
 * the sessions with work in progress.
 */
function pruneGeneration(sessionId: string): void {
  if (
    !pending.has(sessionId) &&
    !inFlight.has(sessionId) &&
    (releasesInFlight.get(sessionId) ?? 0) === 0
  ) {
    generations.delete(sessionId);
  }
}

let registeredScope: { userId: string; organizationId: string | null } | null = null;

/**
 * True while the follow still belongs to the signed-in scope: the same account
 * and organization, and no sign-in or sign-out since it was made.
 */
function isCurrent(scope: PendingRegistration): boolean {
  return (
    registeredScope !== null &&
    registeredScope.userId === scope.userId &&
    registeredScope.organizationId === scope.organizationId &&
    isCurrentAuthEpoch(scope.authEpoch) &&
    !isSignOutActive()
  );
}

/** True when a registered scope is unchanged (including both being absent). */
function isSameRegisteredScope(
  expected: { userId: string; organizationId: string | null } | null,
  actual: { userId: string; organizationId: string | null } | null
): boolean {
  if (expected === actual) {
    return true;
  }
  return (
    expected !== null &&
    actual !== null &&
    expected.userId === actual.userId &&
    expected.organizationId === actual.organizationId
  );
}

/** A suite's device-token reader: a lazy `require` is not reachable by `vi.mock`. */
let deviceTokenReaderForTests: (() => Promise<string | null>) | null = null;

type DeviceTokenInFlight = {
  authEpoch: number;
  promise: Promise<string | null>;
};

type ReconciliationCheckInFlight = {
  authEpoch: number;
  promise: Promise<boolean>;
};

/**
 * The one in-flight registration device-token read, with the auth epoch it
 * started in. Concurrent registration attempts share it; a sign-in or sign-out
 * replaces it instead of joining a read from the previous epoch.
 */
let deviceTokenInFlight: DeviceTokenInFlight | null = null;

/** One in-flight logout reconciliation and tombstone check for a user. */
const reconciliationChecksInFlight = new Map<string, ReconciliationCheckInFlight>();

export function _setDevicePushTokenReaderForTests(
  reader: (() => Promise<string | null>) | null
): void {
  deviceTokenReaderForTests = reader;
  deviceTokenInFlight = null;
}

/** The device's Expo push token, loaded lazily so pure tests never load the native module. */
async function getDevicePushToken(): Promise<string | null> {
  try {
    if (deviceTokenReaderForTests !== null) {
      return await deviceTokenReaderForTests();
    }
    // eslint-disable-next-line typescript-eslint/no-require-imports, typescript-eslint/no-var-requires, unicorn/prefer-module -- lazy native load
    const { getDevicePushToken: read } = require('@/lib/notifications') as {
      getDevicePushToken: () => Promise<string | null>;
    };
    return await read();
  } catch {
    return null;
  }
}

/** The shared registration device-token read: one in-flight lookup per auth epoch. */
function getDevicePushTokenSingleFlight(): Promise<string | null> {
  const authEpoch = currentAuthEpoch();
  if (deviceTokenInFlight?.authEpoch === authEpoch) {
    return deviceTokenInFlight.promise;
  }
  const entry: DeviceTokenInFlight = { authEpoch, promise: Promise.resolve(null) };
  const promise = (async () => {
    try {
      return await getDevicePushToken();
    } finally {
      if (deviceTokenInFlight === entry) {
        deviceTokenInFlight = null;
      }
    }
  })();
  entry.promise = promise;
  deviceTokenInFlight = entry;
  return promise;
}

/**
 * The shared logout reconciliation and tombstone SecureStore check for one
 * user in one auth epoch. Concurrent registration attempts await the same
 * check; a rejection reaches every waiter and frees the slot for the next
 * retry, and an auth-epoch change during settlement skips the store read.
 */
function checkPendingActivityUnregister(userId: string): Promise<boolean> {
  const authEpoch = currentAuthEpoch();
  const activeCheck = reconciliationChecksInFlight.get(userId);
  if (activeCheck?.authEpoch === authEpoch) {
    return activeCheck.promise;
  }
  const entry: ReconciliationCheckInFlight = { authEpoch, promise: Promise.resolve(false) };
  const promise = (async () => {
    try {
      void attemptLogoutReconciliation(userId);
      await awaitLogoutReconciliationSettled();
      if (!isCurrentAuthEpoch(authEpoch)) {
        return false;
      }
      return await hasPendingActivityUnregister(userId);
    } finally {
      if (reconciliationChecksInFlight.get(userId) === entry) {
        reconciliationChecksInFlight.delete(userId);
      }
    }
  })();
  entry.promise = promise;
  reconciliationChecksInFlight.set(userId, entry);
  return promise;
}

/** One registration attempt. Resolves true when the server holds the row. */
async function attemptRegistration(
  scope: PendingRegistration,
  batch?: RetryBatch
): Promise<boolean> {
  const token = batch !== undefined ? batch.token : await getDevicePushTokenSingleFlight();
  if (token === null || token.length === 0 || !isCurrent(scope)) {
    return false;
  }
  if (tokensBySession.get(scope.sessionId) === token) {
    return true;
  }
  if (batch !== undefined && batch.reconciledUserId === scope.userId) {
    if (!isCurrent(scope) || batch.hasPendingUnregister) {
      return false;
    }
  } else {
    const pendingUnregister = await checkPendingActivityUnregister(scope.userId);
    if (!isCurrent(scope) || pendingUnregister) {
      return false;
    }
  }
  await enqueueTokenMutation(async () => {
    // An unfollow queued its delete after this attempt started: registering now
    // would bring the row back.
    if (
      !isCurrent(scope) ||
      pending.get(scope.sessionId) !== scope ||
      tokensBySession.get(scope.sessionId) === token
    ) {
      return;
    }
    // An upsert whose answer never arrives can still have landed: keep the
    // token for the scope teardown before the call goes out, and record it as
    // the row's identity so a later process can name the row it must delete.
    androidSessionActivityTokens.add(token);
    rememberSessionTokenIdentity(
      scope.sessionId,
      { userId: scope.userId, organizationId: scope.organizationId },
      token
    );
    const answer = await trpcClient.user.registerActivityToken.mutate({
      token,
      kind: 'android_session_ongoing',
      platform: 'android',
      organizationId: scope.organizationId,
      sessionId: scope.sessionId,
    });
    noteObservedRegistration(token, scope.sessionId, answer.registration);
    // A release during the call already queued the row's delete behind this
    // upsert; claiming the row now would make a later re-follow skip its own
    // upsert and leave the session with no row.
    if (pending.get(scope.sessionId) === scope) {
      tokensBySession.set(scope.sessionId, token);
    }
  }, `android-session:${scope.sessionId}`);
  return tokensBySession.get(scope.sessionId) === token;
}

/** Run the pending registration of one session once, unless one already runs. */
async function runRegistration(sessionId: string, batch?: RetryBatch): Promise<void> {
  const scope = pending.get(sessionId);
  if (scope === undefined || inFlight.has(sessionId)) {
    return;
  }
  inFlight.add(sessionId);
  try {
    // A follow that left the scope has nothing to register; drop it.
    if (!isCurrent(scope)) {
      pending.delete(sessionId);
      return;
    }
    // Only the registration this attempt ran for is settled: a newer follow of
    // the same session replaced the entry and stays pending.
    const context = batch?.scopes.has(scope) ? batch : undefined;
    if ((await attemptRegistration(scope, context)) && pending.get(sessionId) === scope) {
      pending.delete(sessionId);
    }
  } catch {
    // The follow stays pending; the next foreground or publish retries it.
  } finally {
    inFlight.delete(sessionId);
    // Every exit, the early ones included; a follow made meanwhile keeps it.
    pruneGeneration(sessionId);
  }
  // A re-follow made while this attempt ran replaced the entry, and the guard
  // above skipped it: run it now instead of waiting for the next retry.
  const next = pending.get(sessionId);
  if (next !== undefined && next !== scope) {
    await runRegistration(sessionId);
  }
}

/**
 * Register this device's Expo push token for one followed session. The follow
 * stays pending until the server accepts it.
 */
export async function registerAndroidSessionToken(scope: AndroidSessionScope): Promise<void> {
  if (isSignOutActive()) {
    return;
  }
  nextGeneration(scope.sessionId);
  pending.set(scope.sessionId, { ...scope, authEpoch: currentAuthEpoch() });
  await runRegistration(scope.sessionId);
}

/**
 * Register this device's Expo push token for several followed sessions at
 * once: every follow is queued before a single retry batch shares one device
 * token lookup and logout reconciliation check across all of them.
 */
export async function registerAndroidSessionTokens(
  scopes: readonly AndroidSessionScope[]
): Promise<void> {
  if (isSignOutActive() || scopes.length === 0) {
    return;
  }
  const authEpoch = currentAuthEpoch();
  for (const scope of scopes) {
    nextGeneration(scope.sessionId);
    pending.set(scope.sessionId, { ...scope, authEpoch });
  }
  await retryAndroidSessionTokens();
}

/**
 * A cold restore has no in-memory claims, but the server may already hold a
 * row for this device token and session. Read them once and claim only the
 * sessions whose exact row is present; every other follow falls back to the
 * normal per-session upsert path.
 */
async function observeExistingRegistrations(
  token: string | null,
  eligible: readonly PendingRegistration[],
  hasPendingUnregister: boolean
): Promise<boolean> {
  if (token === null || token.length === 0 || hasPendingUnregister) {
    return false;
  }
  const needing = eligible.filter(
    scope => isCurrent(scope) && tokensBySession.get(scope.sessionId) !== token
  );
  if (needing.length === 0) {
    return false;
  }
  try {
    // The lookup holds the global barrier so an in-flight delete settles before
    // the read. The pending-unregister check runs outside the barrier so a scope
    // teardown waiting on it can never deadlock with the store cleanup this
    // check awaits; the claims then enter a fresh barrier and proceed only when
    // no other token mutation ran in the gap.
    const lookedUp = await enqueueTokenMutation(async () => {
      const active = needing.filter(
        scope =>
          isCurrent(scope) &&
          tokensBySession.get(scope.sessionId) !== token &&
          pending.get(scope.sessionId) === scope
      );
      if (active.length === 0) {
        return null;
      }
      const { activity } = await trpcClient.user.lookupDeliveryRegistrations.query({
        activityTokens: [token],
      });
      const canonical = canonicalizeApnsDeviceToken(token);
      const rowsBySession = new Map<string, { id: string; updatedAt: string }>();
      for (const row of activity) {
        if (
          row.sessionId !== null &&
          canonicalizeApnsDeviceToken(row.token) === canonical &&
          !rowsBySession.has(row.sessionId)
        ) {
          rowsBySession.set(row.sessionId, { id: row.id, updatedAt: row.updatedAt });
        }
      }
      return { active, rowsBySession, version: getTokenMutationVersion() };
    }, undefined);
    if (lookedUp === null) {
      return false;
    }
    const { active, rowsBySession } = lookedUp;
    const matching = active.filter(scope => rowsBySession.has(scope.sessionId));
    // Compute pending state for every active scope's users even when no row
    // matched, so an unregister that appeared during the lookup still parks the
    // batch's upserts.
    const userIds = [...new Set(active.map(scope => scope.userId))];
    const pendingByUser = new Map<string, boolean>();
    await Promise.all(
      userIds.map(async userId => {
        let userPending = false;
        try {
          userPending = await hasPendingActivityUnregister(userId);
        } catch {
          // A store that cannot be read may still hold a pending unregister.
          userPending = true;
        }
        pendingByUser.set(userId, userPending);
      })
    );
    const pendingUnregisterObserved = [...pendingByUser.values()].some(Boolean);
    if (matching.length === 0 || pendingUnregisterObserved) {
      return pendingUnregisterObserved;
    }
    return await enqueueTokenMutation(() => {
      if (getTokenMutationVersion() !== lookedUp.version + 1) {
        return Promise.resolve(pendingUnregisterObserved);
      }
      const claims: { scope: PendingRegistration; row: { id: string; updatedAt: string } }[] = [];
      for (const scope of matching) {
        const row = rowsBySession.get(scope.sessionId);
        if (
          row !== undefined &&
          pendingByUser.get(scope.userId) !== true &&
          isCurrent(scope) &&
          pending.get(scope.sessionId) === scope &&
          tokensBySession.get(scope.sessionId) !== token &&
          (releasesInFlight.get(scope.sessionId) ?? 0) === 0
        ) {
          claims.push({ scope, row });
        }
      }
      for (const { scope, row } of claims) {
        tokensBySession.set(scope.sessionId, token);
        androidSessionActivityTokens.add(token);
        rememberSessionTokenIdentity(
          scope.sessionId,
          { userId: scope.userId, organizationId: scope.organizationId },
          token
        );
        noteObservedRegistration(token, scope.sessionId, row);
        if (pending.get(scope.sessionId) === scope) {
          pending.delete(scope.sessionId);
        }
        pruneGeneration(scope.sessionId);
      }
      return Promise.resolve(pendingUnregisterObserved);
    }, undefined);
  } catch {
    // The lookup failed: every follow keeps its pending entry and upserts normally.
    return false;
  }
}

/**
 * Retry every follow whose registration has not landed. The app calls this at
 * the next foreground and the next publish.
 */
export async function retryAndroidSessionTokens(): Promise<void> {
  const eligible: PendingRegistration[] = [];
  // Drop stale follows first: when none remain, no native or reconciliation
  // lookup runs for the batch at all.
  for (const [sessionId, scope] of pending) {
    // A running attempt settles the follow, or retries it if it was replaced.
    if (!inFlight.has(sessionId)) {
      if (isCurrent(scope)) {
        eligible.push(scope);
      } else {
        pending.delete(sessionId);
        pruneGeneration(sessionId);
      }
    }
  }
  if (eligible.length === 0) {
    return;
  }

  let token: string | null = null;
  let reconciledUserId: string | null = null;
  let hasPendingUnregister = false;
  try {
    token = await getDevicePushTokenSingleFlight();
    // A follow can leave the scope or land while the token is read: only one
    // that still needs an upsert decides whether reconciliation runs.
    const firstScope =
      token !== null && token.length > 0
        ? eligible.find(scope => isCurrent(scope) && tokensBySession.get(scope.sessionId) !== token)
        : undefined;
    reconciledUserId = firstScope?.userId ?? null;
    if (reconciledUserId !== null) {
      hasPendingUnregister = await checkPendingActivityUnregister(reconciledUserId);
    }
  } catch {
    // The follows stay pending; the next foreground or publish retries them.
    return;
  }
  const observedPendingUnregister = await observeExistingRegistrations(
    token,
    eligible,
    hasPendingUnregister
  );
  const batch: RetryBatch = {
    token,
    reconciledUserId,
    hasPendingUnregister: hasPendingUnregister || observedPendingUnregister,
    scopes: new Set(eligible),
  };
  await Promise.all(
    eligible.map(async scope => {
      await runRegistration(scope.sessionId, batch);
    })
  );
}

/** Test-only: how many sessions still hold a generation entry. */
export function _androidSessionGenerationCountForTests(): number {
  return generations.size;
}

/** True while a follow of this session waits for its registration. */
export function isAndroidSessionTokenPending(sessionId: string): boolean {
  return pending.has(sessionId);
}

/**
 * Delete one session's rows for this device, unless a later call superseded the
 * release that asked for it: a re-follow made meanwhile holds the row, and its
 * upsert may already have run ahead of this delete in the FIFO. Answers the
 * tokens this delete did not remove, which are the ones still naming a row.
 */
async function deleteSessionRow({
  sessionId,
  tokens,
  generation,
  releaseAuthEpoch,
  releaseScope,
}: {
  sessionId: string;
  tokens: readonly string[];
  generation: number;
  releaseAuthEpoch: number;
  releaseScope: { userId: string; organizationId: string | null } | null;
}): Promise<readonly string[]> {
  let remaining: readonly string[] = tokens;
  const scopeUnchanged = (): boolean =>
    isCurrentAuthEpoch(releaseAuthEpoch) && isSameRegisteredScope(releaseScope, registeredScope);
  await enqueueTokenMutation(async () => {
    if (generations.get(sessionId) !== generation || !scopeUnchanged()) {
      return;
    }
    const authToken = await readUnregisterAuthToken();
    if (authToken === null || !scopeUnchanged()) {
      return;
    }
    remaining = await deleteActivityTokens(
      [...tokens],
      authToken,
      [androidSessionActivityTokens],
      sessionId
    );
  }, `android-session:${sessionId}`);
  return remaining;
}

/** The tokens worth a delete: an empty or absent token names no row. */
function isToken(value: string | null | undefined): value is string {
  return value !== null && value !== undefined && value.length > 0;
}

/**
 * Forget one followed session: drop its pending registration and delete its
 * row. The device's other followed sessions keep their rows.
 *
 * The row is deleted under every token it may have been written with — the one
 * this process saw accepted, and the ones a previous process recorded — because
 * Expo can rotate the device token between the follow and its unfollow, and a
 * delete naming a token with no row reports success while the row survives.
 * Only a process with no identity for the session falls back to the token it
 * reads now, exactly as before.
 */
export async function releaseAndroidSessionToken(sessionId: string): Promise<void> {
  const releaseAuthEpoch = currentAuthEpoch();
  const releaseScope = registeredScope === null ? null : { ...registeredScope };
  const generation = nextGeneration(sessionId);
  releasesInFlight.set(sessionId, (releasesInFlight.get(sessionId) ?? 0) + 1);
  pending.delete(sessionId);
  const known = tokensBySession.get(sessionId);
  tokensBySession.delete(sessionId);
  /* The device-token read starts where it always did, before anything is looked
     up: a release asks the device for its token when it is made, not after the
     record read. */
  const readNow = known === undefined ? getDevicePushToken() : Promise.resolve(null);
  try {
    const identity = await readSessionTokenIdentity(sessionId, releaseScope);
    const tokens = [
      ...new Set([known, ...(identity?.tokens ?? [])].filter(token => isToken(token))),
    ];
    // Only a process that has no identity for this session falls back to the
    // token it reads now; a recorded token names the row that exists.
    const candidates = tokens.length > 0 ? tokens : [await readNow].filter(token => isToken(token));
    if (candidates.length > 0) {
      const remaining = await deleteSessionRow({
        sessionId,
        tokens: candidates,
        generation,
        releaseAuthEpoch,
        releaseScope,
      });
      /* A re-follow during the delete owns the session now: its identity is not
         the one this release meant to retire, so it stays recorded. */
      if (
        remaining.length === 0 &&
        identity !== null &&
        generations.get(sessionId) === generation
      ) {
        forgetSessionTokenIdentity(sessionId, identity.version);
      }
    }
  } finally {
    const remaining = (releasesInFlight.get(sessionId) ?? 1) - 1;
    if (remaining > 0) {
      releasesInFlight.set(sessionId, remaining);
    } else {
      releasesInFlight.delete(sessionId);
    }
    pruneGeneration(sessionId);
  }
}

/**
 * Forget several followed sessions and delete their rows in one batched FIFO
 * mutation. The unkeyed mutation is the same global barrier a scope teardown
 * uses: every in-flight upsert settles before the delete runs, and every later
 * follow queues behind it. A session re-followed meanwhile supersedes only its
 * own release and keeps its row and identity.
 */
export async function releaseAndroidSessionTokens(sessionIds: readonly string[]): Promise<void> {
  const ids = [...new Set(sessionIds)];
  if (ids.length === 0) {
    return;
  }
  const releaseAuthEpoch = currentAuthEpoch();
  const releaseScope = registeredScope === null ? null : { ...registeredScope };
  const entries = ids.map(sessionId => {
    const generation = nextGeneration(sessionId);
    releasesInFlight.set(sessionId, (releasesInFlight.get(sessionId) ?? 0) + 1);
    pending.delete(sessionId);
    const known = tokensBySession.get(sessionId);
    tokensBySession.delete(sessionId);
    return { sessionId, generation, known };
  });
  try {
    /* One shared fallback read starts when the release is made, before any
       identity is looked up: a later rotation cannot replace the token this
       release must name, and N sessions do not trigger N native reads. */
    const fallbackRead = entries.some(entry => entry.known === undefined)
      ? getDevicePushToken()
      : null;
    const prepared = await Promise.all(
      entries.map(async entry => {
        try {
          const identity = await readSessionTokenIdentity(entry.sessionId, releaseScope);
          const tokens = [
            ...new Set([entry.known, ...(identity?.tokens ?? [])].filter(token => isToken(token))),
          ];
          // Only a process that has no identity for this session falls back to the
          // token it reads now; a recorded token names the row that exists.
          const fallback =
            tokens.length === 0 && entry.known === undefined && fallbackRead !== null
              ? await fallbackRead
              : null;
          const candidates = (tokens.length > 0 ? tokens : [fallback]).filter(token =>
            isToken(token)
          );
          return { ...entry, identity, candidates };
        } catch {
          // One session's failed preparation must not block the other releases.
          return { ...entry, identity: null, candidates: [] };
        }
      })
    );
    const targets: SessionActivityTokenTarget[] = [];
    for (const entry of prepared) {
      for (const token of entry.candidates) {
        targets.push({ token, sessionId: entry.sessionId });
      }
    }
    let failedTargets: readonly SessionActivityTokenTarget[] = targets;
    if (targets.length > 0) {
      const scopeUnchanged = (): boolean =>
        isCurrentAuthEpoch(releaseAuthEpoch) &&
        isSameRegisteredScope(releaseScope, registeredScope);
      await enqueueTokenMutation(async () => {
        const active = new Set(
          prepared
            .filter(entry => generations.get(entry.sessionId) === entry.generation)
            .map(entry => entry.sessionId)
        );
        const activeTargets = targets.filter(target => active.has(target.sessionId));
        if (activeTargets.length === 0) {
          failedTargets = [];
          return;
        }
        if (!scopeUnchanged()) {
          // The account changed while this release waited: keep its identities
          // for the cleanup path that owns the leaving account.
          failedTargets = activeTargets;
          return;
        }
        const authToken = await readUnregisterAuthToken();
        if (authToken === null || !scopeUnchanged()) {
          failedTargets = activeTargets;
          return;
        }
        failedTargets = await deleteSessionActivityTokens(activeTargets, authToken, [
          androidSessionActivityTokens,
        ]);
      }, undefined);
    }
    const failedKeys = new Set(
      failedTargets.map(target => `${target.token}\u0000${target.sessionId}`)
    );
    for (const entry of prepared) {
      const failed = entry.candidates.some(token =>
        failedKeys.has(`${token}\u0000${entry.sessionId}`)
      );
      if (
        entry.candidates.length > 0 &&
        entry.identity !== null &&
        generations.get(entry.sessionId) === entry.generation &&
        !failed
      ) {
        forgetSessionTokenIdentity(entry.sessionId, entry.identity.version);
      }
    }
  } finally {
    for (const entry of entries) {
      const remaining = (releasesInFlight.get(entry.sessionId) ?? 1) - 1;
      if (remaining > 0) {
        releasesInFlight.set(entry.sessionId, remaining);
      } else {
        releasesInFlight.delete(entry.sessionId);
      }
      pruneGeneration(entry.sessionId);
    }
  }
}

/** Enter a session's scope: the logout fence and the epoch compare against this. */
export function setAndroidSessionScope(scope: {
  userId: string;
  organizationId: string | null;
}): void {
  registeredScope = scope;
}

/**
 * Leave the current scope when glanceable delivery tears it down: clear the
 * tracked scope, its pending follows, and its accepted-token claims so an old
 * follow cannot register and a fresh follow cannot skip its upsert. Tokens that
 * may name server rows stay in `androidSessionActivityTokens` until the
 * teardown's delete succeeds.
 */
export function releaseAndroidSessionScope(): void {
  registeredScope = null;
  pending.clear();
  tokensBySession.clear();
  for (const sessionId of generations.keys()) {
    pruneGeneration(sessionId);
  }
}

/** Test-only: drop the recorded scope, tokens, and pending registrations. */
export function _resetAndroidSessionTokensForTests(): void {
  registeredScope = null;
  tokensBySession.clear();
  pending.clear();
  inFlight.clear();
  generations.clear();
  releasesInFlight.clear();
  androidSessionActivityTokens.clear();
  deviceTokenInFlight = null;
  reconciliationChecksInFlight.clear();
}
