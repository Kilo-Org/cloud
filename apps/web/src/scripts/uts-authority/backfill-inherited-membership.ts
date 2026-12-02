/**
 * One-time backfill of the effective-membership materialization for existing child organizations.
 *
 * Usage:
 *   UTS_WEB_AUTHORITY_MEMBERSHIP_BACKFILL=on pnpm --filter web script:run \
 *     uts-authority backfill-inherited-membership
 *
 * Default off: without the gate variable this script exits without writing. It is an operator
 * step, never scheduled. Idempotent: it re-enqueues the current effective role for every account a
 * child's inheritance touches, and the outbox delivers those state syncs like any membership change.
 * Requires the web authority outbox to be enabled for the deployment.
 */
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  enqueueInheritedMembershipBackfill,
  webAuthorityEnabled,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';

const GATE = 'UTS_WEB_AUTHORITY_MEMBERSHIP_BACKFILL';

async function main() {
  if (process.env[GATE] !== 'on') {
    console.error(`Refusing to run: set ${GATE}=on to enqueue the inherited-membership backfill.`);
    process.exitCode = 1;
    return;
  }
  if (!webAuthorityEnabled()) {
    console.error('Refusing to run: the web authority outbox is not enabled for this deployment.');
    process.exitCode = 1;
    return;
  }
  const children = await db.transaction(tx => enqueueInheritedMembershipBackfill(tx));
  console.log(`Enqueued inherited-membership events for ${children} child organizations.`);
}

void main();
