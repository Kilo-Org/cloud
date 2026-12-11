import type { WorkerDb } from '@kilocode/db/client';
import {
  cli_session_retirements,
  cloud_agent_worktrees,
  kilocode_users,
  operation_ledgers,
  shared_cloud_agent_sessions,
  type CloudAgentWorktree,
} from '@kilocode/db/schema';
import {
  WORKSPACE_IDENTITY_CONFLICT,
  worktreeSessionManifestEntrySchema,
  type WorktreeSessionManifestEntry,
} from '@kilocode/session-ingest-contracts';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';

/**
 * Shared PostgreSQL primitives for the hosted Cloud Agent workspace and session rows. Cloud Agent
 * Next owns the writes after the session-ingest cutover; Session Ingest keeps the local CLI paths.
 * Every function here is a pure database operation: no service binding, no Durable Object.
 */

export type HostedTransaction = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];

/** PostgreSQL `serialization_failure`; a repeatable-read transaction lost a race. */
const SERIALIZATION_FAILURE = '40001';
const DEADLOCK_DETECTED = '40P01';
const FOREIGN_KEY_VIOLATION = '23503';
const SESSION_TREE_PARENT_CONSTRAINT = 'cli_sessions_v2_parent_session_id_kilo_user_id_fk';

/**
 * The scoped delete lost the same race twice: either a repeatable-read write conflict, or a child
 * inserted under the locked tree after discovery. Both abort cleanly and are safe to retry.
 */
export class SessionDeleteRaceError extends Error {
  constructor() {
    super('Session delete lost two consecutive tree races');
    this.name = 'SessionDeleteRaceError';
  }
}

function causeOf(error: unknown): unknown {
  if (typeof error !== 'object' || error === null) return undefined;
  if ('cause' in error) return error.cause;
  if ('originalError' in error) return error.originalError;
  return undefined;
}

function driverField(error: unknown, read: (value: object) => unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4; depth += 1) {
    if (typeof current !== 'object' || current === null) return undefined;
    const value = read(current);
    if (typeof value === 'string') return value;
    current = causeOf(current);
  }
  return undefined;
}

export function isRetryableDeleteConflict(error: unknown): boolean {
  const code = driverField(error, value => ('code' in value ? value.code : undefined));
  if (code === SERIALIZATION_FAILURE || code === DEADLOCK_DETECTED) return true;
  return (
    code === FOREIGN_KEY_VIOLATION &&
    driverField(error, value => ('constraint' in value ? value.constraint : undefined)) ===
      SESSION_TREE_PARENT_CONSTRAINT
  );
}

/**
 * Runs one personal-delete transaction at `repeatable read`, retrying exactly once in a fresh
 * transaction after a retryable tree race.
 */
export async function runSessionDeleteTransaction<T>(
  db: Pick<WorkerDb, 'transaction'>,
  run: (tx: HostedTransaction) => Promise<T>
): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await db.transaction(run, { isolationLevel: 'repeatable read' });
    } catch (error) {
      if (!isRetryableDeleteConflict(error)) throw error;
      if (attempt === 1) throw new SessionDeleteRaceError();
    }
  }
  throw new SessionDeleteRaceError();
}

/**
 * Creation and personal deletion take the same owner/ID advisory lock before any session row
 * locks. Sort by the actual lock key so overlapping trees agree on the acquisition order.
 */
export async function lockSessionRetirement(
  tx: HostedTransaction,
  kiloUserId: string,
  sessionIds: readonly string[],
  mode: 'shared' | 'exclusive' = 'exclusive'
): Promise<void> {
  const lock = mode === 'shared' ? sql`pg_advisory_xact_lock_shared` : sql`pg_advisory_xact_lock`;
  await tx.execute(sql`
    SELECT ${lock}(key)
    FROM (
      SELECT DISTINCT hashtextextended(jsonb_build_array('session-retirement', ${kiloUserId}::text, id)::text, 0) AS key
      FROM unnest(${sql.param(sessionIds)}::text[]) AS ids(id)
      ORDER BY key
    ) AS locks
  `);
}

/** Serialize session mutations with disabling account access for account erasure. */
export async function canCreateCliSessionForUser(
  db: Pick<WorkerDb, 'select'>,
  kiloUserId: string,
  lock: 'update' | 'share' = 'update'
): Promise<boolean> {
  const [user] = await db
    .select({
      blocked_at: kilocode_users.blocked_at,
      blocked_reason: kilocode_users.blocked_reason,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, kiloUserId))
    .limit(1)
    .for(lock);

  return user !== undefined && user.blocked_at === null && user.blocked_reason === null;
}

