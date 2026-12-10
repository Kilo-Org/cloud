import { and, eq, gt, notExists, sql } from 'drizzle-orm';
import { auditClientId, writeAuditEvent } from '../audit/write';
import type { UtsDb } from '../db/client';
import { deviceSessions, refreshGrants, revocations, thirdPartyGrantFamilies } from '../db/schema';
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
    SELECT 'third_party_family', ${family.id}::text, now() + interval '20 minutes'
    FROM ${family}
    WHERE ${family.id} = ANY(${sql.param(ids)}::uuid[]) AND ${thirdPartyFamilyFeedEligible(tx)}
    ON CONFLICT (kind, subject_id) DO NOTHING`);
}

export async function endGrant(
  tx: UtsDb,
  kind: 'first_party' | 'third_party',
  grantId: string,
  reason: NonNullable<typeof refreshGrants.$inferSelect.revokeReason>,
  feedMode: FeedMode = 'credential'
): Promise<string | null> {
  const revoked = { status: sql`'revoked'`, revokedAt: sql`now()`, revokeReason: reason };
  let accountId: string;
  let needsFeed: boolean;
  if (kind === 'first_party') {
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
    accountId = ended.accountId;
    needsFeed = ended.needsFeed;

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
  } else {
    const [ended] = await tx
      .update(thirdPartyGrantFamilies)
      .set(revoked)
      .where(
        and(eq(thirdPartyGrantFamilies.id, grantId), eq(thirdPartyGrantFamilies.status, 'active'))
      )
      .returning({ accountId: thirdPartyGrantFamilies.accountId });
    if (!ended) return null;
    accountId = ended.accountId;
    if (feedMode === 'credential') {
      // Read after updating the family: a redemption that held its row lock is visible now.
      await recordThirdPartyFamilyRevocations(tx, [grantId]);
      return accountId;
    }
    needsFeed = true;
  }
  if (!needsFeed) return accountId;
  const feedKind = kind === 'first_party' ? 'grant' : 'third_party_family';
  await tx.execute(sql`INSERT INTO ${revocations} (kind, subject_id, feed_expires_at)
    VALUES (${feedKind}, ${grantId}, now() + interval '20 minutes') ON CONFLICT (kind, subject_id) DO NOTHING`);
  return accountId;
}
