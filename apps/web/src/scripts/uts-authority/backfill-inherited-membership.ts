/**
 * One-time backfill of the effective-membership materialization for existing child organizations.
 *
 * Usage:
 *   UTS_WEB_AUTHORITY_MEMBERSHIP_BACKFILL=on pnpm --filter web script:run \
 *     uts-authority backfill-inherited-membership
 *
 * Default off: without the gate variable this script throws before writing. It is an operator
 * step, never scheduled. Idempotent: it re-enqueues the current effective role for every account a
 * live child inherits, and re-enqueues subjects whose earlier membership event dead-lettered before
 * their account existed at the receiver.
 *
 * Rollout gate: enabling `ORG_RESOURCE_TOKEN_ISSUER` requires a completed authority drain after
 * this run (the cron route reports `claimed=0` and `dead=0`). The script refuses while any
 * membership event is still dead-lettered, so a subject imported after the sweep is reconciled
 * before rollout rather than left without a child role.
 */
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { uts_web_authority_outbox } from '@kilocode/db/schema';
import {
  enqueueInheritedMembershipBackfill,
  enqueueSubjectMembershipReconciliation,
  webAuthorityEnabled,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';

const GATE = 'UTS_WEB_AUTHORITY_MEMBERSHIP_BACKFILL';

async function deadMembershipSubjects(): Promise<string[]> {
  const rows = await db
    .selectDistinct({ subject: uts_web_authority_outbox.subject })
    .from(uts_web_authority_outbox)
    .where(
      and(
        eq(uts_web_authority_outbox.kind, 'membership'),
        eq(uts_web_authority_outbox.dead_reason, 'membership_reconciliation_required')
      )
    )
    .orderBy(uts_web_authority_outbox.subject);
  return rows.map(row => row.subject);
}

async function membershipQueueDepth(): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::integer` })
    .from(uts_web_authority_outbox)
    .where(
      and(
        eq(uts_web_authority_outbox.kind, 'membership'),
        isNotNull(uts_web_authority_outbox.dead_reason)
      )
    );
  return row?.count ?? 0;
}

export async function run(): Promise<void> {
  if (process.env[GATE] !== 'on') {
    throw new Error(
      `Refusing to run: set ${GATE}=on to enqueue the inherited-membership backfill.`
    );
  }
  if (!webAuthorityEnabled()) {
    throw new Error(
      'Refusing to run: the web authority outbox is not enabled for this deployment.'
    );
  }

  const children = await db.transaction(tx => enqueueInheritedMembershipBackfill(tx));
  const subjects = await deadMembershipSubjects();
  for (const subject of subjects) {
    await db.transaction(tx => enqueueSubjectMembershipReconciliation(tx, subject));
  }
  if (subjects.length > 0) {
    // The re-enqueued reconciliation supersedes the dead events they replace.
    await db
      .delete(uts_web_authority_outbox)
      .where(
        and(
          eq(uts_web_authority_outbox.kind, 'membership'),
          isNotNull(uts_web_authority_outbox.dead_reason)
        )
      );
  }
  const stillDead = await membershipQueueDepth();
  if (stillDead > 0) {
    throw new Error(
      `Backfill enqueued ${children} child rosters and ${subjects.length} subject reconciliations, but ${stillDead} membership events remain dead-lettered. Resolve them before enabling ORG_RESOURCE_TOKEN_ISSUER.`
    );
  }
  console.log(
    `Backfill enqueued ${children} child rosters and ${subjects.length} subject reconciliations. ` +
      'Run the authority drain until claimed=0 and dead=0, then enable ORG_RESOURCE_TOKEN_ISSUER.'
  );
}
