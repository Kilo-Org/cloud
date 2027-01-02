import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { sql, eq, and, desc, inArray, isNull, DrizzleQueryError } from 'drizzle-orm';
import { getWorkerDb } from '@kilocode/db/client';
import {
  cli_session_retirements,
  cli_sessions_v2,
  cloud_agent_worktrees,
  organization_memberships,
  organizations,
  shared_cloud_agent_sessions,
  user_deletion_requests,
  user_deletion_steps,
} from '@kilocode/db/schema';
import type { HostedDeleteBinding } from '@kilocode/db/operation-ledger';
import {
  UserDeletionCloudSubjectResolution,
  UserDeletionRequestStatus,
  UserDeletionStepKey,
  UserDeletionStepStatus,
} from '@kilocode/db/schema-types';
import { STS_SESSION_INGEST_ACCOUNT_ERASURE } from '@kilocode/sts-contracts';
import { createInternalServiceReceiver } from '@kilocode/worker-utils/internal-service-receiver';
import { honoExecutionCtx } from '@kilocode/worker-utils/sts-sender';
import {
  cloudAgentSessionIdSchema,
  DEFAULT_KILO_SDK_MESSAGE_PAGE_SIZE,
  getSessionMessagesSchema,
  MAX_KILO_SDK_MESSAGE_HISTORY_PAGE_SIZE,
  MAX_KILO_SDK_MESSAGES_CURSOR_LENGTH,
  messageIdSchema,
  persistedKiloSdkMessageHistorySchema,
  sessionDiffReadSchema,
  sessionIdSchema,
  sessionShareOptionsSchema,
  storedSessionIdSchema,
  SESSION_DELETE_RETRY,
  WORKSPACE_IDENTITY_CONFLICT,
  LIVE_TICKET_SUBPROTOCOL_PREFIX,
  USER_WEB_WEBSOCKET_PROTOCOL,
  type KiloSdkMessageHistory,
  type ProducedConnectedInstancesResponse,
  type ScopedRosterResponse,
  type WebTicketResponse,
} from '@kilocode/session-ingest-contracts';

import type { Env } from '../env';
import { renameArm, type KiloJwtAuthVariables } from '../middleware/kilo-jwt-auth';
import {
  activeOrganizationJoinCondition,
  hasEffectiveOrganizationAccess,
  organizationMembershipJoinCondition,
  parentOrganizationJoinCondition,
  parentOrganizationMembershipJoinCondition,
  parentOrganizationsTable,
  parentOrganizationMembershipsTable,
  personalOrInheritedOrganizationCondition,
  zodJsonValidator,
  isDurableObjectRetryDeadline,
  isTransientDurableObjectFailure,
  stubRetryForDeadline,
  withCallScope,
} from '@kilocode/worker-utils';
import { ORGANIZATION_PARENT_ACCESS_ROLES } from '@kilocode/app-shared/organizations';
import { getSessionIngestDO, SHARE_INFO_TOO_LARGE_ERROR } from '../dos/SessionIngestDO';
import type { StoredSessionDiffRead } from '../dos/kilo-sdk-materialization';
import { getSessionAccessCacheDO } from '../dos/SessionAccessCacheDO';
import { getUserConnectionDO } from '../dos/UserConnectionDO';
import { CLI_RELAY_GRANT_HEADER, serializeCliRelayGrantWire } from '../dos/cli-relay-grant';
import { createConnectionTicket } from '../dos/connection-ticket';
import { getSessionExport } from '../services/session-export';
import { readLiveRoster } from '../services/live-roster';
import { mapSessionEventRow, notifyUserSessionEvent } from '../session-events';
import { handleDirectIngestRequest } from '../ingest/direct-ingest';
import { isPersonalDiffSession, resolveAccessibleKiloSession } from '../services/session-access';
import {
  checkLegacyOrganizationSso,
  type LegacyOrganizationSsoOutcome,
} from '../services/legacy-organization-sso';
import {
  enforceLegacyOrganizationSso,
  legacyOrganizationSsoRefusal,
  readLegacyOrganizationSsoRequest,
} from './legacy-organization-sso';
import { buildDirectIngestRequest, getOptionalExecutionContext } from './request-helpers';
import { describeDbFailure, reportDbFailureOnce } from '../util/db-failure';
import { findHostedShareIdentity } from '../services/worktree-session-manifest';
import { readHostedSessionRevision, readHostedShareTitle } from '../services/hosted-share';
import {
  applyReportedSessionTitle,
  reportSessionTitleSchema,
  sessionTitleSchema,
} from '../services/session-title';
import {
  revokeSessionShareGenerations,
  signSessionShareToken,
} from '../services/session-share-token';
import {
  ACTIVE_SESSIONS_ROUTE,
  CLI_WEBSOCKET_ROUTE,
  INSTANCES_ACTIVE_ROUTE,
  SCOPED_ACTIVE_SESSIONS_ROUTE,
  SESSION_RENAME_NOTIFY_ROUTE,
  WEB_SUBSCRIPTION_TICKET_ROUTE,
  WEB_TICKET_ROUTE,
  WEB_WEBSOCKET_ROUTE,
} from './paths';
import { requestContext } from '../request-context';
import {
  SESSION_INGEST_LOCAL_ORIGIN,
  SESSION_INGEST_RECEIVER,
  SESSION_INGEST_RESOURCE_ORIGINS,
  sessionIngestRoute,
} from '../internal-service-config';
import { readSessionIngestSecret } from '../secrets';
import { canCreateCliSessionForUser } from '../services/user-session-admission';
import { sessionRetirementForCreation } from '../services/session-creation-fence';
import {
  drainSessionErases,
  logSessionErasePending,
  sessionEraseFailureReason,
} from '../services/session-erasure';
import { isWorktreeSessionDeleting } from '../services/worktree-deletion';
import {
  tombstoneSessionSyncSession,
  updateSessionSyncMetadata,
} from '../services/session-sync-hosted-lifecycle';
import { clearSessionLocalState } from '../services/session-local-state';
import { observeSessionDelete, type RecordSessionDeleteStage } from './session-delete-observation';
import {
  runSessionDeleteTransaction,
  SessionDeleteRaceError,
} from '../services/session-delete-serialization';
import { lockSessionRetirement } from '../services/session-row';
import {
  lockWorktreeManifests,
  removeDeletedSessionsFromManifests,
  sessionManifestContainsSession,
} from '../services/worktree-session-manifest';
import {
  logHostedDeleteFailed,
  logHostedDeletePending,
  recordHostedDeleteBindings,
  tombstoneHostedDeleteRecord,
} from '../services/hosted-delete-ledger';
import {
  commitPersonalSessionErase,
  settleManagedPersonalSessionErase,
  type PersonalSessionEraseOutcome,
} from '../services/personal-session-tree';
import {
  lockAndAssertWorkspaceRootSurvives,
  HostedWorkspaceSessionDeleteError,
  removeWorkspaceSessionTabs,
  lockSessionWorkspaces,
} from '../services/hosted-workspace-session';
import { lockScopedUploadAccess } from '../ingest/scoped-upload';
import {
  RUNTIME_SESSION_REFUSED,
  runtimeSessionAllowed,
  runtimeTenantCondition,
} from '../runtime-ingest';
import { WorkspaceUpdateIdsSchema } from '../types/user-connection-protocol';

export type ApiContext = {
  Bindings: Env;
  Variables: KiloJwtAuthVariables;
};

export const accountErasureApi = new Hono<ApiContext>();
const accountErasureRoute = sessionIngestRoute({
  label: 'account_erasure_leaf',
  scope: STS_SESSION_INGEST_ACCOUNT_ERASURE.scope,
  workloads: ['web'],
});
const accountErasureReceiver = createInternalServiceReceiver({
  receiver: SESSION_INGEST_RECEIVER,
  audience: STS_SESSION_INGEST_ACCOUNT_ERASURE.audience,
  routes: [accountErasureRoute],
  resourcePath: '/internal/account-erasure',
  resourceOrigins: SESSION_INGEST_RESOURCE_ORIGINS,
  localOrigin: SESSION_INGEST_LOCAL_ORIGIN,
});
const erasureTarget = z.strictObject({
  requestId: z.uuid(),
  claimToken: z.uuid(),
  sessionId: sessionIdSchema,
});

export const api = new Hono<ApiContext>();

type SessionEvent = Parameters<typeof notifyUserSessionEvent>[2];

function normalizeOrganizationId(value: string | null | undefined): string | null | undefined {
  return typeof value === 'string' ? value.toLowerCase() : value;
}

class SessionDeleteScopeRefusal extends Error {}

class SessionDeleteSsoRefusal extends Error {
  constructor(readonly outcome: 'sso_required' | 'unavailable') {
    super(outcome);
  }
}

function notifyUserSessionEventFromContext(
  c: Context<ApiContext>,
  kiloUserId: string,
  event: SessionEvent,
  retireSession?: true
): void {
  const executionContext = getOptionalExecutionContext(c);
  if (retireSession) {
    notifyUserSessionEvent(c.env, kiloUserId, event, executionContext, retireSession);
    return;
  }
  if (executionContext) {
    notifyUserSessionEvent(c.env, kiloUserId, event, executionContext);
    return;
  }
  notifyUserSessionEvent(c.env, kiloUserId, event);
}

type SessionDeleteRow = typeof cli_sessions_v2.$inferSelect;

function notifySessionDeleted(
  c: Context<ApiContext>,
  kiloUserId: string,
  row: Pick<
    SessionDeleteRow,
    | 'session_id'
    | 'cloud_agent_worktree_id'
    | 'parent_session_id'
    | 'organization_id'
    | 'git_url'
    | 'git_branch'
    | 'created_on_platform'
  >,
  deletedAt: string,
  retireSession?: true
): void {
  notifyUserSessionEventFromContext(
    c,
    kiloUserId,
    {
      type: 'session.deleted',
      data: {
        source: 'v2',
        sessionId: row.session_id,
        worktreeId: row.cloud_agent_worktree_id,
        parentSessionId: row.parent_session_id,
        organizationId: row.organization_id,
        gitUrl: row.git_url,
        gitBranch: row.git_branch,
        createdOnPlatform: row.created_on_platform,
        deletedAt,
      },
    },
    retireSession
  );
}

function ownedSessionTree(kiloUserId: string, sessionId: string, maxDepth?: number) {
  return sql`
    WITH RECURSIVE tree AS (
      SELECT
        session_id,
        parent_session_id,
        kilo_user_id,
        organization_id,
        0 AS depth,
        ARRAY[session_id] AS path
      FROM ${cli_sessions_v2}
      WHERE session_id = ${sessionId} AND kilo_user_id = ${kiloUserId}
      UNION ALL
      SELECT
        c.session_id,
        c.parent_session_id,
        c.kilo_user_id,
        c.organization_id,
        t.depth + 1,
        t.path || c.session_id
      FROM ${cli_sessions_v2} c
      INNER JOIN tree t ON c.parent_session_id = t.session_id AND c.kilo_user_id = t.kilo_user_id
      WHERE NOT (c.session_id = ANY(t.path))
        ${maxDepth === undefined ? sql`` : sql`AND t.depth < ${maxDepth}`}
    )
  `;
}

type SessionDeletedRow = Pick<
  SessionDeleteRow,
  | 'session_id'
  | 'cloud_agent_worktree_id'
  | 'parent_session_id'
  | 'organization_id'
  | 'git_url'
  | 'git_branch'
  | 'created_on_platform'
>;

async function resumePersonalSessionEraseIfRetired(
  c: Context<ApiContext>,
  kiloUserId: string,
  sessionId: string,
  enterStage: RecordSessionDeleteStage
) {
  enterStage('retirement_lookup');
  const db = getWorkerDb(c.env.HYPERDRIVE.connectionString);
  const [retirement] = await db
    .select({ rootSessionId: cli_session_retirements.erase_root_session_id })
    .from(cli_session_retirements)
    .where(
      and(
        eq(cli_session_retirements.kilo_user_id, kiloUserId),
        eq(cli_session_retirements.session_id, sessionId)
      )
    )
    .limit(1)
    .for('key share');
  if (!retirement) return null;
  return finishPersonalSessionErase(c, kiloUserId, retirement.rootSessionId, enterStage);
}

async function finishPersonalSessionErase(
  c: Context<ApiContext>,
  kiloUserId: string,
  rootSessionId: string,
  enterStage: RecordSessionDeleteStage
) {
  try {
    enterStage('erase_worklist');
    if (
      await drainSessionErases(c.env, 'http_session_delete', Date.now() + 3_000, {
        kiloUserId,
        rootSessionId,
      })
    ) {
      return c.json({ success: true }, 200);
    }
  } catch (error) {
    logSessionErasePending('http_session_delete', sessionEraseFailureReason(error));
  }
  return c.json({ success: true, cleanup: 'pending' }, 202);
}

/**
 * True only for a real request cancellation. A database failure on a canceled request must take
 * the sanitized retryable path, so the signal state alone is not enough.
 */
function isRequestAbort(signal: AbortSignal, error: unknown): boolean {
  return error === signal.reason || (error instanceof DOMException && error.name === 'AbortError');
}

type ShareDatabaseFailureReason =
  | 'authorization_failed'
  | 'identity_failed'
  | 'publication_failed'
  | 'unshare_authorization_failed'
  | 'unshare_failed';

/**
 * One fixed log event for a share database failure. The caught error, its message and every
 * identifier stay out of the log; the reason names only the stage that failed.
 */
function logShareUnavailable(reason: ShareDatabaseFailureReason): void {
  console.error('share_unavailable', { reason });
}

/** The retryable answer a share database failure returns, identical for every stage. */
function shareUnavailableResponse(c: Context<ApiContext>) {
  return c.json({ success: false, error: 'share_unavailable', reason: 'database_error' }, 503, {
    'cache-control': 'no-store',
  });
}

async function deletePersonalSessionTree(
  c: Context<ApiContext>,
  kiloUserId: string,
  sessionId: string,
  enterStage: RecordSessionDeleteStage,
  expectedCloudSessionId?: z.input<typeof cloudAgentSessionIdSchema>
) {
  const db = getWorkerDb(c.env.HYPERDRIVE.connectionString);
  let deleted: PersonalSessionEraseOutcome;
  try {
    enterStage('delete_transaction');
    deleted = await commitPersonalSessionErase(db, kiloUserId, sessionId, expectedCloudSessionId);
  } catch (error) {
    if (error instanceof SessionDeleteRaceError) {
      return c.json({ success: false, error: SESSION_DELETE_RETRY }, 409);
    }
    // A canceled request must observe its own abort, not a synthesized answer.
    if (isRequestAbort(c.req.raw.signal, error)) throw error;
    // The transaction rolled back, so the rows and the ledger write are unchanged.
    logHostedDeleteFailed('http_delete_personal', error);
    return c.json({ success: false, error: SESSION_DELETE_RETRY }, 409);
  }

  if (deleted.kind === 'workspace_conflict') {
    return c.json({ success: false, error: WORKSPACE_IDENTITY_CONFLICT }, 409);
  }
  if (deleted.kind === 'not_found') {
    return (
      (await resumePersonalSessionEraseIfRetired(c, kiloUserId, sessionId, enterStage)) ??
      c.json({ success: false, error: 'session_not_found' }, 404)
    );
  }
  notifyDeletedSessionRows(c, kiloUserId, deleted.ids, deleted.rows, true);
  if (expectedCloudSessionId !== undefined) {
    // The managed-personal request carries the exact hosted binding, so the tombstone runs on
    // the response path. The ledger stays open until it succeeds, and the notification above is
    // already sent, so a Session Sync dependency failure delays only the hosted delete.
    let hostedSettled = false;
    try {
      hostedSettled = await tombstoneManagedPersonalErase(c, kiloUserId, deleted.bindings);
    } catch (error) {
      // The committed delete recorded its bindings, so the ledger keeps the tombstone work.
      logHostedDeleteFailed('http_delete_personal', error);
      return c.json({ success: false, error: SESSION_DELETE_RETRY }, 409);
    }
    if (!hostedSettled) {
      // The ledger keeps the committed phase and its bindings, so a retry repeats only the
      // hosted tombstone even while the local cleanup worklist is still pending.
      return c.json({ success: false, error: SESSION_DELETE_RETRY }, 409);
    }
    try {
      await settleManagedPersonalSessionErase(getWorkerDb(c.env.HYPERDRIVE.connectionString), {
        kiloUserId,
        sessionId,
        cloudAgentSessionId: expectedCloudSessionId,
      });
    } catch (error) {
      if (error instanceof SessionDeleteRaceError) {
        return c.json({ success: false, error: SESSION_DELETE_RETRY }, 409);
      }
      logHostedDeleteFailed('http_delete_personal', error);
      return c.json({ success: false, error: SESSION_DELETE_RETRY }, 409);
    }
  }
  return finishPersonalSessionErase(c, kiloUserId, sessionId, enterStage);
}

