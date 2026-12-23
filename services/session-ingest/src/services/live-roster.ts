import type { WorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2, organizations } from '@kilocode/db/schema';
import { activeOrganizationAccessSql } from '@kilocode/worker-utils';
import { and, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { InterruptTarget } from '../types/tenant-roster';

const sessionAlias = alias(cli_sessions_v2, 's');

/**
 * A heartbeat is sent at least every 10 s. Three missed beats bound how long a
 * crashed socket keeps a claim live; a stale close or a lost membership cannot
 * extend it.
 */
export const LIVE_ROSTER_LEASE_MS = 30_000;

/** The exact tenant a socket was admitted for: personal (`null`) or one organization. */
export type LiveRosterTenant = { organizationId: string | null };

export type ClaimLiveRosterParams = LiveRosterTenant & {
  /** Authenticated owner of the socket. */
  kiloUserId: string;
  /** Server-issued incarnation of the socket; never a client-supplied id. */
  incarnation: string;
  sessionIds: readonly string[];
  /**
   * Claims this incarnation no longer advertises. Released in the same statement
   * as the claims below; a session named in both lists is claimed, not released.
   */
  releaseSessionIds?: readonly string[];
  /**
   * The verified grant's expiry. The lease never outlives it, so a revoked or
   * expired credential cannot keep ownership alive past its own bound.
   */
  leaseUntil?: Date;
};

export type ClaimLiveRosterResult = {
  /** Sessions and exact fences this incarnation now holds. */
  claimed: readonly { sessionId: string; fence: string }[];
  /**
   * Sessions the writer did not claim: unknown, another owner's, an exact-tenant
   * mismatch, a lost organization membership, or a different live socket.
   */
  refused: readonly string[];
};

/**
 * Claim (or renew) the sessions one verified tenant socket advertises in the
 * existing authoritative session row.
 *
 * The row is the only source of owner, tenant and lineage: the claim verifies
 * the owner, the exact tenant and a live membership in one set-based update, so
 * a frame can never register a session the caller cannot read. The claim records
 * the row's current fence; a later owner, tenant or lineage change re-mints that
 * fence (trigger) and the claim stops being live evidence without a heartbeat.
 *
 * A different socket's unexpired claim is not stolen: the new incarnation is
 * refused until the lease ends. The same incarnation renews idempotently.
 */
export async function claimLiveRoster(
  db: WorkerDb,
  params: ClaimLiveRosterParams
): Promise<ClaimLiveRosterResult> {
  const claimIds = [...new Set(params.sessionIds)];
  const claimSet = new Set(claimIds);
  const releaseIds = [...new Set(params.releaseSessionIds ?? [])].filter(
    sessionId => !claimSet.has(sessionId)
  );
  if (claimIds.length === 0 && releaseIds.length === 0) return { claimed: [], refused: [] };

  const tenantFilter =
    params.organizationId === null
      ? sql`s.organization_id IS NULL`
      : sql`s.organization_id = ${params.organizationId}`;
  const memberFilter = activeOrganizationAccessSql(
    // The CTE aliases the session table as `s` so the join can stay local.
    sessionAlias.organization_id,
    params.kiloUserId
  );
  const leaseAllows =
    params.leaseUntil === undefined ? sql`true` : sql`${params.leaseUntil} > now()`;
  const leaseExpiry =
    params.leaseUntil === undefined
      ? sql`now() + (${LIVE_ROSTER_LEASE_MS} * interval '1 millisecond')`
      : sql`least(now() + (${LIVE_ROSTER_LEASE_MS} * interval '1 millisecond'), ${params.leaseUntil})`;

  // One statement locks the candidates in a deterministic order before reading
  // their state, so a concurrent heartbeat cannot steal a live claim or record a
  // stale fence, and reissue, claim and release share a single UPDATE. The
  // Worker transaction bounds keep the row-lock wait finite.
  // Session ID lists are bound once as arrays and expanded once in the
  // `requested` CTE, so the statement stays small regardless of roster size.
  const result = await db.transaction(tx =>
    tx.execute<{
      sessionId: string;
      fence: string;
      incarnation: string | null;
    }>(sql`
    WITH requested AS (
      SELECT unnest(${sql.param(claimIds)}::text[]) AS session_id, TRUE AS is_claim, FALSE AS is_release
      UNION ALL
      SELECT unnest(${sql.param(releaseIds)}::text[]) AS session_id, FALSE AS is_claim, TRUE AS is_release
    ),
    candidates AS MATERIALIZED (
      SELECT
        b.session_id,
        b.kilo_user_id,
        b.live_roster_fence,
        b.fresh_fence,
        b.is_release AS release,
        (
          b.is_claim
          AND b.claimable
          AND (b.live_roster_fence IS NULL OR b.lease_expired)
        ) AS reissue,
        (
          b.is_claim
          AND b.claimable
          AND ${leaseAllows}
        ) AS claim
      FROM (
        SELECT
          s.session_id,
          s.kilo_user_id,
          s.live_roster_fence,
          r.is_claim,
          r.is_release,
          pg_catalog.gen_random_uuid() AS fresh_fence,
          (s.live_roster_lease_expires_at <= now()) IS TRUE AS lease_expired,
          (
            s.live_roster_claim_incarnation IS NULL
            OR (
              s.live_roster_claim_incarnation = ${params.incarnation}
              AND s.live_roster_claim_fence = s.live_roster_fence
            )
            OR (
              s.live_roster_claim_incarnation <> ${params.incarnation}
              AND s.live_roster_lease_expires_at <= now()
            )
          ) IS TRUE AS claimable
        FROM ${cli_sessions_v2} AS s
        JOIN requested r ON r.session_id = s.session_id
        WHERE s.kilo_user_id = ${params.kiloUserId}
          AND ${tenantFilter}
          AND (
            (r.is_claim AND ${memberFilter})
            OR (
              r.is_release
              AND s.live_roster_claim_incarnation = ${params.incarnation}
              AND s.live_roster_claim_fence = s.live_roster_fence
            )
          )
        ORDER BY s.session_id
        FOR NO KEY UPDATE OF s
      ) b
    )
    UPDATE ${cli_sessions_v2} AS s
    SET
      live_roster_fence = CASE
        WHEN c.reissue OR c.release THEN c.fresh_fence
        ELSE s.live_roster_fence
      END,
      live_roster_claim_incarnation = CASE
        WHEN c.claim THEN ${params.incarnation}
        ELSE NULL
      END,
      live_roster_claim_fence = CASE
        WHEN c.claim THEN
          CASE WHEN c.reissue THEN c.fresh_fence ELSE s.live_roster_fence END
        ELSE NULL
      END,
      live_roster_lease_expires_at = CASE
        WHEN c.claim THEN ${leaseExpiry}
        ELSE NULL
      END,
      updated_at = s.updated_at
    FROM candidates c
    WHERE s.session_id = c.session_id
      AND s.kilo_user_id = c.kilo_user_id
      AND (c.reissue OR c.claim OR c.release)
    RETURNING
      s.session_id AS "sessionId",
      s.live_roster_fence AS "fence",
      s.live_roster_claim_incarnation AS "incarnation"
    `)
  );

  const claimed = result.rows
    .filter(row => row.incarnation === params.incarnation)
    .map(row => ({ sessionId: row.sessionId, fence: row.fence }));
  const claimedSet = new Set(claimed.map(row => row.sessionId));
  return { claimed, refused: claimIds.filter(sessionId => !claimedSet.has(sessionId)) };
}

export type ReleaseLiveRosterParams = LiveRosterTenant & {
  kiloUserId: string;
  incarnation: string;
  sessionIds: readonly string[];
};

/**
 * Release only the claims this exact socket incarnation still holds. A stale
 * close cannot retire a replacement socket's claim, and a session whose row was
 * deleted and recreated carries a different incarnation (or none) and is a no-op.
 */
export async function releaseLiveRoster(
  db: WorkerDb,
  params: ReleaseLiveRosterParams
): Promise<number> {
  const sessionIds = [...new Set(params.sessionIds)];
  if (sessionIds.length === 0) return 0;

  const released = await db
    .update(cli_sessions_v2)
    .set({
      live_roster_fence: sql`pg_catalog.gen_random_uuid()`,
      live_roster_claim_incarnation: null,
      live_roster_claim_fence: null,
      live_roster_lease_expires_at: null,
      updated_at: sql`${cli_sessions_v2.updated_at}`,
    })
    .where(
      and(
        eq(cli_sessions_v2.kilo_user_id, params.kiloUserId),
        inArray(cli_sessions_v2.session_id, sessionIds),
        eq(cli_sessions_v2.live_roster_claim_incarnation, params.incarnation),
        eq(cli_sessions_v2.live_roster_claim_fence, cli_sessions_v2.live_roster_fence),
        exactTenant(params.organizationId)
      )
    )
    .returning({ session_id: cli_sessions_v2.session_id });
  return released.length;
}

/** Fence pre-removal claims so re-adding a member cannot revive them within the lease window. */
export async function clearLiveRosterOrganizationClaims(
  db: WorkerDb,
  params: { kiloUserId: string; organizationId: string; allSessions?: true }
): Promise<number> {
  const cleared = await db
    .update(cli_sessions_v2)
    .set({
      live_roster_fence: sql`pg_catalog.gen_random_uuid()`,
      live_roster_lease_expires_at: sql`now()`,
      updated_at: sql`${cli_sessions_v2.updated_at}`,
    })
    .where(
      and(
        eq(cli_sessions_v2.kilo_user_id, params.kiloUserId),
        or(
          eq(cli_sessions_v2.organization_id, params.organizationId),
          params.allSessions
            ? sql`${cli_sessions_v2.organization_id} IN (
                SELECT ${organizations.id}
                FROM ${organizations}
                WHERE ${eq(organizations.parent_organization_id, params.organizationId)}
              )`
            : undefined
        ),
        sql`${cli_sessions_v2.live_roster_claim_incarnation} is not null`
      )
    )
    .returning({ session_id: cli_sessions_v2.session_id });
  return cleared.length;
}

export type ReadLiveRosterParams = LiveRosterTenant & {
  kiloUserId: string;
};

export type LiveRosterRow = {
  sessionId: string;
  organizationId: string | null;
  title: string | null;
  connectionId: string;
  fence: string;
  leaseExpiresAt: string;
  worktreeId: string | null;
  status: string | null;
  lastActivityAt: string | null;
  createdAt: string;
  updatedAt: string;
  parentSessionId: string | null;
  createdOnPlatform: string | null;
};

function exactTenant(organizationId: string | null) {
  return organizationId === null
    ? isNull(cli_sessions_v2.organization_id)
    : eq(cli_sessions_v2.organization_id, organizationId);
}

function liveClaim(params: ReadLiveRosterParams) {
  return and(
    eq(cli_sessions_v2.kilo_user_id, params.kiloUserId),
    exactTenant(params.organizationId),
    sql`${cli_sessions_v2.live_roster_claim_incarnation} is not null`,
    gt(cli_sessions_v2.live_roster_lease_expires_at, sql`now()`),
    eq(cli_sessions_v2.live_roster_claim_fence, cli_sessions_v2.live_roster_fence),
    activeOrganizationAccessSql(cli_sessions_v2.organization_id, params.kiloUserId)
  );
}

export async function readInterruptFence(
  db: Pick<WorkerDb, 'select'>,
  kiloUserId: string,
  target: Pick<
    InterruptTarget,
    'organizationId' | 'worktreeId' | 'sessionId' | 'connectionId' | 'fence'
  >,
  lock = false
) {
  const query = db
    .select({
      leaseExpiresAt: cli_sessions_v2.live_roster_lease_expires_at,
    })
    .from(cli_sessions_v2)
    .where(
      and(
        liveClaim({ kiloUserId, organizationId: target.organizationId }),
        eq(cli_sessions_v2.session_id, target.sessionId),
        eq(cli_sessions_v2.live_roster_claim_incarnation, target.connectionId),
        eq(cli_sessions_v2.live_roster_fence, target.fence),
        target.worktreeId === null
          ? isNull(cli_sessions_v2.cloud_agent_worktree_id)
          : eq(cli_sessions_v2.cloud_agent_worktree_id, target.worktreeId)
      )
    )
    .limit(1);
  const [row] = await (lock ? query.for('no key update', { of: cli_sessions_v2 }) : query);
  return row?.leaseExpiresAt ? { leaseExpiresAt: Date.parse(row.leaseExpiresAt) } : null;
}

/**
 * Read one exact tenant's live roster for one owner. A row is live evidence only
 * while its claim names the current fence and its lease has not expired, and the
 * owner still has live access to the row's tenant, so a stale fence, an expired
 * socket and a lost membership all drop out. Personal (`organizationId: null`)
 * and one organization are the only selections; there is no account-wide read.
 */
export async function readLiveRoster(
  db: WorkerDb,
  params: ReadLiveRosterParams
): Promise<LiveRosterRow[]> {
  const rows = await db
    .select({
      session_id: cli_sessions_v2.session_id,
      organization_id: cli_sessions_v2.organization_id,
      title: cli_sessions_v2.title,
      worktree_id: cli_sessions_v2.cloud_agent_worktree_id,
      status: cli_sessions_v2.status,
      last_activity_at: cli_sessions_v2.last_activity_at,
      created_at: cli_sessions_v2.created_at,
      updated_at: cli_sessions_v2.updated_at,
      parent_session_id: cli_sessions_v2.parent_session_id,
      created_on_platform: cli_sessions_v2.created_on_platform,
      // The WHERE clause guarantees both; the SQL casts keep the result typed
      // without widening the column types elsewhere.
      incarnation: sql<string>`${cli_sessions_v2.live_roster_claim_incarnation}`,
      fence: sql<string>`${cli_sessions_v2.live_roster_fence}`,
      lease_expires_at: sql<string>`${cli_sessions_v2.live_roster_lease_expires_at}::text`,
    })
    .from(cli_sessions_v2)
    .where(liveClaim(params));

  return rows.map(row => ({
    sessionId: row.session_id,
    organizationId: row.organization_id,
    title: row.title,
    connectionId: row.incarnation,
    fence: row.fence,
    leaseExpiresAt: row.lease_expires_at,
    worktreeId: row.worktree_id,
    status: row.status,
    lastActivityAt: row.last_activity_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    parentSessionId: row.parent_session_id,
    createdOnPlatform: row.created_on_platform,
  }));
}
