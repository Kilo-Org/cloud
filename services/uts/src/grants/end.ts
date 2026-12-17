import { and, eq, gt, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { auditClientId, writeAuditEvents } from '../audit/write';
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

/**
 * Revokes every active first-party grant matching `matches` in a constant number of statements.
 * Roots lock and update first, then parents of directly matched children lock before those
 * children, and active child widgets of newly revoked roots are revoked in a later statement so
 * READ COMMITTED observes a widget committed by a concurrent exchange that held the parent lock.
 */
export async function revokeFirstPartyGrants(
  tx: UtsDb,
  matches: SQL | undefined,
  reason: RevokeReason,
  feedMode: FeedMode = 'credential'
) {
  const revoked = { status: sql`'revoked'`, revokedAt: sql`now()`, revokeReason: reason };
  const needsFeed: SQL<boolean> =
    feedMode === 'credential'
      ? sql<boolean>`${gt(refreshGrants.idleExpiresAt, grantFeedCutoff)}`
      : sql<boolean>`true`;
  const returned = {
    id: refreshGrants.id,
    accountId: refreshGrants.accountId,
    deviceSessionId: refreshGrants.deviceSessionId,
    needsFeed,
  };

  const rootsLocked = await tx
    .select({ id: refreshGrants.id })
    .from(refreshGrants)
    .where(and(matches, eq(refreshGrants.status, 'active'), isNull(refreshGrants.parentGrantId)))
    .orderBy(refreshGrants.id)
    .for('update');
  const roots =
    rootsLocked.length === 0
      ? []
      : await tx
          .update(refreshGrants)
          .set(revoked)
          .where(
            and(
              inArray(
                refreshGrants.id,
                rootsLocked.map(row => row.id)
              ),
              eq(refreshGrants.status, 'active')
            )
          )
          .returning(returned);
  const rootIds = roots.map(row => row.id);
  const rootIdSet = new Set(rootIds);

  const matchedChildren = await tx
    .select({ id: refreshGrants.id, parentGrantId: refreshGrants.parentGrantId })
    .from(refreshGrants)
    .where(and(matches, eq(refreshGrants.status, 'active'), isNotNull(refreshGrants.parentGrantId)))
    .orderBy(refreshGrants.id);
  const directChildren = matchedChildren.filter(
    row => row.parentGrantId !== null && !rootIdSet.has(row.parentGrantId)
  );
  const parentIds = [...new Set(directChildren.map(row => row.parentGrantId as string))].sort();
  if (parentIds.length > 0) {
    await tx
      .select({ id: refreshGrants.id })
      .from(refreshGrants)
      .where(inArray(refreshGrants.id, parentIds))
      .orderBy(refreshGrants.id)
      .for('no key update');
  }
  let direct: Array<{
    id: string;
    accountId: string;
    deviceSessionId: string;
    needsFeed: boolean;
  }> = [];
  if (directChildren.length > 0) {
    const childrenLocked = await tx
      .select({ id: refreshGrants.id })
      .from(refreshGrants)
      .where(
        and(
          inArray(
            refreshGrants.id,
            directChildren.map(row => row.id)
          ),
          eq(refreshGrants.status, 'active')
        )
      )
      .orderBy(refreshGrants.id)
      .for('update');
    if (childrenLocked.length > 0) {
      direct = await tx
        .update(refreshGrants)
        .set(revoked)
        .where(
          and(
            inArray(
              refreshGrants.id,
              childrenLocked.map(row => row.id)
            ),
            eq(refreshGrants.status, 'active')
          )
        )
        .returning(returned);
    }
  }

  let cascade: Array<{
    id: string;
    accountId: string;
    deviceSessionId: string;
    clientId: string;
    parentGrantId: string | null;
    auditEnvironment: string | null;
    needsFeed: boolean;
  }> = [];
  if (rootIds.length > 0) {
    const cascadeLocked = await tx
      .select({ id: refreshGrants.id })
      .from(refreshGrants)
      .where(and(inArray(refreshGrants.parentGrantId, rootIds), eq(refreshGrants.status, 'active')))
      .orderBy(refreshGrants.id)
      .for('update');
    if (cascadeLocked.length > 0) {
      cascade = await tx
        .update(refreshGrants)
        .set(revoked)
        .where(
          and(
            inArray(
              refreshGrants.id,
              cascadeLocked.map(row => row.id)
            ),
            eq(refreshGrants.status, 'active')
          )
        )
        .returning({
          ...returned,
          clientId: refreshGrants.clientId,
          parentGrantId: refreshGrants.parentGrantId,
          auditEnvironment: refreshGrants.auditEnvironment,
        });
    }
  }

  const audited = cascade.filter(row => row.auditEnvironment !== null);
  if (audited.length > 0) {
    const clientIds = new Map<string, string>();
    await Promise.all(
      [...new Set(audited.map(row => row.clientId))].map(async clientId => {
        clientIds.set(clientId, await auditClientId(clientId));
      })
    );
    await writeAuditEvents(
      tx,
      audited.map(row => ({
        environment: row.auditEnvironment as string,
        type: 'ai.kilo.uts.grant.revoked',
        classUid: 3002,
        activityId: 2,
        outcome: 'success',
        accountId: row.accountId,
        actor: { kind: 'system', id: 'uts' },
        attributes: {
          clientId: clientIds.get(row.clientId) ?? row.clientId,
          clientKind: 'first_party',
          grantId: row.id,
          parentGrantId: row.parentGrantId,
          reason,
        },
      }))
    );
  }

  const ended = [...roots, ...direct, ...cascade];
  const sessionIds = [...new Set(ended.map(row => row.deviceSessionId))].sort();
  if (sessionIds.length > 0) {
    await tx.execute(sql`
      WITH candidates AS (
        SELECT id FROM ${deviceSessions}
        WHERE id = ANY(${sql.param(sessionIds)}::uuid[])
          AND status = 'active'
          AND NOT EXISTS (
            SELECT 1 FROM ${refreshGrants} rg
            WHERE rg.device_session_id = ${deviceSessions}.id
              AND rg.status = 'active'
          )
        ORDER BY id
        FOR UPDATE
      )
      UPDATE ${deviceSessions}
      SET status = 'revoked', revoked_at = now(), revoke_reason = ${reason}
      FROM candidates
      WHERE ${deviceSessions}.id = candidates.id
    `);
  }

  const feedIds = ended
    .filter(row => row.needsFeed)
    .map(row => row.id)
    .sort();
  if (feedIds.length > 0) {
    await tx.execute(sql`INSERT INTO ${revocations} (kind, subject_id, feed_expires_at)
      SELECT 'grant', revoked.id, ${grantFeedExpiry}
      FROM unnest(${sql.param(feedIds)}::text[]) AS revoked(id)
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
  const [ended] = await revokeFirstPartyGrants(tx, eq(refreshGrants.id, grantId), reason, feedMode);
  return ended?.accountId ?? null;
}