/**
 * Tombstones the managed personal root and every deleted descendant in Session Sync. A refusal is
 * reported so the caller keeps the delete unsettled and retries; an unconfigured deployment keeps
 * its PostgreSQL-only behavior.
 */
async function tombstoneManagedPersonalErase(
  c: Context<ApiContext>,
  kiloUserId: string,
  bindings: readonly HostedDeleteBinding[]
): Promise<boolean> {
  for (const binding of bindings) {
    const outcome = await tombstoneSessionSyncSession({
      env: c.env,
      ctx: getOptionalExecutionContext(c),
      kiloUserId,
      organizationId: binding.organizationId,
      kiloSessionId: binding.kiloSessionId,
      cloudAgentSessionId: binding.cloudAgentSessionId,
    });
    if (outcome === 'failed') return false;
  }
  return true;
}

function notifyDeletedSessionRows(
  c: Context<ApiContext>,
  kiloUserId: string,
  orderedSessionIds: string[],
  deletedRows: SessionDeletedRow[],
  retireSession?: true
): void {
  const deletedAt = new Date().toISOString();
  const deletedRowsBySessionId = new Map(deletedRows.map(row => [row.session_id, row]));
  for (const sessionId of orderedSessionIds) {
    const row = deletedRowsBySessionId.get(sessionId);
    if (row) notifySessionDeleted(c, kiloUserId, row, deletedAt, retireSession);
  }
}

// The delete rows are committed before cleanup starts. Before the caller is
// told the delete succeeded, two guarantees stay on the response path: the
// access cache must stop serving the session, and the ingest object must hold
// its deleted marker so a same-ID registration cannot pass the creation
// probes. Both are confirmed concurrently and bounded well inside the web
// budget. Physical cleanup is handed to the request's waitUntil under a wider
// bound, and `clear` writes the same marker again. Each call keeps its own
// transient-error retry inside its bound.
export const SESSION_DELETE_CONFIRM_BUDGET_MS = 4_000;
export const SESSION_DELETE_CLEANUP_BUDGET_MS = 10_000;

type SessionCleanupObject = 'access_cache' | 'ingest' | 'ingest_marker' | 'user_connection';
type SessionCleanupFailureCode = 'deadline_exceeded' | 'do_error';
type SessionCleanupFailure = { object: SessionCleanupObject; code: SessionCleanupFailureCode };

const SESSION_DELETE_PENDING_CODE: Record<
  'access_cache' | 'ingest_marker',
  Record<SessionCleanupFailureCode, string>
> = {
  access_cache: { deadline_exceeded: 'eviction_budget_exceeded', do_error: 'eviction_failed' },
  ingest_marker: { deadline_exceeded: 'marker_budget_exceeded', do_error: 'marker_failed' },
};

function sessionCleanupFailure(
  object: SessionCleanupObject,
  error: unknown
): SessionCleanupFailure {
  return {
    object,
    code: isDurableObjectRetryDeadline(error) ? 'deadline_exceeded' : 'do_error',
  };
}

function collectSessionCleanupFailures(
  tasks: ReadonlyArray<readonly [SessionCleanupObject, Promise<unknown>]>,
  results: readonly PromiseSettledResult<unknown>[]
): SessionCleanupFailure[] {
  return results.flatMap((result, index) => {
    const task = tasks[index];
    return result.status === 'rejected' && task
      ? [sessionCleanupFailure(task[0], result.reason)]
      : [];
  });
}

function reportSessionCleanupFailures(
  sessionCount: number,
  failures: readonly SessionCleanupFailure[]
): void {
  if (failures.length === 0) return;
  const grouped = new Map<string, SessionCleanupFailure & { count: number }>();
  for (const failure of failures) {
    const key = `${failure.object}:${failure.code}`;
    const entry = grouped.get(key);
    if (entry) entry.count += 1;
    else grouped.set(key, { ...failure, count: 1 });
  }
  console.error(
    JSON.stringify({
      type: 'session_delete_cleanup_failed',
      sessionCount,
      failedCount: failures.length,
      failures: [...grouped.values()],
    })
  );
}

function reportSessionCleanupPending(
  sessionCount: number,
  failures: readonly SessionCleanupFailure[]
): void {
  const codes = new Set(
    failures.flatMap(failure =>
      failure.object === 'access_cache' || failure.object === 'ingest_marker'
        ? [SESSION_DELETE_PENDING_CODE[failure.object][failure.code]]
        : []
    )
  );
  for (const code of codes) {
    console.warn(JSON.stringify({ type: 'session_delete_cleanup_pending', code, sessionCount }));
  }
}

/**
 * Confirms the deleted marker in every session's ingest object and evicts the
 * access-cache entry for every deleted session before the delete answers.
 * A failed eviction is retried by the waitUntil handoff; `clear` writes the
 * marker again for every session.
 */
async function confirmDeletedSessionState(
  c: Context<ApiContext>,
  kiloUserId: string,
  orderedSessionIds: string[]
): Promise<{ confirmed: boolean; evictionIncomplete: boolean }> {
  const scope = { deadlineAt: Date.now() + SESSION_DELETE_CONFIRM_BUDGET_MS };
  const tasks: Array<readonly [SessionCleanupObject, Promise<unknown>]> = [];
  for (const sessionId of orderedSessionIds) {
    // Both calls mutate, so native retries never redeliver them: the scope only
    // refuses to start after the deadline and abandons a late answer.
    tasks.push([
      'access_cache',
      withCallScope(scope, () => getSessionAccessCacheDO(c.env, { kiloUserId }).remove(sessionId)),
    ]);
    tasks.push([
      'ingest_marker',
      withCallScope(scope, () =>
        getSessionIngestDO(c.env, { kiloUserId, sessionId }).markDeleted(kiloUserId, sessionId)
      ),
    ]);
  }
  const results = await Promise.allSettled(tasks.map(([, run]) => run));
  const failures = collectSessionCleanupFailures(tasks, results);
  reportSessionCleanupFailures(orderedSessionIds.length, failures);
  reportSessionCleanupPending(orderedSessionIds.length, failures);
  return {
    confirmed: failures.length === 0,
    evictionIncomplete: failures.some(failure => failure.object === 'access_cache'),
  };
}

/**
 * Clears ingest content and live-connection state for every deleted session,
 * plus any access-cache eviction that missed its response-path budget.
 *
 * `allSettled` keeps the handed-off promise alive until every clear settles or
 * its deadline aborts it: one early failure must not end the handoff while the
 * other clears still run.
 */
async function finishSessionTreeDeletion(
  c: Context<ApiContext>,
  kiloUserId: string,
  orderedSessionIds: string[],
  deletedRows: SessionDeletedRow[],
  evictionIncomplete: boolean
) {
  notifyDeletedSessionRows(c, kiloUserId, orderedSessionIds, deletedRows);
  const scope = { deadlineAt: Date.now() + SESSION_DELETE_CLEANUP_BUDGET_MS };
  const tasks: Array<readonly [SessionCleanupObject, Promise<unknown>]> = [];
  for (const sessionId of orderedSessionIds) {
    if (evictionIncomplete) {
      tasks.push([
        'access_cache',
        withCallScope(scope, () =>
          getSessionAccessCacheDO(c.env, { kiloUserId }).remove(sessionId)
        ),
      ]);
    }
    tasks.push([
      'ingest',
      withCallScope(scope, () =>
        getSessionIngestDO(c.env, { kiloUserId, sessionId }).clear({ kiloUserId, sessionId })
      ),
    ]);
    tasks.push([
      'user_connection',
      withCallScope(scope, () =>
        getUserConnectionDO(c.env, { kiloUserId }).clearSession(sessionId)
      ),
    ]);
  }
  const results = await Promise.allSettled(tasks.map(([, run]) => run));
  reportSessionCleanupFailures(
    orderedSessionIds.length,
    collectSessionCleanupFailures(tasks, results)
  );
}

/**
 * Runs the remaining cleanup outside the delete response when the runtime
 * offers an execution context. A caller without one still gets a complete
 * cleanup.
 */
async function handOffSessionTreeDeletion(
  c: Context<ApiContext>,
  kiloUserId: string,
  orderedSessionIds: string[],
  deletedRows: SessionDeletedRow[],
  evictionIncomplete: boolean
): Promise<void> {
  const cleanup = finishSessionTreeDeletion(
    c,
    kiloUserId,
    orderedSessionIds,
    deletedRows,
    evictionIncomplete
  );
  const executionContext = getOptionalExecutionContext(c);
  if (executionContext) {
    executionContext.waitUntil(cleanup);
    return;
  }
  await cleanup;
}

async function deleteOwnedLeafSession(
  c: Context<ApiContext>,
  sessionId: string,
  authority: { userId: string } | { requestId: string; claimToken: string },
  enterStage?: RecordSessionDeleteStage
) {
  const db = getWorkerDb(c.env.HYPERDRIVE.connectionString);
  async function loadCandidate(reader: Pick<typeof db, 'select'>, userId: string) {
    if (await isWorktreeSessionDeleting(reader, userId, sessionId)) {
      return { kind: 'worktree_deleting' } as const;
    }
    const [row] = await reader
      .select()
      .from(cli_sessions_v2)
      .where(
        and(eq(cli_sessions_v2.session_id, sessionId), eq(cli_sessions_v2.kilo_user_id, userId))
      )
      .limit(1);
    return { kind: 'checked', row } as const;
  }

  let legacyRow: SessionDeleteRow | undefined;
  if ('userId' in authority) {
    enterStage?.('access_checks');
    const candidate = await loadCandidate(db, authority.userId);
    if (candidate.kind === 'worktree_deleting') {
      return c.json({ success: false, error: 'worktree_deleting' }, 409);
    }
    if (!candidate.row) {
      enterStage?.('durable_object_cleanup');
      await clearSessionLocalState(c.env, authority.userId, sessionId);
      return c.json({ success: false, error: 'session_not_found', cleanup: 'done' }, 404);
    }
    legacyRow = candidate.row;
  }
  try {
    enterStage?.('delete_transaction');
    const result = await runSessionDeleteTransaction(db, async tx => {
      const job = 'requestId' in authority ? authority : undefined;
      let kiloUserId = 'userId' in authority ? authority.userId : null;
      if (job) {
        const [request] = await tx
          .select({ owner: user_deletion_requests.user_id })
          .from(user_deletion_requests)
          .where(eq(user_deletion_requests.id, job.requestId));
        kiloUserId = request?.owner ?? null;
      }
      if (!kiloUserId) return { kind: 'unauthorized' } as const;
      await lockSessionRetirement(tx, kiloUserId, [sessionId]);

      const candidate = job
        ? await loadCandidate(tx, kiloUserId)
        : ({ kind: 'checked', row: legacyRow } as const);
      const ownedSession = and(
        eq(cli_sessions_v2.session_id, sessionId),
        eq(cli_sessions_v2.kilo_user_id, kiloUserId)
      );
      let leaf: SessionDeleteRow | undefined;
      if (candidate.kind === 'checked') {
        const existing = candidate.row;
        if (existing?.cloud_agent_worktree_id != null) {
          await lockSessionWorkspaces(tx, kiloUserId, [existing]);
        }
        if (existing?.cloud_agent_session_scope_id) {
          await tx
            .select({ sessionId: cli_sessions_v2.session_id })
            .from(cli_sessions_v2)
            .where(
              and(
                eq(cli_sessions_v2.cloud_agent_session_id, existing.cloud_agent_session_scope_id),
                eq(cli_sessions_v2.kilo_user_id, kiloUserId),
                isNull(cli_sessions_v2.parent_session_id)
              )
            )
            .limit(1)
            .for('update');
        }
        if (existing) {
          [leaf] = await tx
            .select()
            .from(cli_sessions_v2)
            .where(ownedSession)
            .limit(1)
            .for('update');
        }
      }

      if (job) {
        const [request] = await tx
          .select({ id: user_deletion_requests.id })
          .from(user_deletion_requests)
          .where(
            and(
              eq(user_deletion_requests.id, job.requestId),
              eq(user_deletion_requests.user_id, kiloUserId),
              eq(user_deletion_requests.status, UserDeletionRequestStatus.InProgress),
              eq(
                user_deletion_requests.cloud_subject_resolution,
                UserDeletionCloudSubjectResolution.CurrentUser
              )
            )
          )
          .for('share');
        if (!request) return { kind: 'unauthorized' } as const;
        const [step] = await tx
          .select({ until: user_deletion_steps.claimed_until })
          .from(user_deletion_steps)
          .where(
            and(
              eq(user_deletion_steps.request_id, job.requestId),
              eq(user_deletion_steps.step_key, UserDeletionStepKey.CliV2Sessions),
              eq(user_deletion_steps.status, UserDeletionStepStatus.Running),
              eq(user_deletion_steps.claim_token, job.claimToken)
            )
          )
          .for('share');
        if (!step?.until) return { kind: 'unauthorized' } as const;
        const {
          rows: [lease],
        } = await tx.execute<{ live: boolean }>(
          sql`SELECT clock_timestamp() < ${step.until}::timestamptz AS live`
        );
        if (!lease?.live) return { kind: 'unauthorized' } as const;
      }

      if (candidate.kind === 'worktree_deleting') return candidate;
      if (!leaf) {
        if (job) {
          const [other] = await tx
            .select({ id: cli_sessions_v2.session_id })
            .from(cli_sessions_v2)
            .where(eq(cli_sessions_v2.session_id, sessionId))
            .limit(1);
          if (other) return { kind: 'owner_mismatch' } as const;
        }
        return { kind: 'gone', kiloUserId } as const;
      }

      const [child] = await tx
        .select({ sessionId: cli_sessions_v2.session_id })
        .from(cli_sessions_v2)
        .where(
          and(
            eq(cli_sessions_v2.parent_session_id, sessionId),
            eq(cli_sessions_v2.kilo_user_id, kiloUserId)
          )
        )
        .limit(1);
      if (child) return { kind: 'not_leaf' } as const;

      const lockedManifests = await lockWorktreeManifests(
        tx,
        leaf.cloud_agent_worktree_id == null ? [] : [leaf.cloud_agent_worktree_id]
      );
      // A deleted chat's public generations stop resolving in the same transaction, so no share
      // row outlives the row that authorized it.
      await revokeSessionShareGenerations(tx, { kiloUserId, sessionIds: [sessionId] });
      await tx.delete(cli_sessions_v2).where(ownedSession);
      if (leaf.cloud_agent_worktree_id != null) {
        await removeWorkspaceSessionTabs(tx, kiloUserId, leaf);
      }
      await removeDeletedSessionsFromManifests(tx, [leaf], lockedManifests);
      return { kind: 'deleted', kiloUserId, leaf } as const;
    });

    switch (result.kind) {
      case 'unauthorized':
        return c.json({ error: 'erasure_job_not_authorized' }, 403);
      case 'owner_mismatch':
        return c.json({ error: 'session_owner_mismatch' }, 403);
      case 'worktree_deleting':
        return c.json({ success: false, error: 'worktree_deleting' }, 409);
      case 'not_leaf':
        return c.json({ success: false, error: 'session_not_leaf' }, 409);
      case 'gone':
        enterStage?.('durable_object_cleanup');
        await clearSessionLocalState(c.env, result.kiloUserId, sessionId);
        return c.json({ success: false, error: 'session_not_found', cleanup: 'done' }, 404);
      case 'deleted':
        notifySessionDeleted(c, result.kiloUserId, result.leaf, new Date().toISOString());
        enterStage?.('durable_object_cleanup');
        await clearSessionLocalState(c.env, result.kiloUserId, sessionId);
        return c.json({ success: true }, 200);
    }
  } catch (error) {
    if (error instanceof SessionDeleteRaceError) {
      return c.json({ success: false, error: SESSION_DELETE_RETRY }, 409);
    }
    if (error instanceof HostedWorkspaceSessionDeleteError) {
      return c.json({ success: false, error: error.code }, 409);
    }
    throw error;
  }
}

