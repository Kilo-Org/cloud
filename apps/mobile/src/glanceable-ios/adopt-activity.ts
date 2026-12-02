import { buildOpaqueScopeKey } from '@kilocode/app-shared/glanceable-agents-snapshot';
import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { getManagedAuthOwner } from '@/lib/auth/managed-owner';
// The adoption hands an update token straight to the delivery, and it runs from
// the root layout's import. The route group that would otherwise install the
// delivery is evaluated later, so without this side-effect import the token
// would reach the no-op delivery and the card would stay orphaned.
import '@/lib/glanceable/delivery-registration';
import { getLiveActivityEnabled } from '@/lib/glanceable/live-activity-switch';
import {
  getLastGlanceableSnapshot,
  isGlanceableRestoreSettled,
  isGlanceableRestoreUnavailable,
  restorePersistedGlanceable,
} from '@/lib/glanceable/persist';
import { readOrganizationForReconnect } from '@/lib/glanceable/scope';
import { iosSink, sweepStrayActivities } from './ios-sink';
import { restoreFollowedSessionCards, type SessionRestoreScope } from './session-follow-restore';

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
 * Bind a Live Activity this process did not start.
 *
 * A push-to-start raises the card with no JavaScript running, and iOS then
 * grants the app background run time. The card's update token reaches the
 * server only once something reads the native instance, so until this runs the
 * server can neither update nor end that card — it can only raise another one,
 * and the Lock Screen collects frozen duplicates.
 *
 * Launch and foreground can discover cards before auth finishes restoring.
 * Reconciliation waits for the confirmed managed owner, so an inconclusive
 * read cannot end a card. The owner subscription retries when auth settles.
 */
export async function adoptPushStartedActivity(): Promise<void> {
  await restorePersistedGlanceable();
  await reconcileManagedActivities();
}