export const USER_SESSION_ADMISSION_ERROR = 'User session creation is not allowed';

/**
 * Arms the asynchronous content-cleanup worklist that Session Ingest's scheduled sweep drains.
 * A retirement row also fences the same session ID against a later create.
 */
export async function insertSessionRetirements(
  tx: Pick<HostedTransaction, 'execute'>,
  input: { kiloUserId: string; rootSessionId: string; sessionIds: readonly string[] }
): Promise<void> {
  if (input.sessionIds.length === 0) return;
  await tx.execute(sql`
    INSERT INTO ${cli_session_retirements}
      (kilo_user_id, session_id, erase_root_session_id, erase_after)
    SELECT ${input.kiloUserId}, id, ${input.rootSessionId}, now()
    FROM unnest(${sql.param([...input.sessionIds])}::text[]) AS sessions(id)
    ON CONFLICT (kilo_user_id, session_id) DO UPDATE
    SET erase_root_session_id = excluded.erase_root_session_id,
        erase_after = excluded.erase_after
  `);
}

/** True when this exact session ID was retired by a committed delete. */
export async function isSessionRetired(
  db: Pick<WorkerDb, 'select'>,
  kiloUserId: string,
  sessionId: string
): Promise<boolean> {
  const [row] = await db
    .select({ sessionId: cli_session_retirements.session_id })
    .from(cli_session_retirements)
    .where(
      and(
        eq(cli_session_retirements.kilo_user_id, kiloUserId),
        eq(cli_session_retirements.session_id, sessionId)
      )
    )
    .limit(1)
    .for('key share');
  return row !== undefined;
}

/** Revokes every live public share of the named sessions. */
export async function revokeSessionShareGenerations(
  db: Pick<WorkerDb, 'update'>,
  params: { kiloUserId: string; sessionIds: readonly string[] }
): Promise<void> {
  if (params.sessionIds.length === 0) return;
  await db
    .update(shared_cloud_agent_sessions)
    .set({ revoked_at: sql`now()` })
    .where(
      and(
        eq(shared_cloud_agent_sessions.kilo_user_id, params.kiloUserId),
        inArray(shared_cloud_agent_sessions.session_id, [...params.sessionIds]),
        isNull(shared_cloud_agent_sessions.revoked_at)
      )
    );
}

const worktreeSessionManifestSchema = z.array(worktreeSessionManifestEntrySchema);

/**
 * Reads a stored manifest defensively. A value this code did not write is reported empty rather
 * than failing the session operation it guards, and the caller logs the repair it then performs.
 */
export function readWorktreeSessionManifest(value: unknown): {
  entries: WorktreeSessionManifestEntry[];
  valid: boolean;
} {
  const parsed = worktreeSessionManifestSchema.safeParse(value);
  return parsed.success ? { entries: parsed.data, valid: true } : { entries: [], valid: false };
}

/** Appends one entry, keeping an existing entry for the same session unchanged. */
export function appendWorktreeSessionManifestEntry(
  entries: readonly WorktreeSessionManifestEntry[],
  entry: WorktreeSessionManifestEntry
): WorktreeSessionManifestEntry[] {
  if (entries.some(existing => existing.sessionId === entry.sessionId)) return [...entries];
  return [...entries, entry];
}

/** Removes the named sessions, leaving every other entry in its original order. */
export function removeWorktreeSessionManifestSessions(
  entries: readonly WorktreeSessionManifestEntry[],
  sessionIds: readonly string[]
): WorktreeSessionManifestEntry[] {
  const removed = new Set(sessionIds);
  return entries.filter(entry => !removed.has(entry.sessionId));
}

/** One row an ownership delete removed, named by its session and workspace. */
export type DeletedManifestSession = {
  session_id: string;
  cloud_agent_worktree_id: string | null;
};

function worktreesBySession(rows: readonly DeletedManifestSession[]): Map<string, string[]> {
  const byWorktree = new Map<string, string[]>();
  for (const row of rows) {
    if (row.cloud_agent_worktree_id == null) continue;
    const sessions = byWorktree.get(row.cloud_agent_worktree_id);
    if (sessions === undefined) byWorktree.set(row.cloud_agent_worktree_id, [row.session_id]);
    else sessions.push(row.session_id);
  }
  return byWorktree;
}

/**
 * Locks the workspace rows a delete will update, in a stable order, before the caller locks or
 * deletes any session row. Create, delete and full-workspace deletion all take the workspace lock
 * first, so a same-id create and a delete cannot deadlock.
 */
