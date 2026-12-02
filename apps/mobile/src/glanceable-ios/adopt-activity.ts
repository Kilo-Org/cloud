import { buildOpaqueScopeKey } from '@kilocode/app-shared/glanceable-agents-snapshot';

import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { getManagedAuthOwner } from '@/lib/auth/managed-owner';
import * as SecureStore from '@/lib/auth/secure-store';
import { readStoredValueRetryingNull } from '@/lib/auth/secure-store-read';
import { MOBILE_USES_UTS } from '@/lib/auth/token-issuer';

// The adoption hands an update token straight to the delivery, and it runs from
// the root layout's import. The route group that would otherwise install the
// delivery is evaluated later, so without this side-effect import the token
// would reach the no-op delivery and the card would stay orphaned.
import '@/lib/glanceable/delivery-registration';
import { getLiveActivityEnabled } from '@/lib/glanceable/live-activity-switch';
import {
  getGlanceableSnapshotForSignedInScope,
  getLastGlanceableSnapshot,
  isGlanceableRestoreSettled,
  isGlanceableRestoreUnavailable,
  restorePersistedGlanceable,
} from '@/lib/glanceable/persist';
import { readOrganizationForReconnect } from '@/lib/glanceable/scope';
import {
  ACTIVE_USER_ID_KEY,
  AUTH_TOKEN_KEY,
  ORGANIZATION_STORAGE_KEY,
  REFRESH_TOKEN_KEY,
} from '@/lib/storage-keys';

import { adoptNativeActivity, iosSink, sweepStrayActivities } from './ios-sink';
import { restoreFollowedSessionCards, type SessionRestoreScope } from './session-follow-restore';

/**
 * A stored value, `null` when the keychain holds nothing under the key, or
 * `undefined` when it could not answer at all. The two empty answers are not the
 * same: one is a state the app may act on, the other proves nothing.
 *
 * The read goes through the guarded module, which owns the protected-data guard
 * and files one report per failure. Catching here keeps that the only report:
 * `readSignedInScope` would file a second one for the same rejection.
 */
async function readKey(key: string): Promise<string | null | undefined> {
  try {
    return await SecureStore.getItemAsync(key);
  } catch {
    // A keychain that cannot answer, like one before first unlock, only costs
    // this adoption; the publisher retries.
    return undefined;
  }
}

/**
 * A credential read: `undefined` when the keychain could not answer. A `null` is
 * retried on the credential cadence, because a credential key can answer `null`
 * before the device finishes unlocking.
 */
async function readCredential(key: string): Promise<string | null | undefined> {
  try {
    return await readStoredValueRetryingNull(key);
  } catch {
    return undefined;
  }
}

/**
 * Whether the keychain holds a credential, so the device is signed in.
 * `undefined` when the credential store could not be read. The restore reports a
 * sign-out only for a keychain with no account hint and no credential; both keys
 * read together, so the retry budget is spent once.
 */
async function hasStoredCredential(): Promise<boolean | undefined> {
  const [authToken, refreshToken] = await Promise.all([
    readCredential(AUTH_TOKEN_KEY),
    readCredential(REFRESH_TOKEN_KEY),
  ]);
  if (authToken === undefined || refreshToken === undefined) {
    return undefined;
  }
  return authToken !== null || refreshToken !== null;
}

/**
 * The stored account and scope, as the launch and foreground restore reads it.
 * The two hints are the pair `lib/glanceable/scope.ts` reads for the snapshot
 * fence, and either one failing to answer is the unreadable state, so no card is
 * treated as out of scope on a read that proved nothing.
 *
 * A keychain that answered with no account and no credential is a sign-out,
 * which ends every card. A device that keeps a credential but cannot name its
 * account, and one whose keychain could not answer at all, leave the cards as
 * they are.
 *
 * Only a step that can act on the answer reads it: the restore when a card is
 * live to place, and the adoption when a snapshot can own a card.
 */
async function readLegacyContext(): Promise<SessionRestoreScope> {
  const userId = await readKey(ACTIVE_USER_ID_KEY);
  if (userId === undefined) {
    return { kind: 'unreadable' };
  }
  if (userId === null) {
    // Only a device with no credential either is signed out: an absent hint
    // alone says nothing, and a signed-in scope that cannot be named is not one
    // this restore may end a card for.
    const signedIn = await hasStoredCredential();
    return signedIn === false ? { kind: 'signedOut' } : { kind: 'unreadable' };
  }
  const organizationId = await readKey(ORGANIZATION_STORAGE_KEY);
  if (organizationId === undefined) {
    // A read that failed proves nothing about the selection, so no card is out
    // of scope until the next read answers.
    return { kind: 'unreadable' };
  }
  return { kind: 'account', ctx: { userId, organizationId } };
}

