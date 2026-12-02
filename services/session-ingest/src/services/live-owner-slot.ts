import type { WorkerDb } from '@kilocode/db/client';
import {
  cli_session_live_owners,
  cli_sessions_v2,
  kilocode_users,
  type LiveOwnerSocketFamily,
} from '@kilocode/db/schema';
import { activeOrganizationAccessSql } from '@kilocode/worker-utils';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Env } from '../env';

/**
 * A heartbeat is sent at least every 10 s. The lease is three missed beats so
 * a crashed DO never keeps a slot live for longer than the transport would.
 */
export const LIVE_OWNER_LEASE_MS = 30_000;

/**
 * Writer-side registration selector. Unset, `off`, or any unknown value keeps
 * the legacy path unchanged: no slot is written and no ownership decision
 * reads one. Only the exact `on` value registers producer heartbeats.
 */
export function liveOwnerRegistrationEnabled(env: Pick<Env, 'SESSION_INGEST_LIVE_OWNER_REGISTRATION'>) {
  return env.SESSION_INGEST_LIVE_OWNER_REGISTRATION === 'on';
}

export type ClaimLiveOwnersParams = {
  /** Authenticated owner of the CLI socket (`/user/cli` gate). */
  kiloUserId: string;
  /** Server-issued incarnation of this socket, persisted in its attachment. */
  connectionIncarnation: string;
  socketFamily: LiveOwnerSocketFamily;
  sessionIds: readonly string[];
};

export type ClaimLiveOwnersResult = {
  /** Sessions whose writer-owned slot this connection now holds. */
  registered: readonly string[];
  /**
   * Sessions the writer refused: unknown, another owner's, or an organization
   * session whose live membership the account no longer has. A refused session
   * is never registered from the frame alone.
   */
  refused: readonly string[];
};

type SessionSnapshot = {
  session_id: string;
  organization_id: string | null;
  parent_session_id: string | null;
  cloud_agent_session_scope_id: string | null;
  cloud_agent_worktree_id: string | null;
};

/**
 * Register the sessions one CLI heartbeat advertises in the writer-owned live
 * slots. The session row is the only source of the owner, tenant, incarnation
 * and lineage; the frame supplies session IDs, nothing else.
 *
 * The caller keeps serving the legacy wire whether or not this succeeds. A
 * refusal is a registration outcome, not a command failure.
 */