export async function lockWorktreeManifests(
  tx: HostedTransaction,
  worktreeIds: readonly string[]
): Promise<void> {
  for (const worktreeId of [...new Set(worktreeIds)].sort()) {
    await tx
      .select({ session_manifest: cloud_agent_worktrees.session_manifest })
      .from(cloud_agent_worktrees)
      .where(eq(cloud_agent_worktrees.worktree_id, worktreeId))
      .limit(1)
      .for('update');
  }
}

/** Removes deleted chats from every workspace manifest they belong to, inside the transaction. */
export async function removeDeletedSessionsFromManifests(
  tx: HostedTransaction,
  rows: readonly DeletedManifestSession[]
): Promise<void> {
  for (const [worktreeId, sessionIds] of worktreesBySession(rows)) {
    const [worktree] = await tx
      .select({ session_manifest: cloud_agent_worktrees.session_manifest })
      .from(cloud_agent_worktrees)
      .where(eq(cloud_agent_worktrees.worktree_id, worktreeId))
      .limit(1)
      .for('update');
    if (!worktree) continue;
    const current = readWorktreeSessionManifest(worktree.session_manifest);
    if (!current.valid) {
      console.warn(JSON.stringify({ event: 'worktree_session_manifest_invalid', worktreeId }));
    }
    const next = removeWorktreeSessionManifestSessions(current.entries, sessionIds);
    if (next.length === current.entries.length) continue;
    await tx
      .update(cloud_agent_worktrees)
      .set({ session_manifest: next })
      .where(eq(cloud_agent_worktrees.worktree_id, worktreeId));
  }
}

/** Removes one session from the workspace's legacy tab arrays, when the workspace exists. */
export async function removeWorkspaceSessionTabs(
  tx: HostedTransaction,
  kiloUserId: string,
  row: Pick<DeletedManifestSession, 'session_id' | 'cloud_agent_worktree_id'>
): Promise<void> {
  if (row.cloud_agent_worktree_id == null) return;
  await tx
    .update(cloud_agent_worktrees)
    .set({
      closed_session_ids: sql`array_remove(${cloud_agent_worktrees.closed_session_ids}, ${row.session_id})`,
      tab_order: sql`array_remove(${cloud_agent_worktrees.tab_order}, ${row.session_id})`,
    })
    .where(
      and(
        eq(cloud_agent_worktrees.worktree_id, row.cloud_agent_worktree_id),
        eq(cloud_agent_worktrees.kilo_user_id, kiloUserId),
        sql`${row.session_id} = ANY(${cloud_agent_worktrees.closed_session_ids} || ${cloud_agent_worktrees.tab_order})`
      )
    );
}

/* --------------------------------------------------------- hosted delete ledger bindings */

/**
 * The durable record of a verified hosted session that a PostgreSQL deletion removed. A delete
 * records the exact binding in the same transaction as the row removal, so the tombstone can run
 * after the authorization and final-root checks, and a retry with no rows still knows the tenant.
 */
export const HOSTED_DELETE_INTENT = 'delete_hosted_session';
const HOSTED_DELETE_LEASE_SECONDS = 120;

export type HostedDeleteBinding = {
  kiloSessionId: string;
  organizationId: string | null;
  cloudAgentSessionId: string;
};

export type HostedDeleteIdentity = { kiloUserId: string; sessionId: string };

/** The operation key names the deleted chat; it never collides with a create or managed erase. */
export function hostedDeleteOperationKey(sessionId: string): string {
  return `delete_hosted:${sessionId}`;
}

function readBindings(canonical: Record<string, unknown> | null): HostedDeleteBinding[] {
  const raw = canonical?.hostedBindings;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(value => {
    if (typeof value !== 'object' || value === null) return [];
    const { kiloSessionId, organizationId, cloudAgentSessionId } = value as Record<string, unknown>;
    if (
      typeof kiloSessionId !== 'string' ||
      typeof cloudAgentSessionId !== 'string' ||
      !(organizationId === null || typeof organizationId === 'string')
    ) {
      return [];
    }
    return [{ kiloSessionId, organizationId: organizationId ?? null, cloudAgentSessionId }];
  });
}

/**
 * Writes the committed delete record inside the row-removal transaction. A completed record for
 * the same chat is reopened only when a new delete commits; a concurrent admitted record is left
 * alone so two deletes cannot overwrite each other's bindings.
 */
