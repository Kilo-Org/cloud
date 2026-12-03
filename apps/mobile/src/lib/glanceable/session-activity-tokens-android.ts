import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { currentDeliveryOwner, type DeliveryOwner } from '@/lib/auth/delivery-versions';
import {
  attemptLogoutReconciliation,
  awaitLogoutReconciliationSettled,
  hasPendingActivityUnregister,
} from '@/lib/auth/logout-reconciliation';
import { trpcClient } from '@/lib/trpc';

import {
  forgetSessionTokenIdentity,
  isScopeIdentity,
  readSessionTokenIdentitiesForScope,
  readSessionTokenIdentity,
  rememberSessionTokenIdentity,
} from './session-token-identity';
import { activityUpsertsPaused, enqueueTokenMutation } from './token-mutation-queue';
import { deleteActivityTokens } from './unregister-session';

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
    isCurrentAuthEpoch(scope.authEpoch)
  );
}

/** A suite's device-token reader: a lazy `require` is not reachable by `vi.mock`. */
let deviceTokenReaderForTests: (() => Promise<string | null>) | null = null;

export function _setDevicePushTokenReaderForTests(
  reader: (() => Promise<string | null>) | null
): void {
  deviceTokenReaderForTests = reader;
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

/** One registration attempt. Resolves true when the server holds the row. */
async function attemptRegistration(scope: PendingRegistration): Promise<boolean> {
  const token = await getDevicePushToken();
  if (token === null || token.length === 0 || !isCurrent(scope)) {
    return false;
  }
  if (tokensBySession.get(scope.sessionId) === token) {
    return true;
  }
  void attemptLogoutReconciliation(scope.userId);
  await awaitLogoutReconciliationSettled();
  if (!isCurrent(scope) || (await hasPendingActivityUnregister(scope.userId))) {
    return false;
  }
  await enqueueTokenMutation(async () => {
    // An unfollow queued its delete after this attempt started: registering now
    // would bring the row back.
    if (
      activityUpsertsPaused(scope.authEpoch) ||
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
    await trpcClient.user.registerActivityToken.mutate({
      token,
      kind: 'android_session_ongoing',
      platform: 'android',
      organizationId: scope.organizationId,
      sessionId: scope.sessionId,
    });
    // A release during the call already queued the row's delete behind this
    // upsert; claiming the row now would make a later re-follow skip its own
    // upsert and leave the session with no row.
    if (pending.get(scope.sessionId) === scope) {
      tokensBySession.set(scope.sessionId, token);
    }
  });
  return tokensBySession.get(scope.sessionId) === token;
}

/** Run the pending registration of one session once, unless one already runs. */
async function runRegistration(sessionId: string): Promise<void> {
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
    if ((await attemptRegistration(scope)) && pending.get(sessionId) === scope) {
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
  nextGeneration(scope.sessionId);
  pending.set(scope.sessionId, { ...scope, authEpoch: currentAuthEpoch() });
  await runRegistration(scope.sessionId);
}

/**
 * Retry every follow whose registration has not landed. The app calls this at
 * the next foreground and the next publish.
 */
export async function retryAndroidSessionTokens(): Promise<void> {
  const sessions = [...pending.keys()];
  await Promise.all(
    sessions.map(async sessionId => {
      await runRegistration(sessionId);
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
 * upsert may already have run ahead of this delete in the FIFO. The delete runs
 * as the owner and in the auth epoch the release captured when it was made.
 * Answers the tokens this delete did not remove, which are the ones still
 * naming a row.
 */
async function deleteSessionRow(
  sessionId: string,
  tokens: readonly string[],
  release: { generation: number; authEpoch: number; owner: DeliveryOwner | null }
): Promise<readonly string[]> {
  let remaining: readonly string[] = tokens;
  await enqueueTokenMutation(async () => {
    if (
      generations.get(sessionId) !== release.generation ||
      !isCurrentAuthEpoch(release.authEpoch)
    ) {
      return;
    }
    remaining = await deleteActivityTokens(tokens, [androidSessionActivityTokens], {
      owner: release.owner,
      sessionId,
    });
  });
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
 *
 * The owner and auth epoch are captured when the release is made, before any
 * read: an account that signs in meanwhile never deletes with its credential.
 * A release that cannot delete keeps the session's identity, which
 * `retryUnfollowedSessionReleases` retries.
 */
export async function releaseAndroidSessionToken(
  sessionId: string,
  owner: DeliveryOwner | null = currentDeliveryOwner()
): Promise<void> {
  const authEpoch = currentAuthEpoch();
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
    const identity = await readSessionTokenIdentity(sessionId, registeredScope);
    const tokens = [
      ...new Set([known, ...(identity?.tokens ?? [])].filter(token => isToken(token))),
    ];
    // Only a process that has no identity for this session falls back to the
    // token it reads now; a recorded token names the row that exists.
    const candidates = tokens.length > 0 ? tokens : [await readNow].filter(token => isToken(token));
    if (candidates.length > 0) {
      const remaining = await deleteSessionRow(sessionId, candidates, {
        generation,
        authEpoch,
        owner,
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
 * Retry every release an earlier run could not finish for this account and
 * organization: a session whose identity is still recorded while nothing
 * follows it. A release that could not authorize (a cold task whose stored
 * grant could not be loaded) leaves exactly that identity behind. The owner is
 * captured once, before any read, and every release runs as it, so an account
 * that signs in meanwhile never retires with its credential. Never rejects: an
 * unreadable identity store keeps every record for the next pass.
 */
export async function retryUnfollowedSessionReleases(
  scope: { userId: string; organizationId: string | null },
  isFollowed: (sessionId: string) => boolean
): Promise<void> {
  const owner = currentDeliveryOwner();
  if (owner?.userId !== scope.userId) {
    return;
  }
  try {
    const recorded = await readSessionTokenIdentitiesForScope({ userId: scope.userId });
    await Promise.all(
      recorded.map(async ({ sessionId }) => {
        if (isScopeIdentity(sessionId)) {
          return;
        }
        const identity = await readSessionTokenIdentity(sessionId, scope);
        // A follow made meanwhile owns its session; only an unfollowed one is released.
        if (identity !== null && !isFollowed(sessionId) && !pending.has(sessionId)) {
          await releaseAndroidSessionToken(sessionId, owner);
        }
      })
    );
  } catch {
    // Every identity a release did not retire stays recorded.
  }
}

export function forgetRetiredAndroidActivityTokens(retired: ReadonlySet<string>): void {
  for (const [sessionId, token] of tokensBySession) {
    if (retired.has(token)) {
      tokensBySession.delete(sessionId);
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

/** Test-only: drop the recorded scope, tokens, and pending registrations. */
export function _resetAndroidSessionTokensForTests(): void {
  registeredScope = null;
  tokensBySession.clear();
  pending.clear();
  inFlight.clear();
  generations.clear();
  releasesInFlight.clear();
  androidSessionActivityTokens.clear();
}
