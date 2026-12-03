import type { WorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { activeOrganizationAccessSql } from '@kilocode/worker-utils';
import { and, eq, gt, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import type { InterruptTarget } from '../types/tenant-roster';
import type { Env } from '../env';

/**
 * A heartbeat is sent at least every 10 s. Three missed beats bound how long a
 * crashed socket keeps a claim live; a stale close or a lost membership cannot
 * extend it.
 */
export const LIVE_ROSTER_LEASE_MS = 30_000;

/**
 * Dormant registration selector. Unset, `off` or any unknown value leaves the
 * legacy heartbeat path untouched: nothing claims a session-row lease and no
 * roster read consults one. Only the exact `on` value registers.
 */
export function liveRosterEnabled(env: Pick<Env, 'SESSION_INGEST_LIVE_ROSTER'>): boolean {
  return env.SESSION_INGEST_LIVE_ROSTER === 'on';
}

/** The exact tenant a socket was admitted for: personal (`null`) or one organization. */
export type LiveRosterTenant = { organizationId: string | null };

export type ClaimLiveRosterParams = LiveRosterTenant & {
  /** Authenticated owner of the socket. */
  kiloUserId: string;
  /** Server-issued incarnation of the socket; never a client-supplied id. */
  incarnation: string;
  sessionIds: readonly string[];
  /**
   * The verified grant's expiry. The lease never outlives it, so a revoked or
   * expired credential cannot keep ownership alive past its own bound.
   */
  leaseUntil?: Date;
};

export type ClaimLiveRosterResult = {
  /** Sessions this incarnation now holds. */
  claimed: readonly string[];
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
  const sessionIds = [...new Set(params.sessionIds)];
  if (sessionIds.length === 0) return { claimed: [], refused: [] };

  return db.transaction(async tx => {
    const tenantFilter =
      params.organizationId === null
        ? isNull(cli_sessions_v2.organization_id)
        : eq(cli_sessions_v2.organization_id, params.organizationId);
    const memberFilter = activeOrganizationAccessSql(
      cli_sessions_v2.organization_id,
      params.kiloUserId
    );
    const claimable = or(
      isNull(cli_sessions_v2.live_roster_claim_incarnation),
      and(
        eq(cli_sessions_v2.live_roster_claim_incarnation, params.incarnation),
        eq(cli_sessions_v2.live_roster_claim_fence, cli_sessions_v2.live_roster_fence)
      ),
      and(
        sql`${cli_sessions_v2.live_roster_claim_incarnation} <> ${params.incarnation}`,
        lte(cli_sessions_v2.live_roster_lease_expires_at, sql`now()`)
      )
    );
    const owned = and(
      eq(cli_sessions_v2.kilo_user_id, params.kiloUserId),
      inArray(cli_sessions_v2.session_id, sessionIds),
      tenantFilter,
      memberFilter
    );

    // A legacy row has no fence yet. Initialize it only for rows this claim may
    // hold, under the same row lock the claim below takes: a concurrent first
    // claim either initializes it first or reads the committed value. This is a
    // metadata-shaped row update, never a table rewrite.
    await tx
      .update(cli_sessions_v2)
      .set({ live_roster_fence: sql`pg_catalog.gen_random_uuid()` })
      .where(and(owned, isNull(cli_sessions_v2.live_roster_fence), claimable));

    // The claim records the row's current fence. A NULL fence is never written
    // as a credential, and the fence can only change with the row's owner,
    // tenant or lineage (trigger), so an older A claim cannot match B -> A.
    const rows = await tx
      .update(cli_sessions_v2)
      .set({
        live_roster_claim_incarnation: params.incarnation,
        live_roster_claim_fence: sql`${cli_sessions_v2.live_roster_fence}`,
        live_roster_lease_expires_at:
          params.leaseUntil === undefined
            ? sql`now() + (${LIVE_ROSTER_LEASE_MS} * interval '1 millisecond')`
            : sql`least(now() + (${LIVE_ROSTER_LEASE_MS} * interval '1 millisecond'), ${params.leaseUntil})`,
      })
      .where(
        and(
          owned,
          sql`${cli_sessions_v2.live_roster_fence} is not null`,
          params.leaseUntil && sql`${params.leaseUntil} > now()`,
          claimable
        )
      )
      .returning({ session_id: cli_sessions_v2.session_id });

    const claimed = rows.map(row => row.session_id);
    const claimedSet = new Set(claimed);
    return { claimed, refused: sessionIds.filter(sessionId => !claimedSet.has(sessionId)) };
  });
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

/**
 * Clear every claim a user still holds in one organization after a membership
 * removal. The web app already calls the invalidation route on that change; this
 * makes the loss atomic with it, so a remove/re-add inside the lease window
 * cannot revive the socket's pre-removal claim.
 */
export async function clearLiveRosterOrganizationClaims(
  db: WorkerDb,
  params: { kiloUserId: string; organizationId: string }
): Promise<number> {
  const cleared = await db
    .update(cli_sessions_v2)
    .set({
      live_roster_fence: sql`pg_catalog.gen_random_uuid()`,
      live_roster_lease_expires_at: sql`now()`,
    })
    .where(
      and(
        eq(cli_sessions_v2.kilo_user_id, params.kiloUserId),
        eq(cli_sessions_v2.organization_id, params.organizationId),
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
  db: WorkerDb,
  kiloUserId: string,
  target: Pick<InterruptTarget, 'organizationId' | 'worktreeId' | 'sessionId' | 'connectionId'>
) {
  const [row] = await db
    .select({
      fence: cli_sessions_v2.live_roster_fence,
      leaseExpiresAt: cli_sessions_v2.live_roster_lease_expires_at,
    })
    .from(cli_sessions_v2)
    .where(
      and(
        liveClaim({ kiloUserId, organizationId: target.organizationId }),
        eq(cli_sessions_v2.session_id, target.sessionId),
        eq(cli_sessions_v2.live_roster_claim_incarnation, target.connectionId),
        target.worktreeId === null
          ? isNull(cli_sessions_v2.cloud_agent_worktree_id)
          : eq(cli_sessions_v2.cloud_agent_worktree_id, target.worktreeId)
      )
    )
    .limit(1);
  return row?.fence && row.leaseExpiresAt
    ? { fence: row.fence, leaseExpiresAt: Date.parse(row.leaseExpiresAt) }
    : null;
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
      lease_expires_at: sql<string>`${cli_sessions_v2.live_roster_lease_expires_at}::text`,
    })
    .from(cli_sessions_v2)
    .where(liveClaim(params));

  return rows.map(row => ({
    sessionId: row.session_id,
    organizationId: row.organization_id,
    title: row.title,
    connectionId: row.incarnation,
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