accountErasureApi.get(
  accountErasureReceiver.metadataPath,
  c => accountErasureReceiver.stsProtectedResourceMetadata(c.env) ?? c.notFound()
);
accountErasureApi.post(
  '/internal/account-erasure/delete-leaf',
  async (c, next) => {
    const refusal = await accountErasureReceiver.admitSts(c.req.raw, c.env, accountErasureRoute, {
      waitUntil: promise => getOptionalExecutionContext(c)?.waitUntil(promise),
    });
    if (refusal) return refusal;
    return next();
  },
  bodyLimit({ maxSize: 512 }),
  zodJsonValidator(erasureTarget),
  async c => {
    const { requestId, claimToken, sessionId } = c.req.valid('json');
    try {
      return await deleteOwnedLeafSession(c, sessionId, { requestId, claimToken });
    } catch {
      const code = 'session_erasure_unavailable';
      console.error(code);
      return c.json({ error: code }, 503);
    }
  }
);

const createSessionSchema = z.object({
  sessionId: sessionIdSchema,
  parentSessionId: z.unknown().optional(),
});

/** Rolls back a runtime registration whose root stands in another tenant. */
class RuntimeTenantRefused extends Error {}

class SessionDeletedDuringCreate extends Error {}

async function notifyWorkspaceUpdates(
  c: Context<ApiContext>,
  organizationId: string | null,
  worktreeIds: readonly string[]
) {
  const legacyOrganizationId = c.get('legacyOrganizationId');
  if (
    legacyOrganizationId !== undefined &&
    normalizeOrganizationId(organizationId) !== legacyOrganizationId
  ) {
    return c.json({ success: false, error: 'workspace_not_found' }, 404);
  }
  const effectiveOrganizationId = legacyOrganizationId ?? organizationId;
  const ssoRefusal = await enforceLegacyOrganizationSso(c, effectiveOrganizationId);
  if (ssoRefusal) return ssoRefusal;
  if (worktreeIds.length === 0) return c.json({ delivered: 0 }, 200);
  const kiloUserId = c.get('user_id');
  const db = getWorkerDb(c.env.HYPERDRIVE.connectionString);
  const workspaces = await db
    .select({ worktreeId: cloud_agent_worktrees.worktree_id })
    .from(cloud_agent_worktrees)
    .leftJoin(
      organization_memberships,
      organizationMembershipJoinCondition({
        kiloUserId,
        organizationIdColumn: cloud_agent_worktrees.organization_id,
      })
    )
    .leftJoin(organizations, activeOrganizationJoinCondition(cloud_agent_worktrees.organization_id))
    .leftJoin(parentOrganizationsTable, parentOrganizationJoinCondition())
    .leftJoin(
      parentOrganizationMembershipsTable,
      parentOrganizationMembershipJoinCondition(kiloUserId)
    )
    .where(
      and(
        inArray(cloud_agent_worktrees.worktree_id, worktreeIds),
        eq(cloud_agent_worktrees.kilo_user_id, kiloUserId),
        effectiveOrganizationId === null
          ? isNull(cloud_agent_worktrees.organization_id)
          : eq(cloud_agent_worktrees.organization_id, effectiveOrganizationId),
        personalOrInheritedOrganizationCondition(cloud_agent_worktrees.organization_id)
      )
    );
  if (new Set(workspaces.map(workspace => workspace.worktreeId)).size !== worktreeIds.length) {
    console.warn({ event: 'workspace_update_notify_refused', count: worktreeIds.length });
    return c.json({ success: false, error: 'workspace_not_found' }, 404);
  }

  const result = await getUserConnectionDO(c.env, { kiloUserId }).notifyWorkspaceUpdates(
    worktreeIds,
    ...(effectiveOrganizationId !== null ? [effectiveOrganizationId] : [])
  );
  return c.json({ delivered: result.delivered }, 200);
}

const workspaceNotifyScopeSchema = z.object({ organizationId: z.uuid().nullable() });

api.post('/workspaces/notify', bodyLimit({ maxSize: 16 * 1024 }), async c => {
  const body = workspaceNotifyScopeSchema
    .extend({ worktreeIds: WorkspaceUpdateIdsSchema })
    .safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ success: false, error: 'Invalid body' }, 400);
  return notifyWorkspaceUpdates(c, body.data.organizationId, body.data.worktreeIds);
});

