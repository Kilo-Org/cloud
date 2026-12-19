import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { auditClientId, writeAuditEvents } from '../audit/write';
import type { UtsDb } from '../db/client';
import { deviceSessions, refreshGrants, revocations, thirdPartyGrantFamilies } from '../db/schema';
import { grantFeedExpiry } from '../revocation/entries';
import { grantFeedCutoff, thirdPartyFamilyFeedEligible } from './limits';

// The import role can end grants but cannot read credential evidence.
export type FeedMode = 'credential' | 'conservative';

/** Refuses a match-free revocation instead of widening it to every active grant. */
function requireMatch(matches: SQL | undefined): SQL {
  if (matches === undefined) throw new Error('grant revocation requires a match predicate');
  return matches;
}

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
  const match = requireMatch(matches);
  const family = thirdPartyGrantFamilies;
  const locked = tx
    .select({ id: family.id })
    .from(family)
    .where(and(match, eq(family.status, 'active')))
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

export type RevokedFirstPartyGrant = {
  id: string;
  accountId: string;
  clientId: string;
  deviceSessionId: string;
  parentGrantId: string | null;
  auditEnvironment: string | null;
};

export type RevokeFirstPartyOptions = {
  /** The match selects this single grant id, so a matched root cannot also be a standalone widget. */
  singleGrantId?: string;
};

export type FirstPartyRevocationResult = {
  /** Roots and standalone widgets revoked directly; the caller owns their grant-level audit. */
  direct: RevokedFirstPartyGrant[];
  /** Widgets ended by their root grant; the helper writes their parent-linked audit. */
  cascaded: RevokedFirstPartyGrant[];
};

/**
 * Revokes every active matching first-party grant in a constant number of statements:
 * root grants first (locked in id order), then all nested child widgets from a fresh
 * snapshot, then any standalone matching widgets and their descendants after locking their
 * parents. A single deferred revocation-feed insert runs after every update, audit and
 * device-session close so the global `revocation_feed_meta` singleton lock is acquired at
 * most once and held briefly.
 */
