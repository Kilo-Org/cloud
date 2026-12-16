import { and, eq, gt, inArray, notExists, sql, type SQL } from 'drizzle-orm';
import { auditClientId, writeAuditEvent } from '../audit/write';
import type { UtsDb } from '../db/client';
import { deviceSessions, refreshGrants, revocations, thirdPartyGrantFamilies } from '../db/schema';
import { grantFeedExpiry } from '../revocation/entries';
import { grantFeedCutoff, thirdPartyFamilyFeedEligible } from './limits';

// The import role can end grants but cannot read credential evidence.
export type FeedMode = 'credential' | 'conservative';

export async function recordThirdPartyFamilyRevocations(
  tx: UtsDb,
  ids: readonly string[]
): Promise<void> {
  if (ids.length === 0) return;
  const family = thirdPartyGrantFamilies;
  await tx.execute(sql`INSERT INTO ${revocations} (kind, subject_id, feed_expires_at)
    SELECT 'third_party_family', ${family.id}::text, ${grantFeedExpiry}
    FROM ${family}
    WHERE ${family.id} = ANY(${sql.param(ids)}::uuid[]) AND ${thirdPartyFamilyFeedEligible(tx)}
    ON CONFLICT (kind, subject_id) DO NOTHING`);
}

type RevokeReason = NonNullable<typeof refreshGrants.$inferSelect.revokeReason>;

export async function revokeThirdPartyFamilies(
  tx: UtsDb,
  matches: SQL,
  reason: RevokeReason,
  feedMode: FeedMode = 'credential'
) {
  const family = thirdPartyGrantFamilies;
  const locked = tx
    .select({ id: family.id })
    .from(family)
    .where(and(matches, eq(family.status, 'active')))
    .orderBy(family.id)
    .for('update');
  const ended = await tx
    .update(family)
    .set({ status: 'revoked', revokedAt: sql`now()`, revokeReason: reason })
    .where(inArray(family.id, locked))
    .returning({ id: family.id, accountId: family.accountId });
  const ids = ended.map(row => row.id);
  if (feedMode === 'credential') {
    // Update first so an in-flight redemption that held a family lock is visible to this read.
    await recordThirdPartyFamilyRevocations(tx, ids);
  } else if (ids.length > 0) {
    await tx.execute(sql`INSERT INTO ${revocations} (kind, subject_id, feed_expires_at)
      SELECT 'third_party_family', id, ${grantFeedExpiry}
      FROM unnest(${sql.param(ids)}::text[]) AS revoked(id)
      ON CONFLICT (kind, subject_id) DO NOTHING`);
  }
  return ended;
}

export async function endGrant(
  tx: UtsDb,
  kind: 'first_party' | 'third_party',
  grantId: string,
  reason: RevokeReason,
  feedMode: FeedMode = 'credential'
): Promise<string | null> {
  if (kind === 'third_party') {
    const [ended] = await revokeThirdPartyFamilies(
      tx,
      eq(thirdPartyGrantFamilies.id, grantId),
      reason,
      feedMode
    );
    return ended?.accountId ?? null;
  }
  const revoked = { status: sql`'revoked'`, revokedAt: sql`now()`, revokeReason: reason };
  const [grant] = await tx
    .select({ parent: refreshGrants.parentGrantId })
    .from(refreshGrants)
    .where(eq(refreshGrants.id, grantId));
  if (grant?.parent) {
    await tx
      .select({ id: refreshGrants.id })
      .from(refreshGrants)
      .where(eq(refreshGrants.id, grant.parent))
      .for('no key update');
  }
  const [ended] = await tx
    .update(refreshGrants)
    .set(revoked)
    .where(and(eq(refreshGrants.id, grantId), eq(refreshGrants.status, 'active')))
    .returning({
      accountId: refreshGrants.accountId,
      sessionId: refreshGrants.deviceSessionId,
      needsFeed:
        feedMode === 'credential'
          ? sql<boolean>`${gt(refreshGrants.idleExpiresAt, grantFeedCutoff)}`
          : sql<boolean>`true`,
    });
  if (!ended) return null;

  const [widget] = await tx
    .select({
      id: refreshGrants.id,
      accountId: refreshGrants.accountId,
      clientId: refreshGrants.clientId,
      environment: refreshGrants.auditEnvironment,
    })
    .from(refreshGrants)
    .where(and(eq(refreshGrants.parentGrantId, grantId), eq(refreshGrants.status, 'active')));
  if (
    widget?.environment &&
    (await endGrant(tx, 'first_party', widget.id, reason, feedMode)) !== null
  ) {
    await writeAuditEvent(tx, {
      environment: widget.environment,
      type: 'ai.kilo.uts.grant.revoked',
      classUid: 3002,
      activityId: 2,
      outcome: 'success',
      accountId: widget.accountId,
      actor: { kind: 'system', id: 'uts' },
      attributes: {
        clientId: await auditClientId(widget.clientId),
        clientKind: 'first_party',
        grantId: widget.id,
        parentGrantId: grantId,
        reason,
      },
    });
  }
  await tx
    .update(deviceSessions)
    .set(revoked)
    .where(
      and(
        eq(deviceSessions.id, ended.sessionId),
        eq(deviceSessions.status, 'active'),
        notExists(
          tx
            .select({ id: refreshGrants.id })
            .from(refreshGrants)
            .where(
              and(
                eq(refreshGrants.deviceSessionId, ended.sessionId),
                eq(refreshGrants.status, 'active')
              )
            )
        )
      )
    );
  if (ended.needsFeed) {
    await tx.execute(sql`INSERT INTO ${revocations} (kind, subject_id, feed_expires_at)
      VALUES ('grant', ${grantId}, ${grantFeedExpiry}) ON CONFLICT (kind, subject_id) DO NOTHING`);
  }
  return ended.accountId;
}