api.post(
  '/session',
  bodyLimit({ maxSize: 2048 }),
  zodJsonValidator(createSessionSchema),
  async c => {
    const body = c.req.valid('json');
    const runtime = c.get('runtimeSession');
    if (!runtimeSessionAllowed(runtime, body.sessionId)) {
      return c.json(RUNTIME_SESSION_REFUSED, 403);
    }
    const legacyOrganizationId = c.get('legacyOrganizationId');
    const sessionOrganizationId =
      runtime !== undefined ? runtime.organizationId : legacyOrganizationId;
    if (runtime === undefined) {
      const ssoRefusal = await enforceLegacyOrganizationSso(c, sessionOrganizationId);
      if (ssoRefusal) return ssoRefusal;
    }
    const personalOnly = c.get('userBearer') === 'uts' && runtime === undefined;
    const parent = sessionIdSchema
      .optional()
      .safeParse(personalOnly ? body.parentSessionId : undefined);
    if (!parent.success) return c.json({ success: false, error: 'Invalid parent session ID' }, 400);

    // Persist a placeholder session row.
    // This is intentionally minimal; we only need a working Hyperdrive -> Postgres path.
    const db = getWorkerDb(c.env.HYPERDRIVE.connectionString);
    const kiloUserId = c.get('user_id');
    const parentSessionId = parent.data;

    // Old clear and worktree deletion tombstones can exist without a SQL
    // retirement. Refuse them before inserting a placeholder.
    // Each probe gets its own 2-second budget: the second probe runs after the
    // insert and must not inherit a deadline spent inside the Postgres transaction.
    const probeTombstone = () => {
      const deadlineAt = Date.now() + 2_000;
      return withCallScope({ deadlineAt }, () =>
        getSessionIngestDO(
          c.env,
          { kiloUserId, sessionId: body.sessionId },
          { retry: stubRetryForDeadline(deadlineAt) }
        ).isDeleted()
      );
    };

    // Overlap the cold tombstone DO wake with the cache epoch read, DB connect,
    // BEGIN, the advisory lock and the retirement read. It is awaited inside the
    // transaction before any early return except session_retired, where its catch
    // still settles it safely.
    const preflightTombstone = probeTombstone().catch(() => false);

    // The pre-create epoch snapshot must complete before the transaction starts so
    // any invalidation that races the create is reflected in the post-commit warm;
    // the 2-second deadline bounds a stalled cache DO.
    const cacheEpochDeadlineAt = Date.now() + 2_000;
    let cacheEpoch: number | undefined;
    try {
      cacheEpoch = await withCallScope({ deadlineAt: cacheEpochDeadlineAt }, () =>
        getSessionAccessCacheDO(
          c.env,
          { kiloUserId },
          { retry: stubRetryForDeadline(cacheEpochDeadlineAt) }
        ).getInvalidationEpoch()
      );
    } catch {
      cacheEpoch = undefined;
    }

    const result = await db
      .transaction(async tx => {
        const retirement = await sessionRetirementForCreation(tx, {
          kiloUserId,
          sessionId: body.sessionId,
          ...(parentSessionId !== undefined && { parentSessionId }),
        });
        if (retirement.kind === 'retired') return { status: 'session_retired' } as const;
        const canCreate = await canCreateCliSessionForUser(tx, kiloUserId);
        let parentFound = false;
        if (canCreate && parentSessionId && parentSessionId !== body.sessionId) {
          const [parent] = await tx
            .select({ id: cli_sessions_v2.session_id })
            .from(cli_sessions_v2)
            .where(
              and(
                eq(cli_sessions_v2.session_id, parentSessionId),
                eq(cli_sessions_v2.kilo_user_id, kiloUserId),
                isNull(cli_sessions_v2.organization_id)
              )
            )
            .limit(1)
            .for('share');
          parentFound = parent !== undefined;
        }
        if (await preflightTombstone) return { status: 'session_deleted' } as const;
        if (!canCreate) {
          return { status: 'not_admitted' } as const;
        }
        if (parentSessionId && (parentSessionId === body.sessionId || !parentFound)) {
          return { status: 'session_not_found' } as const;
        }

        const [createdRow] = await tx
          .insert(cli_sessions_v2)
          .values({
            session_id: body.sessionId,
            kilo_user_id: kiloUserId,
            ...(sessionOrganizationId !== undefined && {
              organization_id: sessionOrganizationId,
            }),
            ...(parentSessionId ? { parent_session_id: parentSessionId } : {}),
          })
          .onConflictDoNothing({
            target: [cli_sessions_v2.session_id, cli_sessions_v2.kilo_user_id],
          })
          .returning();

        if (runtime !== undefined) {
          // A runtime root registers only in its token's tenant, and an organization tenant needs
          // the owner's live membership; otherwise nothing this statement wrote survives.
          if (
            !(await lockScopedUploadAccess(tx, kiloUserId, body.sessionId, runtime.organizationId))
          ) {
            throw new RuntimeTenantRefused();
          }
        } else if (personalOnly && !createdRow) {
          const [personal] = await tx
            .select({ id: cli_sessions_v2.session_id })
            .from(cli_sessions_v2)
            .where(
              and(
                eq(cli_sessions_v2.session_id, body.sessionId),
                eq(cli_sessions_v2.kilo_user_id, kiloUserId),
                isNull(cli_sessions_v2.organization_id),
                parentSessionId ? eq(cli_sessions_v2.parent_session_id, parentSessionId) : undefined
              )
            )
            .limit(1);
          if (!personal) return { status: 'session_not_found' } as const;
        } else if (legacyOrganizationId !== undefined && !createdRow) {
          const [existing] = await tx
            .select({ id: cli_sessions_v2.session_id })
            .from(cli_sessions_v2)
            .where(
              and(
                eq(cli_sessions_v2.session_id, body.sessionId),
                eq(cli_sessions_v2.kilo_user_id, kiloUserId),
                eq(cli_sessions_v2.organization_id, legacyOrganizationId)
              )
            )
            .limit(1);
          if (!existing) return { status: 'session_not_found' } as const;
        }

        // A failed final probe rolls back the placeholder while the retirement fence
        // is still held; a concurrent creator cannot adopt it before that decision.
        if (await probeTombstone()) throw new SessionDeletedDuringCreate();
        return { status: 'admitted', createdRow } as const;
      })
      .catch((error: unknown) => {
        if (error instanceof SessionDeletedDuringCreate)
          return { status: 'session_deleted' } as const;
        if (error instanceof RuntimeTenantRefused) return { status: 'session_not_found' } as const;
        const deadlineExceeded = isDurableObjectRetryDeadline(error);
        const retryable = deadlineExceeded || isTransientDurableObjectFailure(error);
        if (retryable) {
          console.warn({
            event: 'session_create_tombstone_probe_unavailable',
            outcome: deadlineExceeded ? 'timeout' : 'transient_failure',
          });
          return { status: 'unavailable' } as const;
        }
        throw error;
      });

    if (result.status === 'unavailable') {
      return c.json({ success: false, error: 'Service temporarily unavailable' }, 503, {
        'cache-control': 'no-store',
        'retry-after': '5',
      });
    }
    if (result.status === 'session_retired' || result.status === 'session_deleted') {
      return c.json({ success: false, error: result.status }, 409);
    }
    if (result.status === 'not_admitted') {
      return c.json({ success: false, error: 'User account not found' }, 403);
    }
    if (result.status === 'session_not_found') {
      return c.json({ success: false, error: 'session_not_found' }, 404);
    }

    const { createdRow } = result;

    if (createdRow) {
      const session = mapSessionEventRow(createdRow);
      notifyUserSessionEventFromContext(c, kiloUserId, {
        type: 'session.created',
        data: { source: 'v2', session, changedAt: session.updatedAt },
      });
      // The session-ready push fires from UserConnectionDO when a CLI heartbeat
      // first reports the session as remote-controllable — not here.
    }

    if (createdRow && cacheEpoch !== undefined) {
      // The cache warm is best-effort: run it on the response context so the
      // create response never waits for the access cache DO.
      const warmCache = (async () => {
        try {
          await getSessionAccessCacheDO(c.env, { kiloUserId }).putValidated(
            {
              sessionId: body.sessionId,
              organizationId: sessionOrganizationId ?? null,
              cloudAgentSessionScopeId: null,
            },
            cacheEpoch
          );
        } catch (error) {
          console.error('Failed to warm session access cache after create', {
            kiloUserId,
            sessionId: body.sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      })();
      const executionCtx = honoExecutionCtx(c);
      if (executionCtx) executionCtx.waitUntil(warmCache);
      else void warmCache;
    }

    return c.json(
      {
        id: body.sessionId,
        ingestPath: `/api/session/${body.sessionId}/ingest`,
      },
      200
    );
  }
);

api.delete('/session/:sessionId/managed-personal', async c => {
  const session = z
    .object({ sessionId: sessionIdSchema, cloudAgentSessionId: cloudAgentSessionIdSchema })
    .safeParse({
      sessionId: c.req.param('sessionId'),
      cloudAgentSessionId: c.req.query('cloudAgentSessionId'),
    });
  if (!session.success) return c.json({ success: false, error: 'Invalid session identity' }, 400);
  const kiloUserId = c.get('user_id');
  const { sessionId, cloudAgentSessionId } = session.data;
  const enterStage = await observeSessionDelete(c.req.raw.headers);
  const db = getWorkerDb(c.env.HYPERDRIVE.connectionString);
  enterStage('access_checks');
  if (await isWorktreeSessionDeleting(db, kiloUserId, sessionId)) {
    return c.json({ success: false, error: 'worktree_deleting' }, 409);
  }
  return deletePersonalSessionTree(c, kiloUserId, sessionId, enterStage, cloudAgentSessionId);
});

api.delete('/session/:sessionId', async c => {
  const rawSessionId = c.req.param('sessionId');
  const parsed = sessionIdSchema.safeParse(rawSessionId);
  if (!parsed.success) {
    return c.json({ success: false, error: 'Invalid sessionId', issues: parsed.error.issues }, 400);
  }

  const enterStage = await observeSessionDelete(c.req.raw.headers);
  // A scoped browser bearer carries the personal mutation: it owns only personal
  // rows, never a workspace, and never another user's tree.
  if (c.get('userBearer') === 'uts') {
    return deletePersonalSessionTree(c, c.get('user_id'), parsed.data, enterStage);
  }

  const db = getWorkerDb(c.env.HYPERDRIVE.connectionString);
  const kiloUserId = c.get('user_id');
  const legacyOrganizationId = c.get('legacyOrganizationId');
  if (c.get('deletionAudience')) {
    return deleteOwnedLeafSession(c, parsed.data, { userId: kiloUserId }, enterStage);
  }
  enterStage('access_checks');
  if (await isWorktreeSessionDeleting(db, kiloUserId, parsed.data)) {
    return c.json({ success: false, error: 'worktree_deleting' }, 409);
  }

  const accessibleSession = await resolveAccessibleKiloSession(
    c.env,
    {
      kiloUserId,
      kiloSessionId: parsed.data,
      ...(legacyOrganizationId !== undefined && {
        expectedOrganizationId: legacyOrganizationId,
      }),
    },
    getOptionalExecutionContext(c)
  );

  if (!accessibleSession) {
    const existingRows = await db
      .select({ session_id: cli_sessions_v2.session_id })
      .from(cli_sessions_v2)
      .where(
        and(
          eq(cli_sessions_v2.session_id, parsed.data),
          eq(cli_sessions_v2.kilo_user_id, kiloUserId),
          legacyOrganizationId !== undefined
            ? eq(cli_sessions_v2.organization_id, legacyOrganizationId)
            : undefined
        )
      )
      .limit(1);
    if (existingRows[0]) {
      return c.json({ success: false, error: 'session_not_found' }, 404);
    }
    if (legacyOrganizationId !== undefined) {
      return c.json({ success: false, error: 'session_not_found' }, 404);
    }
    const resumed = await resumePersonalSessionEraseIfRetired(
      c,
      kiloUserId,
      parsed.data,
      enterStage
    );
    if (resumed) return resumed;
    enterStage('durable_object_cleanup');
    await clearSessionLocalState(c.env, kiloUserId, parsed.data);
    return c.json({ success: false, error: 'session_not_found', cleanup: 'done' }, 404);
  }

  let deleted;
  try {
    enterStage('delete_transaction');
    deleted = await runSessionDeleteTransaction(db, async tx => {
      // Delete children first (FK is RESTRICT/NO ACTION).
      // This only covers direct/indirect descendants (not arbitrary cycles).
      const treeResult = await tx.execute<{
        session_id: string;
        organization_id: string | null;
        has_access: boolean;
      }>(sql`
    ${ownedSessionTree(kiloUserId, parsed.data, 10)}
    SELECT
      tree.session_id,
      tree.organization_id,
      tree.organization_id IS NULL
      OR EXISTS (
        SELECT 1
        FROM ${organization_memberships}
        INNER JOIN ${organizations}
          ON ${organizations.id} = ${organization_memberships.organization_id}
          AND ${organizations.deleted_at} IS NULL
        WHERE ${organization_memberships.organization_id} = tree.organization_id
          AND ${organization_memberships.kilo_user_id} = ${kiloUserId}
      )
      OR EXISTS (
        SELECT 1
        FROM ${organizations} AS active_target_organization
        INNER JOIN ${organizations} AS active_parent_organization
          ON active_parent_organization.id = active_target_organization.parent_organization_id
          AND active_parent_organization.deleted_at IS NULL
        INNER JOIN ${organization_memberships} AS active_parent_membership
          ON active_parent_membership.organization_id = active_target_organization.parent_organization_id
          AND active_parent_membership.kilo_user_id = ${kiloUserId}
          AND active_parent_membership.role IN (${sql.join(
            ORGANIZATION_PARENT_ACCESS_ROLES.map((role: string) => sql`${role}`),
            sql`, `
          )})
        WHERE active_target_organization.id = tree.organization_id
          AND active_target_organization.deleted_at IS NULL
      ) AS has_access
    FROM tree
    ORDER BY depth DESC
  `);

      const treeRows = treeResult.rows;
      const rootRow = treeRows.find(row => row.session_id === parsed.data);
      if (treeRows.length === 0 || !rootRow || !rootRow.has_access) {
        return null;
      }
      if (legacyOrganizationId !== undefined && rootRow.organization_id !== legacyOrganizationId) {
        return null;
      }
      const rootSsoOutcome = await checkLegacyOrganizationSso({
        connectionString: c.env.HYPERDRIVE.connectionString,
        kiloUserId,
        organizationId: rootRow.organization_id,
        ...readLegacyOrganizationSsoRequest(c),
      });
      if (rootSsoOutcome !== 'admitted') {
        throw new SessionDeleteSsoRefusal(
          rootSsoOutcome === 'sso_required' ? 'sso_required' : 'unavailable'
        );
      }
      if (treeRows.some(row => !row.has_access)) {
        return null;
      }
      if (
        legacyOrganizationId !== undefined &&
        treeRows.some(row => row.organization_id !== legacyOrganizationId)
      ) {
        throw new SessionDeleteScopeRefusal();
      }
      if (c.get('legacyInteractive') === true) {
        const descendantOrganizations = new Set<string>();
        for (const row of treeRows) {
          if (row.session_id !== parsed.data && row.organization_id !== null) {
            descendantOrganizations.add(row.organization_id);
          }
        }
        for (const organizationId of descendantOrganizations) {
          const outcome = await checkLegacyOrganizationSso({
            connectionString: c.env.HYPERDRIVE.connectionString,
            kiloUserId,
            organizationId,
            ...readLegacyOrganizationSsoRequest(c),
          });
          if (outcome !== 'admitted') {
            throw new SessionDeleteSsoRefusal(
              outcome === 'sso_required' ? 'sso_required' : 'unavailable'
            );
          }
        }
      }
      const orderedSessionIds = treeRows.map(r => r.session_id);
      await lockSessionRetirement(tx, kiloUserId, orderedSessionIds);
      const deletedRows = await tx
        .select()
        .from(cli_sessions_v2)
        .where(
          and(
            inArray(cli_sessions_v2.session_id, orderedSessionIds),
            eq(cli_sessions_v2.kilo_user_id, kiloUserId),
            legacyOrganizationId !== undefined
              ? eq(cli_sessions_v2.organization_id, legacyOrganizationId)
              : undefined
          )
        );
      const deletionSessionScopeId = deletedRows.find(
        row => row.session_id === parsed.data
      )?.cloud_agent_session_scope_id;
      const deletionTarget = deletedRows.find(row => row.session_id === parsed.data);
      if (deletionTarget === undefined) throw new SessionDeleteRaceError();

      const workspaceSessions = deletedRows.filter(row => row.cloud_agent_worktree_id != null);
      if (workspaceSessions.length > 0) {
        await lockSessionWorkspaces(tx, kiloUserId, workspaceSessions);
        for (const row of workspaceSessions) {
          await removeWorkspaceSessionTabs(tx, kiloUserId, row);
        }
      }
      if (deletionTarget) {
        await lockAndAssertWorkspaceRootSurvives(tx, {
          kiloUserId,
          row: {
            session_id: deletionTarget.session_id,
            cloud_agent_session_id: deletionTarget.cloud_agent_session_id,
            cloud_agent_worktree_id: deletionTarget.cloud_agent_worktree_id,
            parent_session_id: deletionTarget.parent_session_id,
          },
          organizationId: deletionTarget.organization_id,
        });
      }
      if (deletionSessionScopeId) {
        // Bootstrap and metadata mutations lock the session scope root before children.
        // Match that order even when deleting a subtree rooted at a child.
        await tx
          .select({ sessionId: cli_sessions_v2.session_id })
          .from(cli_sessions_v2)
          .where(
            and(
              eq(cli_sessions_v2.cloud_agent_session_id, deletionSessionScopeId),
              eq(cli_sessions_v2.kilo_user_id, kiloUserId),
              isNull(cli_sessions_v2.parent_session_id)
            )
          )
          .limit(1)
          .for('update');
      }
      const lockedManifests = await lockWorktreeManifests(
        tx,
        deletedRows.flatMap(row =>
          row.cloud_agent_worktree_id == null ? [] : [row.cloud_agent_worktree_id]
        )
      );
      for (const sessionId of orderedSessionIds) {
        await tx
          .delete(cli_sessions_v2)
          .where(
            and(
              eq(cli_sessions_v2.session_id, sessionId),
              eq(cli_sessions_v2.kilo_user_id, kiloUserId),
              legacyOrganizationId !== undefined
                ? eq(cli_sessions_v2.organization_id, legacyOrganizationId)
                : undefined
            )
          );
      }
      await removeDeletedSessionsFromManifests(tx, deletedRows, lockedManifests);
      // A deleted session's public links stop resolving in the same transaction, so no share row
      // outlives the rows that authorized it.
      await revokeSessionShareGenerations(tx, {
        kiloUserId,
        sessionIds: orderedSessionIds,
      });
      // Only a tree root can carry its own hosted binding; a child's scope id names the root and
      // is never a binding of its own.
      const hostedBindings: HostedDeleteBinding[] = deletedRows.flatMap(row =>
        row.parent_session_id === null && row.cloud_agent_session_id != null
          ? [
              {
                kiloSessionId: row.session_id,
                organizationId: row.organization_id,
                cloudAgentSessionId: row.cloud_agent_session_id,
              },
            ]
          : []
      );
      await recordHostedDeleteBindings(tx, {
        kiloUserId,
        sessionId: parsed.data,
        organizationId: deletionTarget.organization_id,
        bindings: hostedBindings,
      });
      return { orderedSessionIds, deletedRows, hosted: hostedBindings.length > 0 };
    });
  } catch (error) {
    if (error instanceof SessionDeleteScopeRefusal) {
      return c.json({ success: false, error: 'session_not_leaf' }, 409);
    }
    if (error instanceof SessionDeleteSsoRefusal) {
      return (
        legacyOrganizationSsoRefusal(c, error.outcome) ??
        c.json({ success: false, error: 'Service temporarily unavailable' }, 503, {
          'cache-control': 'no-store',
          'retry-after': '5',
        })
      );
    }
    if (error instanceof HostedWorkspaceSessionDeleteError) {
      return c.json({ success: false, error: error.code }, 409);
    }
    if (error instanceof SessionDeleteRaceError) {
      return c.json({ success: false, error: SESSION_DELETE_RETRY }, 409);
    }
    // A canceled request must observe its own abort, not a synthesized answer.
    if (isRequestAbort(c.req.raw.signal, error)) throw error;
    // The transaction rolled back: the rows, their manifest entries and the ledger are unchanged.
    logHostedDeleteFailed('http_delete', error);
    return c.json({ success: false, error: SESSION_DELETE_RETRY }, 409);
  }
  if (!deleted) {
    if (legacyOrganizationId !== undefined) {
      return c.json({ success: false, error: 'session_not_found' }, 404);
    }
    // The scheduled hosted-delete sweep is the only retry owner for a committed generic delete;
    // the HTTP retry keeps its base not-found / retirement-resume behavior.
    return (
      (await resumePersonalSessionEraseIfRetired(c, kiloUserId, parsed.data, enterStage)) ??
      c.json({ success: false, error: 'session_not_found' }, 404)
    );
  }
  enterStage('durable_object_cleanup');
  const confirmation = await confirmDeletedSessionState(c, kiloUserId, deleted.orderedSessionIds);
  await handOffSessionTreeDeletion(
    c,
    kiloUserId,
    deleted.orderedSessionIds,
    deleted.deletedRows,
    confirmation.evictionIncomplete
  );
  // Local cleanup and notifications describe the committed PostgreSQL delete and run first. The
  // hosted tombstone follows; an exception is pending work for the scheduled sweep, not a failure
  // that hides the completed cleanup.
  let hostedCleanupPending = false;
  if (deleted.hosted) {
    enterStage('session_sync_tombstone');
    try {
      hostedCleanupPending =
        (await tombstoneHostedDeleteRecord(
          getWorkerDb(c.env.HYPERDRIVE.connectionString),
          c.env,
          getOptionalExecutionContext(c),
          { kiloUserId, sessionId: parsed.data }
        )) === 'pending';
    } catch (error) {
      logHostedDeletePending('http_delete', error);
      hostedCleanupPending = true;
    }
  }
  return !confirmation.confirmed || hostedCleanupPending
    ? c.json({ success: true, cleanupPending: true }, 200)
    : c.json({ success: true }, 200);
});

api.post('/session/:sessionId/ingest', async c => {
  const rawSessionId = c.req.param('sessionId');
  const sessionIdParseResult = sessionIdSchema.safeParse(rawSessionId);
  if (!sessionIdParseResult.success) {
    return c.json(
      { success: false, error: 'Invalid sessionId', issues: sessionIdParseResult.error.issues },
      400
    );
  }

  const sessionId = sessionIdParseResult.data;
  if (!runtimeSessionAllowed(c.get('runtimeSession'), sessionId)) {
    return c.json(RUNTIME_SESSION_REFUSED, 403);
  }
  const ingestedAt = Date.now();
  const ingestRequestId = crypto.randomUUID();
  const kiloUserId = c.get('user_id');
  const utsUploadOrganizationId = c.get('utsUploadOrganizationId');
  const expectedOrganizationId =
    utsUploadOrganizationId !== undefined ? utsUploadOrganizationId : c.get('legacyOrganizationId');
  // The access lookup is the first database read of an ingest, and it also covers a
  // tenant-scoped upload. Label it here: an uncaught failure reports the route, not
  // which operation failed. A failure the read already reported is not repeated.
  let accessibleSession: Awaited<ReturnType<typeof resolveAccessibleKiloSession>>;
  try {
    accessibleSession = await resolveAccessibleKiloSession(
      c.env,
      {
        kiloUserId,
        kiloSessionId: sessionId,
        ...(expectedOrganizationId !== undefined && { expectedOrganizationId }),
      },
      getOptionalExecutionContext(c)
    );
  } catch (error) {
    // A Drizzle query error is a known database failure even when its cause is not
    // classified, so it keeps the operation label. Any other throwable stays with the
    // request boundary, which reports the route and method. Only a labeled failure is
    // marked as already reported.
    if (error instanceof DrizzleQueryError || describeDbFailure(error).reason !== 'unknown') {
      reportDbFailureOnce('session_access_read', error);
    }
    throw error;
  }

  if (!accessibleSession) {
    return c.json({ success: false, error: 'session_not_found' }, 404);
  }
  const ssoRefusal = await enforceLegacyOrganizationSso(c, accessibleSession.organizationId);
  if (ssoRefusal) return ssoRefusal;

  const result = await handleDirectIngestRequest(
    buildDirectIngestRequest(c, {
      kiloUserId,
      sessionId,
      ingestedAt,
      ingestRequestId,
      ...(expectedOrganizationId !== undefined && { expectedOrganizationId }),
    })
  );

  return c.json(result.body, result.status, result.headers);
});

/**
 * The stored session snapshot for one Kilo session the user can read. Its id
 * takes `storedSessionIdSchema` for the same reason the message page does: a
 * session created before the canonical `ses_…` shape keeps the id it was
 * created with, and its stored transcript is exported by that id.
 */
api.get('/session/:sessionId/export', async c => {
  const rawSessionId = c.req.param('sessionId');
  const parsed = storedSessionIdSchema.safeParse(rawSessionId);
  if (!parsed.success) {
    return c.json({ success: false, error: 'Invalid sessionId', issues: parsed.error.issues }, 400);
  }
  const runtime = c.get('runtimeSession');
  if (!runtimeSessionAllowed(runtime, parsed.data)) {
    return c.json(RUNTIME_SESSION_REFUSED, 403);
  }

  // Optional inclusive cut: export only the transcript up to this message.
  const rawUpToMessageId = c.req.query('upToMessageId');
  let upToMessageId: string | undefined;
  if (rawUpToMessageId !== undefined) {
    const parsedCut = messageIdSchema.safeParse(rawUpToMessageId);
    if (!parsedCut.success) {
      return c.json(
        { success: false, error: 'Invalid upToMessageId', issues: parsedCut.error.issues },
        400
      );
    }
    upToMessageId = parsedCut.data;
  }

  const kiloUserId = c.get('user_id');
  const legacyOrganizationId = c.get('legacyOrganizationId');
  const legacySso = readLegacyOrganizationSsoRequest(c);
  const result = await getSessionExport(c.env, parsed.data, kiloUserId, {
    upToMessageId,
    ...(runtime === undefined
      ? {
          personalOnly: c.get('userBearer') === 'uts',
          ...(legacyOrganizationId !== undefined && {
            expectedOrganizationId: legacyOrganizationId,
          }),
        }
      : { expectedOrganizationId: runtime.organizationId }),
    executionContext: getOptionalExecutionContext(c),
    ...(legacySso.legacyInteractive === true ||
    legacySso.legacyOrganizationId !== undefined ||
    legacySso.legacySsoOrganizationId !== undefined
      ? legacySso
      : {}),
  });

  if (result.status === 'sso_required') {
    return c.json({ success: false, error: 'sso_required' }, 403, {
      'cache-control': 'no-store',
    });
  }
  if (result.status === 'unavailable') {
    return c.json({ success: false, error: 'Service temporarily unavailable' }, 503, {
      'cache-control': 'no-store',
      'retry-after': '5',
    });
  }
  if (result.status !== 'ok') {
    return c.json({ success: false, error: result.status }, 404);
  }

  return c.body(result.stream, 200, {
    'content-type': 'application/json; charset=utf-8',
  });
});

const storedSessionDiffReadSchema = z.union([
  sessionDiffReadSchema,
  z.object({ kind: z.literal('missing') }),
]);

/**
 * The stored cumulative session diff (`session_diff` item) for one Kilo
 * session the user can read. Reads only that row, never the transcript.
 *
 * The id takes `storedSessionIdSchema`, like every other read of a stored
 * session: a session created before the canonical `ses_…` shape keeps the id it
 * was created with, and the details surface of such a session reads its
 * changes through this route.
 */
api.get('/session/:sessionId/diff', async c => {
  const parsed = storedSessionIdSchema.safeParse(c.req.param('sessionId'));
  if (!parsed.success) {
    return c.json({ success: false, error: 'Invalid sessionId', issues: parsed.error.issues }, 400);
  }

  const kiloUserId = c.get('user_id');
  const personalOnly = c.get('userBearer') === 'uts';
  const managedDiff = personalOnly && c.get('utsRoute') === 'diff';
  if (managedDiff) c.header('cache-control', 'no-store');
  const legacyOrganizationId = c.get('legacyOrganizationId');
  if (managedDiff) {
    if (!(await isPersonalDiffSession(c.env, kiloUserId, parsed.data))) {
      return c.json({ success: false, error: 'session_not_found' }, 404);
    }
  } else {
    const session = await resolveAccessibleKiloSession(
      c.env,
      {
        kiloUserId,
        kiloSessionId: parsed.data,
        ...(personalOnly && { personalOnly }),
        ...(legacyOrganizationId !== undefined && {
          expectedOrganizationId: legacyOrganizationId,
        }),
      },
      getOptionalExecutionContext(c)
    );
    if (!session) {
      return c.json({ success: false, error: 'session_not_found' }, 404);
    }
    if (c.get('legacyInteractive') === true) {
      const ssoRefusal = await enforceLegacyOrganizationSso(c, session.organizationId);
      if (ssoRefusal) return ssoRefusal;
    }
  }
  const rawDiff: unknown = managedDiff
    ? await getSessionIngestDO(c.env, {
        kiloUserId,
        sessionId: parsed.data,
      }).readPersonalSessionDiff()
    : await getSessionIngestDO(c.env, {
        kiloUserId,
        sessionId: parsed.data,
      }).readSessionDiff();
  if (
    managedDiff &&
    (rawDiff === null || !(await isPersonalDiffSession(c.env, kiloUserId, parsed.data)))
  ) {
    return c.json({ success: false, error: 'session_not_found' }, 404);
  }
  const read = storedSessionDiffReadSchema.safeParse(rawDiff);
  const diff: StoredSessionDiffRead = read.success ? read.data : { kind: 'invalid_data' };
  if (diff.kind === 'missing') {
    console.log({
      event: 'session_diff_read',
      sessionId: parsed.data,
      outcome: 'missing',
      fileCount: 0,
    });
    return c.json({ success: false, error: 'session_diff_missing' }, 404);
  }
  console.log({
    event: 'session_diff_read',
    sessionId: parsed.data,
    outcome: diff.kind,
    fileCount: diff.kind === 'value' ? diff.files.length : 0,
  });

  return c.json({ success: true, kiloSessionId: parsed.data, diff }, 200);
});

/**
 * Deadline for the best-effort session-metadata read on the initial page.
 *
 * The read runs alongside the history read and the page is complete without
 * its result, so it may never extend the page. It is a `withCallScope` bound
 * because the bound also caps the stub's native retry window and abandons an
 * answer the page can no longer use.
 * Comfortably above this read's normal cost and above the history read's own
 * p95, and far below the budget the control plane allows the page.
 */
const SESSION_METADATA_READ_DEADLINE_MS = 2_000;

/**
 * Budget for one paged history read against the session's Durable Object.
 * Strictly below the control plane's 8s upstream budget: a read that has not
 * answered by then is already lost to the caller, so it answers as a
 * retryable read failure here instead of holding the request open.
 */
const SESSION_HISTORY_READ_BUDGET_MS = 5_000;

type SessionHistoryReadOutcome = 'ok' | 'none' | 'too_large' | 'retryable_failure' | 'invalid_data';

type SessionHistoryRead = {
  history: KiloSdkMessageHistory | null;
  outcome: SessionHistoryReadOutcome;
  invalidDataStage?: 'history_do_read' | 'history_page_contract';
  contractIssues?: string[];
};

/** Bounded structural diagnostics for one history contract rejection. */
export const MAX_HISTORY_CONTRACT_ISSUES = 5;

/**
 * Field names whose value is a `z.record` in the history page contract
 * (`tools`, part/tool-state `metadata` and `input`, the json-schema format
 * `schema`, the output-length error `data`, and API-error
 * `responseHeaders`). The segment after one of these is a stored-content
 * key, so it is masked instead of logged.
 */
const RECORD_KEY_CONTAINERS: Record<string, true> = {
  data: true,
  input: true,
  metadata: true,
  responseHeaders: true,
  schema: true,
  tools: true,
};

/** Schema field names only; anything else in a path is stored content. */
const HISTORY_CONTRACT_PATH_SEGMENT = /^[A-Za-z0-9_]{1,32}$/;

function formatHistoryContractPath(path: readonly PropertyKey[]): string {
  if (path.length === 0) return '$';
  let formatted = '';
  let previous: PropertyKey | undefined;
  for (const segment of path) {
    if (typeof segment === 'number') {
      formatted = formatted === '' ? '[]' : `${formatted}[]`;
    } else if (
      typeof segment === 'string' &&
      HISTORY_CONTRACT_PATH_SEGMENT.test(segment) &&
      !(typeof previous === 'string' && RECORD_KEY_CONTAINERS[previous] === true)
    ) {
      formatted = formatted === '' ? segment : `${formatted}.${segment}`;
    } else {
      // A record key, a symbol, or any string that is not a plain schema
      // field name: stored content must never reach the log verbatim.
      formatted = formatted === '' ? '[*]' : `${formatted}[*]`;
    }
    previous = segment;
  }
  return formatted;
}

function historyContractBranchDepth(issues: readonly z.core.$ZodIssue[]): number {
  let depth = 0;
  for (const issue of issues) {
    let issueDepth = issue.path.length;
    if (issue.code === 'invalid_union' && issue.errors.length > 0) {
      issueDepth += Math.max(...issue.errors.map(branch => historyContractBranchDepth(branch)));
    }
    depth = Math.max(depth, issueDepth);
  }
  return depth;
}

function deepestHistoryContractBranch(
  branches: readonly (readonly z.core.$ZodIssue[])[]
): readonly z.core.$ZodIssue[] {
  let best: readonly z.core.$ZodIssue[] = [];
  let bestDepth = -1;
  for (const branch of branches) {
    const depth = historyContractBranchDepth(branch);
    if (depth > bestDepth) {
      best = branch;
      bestDepth = depth;
    }
  }
  return best;
}

/**
 * Structural-only summary of contract issues: masked path plus Zod code.
 * Issue messages, inputs and expected/received values never enter the
 * summary, so no stored content can leak into the log. Zod union branch
 * issue paths are relative to the union, so the union's own path prefixes
 * the chosen branch; the deepest branch wins, earliest on a tie.
 */
export function summarizeHistoryContractIssues(issues: readonly z.core.$ZodIssue[]): string[] {
  const seen = new Set<string>();
  const summarized: string[] = [];
  const visit = (current: readonly z.core.$ZodIssue[], prefix: readonly PropertyKey[]): void => {
    for (const issue of current) {
      if (summarized.length >= MAX_HISTORY_CONTRACT_ISSUES) return;
      const path = [...prefix, ...issue.path];
      if (issue.code === 'invalid_union' && issue.errors.length > 0) {
        visit(deepestHistoryContractBranch(issue.errors), path);
        continue;
      }
      const entry = `${formatHistoryContractPath(path)}:${issue.code}`;
      if (!seen.has(entry)) {
        seen.add(entry);
        summarized.push(entry);
      }
    }
  };
  visit(issues, []);
  return summarized;
}

/**
 * `persistedKiloSdkMessageHistorySchema` is a union whose page branch is
 * first, so a page-shaped rejection arrives as one `invalid_union` issue
 * wrapping every branch. The caller already knows the body is page-shaped,
 * so branch zero carries the actual page field paths.
 */
function summarizeHistoryPageContractIssues(issues: readonly z.core.$ZodIssue[]): string[] {
  if (issues.length === 1) {
    const [first] = issues;
    if (first && first.code === 'invalid_union' && first.errors.length > 0) {
      const [pageBranch] = first.errors;
      if (pageBranch) return summarizeHistoryContractIssues(pageBranch);
    }
  }
  return summarizeHistoryContractIssues(issues);
}

/**
 * The read did not answer, so nothing is known about the stored page: a retry
 * can still succeed and the caller must not be told its history is gone.
 */
const TRANSIENT_HISTORY_READ: SessionHistoryRead = {
  history: { kind: 'retryable_failure', phase: 'message_scan' },
  outcome: 'retryable_failure',
};

/**
 * A page the contract can validate has no `kind`; every failure variant has one.
 * A page also carries its next-page cursor, so a body with only a `messages`
 * array is not a page the worker failed to read — it is a body this worker
 * cannot attribute to the stored page, and must stay retryable.
 */
function isPageShapedHistory(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    'messages' in value &&
    Array.isArray(value.messages) &&
    'nextCursor' in value
  );
}

function historyReadOutcome(history: KiloSdkMessageHistory | null): SessionHistoryReadOutcome {
  if (history === null) return 'none';
  return 'kind' in history ? history.kind : 'ok';
}

/**
 * Classify what the Durable Object answered.
 *
 * Three outcomes are told apart, because the caller's recovery differs:
 * - a validated typed answer (a page, `too_large`, `retryable_failure`,
 *   `invalid_data`, or none) is returned verbatim;
 * - an answer shaped like a page that the contract rejects is the stored page
 *   itself, so it stays the terminal `invalid_data`;
 * - anything else — an unknown failure kind, a body this worker cannot read —
 *   is not evidence that the stored page is unreadable. Retrying a read that
 *   never answered is always safe, so it is reported as retryable.
 */
function classifyHistoryRead(rawHistory: unknown): SessionHistoryRead {
  const parsed = persistedKiloSdkMessageHistorySchema.nullable().safeParse(rawHistory);
  if (parsed.success) {
    const outcome = historyReadOutcome(parsed.data);
    return {
      history: parsed.data,
      outcome,
      ...(outcome === 'invalid_data' && { invalidDataStage: 'history_do_read' }),
    };
  }
  if (!isPageShapedHistory(rawHistory)) return TRANSIENT_HISTORY_READ;
  const contractIssues = summarizeHistoryPageContractIssues(parsed.error.issues);
  return {
    history: { kind: 'invalid_data' },
    outcome: 'invalid_data',
    invalidDataStage: 'history_page_contract',
    ...(contractIssues.length > 0 && { contractIssues }),
  };
}

/**
 * Paginated session-message history for any Kilo session the user owns.
 * Reuses the same `(owner, current organization membership)` check shape as
 * `SessionIngestRPC.findOwnedAccessibleSession` and delegates the bounded
 * read to `SessionIngestDO.readKiloSdkMessages`. Mobile uses the default
 * page size of 50; the existing max of 100 is honored for callers that
 * request more.
 *
 * The id takes `storedSessionIdSchema`: a session created before the
 * canonical `ses_…` shape was issued keeps the id it was created with, and
 * this read is what shows its stored transcript. The access check below, not
 * the id shape, decides who may read it.
 */
api.get('/session/:sessionId/messages', async c => {
  const rawSessionId = c.req.param('sessionId');
  const parsed = storedSessionIdSchema.safeParse(rawSessionId);
  if (!parsed.success) {
    return c.json({ success: false, error: 'Invalid sessionId', issues: parsed.error.issues }, 400);
  }

  const limitParam = c.req.query('limit');
  const beforeParam = c.req.query('before');
  // Apply the shared default at the HTTP layer too so the value passed to
  // the contract schema (and onward to the DO) is always defined. The
  // contract schema's `.default(...)` is the source of truth; this is a
  // symmetry shortcut that also keeps the JSON response and any logging
  // explicit about the page size.
  const limitParsed =
    limitParam === undefined
      ? { success: true as const, data: DEFAULT_KILO_SDK_MESSAGE_PAGE_SIZE }
      : z.coerce
          .number()
          .int()
          .positive()
          .max(MAX_KILO_SDK_MESSAGE_HISTORY_PAGE_SIZE)
          .safeParse(limitParam);
  if (!limitParsed.success) {
    return c.json({ success: false, error: 'Invalid limit' }, 400);
  }
  const beforeParsed =
    beforeParam === undefined
      ? { success: true as const, data: undefined }
      : z.string().min(1).max(MAX_KILO_SDK_MESSAGES_CURSOR_LENGTH).safeParse(beforeParam);
  if (!beforeParsed.success) {
    return c.json({ success: false, error: 'Invalid before' }, 400);
  }

  const kiloUserId = c.get('user_id');
  const inputParse = getSessionMessagesSchema.safeParse({
    kiloUserId,
    kiloSessionId: parsed.data,
    limit: limitParsed.data,
    before: beforeParsed.data,
  });
  if (!inputParse.success) {
    return c.json(
      { success: false, error: 'Invalid paging input', issues: inputParse.error.issues },
      400
    );
  }

  const db = getWorkerDb(c.env.HYPERDRIVE.connectionString);
  const legacyOrganizationId = c.get('legacyOrganizationId');
  // Mirrors `SessionIngestRPC.findOwnedAccessibleSession`. The join is
  // duplicated here (instead of going through the RPC) because importing
  // `SessionIngestRPC` from `routes/api.ts` would create a cycle
  // `api.ts -> session-ingest-rpc.ts -> app.ts -> api.ts` and break the
  // node-env vitest suite that loads this module. Keep the two queries
  // in sync if the access shape ever changes.
  const authorized = await db
    .select({
      sessionId: cli_sessions_v2.session_id,
      organizationId: cli_sessions_v2.organization_id,
    })
    .from(cli_sessions_v2)
    .leftJoin(
      organization_memberships,
      organizationMembershipJoinCondition({
        kiloUserId,
        organizationIdColumn: cli_sessions_v2.organization_id,
      })
    )
    .leftJoin(organizations, activeOrganizationJoinCondition(cli_sessions_v2.organization_id))
    .leftJoin(parentOrganizationsTable, parentOrganizationJoinCondition())
    .leftJoin(
      parentOrganizationMembershipsTable,
      parentOrganizationMembershipJoinCondition(kiloUserId)
    )
    .where(
      and(
        eq(cli_sessions_v2.session_id, inputParse.data.kiloSessionId),
        eq(cli_sessions_v2.kilo_user_id, kiloUserId),
        c.get('userBearer') === 'uts'
          ? isNull(cli_sessions_v2.organization_id)
          : personalOrInheritedOrganizationCondition(cli_sessions_v2.organization_id),
        legacyOrganizationId !== undefined
          ? eq(cli_sessions_v2.organization_id, legacyOrganizationId)
          : undefined
      )
    )
    .limit(1);
  const authorizedRow = authorized[0];
  if (authorizedRow === undefined) {
    return c.json({ success: false, error: 'session_not_found' }, 404);
  }
  const ssoRefusal = await enforceLegacyOrganizationSso(c, authorizedRow.organizationId);
  if (ssoRefusal) return ssoRefusal;

  // The initial page also carries the session metadata. That read is
  // best-effort and independent of the history read, so it starts alongside it
  // rather than after it: a second serial Durable Object round trip is pure
  // added latency on the page the caller is waiting for. Its own deadline
  // means a stalled RPC cannot hold the page open, and the rejection is
  // absorbed here so a failed metadata read can never fail the page — or
  // surface as an unhandled rejection when the history read throws first.
  const sessionInfoDeadlineAt = Date.now() + SESSION_METADATA_READ_DEADLINE_MS;
  const sessionInfoPromise =
    inputParse.data.before === undefined
      ? withCallScope(
          { deadlineAt: sessionInfoDeadlineAt },
          async () =>
            await getSessionIngestDO(
              c.env,
              { kiloUserId, sessionId: inputParse.data.kiloSessionId },
              { retry: stubRetryForDeadline(sessionInfoDeadlineAt) }
            ).readKiloSdkSessionSnapshot()
        ).catch((error: unknown) => {
          console.warn(
            `Failed to fetch session snapshot for session ${inputParse.data.kiloSessionId}:`,
            error instanceof Error ? error.message : error
          );
          return undefined;
        })
      : undefined;

  const readStartedAt = Date.now();
  // One budget for the read and its confirming retry, so neither can push the
  // answer past what the caller can still use.
  const readDeadlineAt = readStartedAt + SESSION_HISTORY_READ_BUDGET_MS;

  const readOnce = async (): Promise<SessionHistoryRead | 'transient'> => {
    try {
      const rawHistory: unknown = await withCallScope(
        { deadlineAt: readDeadlineAt },
        async () =>
          await getSessionIngestDO(
            c.env,
            { kiloUserId, sessionId: inputParse.data.kiloSessionId },
            { retry: stubRetryForDeadline(readDeadlineAt) }
          ).readKiloSdkMessages({
            limit: inputParse.data.limit,
            before: inputParse.data.before,
          })
      );
      return classifyHistoryRead(rawHistory);
    } catch (error) {
      const deadlineExceeded = isDurableObjectRetryDeadline(error);
      const retryable = deadlineExceeded || isTransientDurableObjectFailure(error);
      // A DO isolate reset is `retryable:false` upstream and would otherwise
      // leave the read unattributable in production. Log it once.
      console.warn({
        event: 'kilo_sdk_history_read_failed',
        stage: 'history_do_read',
        budget: 'session_history_read',
        outcome: deadlineExceeded ? 'timeout' : retryable ? 'transient_failure' : 'rejected',
      });
      // The platform dropped the hop or the read outlived its budget: the read
      // never answered, which says nothing about the stored page. Answer the
      // retryable read failure instead of a 500 the caller cannot classify.
      if (!retryable) {
        throw error;
      }
      return 'transient';
    }
  };

  let read = await readOnce();
  if (read !== 'transient' && read.outcome === 'invalid_data') {
    // Ingest rewrites a session's rows while the client reads them, so one read
    // can see a page whose stored identities do not line up yet — the same page
    // then answers a page a moment later. Only an answer that repeats is
    // evidence the stored page itself is unreadable, and only then may the
    // caller be told its history is gone.
    read = await readOnce();
  }
  // A read that never answered on the confirming attempt says nothing about the
  // stored page either, so it is never reported as the terminal kind.
  const history = read === 'transient' ? TRANSIENT_HISTORY_READ.history : read.history;
  const outcome = read === 'transient' ? TRANSIENT_HISTORY_READ.outcome : read.outcome;
  const page = history !== null && !('kind' in history) ? history : null;
  // Exactly one structured read-outcome line per request, in the same plain
  // object shape as `direct_ingest_ok`, so `cloudflare-logpush` names the read
  // (and its typed outcome) that a stale-transcript report blames.
  console.log({
    event: 'kilo_sdk_history_read',
    sessionId: inputParse.data.kiloSessionId,
    limit: inputParse.data.limit,
    hasCursor: inputParse.data.before !== undefined,
    outcome,
    ...(read !== 'transient' && read.invalidDataStage && { stage: read.invalidDataStage }),
    ...(read !== 'transient' && read.contractIssues ? { contractIssues: read.contractIssues } : {}),
    messageCount: page?.messages.length ?? 0,
    omittedItemCount: page?.omittedItemCount ?? 0,
    hasNextCursor: page ? page.nextCursor !== null : false,
    durationMs: Date.now() - readStartedAt,
  });

  // Session-level state travels with the bounded message page so a client can
  // restore it on open and on reconnect without a second snapshot round trip.
  // The CLI goal lives in `session.info.metadata`, so only the metadata is
  // forwarded (never the whole session info). Only the initial page (no
  // cursor) carries it: older-message pages never rebuild the session header.
  // Best-effort: a snapshot read failure must not fail the message page; the
  // live session events still carry goal updates.
  let sessionMetadata: Record<string, unknown> | null = null;
  const rawSessionInfo: unknown = await sessionInfoPromise;
  if (typeof rawSessionInfo === 'object' && rawSessionInfo !== null) {
    const info =
      'kind' in rawSessionInfo && rawSessionInfo.kind === 'value' && 'info' in rawSessionInfo
        ? rawSessionInfo.info
        : undefined;
    if (typeof info === 'object' && info !== null && 'metadata' in info) {
      const metadata = info.metadata;
      if (typeof metadata === 'object' && metadata !== null && !Array.isArray(metadata)) {
        sessionMetadata = metadata as Record<string, unknown>;
      }
    }
  }

  return c.json(
    {
      success: true,
      kiloSessionId: inputParse.data.kiloSessionId,
      history,
      sessionMetadata,
    },
    200
  );
});

api.post('/session/:sessionId/share', bodyLimit({ maxSize: 1024 }), async c => {
  const rawSessionId = c.req.param('sessionId');
  const parsed = sessionIdSchema.safeParse(rawSessionId);
  if (!parsed.success) {
    return c.json({ success: false, error: 'Invalid sessionId', issues: parsed.error.issues }, 400);
  }

  const shareOptions = sessionShareOptionsSchema.safeParse(
    c.req.raw.body === null ? {} : await c.req.json().catch(() => null)
  );
  if (!shareOptions.success) {
    return c.json({ success: false, error: 'Invalid share options' }, 400);
  }

  const db = getWorkerDb(c.env.HYPERDRIVE.connectionString);
  const kiloUserId = c.get('user_id');
  const personalOnly = c.get('userBearer') === 'uts';
  const legacyOrganizationId = c.get('legacyOrganizationId');
  let accessibleSession: Awaited<ReturnType<typeof resolveAccessibleKiloSession>>;
  try {
    accessibleSession = await resolveAccessibleKiloSession(
      c.env,
      {
        kiloUserId,
        kiloSessionId: parsed.data,
        ...(personalOnly && { personalOnly }),
        ...(legacyOrganizationId !== undefined && {
          expectedOrganizationId: legacyOrganizationId,
        }),
      },
      getOptionalExecutionContext(c)
    );
  } catch (error) {
    // A canceled request observes its own abort; any other failure is retryable.
    if (isRequestAbort(c.req.raw.signal, error)) throw error;
    logShareUnavailable('authorization_failed');
    return shareUnavailableResponse(c);
  }
  if (!accessibleSession) {
    return c.json({ success: false, error: 'session_not_found' }, 404);
  }
  const ssoRefusal = await enforceLegacyOrganizationSso(c, accessibleSession.organizationId);
  if (ssoRefusal) return ssoRefusal;
  const legacyOrganizationUpdateCondition =
    legacyOrganizationId === undefined
      ? sql`true`
      : sql`${cli_sessions_v2.organization_id} = ${legacyOrganizationId}`;
  // The hosted identity is resolved before the transcript source is chosen: a manifest chat and a
  // standalone hosted chat both read Session Sync, and the public token maps to
  // `shared_cloud_agent_sessions` so it resolves without a session row.
  let hosted: Awaited<ReturnType<typeof findHostedShareIdentity>>;
  try {
    hosted = await findHostedShareIdentity(db, {
      kiloUserId,
      kiloSessionId: parsed.data,
    });
  } catch (error) {
    if (isRequestAbort(c.req.raw.signal, error)) throw error;
    logShareUnavailable('identity_failed');
    return shareUnavailableResponse(c);
  }

  const publicId = crypto.randomUUID();
  // A hosted share keeps its transcript in Session Sync, so it never wakes or creates the ingest
  // object, neither for a frozen snapshot nor for cleanup.
  const removeSnapshot = async () => {
    if (hosted) return;
    try {
      await getSessionIngestDO(c.env, { kiloUserId, sessionId: parsed.data }).deleteShareInfo(
        publicId
      );
    } catch {
      // Best-effort cleanup of the uncommitted snapshot.
    }
  };

  // A frozen hosted share publishes a Session Sync revision and the title it showed, so content
  // and metadata committed after publication stay private without a second copy of either.
  let syncRevision: number | undefined;
  let frozenTitle: string | undefined;
  if (hosted && !shareOptions.data.include_new_messages) {
    const identity = {
      sessionId: parsed.data,
      userId: kiloUserId,
      organizationId: accessibleSession.organizationId ?? null,
    };
    const [revision, title] = await Promise.all([
      readHostedSessionRevision(c.env, identity, requestContext(c)),
      readHostedShareTitle(c.env, identity, requestContext(c)),
    ]);
    if (revision === null) {
      return c.json({ success: false, error: 'share_revision_unavailable' }, 503, {
        'cache-control': 'no-store',
      });
    }
    syncRevision = revision;
    frozenTitle = title ?? undefined;
  }

  // Freeze the public info and mint the capability before mutating the row so
  // a snapshot or signing failure leaves the previous generation untouched.
  let sharedAt = Date.now();
  try {
    if (!hosted && !shareOptions.data.include_new_messages) {
      sharedAt = await getSessionIngestDO(c.env, {
        kiloUserId,
        sessionId: parsed.data,
      }).captureShareInfo(publicId, shareOptions.data.duration);
    }
  } catch (error) {
    await removeSnapshot();
    if (error instanceof Error && error.message === SHARE_INFO_TOO_LARGE_ERROR) {
      return c.json({ success: false, error: 'share_snapshot_too_large' }, 413);
    }
    if (error instanceof Error && error.message === 'Session deleted') {
      return c.json({ success: false, error: 'session_not_found' }, 404);
    }
    throw error;
  }

  let shareToken: string;
  try {
    shareToken = await signSessionShareToken(
      c.env,
      {
        sessionId: parsed.data,
        publicId,
        ...(syncRevision === undefined ? {} : { syncRevision }),
        ...(frozenTitle === undefined ? {} : { frozenTitle }),
        ...(hosted ? { nativePublication: true as const } : {}),
        ...shareOptions.data,
        ...(personalOnly && { personalOnly }),
      },
      { now: () => new Date(sharedAt) },
      requestContext(c)
    );
  } catch (error) {
    await removeSnapshot();
    throw error;
  }

  // Every share rotates `public_id`, which invalidates the predecessor even
  // while its signature is still valid. Snapshot links use the capture timestamp
  // as their signed cutoff and expiry origin.
  let sharedSession: { publicId: string | null } | null;
  try {
    sharedSession = await db.transaction(async tx => {
      // Locks arrive in the deletion order: the retirement advisory lock first, then the
      // workspace row, then session rows. A share and a delete can never deadlock.
      await lockSessionRetirement(tx, kiloUserId, [parsed.data]);
      const [retirement] = await tx
        .select({ id: cli_session_retirements.session_id })
        .from(cli_session_retirements)
        .where(
          and(
            eq(cli_session_retirements.kilo_user_id, kiloUserId),
            eq(cli_session_retirements.session_id, parsed.data)
          )
        )
        .limit(1);
      if (retirement !== undefined) return null;
      if (hosted?.worktreeId != null) {
        // The workspace identity is authoritative only while its row is live and still names the
        // chat. A concurrent workspace deletion takes this row first.
        const [worktree] = await tx
          .select({ worktreeId: cloud_agent_worktrees.worktree_id })
          .from(cloud_agent_worktrees)
          .where(
            and(
              eq(cloud_agent_worktrees.worktree_id, hosted.worktreeId),
              eq(cloud_agent_worktrees.kilo_user_id, kiloUserId),
              isNull(cloud_agent_worktrees.deletion_started_at),
              isNull(cloud_agent_worktrees.deletion_completed_at),
              legacyOrganizationId !== undefined
                ? eq(cloud_agent_worktrees.organization_id, legacyOrganizationId)
                : undefined,
              sessionManifestContainsSession('sessionId', parsed.data)
            )
          )
          .limit(1)
          .for('update');
        if (worktree === undefined) return null;
      }
      const [previous] = await tx
        .select({ publicId: cli_sessions_v2.public_id })
        .from(cli_sessions_v2)
        .where(
          and(
            eq(cli_sessions_v2.session_id, parsed.data),
            eq(cli_sessions_v2.kilo_user_id, kiloUserId),
            personalOnly ? isNull(cli_sessions_v2.organization_id) : undefined,
            legacyOrganizationId !== undefined
              ? eq(cli_sessions_v2.organization_id, legacyOrganizationId)
              : undefined
          )
        )
        .limit(1)
        .for('update');
      // PR 2 dual-writes the legacy row and the manifest entry in one transaction, so every
      // supported hosted chat still has its row here. A row that is missing under these locks was
      // deleted or retired after authorization; a rowless publication waits for PR 4.
      if (!previous) return null;
      const result = await tx.execute<{ public_id: string }>(sql`
      UPDATE ${cli_sessions_v2}
      SET public_id = ${publicId}
      WHERE ${cli_sessions_v2.session_id} = ${parsed.data}
        AND ${cli_sessions_v2.kilo_user_id} = ${kiloUserId}
        AND ${legacyOrganizationUpdateCondition}
        AND (
          ${cli_sessions_v2.organization_id} IS NULL
          OR EXISTS (
            SELECT 1
            FROM ${organization_memberships}
            INNER JOIN ${organizations}
              ON ${organizations.id} = ${organization_memberships.organization_id}
              AND ${organizations.deleted_at} IS NULL
            WHERE ${organization_memberships.organization_id} = ${cli_sessions_v2.organization_id}
              AND ${organization_memberships.kilo_user_id} = ${kiloUserId}
          )
          OR EXISTS (
            SELECT 1
            FROM ${organizations} AS active_target_organization
            INNER JOIN ${organizations} AS active_parent_organization
              ON active_parent_organization.id = active_target_organization.parent_organization_id
              AND active_parent_organization.deleted_at IS NULL
            INNER JOIN ${organization_memberships} AS active_parent_membership
              ON active_parent_membership.organization_id = active_target_organization.parent_organization_id
              AND active_parent_membership.kilo_user_id = ${kiloUserId}
              AND active_parent_membership.role IN (${sql.join(
                ORGANIZATION_PARENT_ACCESS_ROLES.map((role: string) => sql`${role}`),
                sql`, `
              )})
            WHERE active_target_organization.id = ${cli_sessions_v2.organization_id}
              AND active_target_organization.deleted_at IS NULL
          )
        )
      RETURNING ${cli_sessions_v2.public_id}
    `);
      if (!result.rows[0]) return null;
      if (hosted) {
        // The same transaction revokes the predecessor, so a rotated token stops resolving even
        // while its signature is still valid.
        await tx
          .update(shared_cloud_agent_sessions)
          .set({ revoked_at: sql`now()` })
          .where(
            and(
              eq(shared_cloud_agent_sessions.kilo_user_id, kiloUserId),
              eq(shared_cloud_agent_sessions.session_id, parsed.data),
              legacyOrganizationId !== undefined
                ? eq(shared_cloud_agent_sessions.organization_id, legacyOrganizationId)
                : undefined,
              isNull(shared_cloud_agent_sessions.revoked_at)
            )
          );
        await tx.insert(shared_cloud_agent_sessions).values({
          public_id: publicId,
          kilo_user_id: kiloUserId,
          organization_id: accessibleSession.organizationId,
          session_id: parsed.data,
          cloud_agent_session_id: hosted.cloudAgentSessionId,
          snapshot_at: shareOptions.data.include_new_messages
            ? null
            : new Date(sharedAt).toISOString(),
          include_new_messages: shareOptions.data.include_new_messages,
        });
      }
      return previous;
    });
  } catch (error) {
    // The transaction rolled back, so this share published nothing; the snapshot it captured must
    // not stay readable. A canceled request observes its own abort.
    await removeSnapshot();
    if (isRequestAbort(c.req.raw.signal, error)) throw error;
    logShareUnavailable('publication_failed');
    return shareUnavailableResponse(c);
  }

  if (!sharedSession) {
    await removeSnapshot();
    return c.json({ success: false, error: 'session_not_found' }, 404);
  }
  const previousPublicId = sharedSession.publicId;
  if (previousPublicId && !hosted) {
    try {
      await getSessionIngestDO(c.env, { kiloUserId, sessionId: parsed.data }).deleteShareInfo(
        previousPublicId
      );
    } catch {
      // Best-effort cleanup of the retired share snapshot.
    }
  }

  /* The capability it just wrote, not only the token: the app compares it with
     the one a later read reports, which is what says the link it is showing is
     still the live one. */
  return c.json({ success: true, share_token: shareToken, public_id: publicId }, 200);
});

api.post('/session/:sessionId/unshare', async c => {
  const rawSessionId = c.req.param('sessionId');
  const parsed = sessionIdSchema.safeParse(rawSessionId);
  if (!parsed.success) {
    return c.json({ success: false, error: 'Invalid sessionId', issues: parsed.error.issues }, 400);
  }

  const db = getWorkerDb(c.env.HYPERDRIVE.connectionString);
  const kiloUserId = c.get('user_id');
  const personalOnly = c.get('userBearer') === 'uts';
  const legacyOrganizationId = c.get('legacyOrganizationId');
  let accessibleSession: Awaited<ReturnType<typeof resolveAccessibleKiloSession>>;
  try {
    accessibleSession = await resolveAccessibleKiloSession(
      c.env,
      {
        kiloUserId,
        kiloSessionId: parsed.data,
        ...(personalOnly && { personalOnly }),
        ...(legacyOrganizationId !== undefined && {
          expectedOrganizationId: legacyOrganizationId,
        }),
      },
      getOptionalExecutionContext(c)
    );
  } catch (error) {
    // A canceled request observes its own abort; any other failure is retryable.
    if (isRequestAbort(c.req.raw.signal, error)) throw error;
    logShareUnavailable('unshare_authorization_failed');
    return shareUnavailableResponse(c);
  }

  if (!accessibleSession) {
    return c.json({ success: false, error: 'session_not_found' }, 404);
  }
  const accessibleSso = await checkLegacyOrganizationSso({
    connectionString: c.env.HYPERDRIVE.connectionString,
    kiloUserId,
    organizationId: accessibleSession.organizationId,
    ...readLegacyOrganizationSsoRequest(c),
  });
  {
    const refusal = legacyOrganizationSsoRefusal(c, accessibleSso);
    if (refusal) return refusal;
  }
  let previous: { publicId: string | null } | null;
  let unshareSsoOutcome: LegacyOrganizationSsoOutcome | null = null;
  try {
    previous = await db.transaction(async tx => {
      const [session] = await tx
        .select({
          publicId: cli_sessions_v2.public_id,
          organizationId: cli_sessions_v2.organization_id,
        })
        .from(cli_sessions_v2)
        .where(
          and(
            eq(cli_sessions_v2.session_id, parsed.data),
            eq(cli_sessions_v2.kilo_user_id, kiloUserId),
            personalOnly ? isNull(cli_sessions_v2.organization_id) : undefined,
            legacyOrganizationId !== undefined
              ? eq(cli_sessions_v2.organization_id, legacyOrganizationId)
              : undefined
          )
        )
        .limit(1)
        .for('update');
      const [liveShared] = await tx
        .select({
          publicId: shared_cloud_agent_sessions.public_id,
          organizationId: shared_cloud_agent_sessions.organization_id,
        })
        .from(shared_cloud_agent_sessions)
        .where(
          and(
            eq(shared_cloud_agent_sessions.kilo_user_id, kiloUserId),
            eq(shared_cloud_agent_sessions.session_id, parsed.data),
            personalOnly ? isNull(shared_cloud_agent_sessions.organization_id) : undefined,
            legacyOrganizationId !== undefined
              ? eq(shared_cloud_agent_sessions.organization_id, legacyOrganizationId)
              : undefined,
            isNull(shared_cloud_agent_sessions.revoked_at)
          )
        )
        .orderBy(desc(shared_cloud_agent_sessions.created_at))
        .limit(1)
        .for('update');
      if (!session && !liveShared) return null;
      const organizationIds = new Set<string>();
      if (session?.organizationId != null) organizationIds.add(session.organizationId);
      if (liveShared?.organizationId != null) organizationIds.add(liveShared.organizationId);
      for (const organizationId of organizationIds) {
        if (!(await hasEffectiveOrganizationAccess(tx, { kiloUserId, organizationId }))) {
          return null;
        }
        const sso = await checkLegacyOrganizationSso({
          connectionString: c.env.HYPERDRIVE.connectionString,
          kiloUserId,
          organizationId,
          ...readLegacyOrganizationSsoRequest(c),
        });
        if (sso !== 'admitted') {
          unshareSsoOutcome = sso;
          return null;
        }
      }
      if (session) {
        await tx
          .update(cli_sessions_v2)
          .set({ public_id: null })
          .where(
            and(
              eq(cli_sessions_v2.session_id, parsed.data),
              eq(cli_sessions_v2.kilo_user_id, kiloUserId),
              legacyOrganizationId !== undefined
                ? eq(cli_sessions_v2.organization_id, legacyOrganizationId)
                : undefined
            )
          );
      }
      // Revocation is atomic with clearing the legacy generation, so neither link resolves after it.
      await tx
        .update(shared_cloud_agent_sessions)
        .set({ revoked_at: sql`now()` })
        .where(
          and(
            eq(shared_cloud_agent_sessions.kilo_user_id, kiloUserId),
            eq(shared_cloud_agent_sessions.session_id, parsed.data),
            personalOnly ? isNull(shared_cloud_agent_sessions.organization_id) : undefined,
            legacyOrganizationId !== undefined
              ? eq(shared_cloud_agent_sessions.organization_id, legacyOrganizationId)
              : undefined,
            isNull(shared_cloud_agent_sessions.revoked_at)
          )
        );
      return { publicId: session?.publicId ?? liveShared?.publicId ?? null };
    });
  } catch (error) {
    // The transaction rolled back, so both generations are unchanged and the retry is safe.
    if (isRequestAbort(c.req.raw.signal, error)) throw error;
    logShareUnavailable('unshare_failed');
    return shareUnavailableResponse(c);
  }
  if (unshareSsoOutcome !== null) {
    const refusal = legacyOrganizationSsoRefusal(c, unshareSsoOutcome);
    if (refusal) return refusal;
  }
  if (!previous) {
    return c.json({ success: false, error: 'session_not_found' }, 404);
  }
  const previousPublicId = previous.publicId;
  if (previousPublicId) {
    try {
      await getSessionIngestDO(c.env, { kiloUserId, sessionId: parsed.data }).deleteShareInfo(
        previousPublicId
      );
    } catch {
      // The revocation is committed, so the retired snapshot is unreachable and the caller still
      // gets its success. Record only the fixed failure: no identifier and no error text.
      console.warn('share_snapshot_cleanup_failed', { stage: 'unshare' });
    }
  }

  return c.json({ success: true }, 200);
});

// A 200-UTF-16-unit title can serialize to 6 bytes per unit when every unit escapes, so the
// cap covers that maximum plus the explicit committed-tenant field.
const RENAME_NOTIFY_BODY_LIMIT_BYTES = 4096;

api.post(
  SESSION_RENAME_NOTIFY_ROUTE,
  bodyLimit({ maxSize: RENAME_NOTIFY_BODY_LIMIT_BYTES }),
  async c => {
    const rawSessionId = c.req.param('sessionId');
    const parsed = sessionIdSchema.safeParse(rawSessionId);
    if (!parsed.success) {
      return c.json(
        { success: false, error: 'Invalid sessionId', issues: parsed.error.issues },
        400
      );
    }

    const bodyParse = z
      .object({
        title: sessionTitleSchema,
        // The tenant the rename committed under, as the sender observed it; null is personal.
        organization_id: z.string().nullable().optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!bodyParse.success) {
      return c.json({ success: false, error: 'Invalid body', issues: bodyParse.error.issues }, 400);
    }
    const declaredOrganizationId = bodyParse.data.organization_id;
    // A cutover or scoped rename must name the tenant it committed under; an older sender that
    // omits it is refused before any admission, never defaulted to the current row.
    if (c.get('userBearer') === 'uts' && declaredOrganizationId === undefined) {
      return c.json({ success: false, error: 'tenant_required' }, 400);
    }

    const kiloUserId = c.get('user_id');
    const legacyOrganizationId = c.get('legacyOrganizationId');
    // The committed PostgreSQL title is authoritative here. Session Sync keeps its own copy of the
    // user's title override for its summary index; the mirror never delays or fails the rename
    // notification the user already committed.
    const executionCtx = honoExecutionCtx(c);
    const mirrorRename = (organizationId: string | null): void => {
      const work = updateSessionSyncMetadata({
        env: c.env,
        ctx: executionCtx,
        kiloUserId,
        organizationId,
        kiloSessionId: parsed.data,
        title: bodyParse.data.title,
      }).then(() => undefined);
      if (executionCtx === undefined) void work;
      else executionCtx.waitUntil(work);
    };
    if (c.get('userBearer') === 'uts') {
      // A scoped bearer names one personal session, so an explicit organization tenant can only
      // describe a session that moved after commit: refuse it without touching the committed title.
      if (declaredOrganizationId !== null) {
        return c.json({ success: false, error: 'tenant_changed' }, 409);
      }
      // The DO re-checks the committed title and the personal owner under its lock before any
      // delivery or catch-up.
      const stub = getUserConnectionDO(c.env, { kiloUserId });
      const result = await stub.notifyPersonalSessionRenamed(
        kiloUserId,
        parsed.data,
        bodyParse.data.title
      );
      if (result === null) return c.json({ success: false, error: 'session_not_found' }, 404);
      mirrorRename(null);
      return c.json(result, 200);
    }

    const stub = getUserConnectionDO(c.env, { kiloUserId });
    if (renameArm(c.env) === 'ready') {
      // The tenant used for admission comes from the primary SQL row; authorization is then
      // resolved for exactly that tenant, and the Durable Object holds the same decision under
      // its lock through the pending write and the send. A cached organization answer can never
      // authorize one tenant while another is delivered. The sender's explicit committed tenant
      // must still match that row: a session that moved tenants after commit is refused here,
      // and the already-committed title stays committed.
      const db = getWorkerDb(c.env.HYPERDRIVE.connectionString);
      const [tenant] = await db
        .select({ organizationId: cli_sessions_v2.organization_id })
        .from(cli_sessions_v2)
        .where(
          and(
            eq(cli_sessions_v2.session_id, parsed.data),
            eq(cli_sessions_v2.kilo_user_id, kiloUserId),
            legacyOrganizationId !== undefined
              ? eq(cli_sessions_v2.organization_id, legacyOrganizationId)
              : undefined
          )
        )
        .limit(1);
      if (tenant === undefined) {
        return c.json({ success: false, error: 'session_not_found' }, 404);
      }
      // Only a sender that names its tenant is held to it; a legacy title-only payload keeps
      // working, and the row's tenant is the one admission and delivery use.
      if (
        declaredOrganizationId !== undefined &&
        normalizeOrganizationId(declaredOrganizationId) !== tenant.organizationId
      ) {
        return c.json({ success: false, error: 'tenant_changed' }, 409);
      }
      const accessible = await resolveAccessibleKiloSession(
        c.env,
        {
          kiloUserId,
          kiloSessionId: parsed.data,
          expectedOrganizationId: tenant.organizationId,
        },
        getOptionalExecutionContext(c)
      );
      if (!accessible) {
        return c.json({ success: false, error: 'session_not_found' }, 404);
      }
      const readySsoRefusal = await enforceLegacyOrganizationSso(c, tenant.organizationId);
      if (readySsoRefusal) return readySsoRefusal;
      if (tenant.organizationId === null) {
        // A personal rename after cutover carries the scoped workload proof. A grandfathered
        // server-minted internal assertion may still deliver, but only with the committed title
        // and owner; an ordinary user bearer is refused rather than downgrading the policy.
        if (c.get('internalAssertion') !== true) {
          return c.json({ success: false, error: 'scoped_rename_required' }, 403);
        }
        const result = await stub.notifyPersonalSessionRenamed(
          kiloUserId,
          parsed.data,
          bodyParse.data.title
        );
        if (result === null) return c.json({ success: false, error: 'session_not_found' }, 404);
        mirrorRename(null);
        return c.json(result, 200);
      }
      const result = await stub.notifyOrganizationSessionRenamed(
        kiloUserId,
        tenant.organizationId,
        parsed.data,
        bodyParse.data.title
      );
      if (result === null) return c.json({ success: false, error: 'session_not_found' }, 404);
      mirrorRename(tenant.organizationId);
      return c.json(result, 200);
    }

    const accessibleSession = await resolveAccessibleKiloSession(
      c.env,
      {
        kiloUserId,
        kiloSessionId: parsed.data,
        ...(legacyOrganizationId !== undefined && {
          expectedOrganizationId: legacyOrganizationId,
        }),
      },
      getOptionalExecutionContext(c)
    );
    if (!accessibleSession) {
      return c.json({ success: false, error: 'session_not_found' }, 404);
    }
    const fallbackSsoRefusal = await enforceLegacyOrganizationSso(
      c,
      accessibleSession.organizationId
    );
    if (fallbackSsoRefusal) return fallbackSsoRefusal;
    if (
      legacyOrganizationId !== undefined &&
      declaredOrganizationId !== undefined &&
      normalizeOrganizationId(declaredOrganizationId) !== accessibleSession.organizationId
    ) {
      return c.json({ success: false, error: 'tenant_changed' }, 409);
    }
    // A newly admitted legacy rename records the tenant it was verified under, so an offline CLI
    // catch-up can replay it under that tenant. The DO re-checks the committed title and owner
    // under its lock; an old unmarked record stays deferred.
    const result =
      accessibleSession.organizationId === null
        ? await stub.notifyPersonalSessionRenamed(kiloUserId, parsed.data, bodyParse.data.title)
        : await stub.notifyOrganizationSessionRenamed(
            kiloUserId,
            accessibleSession.organizationId,
            parsed.data,
            bodyParse.data.title
          );
    if (result === null) return c.json({ success: false, error: 'session_not_found' }, 404);
    mirrorRename(accessibleSession.organizationId);
    return c.json(result, 200);
  }
);

api.post('/session/:sessionId/title', bodyLimit({ maxSize: 1024 }), async c => {
  const rawSessionId = c.req.param('sessionId');
  const parsed = sessionIdSchema.safeParse(rawSessionId);
  if (!parsed.success) {
    return c.json({ success: false, error: 'Invalid sessionId', issues: parsed.error.issues }, 400);
  }
  const runtime = c.get('runtimeSession');
  if (!runtimeSessionAllowed(runtime, parsed.data)) {
    return c.json(RUNTIME_SESSION_REFUSED, 403);
  }

  const bodyParse = reportSessionTitleSchema.safeParse(await c.req.json().catch(() => null));
  if (!bodyParse.success) {
    return c.json({ success: false, error: 'Invalid body', issues: bodyParse.error.issues }, 400);
  }

  const db = getWorkerDb(c.env.HYPERDRIVE.connectionString);
  const kiloUserId = c.get('user_id');
  const legacySso = readLegacyOrganizationSsoRequest(c);

  // A scoped bearer names no organization, so it titles only the caller's personal rows. A
  // runtime token titles its root in its own tenant, in the transaction that re-checks the
  // owner's live access to that tenant, as its register, ingest and export do.
  const result =
    runtime === undefined
      ? await applyReportedSessionTitle(db, {
          sessionId: parsed.data,
          kiloUserId,
          input: bodyParse.data,
          ...(legacySso.legacyInteractive === true ||
          legacySso.legacyOrganizationId !== undefined ||
          legacySso.legacySsoOrganizationId !== undefined
            ? {
                connectionString: c.env.HYPERDRIVE.connectionString,
                ...legacySso,
              }
            : {}),
          ...(c.get('userBearer') === 'uts' && {
            scope: isNull(cli_sessions_v2.organization_id),
          }),
        })
      : await db.transaction(async tx =>
          (await lockScopedUploadAccess(tx, kiloUserId, parsed.data, runtime.organizationId))
            ? await applyReportedSessionTitle(tx, {
                sessionId: parsed.data,
                kiloUserId,
                input: bodyParse.data,
                scope: runtimeTenantCondition(runtime),
              })
            : ({ kind: 'not_found' } as const)
        );
  if (result.kind === 'sso_required') {
    return c.json({ success: false, error: 'sso_required' }, 403, {
      'cache-control': 'no-store',
    });
  }
  if (result.kind === 'unavailable') {
    return c.json({ success: false, error: 'Service temporarily unavailable' }, 503, {
      'cache-control': 'no-store',
      'retry-after': '5',
    });
  }
  if (result.kind === 'not_found') {
    return c.json({ success: false, error: 'session_not_found' }, 404);
  }
  if (result.kind === 'refused') {
    return c.json({ applied: false }, 200);
  }

  const session = mapSessionEventRow(result.row);
  notifyUserSessionEventFromContext(c, kiloUserId, {
    type: 'session.updated',
    data: { source: 'v2', session, changedAt: session.updatedAt },
  });

  return c.json({ title: session.title ?? bodyParse.data.title, applied: true }, 200);
});

api.get(ACTIVE_SESSIONS_ROUTE, async c => {
  const kiloUserId = c.get('user_id');
  const stub = getUserConnectionDO(c.env, { kiloUserId });
  const sessionId = c.req.query('sessionId');
  if (sessionId !== undefined) {
    const session = await stub.getActiveSession(sessionId);
    return c.json({ sessions: session ? [session] : [] }, 200);
  }
  const sessions = await stub.getActiveSessions();
  return c.json({ sessions }, 200);
});

/**
 * One exact tenant's live roster, for the Web picker. A UTS user token names
 * the tenant (personal, or the organization whose claim the middleware matched
 * to `?organizationId=`). There is no fallback: a legacy bearer or the
 * account-wide `/api/sessions/active` arm is never consulted after this route
 * is selected, so a scoped selection cannot silently widen to the account.
 */
api.get(SCOPED_ACTIVE_SESSIONS_ROUTE, async c => {
  if (c.get('userBearer') !== 'uts') {
    return c.json({ success: false, error: 'Scoped roster requires a UTS bearer' }, 403, {
      'cache-control': 'no-store',
    });
  }
  const kiloUserId = c.get('user_id');
  const organizationId = c.get('utsOrganizationId') ?? null;
  try {
    const db = getWorkerDb(c.env.HYPERDRIVE.connectionString);
    const sessions = await readLiveRoster(db, { kiloUserId, organizationId });
    const body: ScopedRosterResponse = { sessions };
    return c.json(body, 200, { 'cache-control': 'no-store' });
  } catch (error) {
    console.error('Scoped active-session roster read failed', {
      organizationId,
      error: error instanceof Error ? error.message : String(error),
    });
    return c.json({ success: false, error: 'Service temporarily unavailable' }, 503, {
      'cache-control': 'no-store',
      'retry-after': '5',
    });
  }
});

api.get(INSTANCES_ACTIVE_ROUTE, async c => {
  const kiloUserId = c.get('user_id');
  const stub = getUserConnectionDO(c.env, { kiloUserId });
  const { instances } = await stub.getConnectedInstances();
  const body: ProducedConnectedInstancesResponse = { instances };
  return c.json(body, 200);
});

// CLI connects to /api/user/cli without userId in the path — userId comes from the JWT.
api.get(CLI_WEBSOCKET_ROUTE, async c => {
  if (c.req.header('Upgrade') !== 'websocket') {
    return c.json({ success: false, error: 'Expected WebSocket upgrade' }, 426);
  }

  const kiloUserId = c.get('user_id');
  const stub = getUserConnectionDO(c.env, { kiloUserId });
  const url = new URL('https://internal/cli');
  const connectionId = c.req.query('connectionId');
  if (connectionId !== undefined) url.searchParams.set('connectionId', connectionId);
  url.searchParams.set('kiloUserId', kiloUserId);
  const deviceSessionId = c.get('device_session_id');
  if (deviceSessionId) url.searchParams.set('deviceSessionId', deviceSessionId);
  const headers = new Headers({ Upgrade: 'websocket' });
  const grant = c.get('cliRelayGrant');
  if (grant) {
    headers.set(CLI_RELAY_GRANT_HEADER, JSON.stringify(serializeCliRelayGrantWire(grant)));
  }
  return stub.fetch(new Request(url, { headers }));
});

// Web UI connects to /api/user/web without userId in the path — the websocket upgrade takes userId from the consumed ticket.
api.get(WEB_WEBSOCKET_ROUTE, async c => {
  if (c.req.header('Upgrade') !== 'websocket') {
    return c.json({ success: false, error: 'Expected WebSocket upgrade' }, 426);
  }

  const kiloUserId = c.get('user_id');
  const stub = getUserConnectionDO(c.env, { kiloUserId });
  const wsUrl = new URL('/web', c.req.url);
  const connectionId = c.req.query('connectionId');
  if (connectionId !== undefined) wsUrl.searchParams.set('connectionId', connectionId);
  // The DO can't recover the user from its idFromName-derived id; the web
  // attachment needs it for command/subscribe access rechecks.
  wsUrl.searchParams.set('kiloUserId', kiloUserId);
  const deviceSessionId = c.get('device_session_id');
  if (deviceSessionId) wsUrl.searchParams.set('deviceSessionId', deviceSessionId);
  // Set only from the consumed ticket; the DO request carries no client query.
  if (c.get('webSubscriptionOnly') === true) wsUrl.searchParams.set('subscriptionOnly', 'true');
  // The grant a UTS-minted ticket names, already re-checked against the live feed at
  // redemption. The DO keeps it on the attachment and rechecks each control frame.
  const ticketSession = c.get('ticketSession');
  if (ticketSession) {
    wsUrl.searchParams.set('sessionSub', ticketSession.sub);
    wsUrl.searchParams.set('sessionSid', ticketSession.sid);
    wsUrl.searchParams.set('sessionIssuedAt', String(ticketSession.issuedAt));
    wsUrl.searchParams.set('sessionExpiresAt', String(ticketSession.expiresAt));
    wsUrl.searchParams.set('sessionConfirmedAt', String(ticketSession.confirmedAt));
    if (ticketSession.kid !== undefined) wsUrl.searchParams.set('sessionKid', ticketSession.kid);
    if (c.get('grantSsoAuthenticated') === true) {
      wsUrl.searchParams.set('sessionSsoAuthenticated', 'true');
      const grantSsoOrganizationId = c.get('grantSsoOrganizationId');
      if (grantSsoOrganizationId !== undefined) {
        wsUrl.searchParams.set('sessionSsoOrganizationId', grantSsoOrganizationId);
      }
    }
  }
  if (c.get('legacyInteractive') === true) {
    wsUrl.searchParams.set('legacyInteractive', 'true');
    const legacySsoOrganizationId = c.get('legacySsoOrganizationId');
    if (legacySsoOrganizationId !== undefined) {
      wsUrl.searchParams.set('legacySsoOrganizationId', legacySsoOrganizationId);
    }
  }

  const protocolHeader = c.req.header('Sec-WebSocket-Protocol');
  const offeredProtocols = protocolHeader
    ? protocolHeader
        .split(',')
        .map(value => value.trim())
        .filter(value => value.length > 0)
    : [];
  const shouldEchoProtocol = offeredProtocols.includes(USER_WEB_WEBSOCKET_PROTOCOL);
  const forwardHeaders = new Headers(c.req.raw.headers);
  if (protocolHeader !== undefined) {
    const forwardedProtocols = offeredProtocols.filter(
      value => !value.startsWith(LIVE_TICKET_SUBPROTOCOL_PREFIX)
    );
    if (forwardedProtocols.length > 0) {
      forwardHeaders.set('Sec-WebSocket-Protocol', forwardedProtocols.join(', '));
    } else {
      forwardHeaders.delete('Sec-WebSocket-Protocol');
    }
  }
  const response = await stub.fetch(
    new Request(wsUrl.toString(), { method: c.req.raw.method, headers: forwardHeaders })
  );
  const responseHeaders = new Headers(response.headers);
  if (response.status === 101) {
    if (shouldEchoProtocol) {
      responseHeaders.set('Sec-WebSocket-Protocol', USER_WEB_WEBSOCKET_PROTOCOL);
    } else {
      responseHeaders.delete('Sec-WebSocket-Protocol');
    }
  } else if (
    responseHeaders.get('Sec-WebSocket-Protocol')?.includes(LIVE_TICKET_SUBPROTOCOL_PREFIX)
  ) {
    responseHeaders.delete('Sec-WebSocket-Protocol');
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: responseHeaders,
    webSocket: response.webSocket,
  });
});

// Web UI mints a one-use ticket before opening /api/user/web. The ticket is
// opaque; its object stores a per-secret keyed slot
// { userId, expiresAt, secret } and the websocket upgrade consumes it exactly once.
//
// The mint is the caller's only answer, and it targets one of the warm named
// ConnectionTicketDO shards, so it is bounded below the control plane's 8s
// upstream budget: a mint that has not answered by then is answered here as
// retryable, instead of letting the caller's fetch budget expire with no
// attributable response.
const WEB_TICKET_MINT_BUDGET_MS = 3_000;

api.post(WEB_TICKET_ROUTE, c => mintWebTicket(c, false));
api.post(WEB_SUBSCRIPTION_TICKET_ROUTE, c => mintWebTicket(c, true));

async function mintWebTicket(c: Context<ApiContext>, subscriptionOnly: boolean) {
  const kiloUserId = c.get('user_id');
  // A `live.connect` bearer's grant, or the verified grant Web's internal mint credential names.
  const utsSession = c.get('utsSession');
  const legacyInteractive = c.get('legacyInteractive') === true;
  const legacySsoOrganizationId = c.get('legacySsoOrganizationId');
  const grantSsoAuthenticated = c.get('grantSsoAuthenticated') === true;
  const grantSsoOrganizationId = c.get('grantSsoOrganizationId');
  const now = Date.now();
  // The one-use ticket can never outlive the access token that authorized its issue.
  const expiresAt = utsSession
    ? Math.min(now + 60_000, utsSession.expiresAt * 1_000)
    : now + 60_000;
  if (expiresAt <= now) {
    return c.json({ success: false, error: 'Invalid or expired token' }, 401, {
      'cache-control': 'no-store',
    });
  }
  let signingSecret: string;
  try {
    signingSecret = await readSessionIngestSecret(c.env, 'NEXTAUTH_SECRET', requestContext(c));
  } catch {
    return c.json({ success: false, error: 'ticket_mint_unavailable' }, 503, {
      'cache-control': 'no-store',
    });
  }
  if (signingSecret === '') {
    return c.json({ success: false, error: 'ticket_mint_unavailable' }, 503, {
      'cache-control': 'no-store',
    });
  }
  const { ticket, secret, getStub } = await createConnectionTicket(
    c.env.CONNECTION_TICKET_DO,
    signingSecret,
    expiresAt,
    subscriptionOnly
  );
  const mintId = crypto.randomUUID();
  type MintAttemptTiming = { attempt: number; dispatchedAtMs: number; settledAtMs: number | null };
  // The mint writes, so it runs exactly once: one attempt, recorded for the log.
  const attempt: MintAttemptTiming = { attempt: 1, dispatchedAtMs: 0, settledAtMs: null };
  const timing = (observedAtMs = Date.now()) => ({
    mintId,
    attempts: [attempt],
    observedAtMs,
  });
  const startedAtMs = Date.now();

  try {
    // `mint` writes a one-use ticket, so no native retry can redeliver it: one
    // attempt inside the budget. The attempt record says when it was dispatched
    // and settled.
    await withCallScope({ deadlineAt: startedAtMs + WEB_TICKET_MINT_BUDGET_MS }, async () => {
      attempt.dispatchedAtMs = Date.now();
      try {
        await getStub().mint(
          {
            tenant: 'account',
            userId: kiloUserId,
            ...(c.get('device_session_id') ? { deviceSessionId: c.get('device_session_id') } : {}),
            expiresAt,
            secret,
            ...(utsSession
              ? {
                  session: {
                    sub: kiloUserId,
                    ...utsSession,
                  },
                  ...(grantSsoAuthenticated
                    ? {
                        grantSsoAuthenticated: true,
                        ...(grantSsoOrganizationId !== undefined && { grantSsoOrganizationId }),
                      }
                    : {}),
                }
              : {}),
            ...(legacyInteractive && c.get('legacyOrganizationId') === undefined
              ? {
                  legacyInteractive: true,
                  ...(legacySsoOrganizationId !== undefined && { legacySsoOrganizationId }),
                }
              : {}),
          },
          { mintId, attempt: attempt.attempt }
        );
      } finally {
        attempt.settledAtMs = Date.now();
      }
    });
  } catch (error) {
    const deadlineExceeded = isDurableObjectRetryDeadline(error);
    const retryable = deadlineExceeded || isTransientDurableObjectFailure(error);
    // The mint may not have run, so a later request can still succeed. It may
    // also have committed: a call whose deadline passed is reported here as a
    // timeout even when it settled. That is safe because `createConnectionTicket`
    // picks one shard id and one secret per request, the mint writes that one
    // keyed ticket slot, and this response never returns its secret: an orphaned
    // ticket is unreachable and expires with its own TTL.
    console.warn({
      event: retryable ? 'web_ticket_mint_unavailable' : 'web_ticket_mint_rejected',
      stage: 'web_ticket_do_mint',
      budget: 'session_ingest_web_ticket_mint',
      outcome: deadlineExceeded ? 'timeout' : retryable ? 'transient_failure' : 'rejected',
      ...timing(),
    });
    if (!retryable) throw error;
    return c.json({ success: false, error: 'ticket_mint_unavailable' }, 503);
  }

  const observedAtMs = Date.now();
  if (observedAtMs - startedAtMs >= WEB_TICKET_MINT_BUDGET_MS / 2) {
    console.info({ event: 'web_ticket_mint_slow', ...timing(observedAtMs) });
  }

  const body: WebTicketResponse = {
    ticket,
    expiresAt: Math.floor(expiresAt / 1000),
    ...(utsSession ? { scope: 'account', sid: utsSession.sid } : {}),
  };
  return c.json(body, 200);
}