async function readManagedContext(): Promise<SessionRestoreScope> {
  const owner = getManagedAuthOwner();
  if (owner.kind === 'unresolved') {
    return { kind: 'unreadable' };
  }
  if (owner.kind === 'signedOut') {
    const epoch = currentAuthEpoch();
    return {
      kind: 'signedOut',
      isCurrent: () => currentAuthEpoch() === epoch && getManagedAuthOwner().kind === 'signedOut',
    };
  }
  const selection = await readOrganizationForReconnect();
  if (selection.status === 'unreadable') {
    return { kind: 'unreadable' };
  }
  return {
    kind: 'account',
    ctx: { userId: owner.userId, organizationId: selection.value },
    isCurrent: () => {
      const current = getManagedAuthOwner();
      return (
        current.kind === 'account' &&
        current.epoch === owner.epoch &&
        current.userId === owner.userId &&
        selection.isCurrent()
      );
    },
  };
}

type ScopeSnapshot = { current: SessionRestoreScope };

async function reconcileManagedActivities(): Promise<void> {
  if (!getLiveActivityEnabled()) {
    iosSink.endImmediate();
    await restoreFollowedSessionCards(readManagedContext);
    return;
  }
  // Discovery also changes the native cards. Do not run it for an unresolved
  // owner or organization, even if the later restore would discard that read.
  const initial = await readManagedContext();
  if (initial.kind === 'unreadable' || initial.isCurrent?.() === false) {
    return;
  }
  const scope: ScopeSnapshot = { current: initial };
  await restoreFollowedSessionCards(async () => {
    if (scope.current.kind !== 'unreadable' && scope.current.isCurrent?.() === false) {
      scope.current = await readManagedContext();
    }
    return scope.current;
  });
  const { current } = scope;
  if (current.kind === 'unreadable' || current.isCurrent?.() === false) {
    return;
  }
  if (current.kind === 'signedOut') {
    iosSink.endImmediate();
    return;
  }
  if (!isGlanceableRestoreSettled() || isGlanceableRestoreUnavailable()) {
    return;
  }
  const snapshot = getLastGlanceableSnapshot();
  const matches = snapshot?.scopeKey === buildOpaqueScopeKey(current.ctx);
  sweepStrayActivities({ snapshot: matches ? snapshot : null, ctx: current.ctx });
}

/**
 * Rebuild the followed session cards from native truth and register again the
 * ones this account and organization followed (`session-follow-restore.ts`).
 * Runs at launch and on every foreground.
 */
export async function restoreStoredSessionCards(): Promise<void> {
  await restoreFollowedSessionCards(readLegacyContext);
}

/**
 * Bind a Live Activity this process did not start.
 *
 * A push-to-start raises the card with no JavaScript running, and iOS then
 * grants the app background run time. The card's update token reaches the
 * server only once something reads the native instance, so until this runs the
 * server can neither update nor end that card — it can only raise another one,
 * and the Lock Screen collects frozen duplicates.
 *
 * Runs at import, ahead of any React tree or session query, in the foreground
 * process and in the headless push process alike. It sweeps native truth before
 * naming an owner, so a launch with nothing to adopt still retires the cards a
 * previous process left behind. The followed session cards are rebuilt here
 * too; the sweep never reads them.
 */
export async function adoptPushStartedActivity(): Promise<void> {
  await restorePersistedGlanceable();
  if (MOBILE_USES_UTS) {
    await reconcileManagedActivities();
    return;
  }
  // Retire what this launch cannot own before anything else reads the surface.
  // It must run even when no snapshot or user is available: that is exactly the
  // state a stray from a killed or replaced process is left in, and the early
  // return below would otherwise leave it on the Lock Screen forever.
  sweepStrayActivities();
  const snapshot = getGlanceableSnapshotForSignedInScope();
  if (snapshot === null) {
    // Nothing can be adopted, so this launch has no use for the stored account
    // until a live card needs one: the restore reads it then.
    await restoreFollowedSessionCards(readLegacyContext);
    return;
  }
  // The adoption names the stored account itself, so the read is shared with
  // the restore instead of repeated.
  const scope = await readLegacyContext();
  await restoreFollowedSessionCards(() => Promise.resolve(scope));
  if (scope.kind !== 'account') {
    return;
  }
  adoptNativeActivity(snapshot, scope.ctx);
}
