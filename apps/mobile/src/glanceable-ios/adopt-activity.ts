// The adoption hands an update token straight to the delivery, and it runs from
// the root layout's import. The route group that would otherwise install the
// delivery is evaluated later, so without this side-effect import the token
// would reach the no-op delivery and the card would stay orphaned.
import '@/lib/glanceable/delivery-registration';
import {
  getGlanceableSnapshotForSignedInScope,
  restorePersistedGlanceable,
} from '@/lib/glanceable/persist';
import { adoptNativeActivity, sweepStrayActivities } from './ios-sink';
import { restoreFollowedSessionCards, type SessionRestoreScope } from './session-follow-restore';

/**
 * The hosted session is read from the UTS grant, not from the legacy keys this
 * restore used to inspect. A launch has no grant to rebuild cards from, so the
 * restore sees a signed-out scope and ends none.
 */
function readStoredContext(): Promise<SessionRestoreScope> {
  return Promise.resolve({ kind: 'signedOut' });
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
    // until a live card needs one: the restore reads it then.
    await restoreFollowedSessionCards(readStoredContext);
    return;
  }
  // The adoption names the stored account itself, so the read is shared with
  // the restore instead of repeated.
  const scope = await readStoredContext();
  await restoreFollowedSessionCards(() => Promise.resolve(scope));
  if (scope.kind !== 'account') {
    return;
  }
  adoptNativeActivity(snapshot, scope.ctx);
}