export async function recordHostedDeleteBindings(
  tx: HostedTransaction,
  input: HostedDeleteIdentity & {
    organizationId: string | null;
    bindings: readonly HostedDeleteBinding[];
  }
): Promise<void> {
  if (input.bindings.length === 0) return;
  const first = input.bindings[0];
  if (first === undefined) return;
  const canonical = {
    kiloSessionId: input.sessionId,
    eraseCommitted: true,
    hostedBindings: input.bindings,
  };
  await tx
    .insert(operation_ledgers)
    .values({
      kilo_user_id: input.kiloUserId,
      domain: 'session',
      intent: HOSTED_DELETE_INTENT,
      operation_key: hostedDeleteOperationKey(input.sessionId),
      resource_key: first.cloudAgentSessionId,
      organization_id: input.organizationId,
      taxonomy: 'safe-retry',
      canonical_result: canonical,
      status: 'admitted',
      lease_expires_at: sql`now() + make_interval(secs => ${HOSTED_DELETE_LEASE_SECONDS})`,
      expires_at: sql`now() + interval '30 days'`,
    })
    .onConflictDoUpdate({
      target: [
        operation_ledgers.kilo_user_id,
        operation_ledgers.domain,
        operation_ledgers.operation_key,
      ],
      set: {
        status: 'admitted',
        outcome_code: null,
        settled_at: null,
        resource_key: first.cloudAgentSessionId,
        organization_id: input.organizationId,
        canonical_result: canonical,
        lease_expires_at: sql`now() + make_interval(secs => ${HOSTED_DELETE_LEASE_SECONDS})`,
        expires_at: sql`now() + interval '30 days'`,
      },
      setWhere: inArray(operation_ledgers.status, ['completed', 'failed']),
    });
}

export async function loadHostedDeleteRecord(
  db: Pick<WorkerDb, 'select'>,
  identity: HostedDeleteIdentity
): Promise<{ status: string; bindings: HostedDeleteBinding[] } | undefined> {
  const [row] = await db
    .select({
      status: operation_ledgers.status,
      canonical_result: operation_ledgers.canonical_result,
    })
    .from(operation_ledgers)
    .where(
      and(
        eq(operation_ledgers.kilo_user_id, identity.kiloUserId),
        eq(operation_ledgers.domain, 'session'),
        eq(operation_ledgers.intent, HOSTED_DELETE_INTENT),
        eq(operation_ledgers.operation_key, hostedDeleteOperationKey(identity.sessionId))
      )
    )
    .limit(1);
  if (row === undefined) return undefined;
  return { status: row.status, bindings: readBindings(row.canonical_result) };
}

export async function settleHostedDeleteRecord(
  db: Pick<WorkerDb, 'update'>,
  identity: HostedDeleteIdentity
): Promise<void> {
  await db
    .update(operation_ledgers)
    .set({ status: 'completed', outcome_code: 'ok', settled_at: sql`now()` })
    .where(
      and(
        eq(operation_ledgers.kilo_user_id, identity.kiloUserId),
        eq(operation_ledgers.domain, 'session'),
        eq(operation_ledgers.intent, HOSTED_DELETE_INTENT),
        eq(operation_ledgers.operation_key, hostedDeleteOperationKey(identity.sessionId)),
        inArray(operation_ledgers.status, ['admitted', 'reconcile_pending'])
      )
    );
}

/**
 * The hosted binding a session row carried before it was deleted. Used by delete retries whose
 * rows are already gone.
 */
export type DeletedSessionRecord = {
  sessionId: string;
  parentSessionId: string | null;
  organizationId: string | null;
  gitUrl: string | null;
  gitBranch: string | null;
  createdOnPlatform: string | null;
};

export type DeletedSessionRow = {
  session_id: string;
  cloud_agent_worktree_id: string | null;
  parent_session_id: string | null;
  organization_id: string | null;
  cloud_agent_session_id: string | null;
  git_url: string | null;
  git_branch: string | null;
  created_on_platform: string;
};

export type ManagedPersonalSessionDeleteParams = {
  kiloUserId: string;
  sessionId: string;
  cloudAgentSessionId: string;
  generation: string | null;
};

export type AssertHostedWorkspaceSessionDeletableParams = {
  kiloUserId: string;
  sessionId: string;
  cloudAgentSessionId: string;
};

export function toDeletedSessionRecord(row: DeletedSessionRow): DeletedSessionRecord {
  return {
    sessionId: row.session_id,
    parentSessionId: row.parent_session_id,
    organizationId: row.organization_id,
    gitUrl: row.git_url,
    gitBranch: row.git_branch,
    createdOnPlatform: row.created_on_platform,
  };
}

/** A missing owner/tenant match on a hosted session delete. */
export function hostedSessionIdentityConflict(): Error {
  return new Error(WORKSPACE_IDENTITY_CONFLICT);
}

export type { CloudAgentWorktree };
