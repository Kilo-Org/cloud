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

type LockedFirstPartyGrant = RevokedFirstPartyGrant & {
  needsUpdate: boolean;
  isDirect: boolean;
};

/**
 * Revokes every active matching first-party grant in a constant number of statements.
 * Every matching grant, its ancestors and its active descendants are locked first in one
 * canonical root-first `(depth, id)` order with `FOR UPDATE`, so an in-flight widget exchange
 * or child insert on any of those rows commits before the plan reads a fresh snapshot, child
 * inserts cannot slip in after it, and concurrent cascades cannot deadlock across nesting
 * levels. A single deferred revocation-feed insert runs after every update, audit and
 * device-session close so the global `revocation_feed_meta` singleton lock is acquired at most
 * once and held briefly.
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

  // Wait for in-flight exchanges or child inserts on the matching trees and lock every target
  // row in canonical order before the fresh plan statement below takes its snapshot.
  await tx.execute(sql`
    WITH RECURSIVE
    matched AS (
      SELECT id, parent_grant_id FROM ${refreshGrants}
      WHERE ${match} AND status = 'active'
    ),
    ancestors(id, parent_grant_id, path) AS (
      SELECT m.id, m.parent_grant_id, ARRAY[m.id]
      FROM matched AS m
      UNION ALL
      SELECT parent.id, parent.parent_grant_id, ancestors.path || parent.id
      FROM ancestors
      JOIN ${refreshGrants} AS parent ON parent.id = ancestors.parent_grant_id
      WHERE ancestors.parent_grant_id IS NOT NULL
        AND NOT (parent.id = ANY(ancestors.path))
    ),
    descendants(id, parent_grant_id, path) AS (
      SELECT m.id, m.parent_grant_id, ARRAY[m.id]
      FROM matched AS m
      UNION ALL
      SELECT child.id, child.parent_grant_id, descendants.path || child.id
      FROM descendants
      JOIN ${refreshGrants} AS child ON child.parent_grant_id = descendants.id
      WHERE child.status = 'active'
        AND NOT (child.id = ANY(descendants.path))
    ),
    lock_ids AS (
      SELECT id FROM ancestors
      UNION
      SELECT id FROM descendants
    ),
    tree(id, depth, path) AS (
      SELECT root.id, 0, ARRAY[root.id]
      FROM ${refreshGrants} AS root
      WHERE root.parent_grant_id IS NULL
        AND root.id IN (SELECT id FROM lock_ids)
      UNION ALL
      SELECT child.id, tree.depth + 1, tree.path || child.id
      FROM tree
      JOIN ${refreshGrants} AS child ON child.parent_grant_id = tree.id
      WHERE child.id IN (SELECT id FROM lock_ids)
        AND NOT (child.id = ANY(tree.path))
    )
    SELECT g.id
    FROM tree
    JOIN ${refreshGrants} AS g ON g.id = tree.id
    ORDER BY tree.depth, g.id
    FOR UPDATE OF g`);

  const locked = (
    await tx.execute<LockedFirstPartyGrant>(sql`
      WITH RECURSIVE
      matched AS (
        SELECT id, parent_grant_id FROM ${refreshGrants}
        WHERE ${match} AND status = 'active'
      ),
      matched_roots AS (
        SELECT id FROM matched WHERE parent_grant_id IS NULL
      ),
      root_tree(id, depth, is_direct, path) AS (
        SELECT root.id, 0, true, ARRAY[root.id]
        FROM matched_roots AS root
        UNION ALL
        SELECT child.id, tree.depth + 1, false, tree.path || child.id
        FROM root_tree AS tree
        JOIN ${refreshGrants} AS child ON child.parent_grant_id = tree.id
        WHERE child.status = 'active' AND NOT (child.id = ANY(tree.path))
      ),
      widget_candidates AS (
        SELECT m.id, m.parent_grant_id
        FROM matched AS m
        WHERE m.parent_grant_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM matched_roots AS root
            WHERE root.id = ${sql.param(options.singleGrantId ?? null)}::uuid
          )
          AND NOT EXISTS (SELECT 1 FROM root_tree AS tree WHERE tree.id = m.id)
      ),
      ancestors(start_id, id, parent_grant_id, steps, path) AS (
        SELECT w.id, parent.id, parent.parent_grant_id, 1, ARRAY[parent.id]
        FROM widget_candidates AS w
        JOIN ${refreshGrants} AS parent ON parent.id = w.parent_grant_id
        UNION ALL
        SELECT a.start_id, next.id, next.parent_grant_id, a.steps + 1, a.path || next.id
        FROM ancestors AS a
        JOIN ${refreshGrants} AS next ON next.id = a.parent_grant_id
        WHERE a.parent_grant_id IS NOT NULL AND NOT (next.id = ANY(a.path))
      ),
      widget_seeds AS (
        SELECT w.id, w.parent_grant_id, COALESCE(MAX(a.steps), 0) AS depth
        FROM widget_candidates AS w
        LEFT JOIN ancestors AS a ON a.start_id = w.id
        GROUP BY w.id, w.parent_grant_id
      ),
      widget_tree(id, depth, is_direct, path) AS (
        SELECT w.id, w.depth, true, ARRAY[w.id]
        FROM widget_seeds AS w
        UNION ALL
        SELECT child.id, tree.depth + 1, false, tree.path || child.id
        FROM widget_tree AS tree
        JOIN ${refreshGrants} AS child ON child.parent_grant_id = tree.id
        WHERE child.status = 'active' AND NOT (child.id = ANY(tree.path))
      ),
      lock_nodes AS (
        SELECT id, MAX(depth) AS depth,
          bool_or(needs_update) AS needs_update,
          bool_or(is_direct) AS is_direct
        FROM (
          SELECT id, depth, true AS needs_update, is_direct FROM root_tree
          UNION ALL
          SELECT id, depth, true AS needs_update, is_direct FROM widget_tree
          UNION ALL
          SELECT parent.id, w.depth - 1 AS depth, false AS needs_update,
            false AS is_direct
          FROM widget_seeds AS w
          JOIN ${refreshGrants} AS parent ON parent.id = w.parent_grant_id
        ) AS candidates
        GROUP BY id
      ),
      locked AS (
        SELECT
          g.id AS id,
          g.account_id AS "accountId",
          g.client_id AS "clientId",
          g.device_session_id AS "deviceSessionId",
          g.parent_grant_id AS "parentGrantId",
          g.audit_environment AS "auditEnvironment",
          l.depth AS depth,
          l.needs_update AS "needsUpdate",
          l.is_direct AS "isDirect"
        FROM lock_nodes AS l
        JOIN ${refreshGrants} AS g ON g.id = l.id
        WHERE NOT l.needs_update OR g.status = 'active'
        ORDER BY l.depth, l.id
        FOR UPDATE OF g
      )
      SELECT id, "accountId", "clientId", "deviceSessionId", "parentGrantId",
        "auditEnvironment", "needsUpdate", "isDirect"
      FROM locked
      ORDER BY depth, id`)
  ).rows;

  const targets: RevokedFirstPartyGrant[] = [];
  const direct: RevokedFirstPartyGrant[] = [];
  const cascaded: RevokedFirstPartyGrant[] = [];
  for (const row of locked) {
    if (!row.needsUpdate) continue;
    const grant: RevokedFirstPartyGrant = {
      id: row.id,
      accountId: row.accountId,
      clientId: row.clientId,
      deviceSessionId: row.deviceSessionId,
      parentGrantId: row.parentGrantId,
      auditEnvironment: row.auditEnvironment,
    };
    targets.push(grant);
    (row.isDirect ? direct : cascaded).push(grant);
  }

  if (targets.length > 0) {
    await tx.execute(sql`
      UPDATE ${refreshGrants} AS g
      SET ${revokeSet}
      WHERE g.id = ANY(${sql.param(targets.map(row => row.id))}::uuid[])
        AND g.status = 'active'`);
  }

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

  const sessionIds = [...new Set(targets.map(row => row.deviceSessionId))];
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
  if (targets.length > 0) {
    const allIds = targets.map(row => row.id);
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

  return { direct, cascaded };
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
