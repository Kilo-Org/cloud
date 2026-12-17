import { and, eq, gt, inArray, notExists, sql, type SQL } from 'drizzle-orm';
import { auditClientId, writeAuditEvent, writeAuditEvents } from '../audit/write';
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
  matches: SQL | undefined,
  reason: RevokeReason,
  feedMode: FeedMode = 'credential'
) {
  if (!matches) return [];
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
    .returning({ id: family.id, accountId: family.accountId, amr: family.amr });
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

export type RevokedFirstPartyGrant = {
  id: string;
  accountId: string;
  deviceSessionId: string;
  parentGrantId: string | null;
  clientId: string;
  auditEnvironment: string | null;
  matched: boolean;
  needsFeed: boolean;
  deviceAmr: string[];
};

export async function revokeFirstPartyGrants(
  tx: UtsDb,
  matches: SQL | undefined,
  reason: RevokeReason,
  feedMode: FeedMode = 'credential'
): Promise<RevokedFirstPartyGrant[]> {
  if (!matches) return [];
  const grant = refreshGrants;
  const needsFeed =
    feedMode === 'credential'
      ? sql<boolean>`${gt(grant.idleExpiresAt, grantFeedCutoff)}`
      : sql<boolean>`true`;
  // Lock the matched parents in their own statement so a concurrent widget issuance that held
  // the parent lock commits before the recursive walk below takes its snapshot.
  const lockedParents = await tx.execute<{ id: string }>(sql`
    SELECT ${grant.id} AS id
    FROM ${grant}
    WHERE ${matches} AND ${grant.status} = 'active'
    ORDER BY ${grant.parentGrantId} NULLS FIRST, ${grant.id}
    FOR UPDATE
  `);
  const parentIds = lockedParents.rows.map(row => row.id);
  if (parentIds.length === 0) return [];
  const result = await tx.execute<{
    id: string;
    account_id: string;
    device_session_id: string;
    parent_grant_id: string | null;
    client_id: string;
    audit_environment: string | null;
    matched: boolean;
    needs_feed: boolean;
    device_amr: string[];
  }>(sql`
    WITH RECURSIVE matched AS (
      SELECT id FROM ${grant}
      WHERE ${grant.id} = ANY(${sql.param(parentIds)}::uuid[]) AND ${grant.status} = 'active'
    ),
    tree AS (
      SELECT id FROM matched
      UNION
      SELECT child.id
      FROM ${grant} AS child
      JOIN tree ON child.parent_grant_id = tree.id
      WHERE child.status = 'active'
    ),
    locked AS MATERIALIZED (
      SELECT grant_row.id AS id
      FROM ${grant} AS grant_row
      JOIN tree ON tree.id = grant_row.id
      ORDER BY grant_row.parent_grant_id NULLS FIRST, grant_row.id
      FOR UPDATE OF grant_row
    ),
    updated AS (
      UPDATE ${grant}
      SET status = 'revoked', revoked_at = now(), revoke_reason = ${reason}
      FROM locked
      WHERE ${grant.id} = locked.id AND ${grant.status} = 'active'
      RETURNING
        ${grant.id} AS id,
        ${grant.accountId} AS account_id,
        ${grant.deviceSessionId} AS device_session_id,
        ${grant.parentGrantId} AS parent_grant_id,
        ${grant.clientId} AS client_id,
        ${grant.auditEnvironment} AS audit_environment,
        (${grant.id} IN (SELECT id FROM matched)) AS matched,
        (${needsFeed}) AS needs_feed,
        coalesce(
          (SELECT ${deviceSessions.amr}::text[] FROM ${deviceSessions} WHERE ${deviceSessions.id} = ${grant.deviceSessionId}),
          ARRAY[]::text[]
        ) AS device_amr
    )
    SELECT * FROM updated
    ORDER BY parent_grant_id NULLS FIRST, id
  `);
  const rows: RevokedFirstPartyGrant[] = result.rows.map(row => ({
    id: row.id,
    accountId: row.account_id,
    deviceSessionId: row.device_session_id,
    parentGrantId: row.parent_grant_id,
    clientId: row.client_id,
    auditEnvironment: row.audit_environment,
    matched: row.matched,
    needsFeed: row.needs_feed,
    deviceAmr: row.device_amr,
  }));
  const feedIds = rows.filter(row => row.needsFeed).map(row => row.id);
  if (feedIds.length > 0) {
    await tx.execute(sql`INSERT INTO ${revocations} (kind, subject_id, feed_expires_at)
      SELECT 'grant', id, ${grantFeedExpiry}
      FROM unnest(${sql.param(feedIds)}::text[]) AS ids(id)
      ON CONFLICT (kind, subject_id) DO NOTHING`);
  }
  const revokedIds = new Set(rows.map(row => row.id));
  const cascaded = rows.filter(
    row =>
      row.parentGrantId !== null &&
      revokedIds.has(row.parentGrantId) &&
      row.auditEnvironment !== null
  );
  if (cascaded.length > 0) {
    const events = await Promise.all(
      cascaded.map(async row => ({
        environment: row.auditEnvironment as string,
        type: 'ai.kilo.uts.grant.revoked',
        classUid: 3002,
        activityId: 2,
        outcome: 'success',
        accountId: row.accountId,
        actor: { kind: 'system' as const, id: 'uts' },
        attributes: {
          clientId: await auditClientId(row.clientId),
          clientKind: 'first_party',
          grantId: row.id,
          parentGrantId: row.parentGrantId,
          reason,
        },
      }))
    );
    await writeAuditEvents(tx, events);
  }
  return rows;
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
  const revoked = { status: sql`'revoked'`, revokedAt: sql`now()`, revokeReason: reason };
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
