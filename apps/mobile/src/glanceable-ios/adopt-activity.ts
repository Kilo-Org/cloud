import * as SecureStore from '@/lib/auth/secure-store';
import { hasStoredMobileGrant } from '@/lib/auth/uts-session';
import { organizationIdFromStoredSelection } from '@/lib/organization-selection-value';
import { ACTIVE_USER_ID_KEY, ORGANIZATION_STORAGE_KEY } from '@/lib/storage-keys';
import { isProtectedDataAvailable } from '@/lib/protected-data';

// The adoption hands an update token straight to the delivery, and it runs from
// the root layout's import. The route group that would otherwise install the
// delivery is evaluated later, so without this side-effect import the token
// would reach the no-op delivery and the card would stay orphaned.
import '@/lib/glanceable/delivery-registration';
import {
  getGlanceableSnapshotForSignedInScope,
  restorePersistedGlanceable,
} from '@/lib/glanceable/persist';
import { type SignedInScope } from '@/lib/glanceable/scope';

import { adoptNativeActivity, sweepStrayActivities } from './ios-sink';
import { restoreFollowedSessionCards, type SessionRestoreScope } from './session-follow-restore';

/**
 * A stored value, `null` when the keychain holds nothing under the key, or
 * `undefined` when it could not answer at all. The two empty answers are not the
 * same: one is a state the app may act on, the other proves nothing.
 *
 * The read goes through the guarded module, which owns the protected-data guard
 * and files one report per failure. Catching here keeps that the only report.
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

/** Map a read signed-in scope and its stored grant onto a session restore. */
function sessionScopeFromSignedIn(
  signedInScope: SignedInScope,
  grant: boolean | undefined
): SessionRestoreScope {
  if (signedInScope.status === 'unavailable') {
    return { kind: 'unreadable' };
  }
  if (signedInScope.status === 'absent') {
    return grant === false ? { kind: 'signedOut' } : { kind: 'unreadable' };
  }
  // Only a live grant can name the signed-in account: a `revoking` or removed grant means the
  // card belongs to a session this device no longer holds, so it is never adopted.
  if (grant === false) {
    return { kind: 'signedOut' };
  }
  if (grant === undefined && isProtectedDataAvailable()) {
    return { kind: 'unreadable' };
  }
  // A locked device cannot read the WHEN_UNLOCKED grant record, so the grant
  // read answers nothing while the lock-readable identity hints above did.
  // A push-started card is adopted under those hints; registration itself
  // still waits for a credential the unlock can supply.
  return {
    kind: 'account',
    ctx: { userId: signedInScope.userId, organizationId: signedInScope.organizationId },
  };
}

/**
 * Map a scope already read during restore onto the session-restore result.
 * An unavailable scope is unreadable without spending a grant read; every
 * other outcome checks the grant the same way `readStoredContext` does.
 */
async function resolveSessionRestoreScope(
  signedInScope: SignedInScope
): Promise<SessionRestoreScope> {
  if (signedInScope.status === 'unavailable') {
    return { kind: 'unreadable' };
  }
  const grant = await hasStoredMobileGrant();
  return sessionScopeFromSignedIn(signedInScope, grant);
}

/** Map the raw stored identity hints onto the signed-in scope they describe. */
function storedIdentityScope(
  userId: string | null | undefined,
  storedOrganization: string | null | undefined
): SignedInScope {
  if (userId === undefined) {
    return { status: 'unavailable' };
  }
  if (userId === null) {
    return { status: 'absent' };
  }
  if (storedOrganization === undefined) {
    // A read that failed proves nothing about the selection, so no card is out
    // of scope until the next read answers.
    return { status: 'unavailable' };
  }
  return {
    status: 'known',
    userId,
    organizationId: organizationIdFromStoredSelection(storedOrganization),
  };
}

/**
 * The stored account and scope, as the launch and foreground restore reads it.
 * The identity hint is written only after an authoritative `user.getMe`, and it
 * is the only account a UTS grant can be named by: the grant carries no profile.
 *
 * Its absence alone does not prove a sign-out, because a signed-in device writes
 * it after that first confirmed read. A device holding a stored grant that it
 * cannot name, and one whose keychain could not answer at all, leave the cards
 * as they are; only a keychain with neither a hint nor a grant ends them.
 */
async function readStoredContext(): Promise<SessionRestoreScope> {
  const [userId, storedOrganization, grant] = await Promise.all([
    readKey(ACTIVE_USER_ID_KEY),
    readKey(ORGANIZATION_STORAGE_KEY),
    hasStoredMobileGrant(),
  ]);
  return sessionScopeFromSignedIn(storedIdentityScope(userId, storedOrganization), grant);
}

/**
 * Rebuild the followed session cards from native truth and register again the
 * ones this account and organization followed (`session-follow-restore.ts`).
 * Runs at launch and on every foreground.
 */
export async function restoreStoredSessionCards(): Promise<void> {
  await restoreFollowedSessionCards(readStoredContext);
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
  const restoredScope = await restorePersistedGlanceable();
  // Retire what this launch cannot own before anything else reads the surface.
  // It must run even when no snapshot or user is available: that is exactly the
  // state a stray from a killed or replaced process is left in, and the early
  // return below would otherwise leave it on the Lock Screen forever.
  sweepStrayActivities();
  const snapshot = getGlanceableSnapshotForSignedInScope();
  const readScope: () => Promise<SessionRestoreScope> =
    restoredScope === undefined
      ? readStoredContext
      : () => resolveSessionRestoreScope(restoredScope);
  if (snapshot === null) {
    // Nothing can be adopted, so this launch has no use for the stored account
    // until a live card needs one: the restore reads it then.
    await restoreFollowedSessionCards(readScope);
    return;
  }
  // The adoption names the stored account itself, so the read is shared with
  // the restore instead of repeated.
  const scope = await readScope();
  await restoreFollowedSessionCards(() => Promise.resolve(scope));
  if (scope.kind !== 'account') {
    return;
  }
  adoptNativeActivity(snapshot, scope.ctx);
}