export async function claimLiveOwners(
  db: WorkerDb,
  params: ClaimLiveOwnersParams
): Promise<ClaimLiveOwnersResult> {
  const sessionIds = [...new Set(params.sessionIds)];
  if (sessionIds.length === 0) return { registered: [], refused: [] };

  const leaseExpiresAt = new Date(Date.now() + LIVE_OWNER_LEASE_MS).toISOString();

  return db.transaction(async tx => {
    const [account] = await tx
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(
        and(
          eq(kilocode_users.id, params.kiloUserId),
          isNull(kilocode_users.blocked_at),
          isNull(kilocode_users.blocked_reason)
        )
      )
      .limit(1)
      .for('share');
    if (!account) return { registered: [], refused: sessionIds };

    // One set-based check for the batch. The account may own personal and
    // organization rows; an organization row needs a live direct or inherited
    // membership. Unknown, foreign and inaccessible rows fall out here.
    const sessions = await tx
      .select({
        session_id: cli_sessions_v2.session_id,
        organization_id: cli_sessions_v2.organization_id,
        parent_session_id: cli_sessions_v2.parent_session_id,
        cloud_agent_session_scope_id: cli_sessions_v2.cloud_agent_session_scope_id,
        cloud_agent_worktree_id: cli_sessions_v2.cloud_agent_worktree_id,
      })
      .from(cli_sessions_v2)
      .where(
        and(
          eq(cli_sessions_v2.kilo_user_id, params.kiloUserId),
          inArray(cli_sessions_v2.session_id, sessionIds),
          activeOrganizationAccessSql(cli_sessions_v2.organization_id, params.kiloUserId)
        )
      )
      .for('no key update');

    const bySessionId = new Map<string, SessionSnapshot>(
      sessions.map(session => [session.session_id, session])
    );
    const refused = sessionIds.filter(sessionId => !bySessionId.has(sessionId));
    const registered = [...bySessionId.keys()];
    if (registered.length === 0) return { registered: [], refused };

    // New slots get their incarnation and initial generations from the column
    // defaults. A concurrent first claim loses this insert and is arbitrated
    // by the slot row lock below.
    await tx
      .insert(cli_session_live_owners)
      .values(
        registered.map(sessionId => {
          const session = bySessionId.get(sessionId)!;
          return {
            kilo_user_id: params.kiloUserId,
            session_id: sessionId,
            organization_id: session.organization_id,
            lineage_parent_session_id: session.parent_session_id,
            lineage_scope_id: session.cloud_agent_session_scope_id,
            lineage_worktree_id: session.cloud_agent_worktree_id,
            socket_family: params.socketFamily,
            connection_incarnation: params.connectionIncarnation,
            lease_expires_at: leaseExpiresAt,
          };
        })
      )
      .onConflictDoNothing({
        target: [cli_session_live_owners.kilo_user_id, cli_session_live_owners.session_id],
      });

    const slots = await tx
      .select()
      .from(cli_session_live_owners)
      .where(
        and(
          eq(cli_session_live_owners.kilo_user_id, params.kiloUserId),
          inArray(cli_session_live_owners.session_id, registered)
        )
      )
      .for('update');

    const renewing: string[] = [];
    for (const slot of slots) {
      const session = bySessionId.get(slot.session_id)!;
      const sameOwner =
        slot.connection_incarnation === params.connectionIncarnation && slot.released_at === null;
      const tenantChanged = (session.organization_id ?? null) !== (slot.organization_id ?? null);
      const lineageChanged =
        (session.parent_session_id ?? null) !== (slot.lineage_parent_session_id ?? null) ||
        (session.cloud_agent_session_scope_id ?? null) !== (slot.lineage_scope_id ?? null) ||
        (session.cloud_agent_worktree_id ?? null) !== (slot.lineage_worktree_id ?? null);

      if (sameOwner && !tenantChanged && !lineageChanged) {
        renewing.push(slot.session_id);
        continue;
      }

      // The slot row is locked, so this compare-free update cannot race. A
      // replaced owner gets a new monotonic generation; the previous socket's
      // release matches only its own connection incarnation.
      await tx
        .update(cli_session_live_owners)
        .set({
          organization_id: session.organization_id,
          ...(tenantChanged
            ? {
                authority_generation: sql`nextval('cli_session_live_authority_generations_seq')`,
              }
            : {}),
          ...(lineageChanged
            ? { lineage_revision: sql`nextval('cli_session_live_lineage_revisions_seq')` }
            : {}),
          lineage_parent_session_id: session.parent_session_id,
          lineage_scope_id: session.cloud_agent_session_scope_id,
          lineage_worktree_id: session.cloud_agent_worktree_id,
          socket_family: params.socketFamily,
          connection_incarnation: params.connectionIncarnation,
          ...(sameOwner
            ? {}
            : {
                owner_generation: sql`nextval('cli_session_live_owner_generations_seq')`,
                claimed_at: sql`now()`,
              }),
          lease_expires_at: leaseExpiresAt,
          released_at: null,
        })
        .where(
          and(
            eq(cli_session_live_owners.kilo_user_id, params.kiloUserId),
            eq(cli_session_live_owners.session_id, slot.session_id)
          )
        );
    }

    if (renewing.length > 0) {
      await tx
        .update(cli_session_live_owners)
        .set({ lease_expires_at: leaseExpiresAt })
        .where(
          and(
            eq(cli_session_live_owners.kilo_user_id, params.kiloUserId),
            inArray(cli_session_live_owners.session_id, renewing),
            eq(cli_session_live_owners.connection_incarnation, params.connectionIncarnation),
            isNull(cli_session_live_owners.released_at)
          )
        );
    }

    return { registered, refused };
  });
}

export type ReleaseLiveOwnersParams = {
  kiloUserId: string;
  connectionIncarnation: string;
  sessionIds: readonly string[];
};

