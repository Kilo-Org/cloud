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
  ids: readonly string[],
  feedOut?: string[]
): Promise<void> {
  if (ids.length === 0) return;
  const family = thirdPartyGrantFamilies;
  if (feedOut) {
    const { rows } = await tx.execute<{ id: string }>(sql`
      SELECT ${family.id}::text AS id
      FROM ${family}
      WHERE ${family.id} = ANY(${sql.param(ids)}::uuid[]) AND ${thirdPartyFamilyFeedEligible(tx)}`);
    for (const row of rows) feedOut.push(row.id);
    return;
  }
  await tx.execute(sql`INSERT INTO ${revocations} (kind, subject_id, feed_expires_at)
    SELECT 'third_party_family', ${family.id}::text, ${grantFeedExpiry}
    FROM ${family}
    WHERE ${family.id} = ANY(${sql.param(ids)}::uuid[]) AND ${thirdPartyFamilyFeedEligible(tx)}
    ON CONFLICT (kind, subject_id) DO NOTHING`);
}

type RevokeReason = NonNullable<typeof refreshGrants.$inferSelect.revokeReason>;

export type FirstPartyGrantRevocation = {
  id: string;
  accountId: string;
  root: boolean;
  sessionAmr: string[];
};

export async function revokeFirstPartyGrants(
  tx: UtsDb,
  matches: SQL,
  reason: RevokeReason,
  feedMode: FeedMode = 'credential',
  feedOut?: string[]
): Promise<FirstPartyGrantRevocation[]> {
  const g = refreshGrants;
  const d = deviceSessions;
  const { rows } = await tx.execute<{
    id: string;
    parent_grant_id: string | null;
    account_id: string;
    client_id: string;
    audit_environment: string | null;
    device_session_id: string;
    matched: boolean;
    session_amr: string[] | null;
  }>(sql`
    WITH RECURSIVE seeds AS (
      SELECT ${g.id}
      FROM ${g}
      WHERE ${g.status} = 'active' AND (${matches})
    ), tree AS (
      SELECT id FROM seeds
      UNION
      SELECT child.id
      FROM ${g} AS child
      JOIN tree ON child.parent_grant_id = tree.id
      WHERE child.status = 'active'
    ), targets AS (
      SELECT
        grant_row.id,
        grant_row.parent_grant_id,
        grant_row.account_id,
        grant_row.client_id,
        grant_row.audit_environment,
        grant_row.device_session_id,
        grant_row.id IN (SELECT id FROM seeds) AS matched,
        session.amr::text[] AS session_amr
      FROM ${g} AS grant_row
      JOIN tree ON tree.id = grant_row.id
      LEFT JOIN ${d} AS session ON session.id = grant_row.device_session_id
      WHERE grant_row.status = 'active'
      ORDER BY grant_row.parent_grant_id NULLS FIRST, grant_row.id
      FOR NO KEY UPDATE OF grant_row
    )
    UPDATE ${g} AS target
    SET status = 'revoked', revoked_at = now(), revoke_reason = ${reason}
    FROM targets
    WHERE target.id = targets.id AND target.status = 'active'
    RETURNING
      target.id,
      targets.parent_grant_id,
      targets.account_id,
      targets.client_id,
      targets.audit_environment,
      targets.device_session_id,
      targets.matched,
      targets.session_amr
  `);
  if (rows.length === 0) return [];
  const ended = new Set(rows.map(row => row.id));
  const seeds = new Set(rows.filter(row => row.matched).map(row => row.id));
  const cascaded = rows.filter(
    row =>
      row.parent_grant_id !== null &&
      row.audit_environment !== null &&
      ended.has(row.parent_grant_id)
  );
  if (cascaded.length !== 0) {
    await writeAuditEvents(
      tx,
      await Promise.all(
        cascaded.map(async row => ({
          environment: row.audit_environment as string,
          accountId: row.account_id,
          type: 'ai.kilo.uts.grant.revoked',
          classUid: 3002,
          activityId: 2,
          outcome: 'success',
          actor: { kind: 'system' as const, id: 'uts' },
          attributes: {
            clientId: await auditClientId(row.client_id),
            clientKind: 'first_party',
            grantId: row.id,
            parentGrantId: row.parent_grant_id,
            reason,
          },
        }))
      )
    );
  }
  const sessions = [...new Set(rows.map(row => row.device_session_id))];
  if (sessions.length !== 0) {
    await tx.execute(sql`
      UPDATE ${d} AS session
      SET status = 'revoked', revoked_at = now(), revoke_reason = ${reason}
      WHERE session.id = ANY(${sql.param(sessions)}::uuid[])
        AND session.status = 'active'
        AND NOT EXISTS (
          SELECT 1
          FROM ${g} AS active_grant
          WHERE active_grant.device_session_id = session.id AND active_grant.status = 'active'
        )
    `);
  }
  let feed: string[];
  if (feedMode === 'conservative') {
    feed = rows.map(row => row.id);
  } else {
    // Read the credential evidence only after a matching grant was found, so a role without
    // SELECT on idle_expires_at (such as uts_import) can still run a no-op revocation.
    const { rows: live } = await tx.execute<{ id: string }>(sql`
      SELECT id FROM ${g}
      WHERE id = ANY(${sql.param(rows.map(row => row.id))}::uuid[])
        AND idle_expires_at > ${grantFeedCutoff}
    `);
    feed = live.map(row => row.id);
  }
  if (feedOut) feedOut.push(...feed);
  else if (feed.length !== 0) {
    await tx.execute(sql`
      INSERT INTO ${revocations} (kind, subject_id, feed_expires_at)
      SELECT 'grant', id, ${grantFeedExpiry}
      FROM unnest(${sql.param(feed)}::text[]) AS ids(id)
      ON CONFLICT (kind, subject_id) DO NOTHING
    `);
  }
  return rows.map(row => ({
    id: row.id,
    accountId: row.account_id,
    root: row.matched && (row.parent_grant_id === null || !seeds.has(row.parent_grant_id)),
    sessionAmr: row.session_amr ?? [],
  }));
}

export async function revokeThirdPartyFamilies(
  tx: UtsDb,
  matches: SQL,
  reason: RevokeReason,
  feedMode: FeedMode = 'credential',
  feedOut?: string[]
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
    .returning({ id: family.id, accountId: family.accountId, amr: family.amr });
  const ids = ended.map(row => row.id);
  if (feedMode === 'credential') {
    // Update first so an in-flight redemption that held a family lock is visible to this read.
    await recordThirdPartyFamilyRevocations(tx, ids, feedOut);
  } else if (feedOut) {
    feedOut.push(...ids);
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