export async function revokeFirstPartyGrants(
  tx: UtsDb,
  matches: SQL | undefined,
  reason: RevokeReason,
  feedMode: FeedMode = 'credential',
  options: RevokeFirstPartyOptions = {}
): Promise<FirstPartyRevocationResult> {
  const match = requireMatch(matches);
  const revokeSet = sql`
    status = 'revoked',
    revoked_at = now(),
    revoke_reason = ${reason}::uts.revoke_reason`;
  const returning = sql`
    g.id AS "id",
    g.account_id AS "accountId",
    g.client_id AS "clientId",
    g.device_session_id AS "deviceSessionId",
    g.parent_grant_id AS "parentGrantId",
    g.audit_environment AS "auditEnvironment"`;

  const revokeDescendants = async (
    parentIds: readonly string[]
  ): Promise<RevokedFirstPartyGrant[]> =>
    (
      await tx.execute<RevokedFirstPartyGrant>(sql`
        WITH RECURSIVE descendants(id, depth, path) AS (
          SELECT id, 0, ARRAY[id] FROM ${refreshGrants}
          WHERE parent_grant_id = ANY(${sql.param(parentIds)}::uuid[])
            AND status = 'active'
          UNION ALL
          SELECT child.id, d.depth + 1, d.path || child.id
          FROM ${refreshGrants} AS child
          JOIN descendants AS d ON child.parent_grant_id = d.id
          WHERE child.status = 'active' AND NOT (child.id = ANY(d.path))
        ),
        descendant_depths AS (
          SELECT id, MAX(depth) AS depth
          FROM descendants
          GROUP BY id
        ),
        locked AS (
          SELECT rg.id
          FROM ${refreshGrants} AS rg
          JOIN descendant_depths AS d ON d.id = rg.id
          WHERE rg.status = 'active'
          ORDER BY d.depth, rg.id
          FOR UPDATE OF rg
        )
        UPDATE ${refreshGrants} AS g
        SET ${revokeSet}
        WHERE g.id IN (SELECT id FROM locked)
        RETURNING ${returning}`)
    ).rows;

  const roots = (
    await tx.execute<RevokedFirstPartyGrant>(sql`
      WITH locked AS (
        SELECT id FROM ${refreshGrants}
        WHERE ${match} AND status = 'active' AND parent_grant_id IS NULL
        ORDER BY id
        FOR UPDATE
      )
      UPDATE ${refreshGrants} AS g
      SET ${revokeSet}
      WHERE g.id IN (SELECT id FROM locked)
      RETURNING ${returning}`)
  ).rows;

  const children = roots.length === 0 ? [] : await revokeDescendants(roots.map(row => row.id));

  const matchedRoot =
    options.singleGrantId !== undefined && roots.some(row => row.id === options.singleGrantId);
  let widgets: RevokedFirstPartyGrant[] = [];
  let childWidgets: RevokedFirstPartyGrant[] = [];
  if (!matchedRoot) {
    await tx.execute(sql`
      SELECT id FROM ${refreshGrants}
      WHERE id IN (
        SELECT parent_grant_id FROM ${refreshGrants}
        WHERE ${match} AND status = 'active' AND parent_grant_id IS NOT NULL
      )
      ORDER BY id
      FOR NO KEY UPDATE`);

    widgets = (
      await tx.execute<RevokedFirstPartyGrant>(sql`
        WITH locked AS (
          SELECT id FROM ${refreshGrants}
          WHERE ${match} AND status = 'active' AND parent_grant_id IS NOT NULL
          ORDER BY id
          FOR UPDATE
        )
        UPDATE ${refreshGrants} AS g
        SET ${revokeSet}
        WHERE g.id IN (SELECT id FROM locked)
        RETURNING ${returning}`)
    ).rows;
    if (widgets.length > 0) childWidgets = await revokeDescendants(widgets.map(row => row.id));
  }

  const cascaded = [...children, ...childWidgets];
  const audited = cascaded.filter(row => row.auditEnvironment);
  if (audited.length > 0) {
    const events = await Promise.all(
      audited.map(async row => ({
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

  const all = [...roots, ...cascaded, ...widgets];
  const sessionIds = [...new Set(all.map(row => row.deviceSessionId))];
  if (sessionIds.length > 0) {
    await tx.execute(sql`
      WITH orphaned AS (
        SELECT ds.id FROM ${deviceSessions} AS ds
        WHERE ds.id = ANY(${sql.param(sessionIds)}::uuid[])
          AND ds.status = 'active'
          AND NOT EXISTS (
            SELECT 1 FROM ${refreshGrants} AS rg
            WHERE rg.device_session_id = ds.id AND rg.status = 'active'
          )
        ORDER BY ds.id
        FOR UPDATE
      )
      UPDATE ${deviceSessions} AS ds
      SET status = 'revoked', revoked_at = now(), revoke_reason = ${reason}::uts.revoke_reason
      WHERE ds.id IN (SELECT id FROM orphaned)`);
  }

  let feedIds: string[] = [];
  if (all.length > 0) {
    const allIds = all.map(row => row.id);
    feedIds =
      feedMode === 'conservative'
        ? allIds
        : (
            await tx.execute<{ id: string }>(sql`
              SELECT id FROM ${refreshGrants}
              WHERE id = ANY(${sql.param(allIds)}::uuid[])
                AND idle_expires_at > ${grantFeedCutoff}`)
          ).rows.map(row => row.id);
  }
  if (feedIds.length > 0) {
    await tx.execute(sql`INSERT INTO ${revocations} (kind, subject_id, feed_expires_at)
      SELECT 'grant', id, ${grantFeedExpiry}
      FROM unnest(${sql.param(feedIds)}::text[]) AS revoked(id)
      ON CONFLICT (kind, subject_id) DO NOTHING`);
  }

  return {
    direct: [...roots, ...widgets],
    cascaded,
  };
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
  const { direct } = await revokeFirstPartyGrants(
    tx,
    eq(refreshGrants.id, grantId),
    reason,
    feedMode,
    { singleGrantId: grantId }
  );
  return direct.find(row => row.id === grantId)?.accountId ?? null;
}
