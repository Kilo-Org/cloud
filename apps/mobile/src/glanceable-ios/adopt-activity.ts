import { hasStoredMobileGrant } from '@/lib/auth/uts-session';

// The adoption hands an update token straight to the delivery, and it runs from
// the root layout's import. The route group that would otherwise install the
// delivery is evaluated later, so without this side-effect import the token
// would reach the no-op delivery and the card would stay orphaned.
import '@/lib/glanceable/delivery-registration';
import {
  getGlanceableSnapshotForSignedInScope,
  getRestoredSignedInScope,
  restorePersistedGlanceable,
} from '@/lib/glanceable/persist';
import {
  classifySessionRestoreScope,
  readStoredSessionRestoreScope,
  type SessionRestoreScope,
  type SignedInScope,
} from '@/lib/glanceable/scope';

import { adoptNativeActivity, sweepStrayActivities } from './ios-sink';
import { restoreFollowedSessionCards } from './session-follow-restore';

/**
 * The stored account and scope, as the launch and foreground restore reads it.
 * Identity hints and the stored grant are classified through the shared reader
 * so iOS and Android agree on sign-out, locked devices, and unproven absences.
 */
function readStoredContext(): Promise<SessionRestoreScope> {
  return readStoredSessionRestoreScope();
}

/**
 * Turn a restored signed-in scope into the restore's three outcomes, checking
 * the stored grant exactly as the fresh read does. An incomplete identity read
 * stays unreadable without spending a grant read.
 */
async function scopeToStoredContext(scope: SignedInScope): Promise<SessionRestoreScope> {
  if (scope.status === 'unavailable') {
    return { kind: 'unreadable' };
  }
  return classifySessionRestoreScope(scope, await hasStoredMobileGrant());
}

function readRestoredOrStoredContext(): Promise<SessionRestoreScope> {
  const restored = getRestoredSignedInScope();
  return restored === null ? readStoredContext() : scopeToStoredContext(restored);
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
  await restorePersistedGlanceable();
  // Retire what this launch cannot own before anything else reads the surface.
  // It must run even when no snapshot or user is available: that is exactly the
  // state a stray from a killed or replaced process is left in, and the early
  // return below would otherwise leave it on the Lock Screen forever.
  sweepStrayActivities();
  const snapshot = getGlanceableSnapshotForSignedInScope();
  if (snapshot === null) {
    // Nothing can be adopted, so this launch has no use for the stored account
    // until a live card needs one: the restore reads it then, reusing the
    // scope the restore just read when it is still current.
    await restoreFollowedSessionCards(readRestoredOrStoredContext);
    return;
  }
  // The adoption names the stored account itself, so the read is shared with
  // the restore instead of repeated.
  const scope = await readRestoredOrStoredContext();
  // Hand the push-started card's update token to the delivery before awaiting
  // the unrelated session-card restore: iOS grants limited background run
  // time, and until adoption runs the server cannot update or end this card.
  if (scope.kind === 'account') {
    adoptNativeActivity(snapshot, scope.ctx);
  }
  await restoreFollowedSessionCards(() => Promise.resolve(scope));
}