/**
 * Release the slots a closing socket still owns. The connection incarnation is
 * server-issued and unique per socket, so a stale close can only release its
 * own slots and never the replacement's.
 */
export async function releaseLiveOwners(
  db: WorkerDb,
  params: ReleaseLiveOwnersParams
): Promise<number> {
  const sessionIds = [...new Set(params.sessionIds)];
  if (sessionIds.length === 0) return 0;

  const released = await db
    .update(cli_session_live_owners)
    .set({ released_at: sql`now()` })
    .where(
      and(
        eq(cli_session_live_owners.kilo_user_id, params.kiloUserId),
        inArray(cli_session_live_owners.session_id, sessionIds),
        eq(cli_session_live_owners.connection_incarnation, params.connectionIncarnation),
        isNull(cli_session_live_owners.released_at)
      )
    )
    .returning({ session_id: cli_session_live_owners.session_id });
  return released.length;
}

export type ReadLiveOwnerSlotsParams = {
  kiloUserId: string;
  /** Undefined reads every tenant; null reads personal only; a UUID reads one organization. */
  organizationId?: string | null;
};

export type LiveOwnerSlotRow = {
  sessionId: string;
  organizationId: string | null;
  incarnation: string;
  authorityGeneration: string;
  lineageRevision: string;
  ownerGeneration: string;
  socketFamily: LiveOwnerSocketFamily;
  claimedAt: string;
  leaseExpiresAt: string;
};

/**
 * Read the live slots for one owner, with the observed tenant and lineage
 * rechecked against the current session row. A row that moved since the
 * registration is not live ownership evidence, so it is not returned. This is
 * the reader contract for a tenant-bound instance route; the account-wide
 * `/instances/active` route must not call it.
 */
export async function readLiveOwnerSlots(
  db: WorkerDb,
  params: ReadLiveOwnerSlotsParams
): Promise<LiveOwnerSlotRow[]> {
  const rows = await db
    .select({
      session_id: cli_session_live_owners.session_id,
      organization_id: cli_session_live_owners.organization_id,
      incarnation: cli_session_live_owners.incarnation,
      authority_generation: cli_session_live_owners.authority_generation,
      lineage_revision: cli_session_live_owners.lineage_revision,
      owner_generation: cli_session_live_owners.owner_generation,
      socket_family: cli_session_live_owners.socket_family,
      claimed_at: cli_session_live_owners.claimed_at,
      lease_expires_at: cli_session_live_owners.lease_expires_at,
    })
    .from(cli_session_live_owners)
    .innerJoin(
      cli_sessions_v2,
      and(
        eq(cli_sessions_v2.kilo_user_id, cli_session_live_owners.kilo_user_id),
        eq(cli_sessions_v2.session_id, cli_session_live_owners.session_id)
      )
    )
    .where(
      and(
        eq(cli_session_live_owners.kilo_user_id, params.kiloUserId),
        isNull(cli_session_live_owners.released_at),
        sql`${cli_session_live_owners.lease_expires_at} > now()`,
        params.organizationId === undefined
          ? undefined
          : params.organizationId === null
            ? isNull(cli_session_live_owners.organization_id)
            : eq(cli_session_live_owners.organization_id, params.organizationId),
        sql`${cli_session_live_owners.organization_id} is not distinct from ${cli_sessions_v2.organization_id}`,
        sql`(
          ${cli_sessions_v2.parent_session_id},
          ${cli_sessions_v2.cloud_agent_session_scope_id},
          ${cli_sessions_v2.cloud_agent_worktree_id}
        ) is not distinct from (
          ${cli_session_live_owners.lineage_parent_session_id},
          ${cli_session_live_owners.lineage_scope_id},
          ${cli_session_live_owners.lineage_worktree_id}
        )`
      )
    );

  return rows.map(row => ({
    sessionId: row.session_id,
    organizationId: row.organization_id,
    incarnation: row.incarnation.toString(),
    authorityGeneration: row.authority_generation.toString(),
    lineageRevision: row.lineage_revision.toString(),
    ownerGeneration: row.owner_generation.toString(),
    socketFamily: row.socket_family,
    claimedAt: row.claimed_at,
    leaseExpiresAt: row.lease_expires_at,
  }));
}
