import { firstWorktreeSessionId } from './services/worktree-allocation';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { z } from 'zod';
import { cloudAgentBindingCaller } from './cloud-agent-caller-auth';
import {
  eq,
  and,
  asc,
  desc,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import {
  cli_sessions_v2,
  cloud_agent_worktrees,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import {
  activeOrganizationAccessSql,
  activeOrganizationJoinCondition,
  hasOrganizationAccess,
  organizationMembershipJoinCondition,
  parentOrganizationJoinCondition,
  parentOrganizationMembershipJoinCondition,
  parentOrganizationsTable,
  parentOrganizationMembershipsTable,
  personalOrInheritedOrganizationCondition,
} from '@kilocode/worker-utils';
import {
  queryAccessibleCloudAgentSession,
  queryAccessibleKiloSession,
} from '@kilocode/worker-utils/cloud-agent-session-access';
import {
  createSessionForCloudAgentSchema,
  publishCloudAgentSessionStatusSchema,
  type PublishCloudAgentSessionStatusParams,
  publishCloudAgentSessionLiveStateSchema,
  type PublishCloudAgentSessionLiveStateParams,
  MAX_CLOUD_AGENT_LIVE_STATE_BYTES,
  recordCloudAgentSessionHarnessSchema,
  type RecordCloudAgentSessionHarnessParams,
  cloudAgentWorktreeIdSchema,
  cloudAgentWorktreeDeletionManifestSchema,
  cloudAgentWorktreeDeletionSchema,
  beginCloudAgentWorktreeDeletionSchema,
  cloudAgentWorktreeLocationSchema,
  recordCloudAgentWorktreeCleanupSchema,
  canDestroyCloudAgentWorktreeSandboxSchema,
  retireCloudAgentWorktreeIfSoleMemberSchema,
  setGeneratedTitleForCloudAgentSchema,
  canGenerateTitleForCloudAgentSchema,
  type BeginCloudAgentWorktreeDeletionParams,
  type SetGeneratedTitleForCloudAgentParams,
  type CanGenerateTitleForCloudAgentParams,
  type CloudAgentWorktreeDeletionParams,
  type RecordCloudAgentWorktreeCleanupParams,
  type CanDestroyCloudAgentWorktreeSandboxParams,
  type RetireCloudAgentWorktreeIfSoleMemberParams,
  deleteSessionForCloudAgentSchema,
  deleteHostedWorkspaceSessionSchema,
  assertHostedWorkspaceSessionDeletableSchema,
  managedPersonalSessionDeleteSchema,
  type ManagedPersonalSessionDeleteParams,
  type AssertHostedWorkspaceSessionDeletableParams,
  type AssertHostedWorkspaceSessionDeletableResult,
  type DeleteHostedWorkspaceSessionParams,
  type DeleteHostedWorkspaceSessionResult,
  decodeCloudAgentRootSessionsCursor,
  decodeCloudAgentWorkspacesCursor,
  encodeCloudAgentRootSessionsCursor,
  encodeCloudAgentWorkspacesCursor,
  getCloudAgentWorkspaceSchema,
  getCloudAgentWorkspaceStatusSchema,
  getCloudAgentRootSessionMessagesSchema,
  getSessionMessagesSchema,
  isDefaultSessionTitle,
  kiloSdkSessionSnapshotOutcomeSchema,
  listCloudAgentRootSessionsSchema,
  listCloudAgentWorkspacesSchema,
  persistedKiloSdkMessageHistorySchema,
  resolveCloudAgentRootSessionSchema,
  hostedTenantOrganizationIdSchema,
  type HostedTenantOrganizationId,
  sessionIdSchema,
  SESSION_DELETE_RETRY,
  WORKSPACE_IDENTITY_CONFLICT,
  type CloudAgentRootSessionSnapshot,
  type CloudAgentRootSessionsPage,
  type CloudAgentRootSessionSummary,
  type CloudAgentWorkspaceSummary,
  type CloudAgentWorkspacesPage,
  type CreateSessionForCloudAgentParams,
  type CreateSessionForCloudAgentResult,
  type RegisterCloudAgentWorkspaceParams,
  type RegisterCloudAgentWorkspaceResult,
  type DeleteSessionForCloudAgentParams,
  type GetCloudAgentRootSessionMessagesParams,
  type GetCloudAgentRootSessionMessagesResult,
  type GetCloudAgentRootSessionSnapshotParams,
  type GetCloudAgentRootSessionSnapshotResult,
  type GetCloudAgentWorkspaceParams,
  type GetCloudAgentWorkspaceResult,
  type GetCloudAgentWorkspaceStatusParams,
  type GetCloudAgentWorkspaceStatusResult,
  type GetSessionMessagesParams,
  type GetSessionMessagesResult,
  type ListCloudAgentRootSessionsParams,
  type ListCloudAgentWorkspacesParams,
  type ResolveCloudAgentRootSessionForKiloSessionParams,
  type ResolveCloudAgentRootSessionForKiloSessionResult,
  type SessionIngestRpcMethods,
} from '@kilocode/session-ingest-contracts';

import type { Env } from './env';
import { getSessionIngestDO, type InspectCloneStageResult } from './dos/SessionIngestDO';
import { getSessionAccessCacheDO } from './dos/SessionAccessCacheDO';
import { STS_SESSION_INGEST_RPC_CLOUD_AGENT } from '@kilocode/sts-contracts';
import { isValidGitUrl, normalizeGitUrl, sanitizeGitUrl } from '@kilocode/worker-utils';
import { createInternalRpcReceiver } from '@kilocode/worker-utils/internal-service-receiver';
import { app } from './app';
import { mapSessionEventRow, notifyUserSessionEvent } from './session-events';
import { getUserConnectionDO } from './dos/UserConnectionDO';
import type { SessionEventPayload } from './types/user-connection-protocol';
import { cloneSessionIntoDestination } from './clone/session-clone';
import {
  readCommittedSessionRetirement,
  sessionRetirementForCreation,
} from './services/session-creation-fence';
import {
  canCreateCliSessionForUser,
  USER_SESSION_ADMISSION_ERROR,
} from './services/user-session-admission';

import {
  beginWorktreeDeletion,
  inspectWorktreeDeletion,
  recordWorktreeCleanup,
  completeWorktreeDeletion,
  deleteWorktreeContent,
  canDestroyWorktreeSandbox,
  appendCloudAgentWorktreeSession,
  registerCloudAgentWorktree,
  retireWorktreeIfSoleMember,
  isWorktreeSessionDeleting,
  WORKTREE_DELETING,
} from './services/worktree-deletion';
import { registerCloudAgentWorkspace } from './services/workspace-registration';
import {
  assertHostedWorkspaceSessionDeletable as checkHostedWorkspaceSessionDeletable,
  deleteHostedWorkspaceSessionRows,
  HostedWorkspaceSessionDeleteError,
  removeWorkspaceSessionTabs,
} from './services/hosted-workspace-session';
import { clearSessionLocalState } from './services/session-local-state';
import { drainSessionErases } from './services/session-erasure';
import {
  logHostedDeleteFailed,
  logHostedDeletePending,
  tombstoneHostedDeleteRecord,
} from './services/hosted-delete-ledger';
import {
  lockWorktreeManifests,
  readWorktreeSessionManifest,
  removeDeletedSessionsFromManifests,
} from './services/worktree-session-manifest';
import {
  isRetryableDeleteConflict,
  SessionDeleteRaceError,
} from './services/session-delete-serialization';
import {
  commitPersonalSessionErase,
  confirmManagedPersonalSessionTeardown,
  prepareManagedPersonalSessionDelete,
  settleManagedPersonalSessionErase,
} from './services/personal-session-tree';
import { setCloudAgentSessionVersion } from './services/cloud-agent-session-version';
import { applyReportedSessionTitle, reportSessionTitleSchema } from './services/session-title';
import { applyMetadataChanges } from './ingest/metadata';
import { laterLastActivityAt } from './ingest/last-activity';
import { higherTotalCostMicrodollars } from './ingest/total-cost';
import {
  assertTombstoneSettled,
  tombstoneSessionSyncSession,
} from './services/session-sync-hosted-lifecycle';
import { errorClass } from './util/error-class';

const MAX_CLOUD_AGENT_ROOT_SESSION_TITLE_CHARACTERS = 512;
const CLOUD_AGENT_ROOT_SESSION_IDENTITY_CONFLICT_ERROR =
  'Cloud Agent root session identity conflict';

/**
 * A deliberate, already-sanitized delete refusal that keeps its outward code. Only a fixed
 * identity conflict qualifies; anything else may be a query error that quotes bound values.
 */
function isFixedDeleteRefusal(error: unknown): boolean {
  return error instanceof Error && error.message === WORKSPACE_IDENTITY_CONFLICT;
}

type CliSessionsV2Row = typeof cli_sessions_v2.$inferSelect;

function databaseTimestampToMilliseconds(value: string): number {
  const timestamp = new Date(value).getTime();
  if (!Number.isFinite(timestamp)) {
    throw new Error('Invalid Cloud Agent root session timestamp');
  }
  return timestamp;
}

function organizationMembershipJoin(kiloUserId: string) {
  return organizationMembershipJoinCondition({
    kiloUserId,
    organizationIdColumn: cli_sessions_v2.organization_id,
  });
}

function organizationJoin() {
  return activeOrganizationJoinCondition(cli_sessions_v2.organization_id);
}

function personalOrAccessibleOrganizationCondition() {
  return personalOrInheritedOrganizationCondition(cli_sessions_v2.organization_id);
}

function worktreeOrganizationMembershipJoin(kiloUserId: string) {
  return organizationMembershipJoinCondition({
    kiloUserId,
    organizationIdColumn: cloud_agent_worktrees.organization_id,
  });
}

function worktreeOrganizationJoin() {
  return activeOrganizationJoinCondition(cloud_agent_worktrees.organization_id);
}

function worktreePersonalOrAccessibleOrganizationCondition() {
  return personalOrInheritedOrganizationCondition(cloud_agent_worktrees.organization_id);
}

/** A hosted caller's tenant; `undefined` for callers that may read every accessible tenant. */
type Tenant = string | null | undefined;

/** One workspace page entry with the exact timestamp its cursor is built from. */
type WorkspaceListEntry = {
  updatedAt: string;
  updatedAtMicros: bigint;
  item: CloudAgentWorkspaceSummary;
};

/**
 * The exact microsecond key both list queries order by. The mapping uses the
 * database value when present; a fixture without it falls back to the
 * millisecond timestamp, which only affects tests.
 */
function workspaceUpdatedAtMicros(row: { updatedAtMicros?: string; updatedAt: string }): bigint {
  return row.updatedAtMicros === undefined
    ? BigInt(new Date(row.updatedAt).getTime()) * 1000n
    : BigInt(row.updatedAtMicros);
}

/** Narrows a read to the caller's hosted tenant; `undefined` leaves every accessible tenant. */
function tenantCondition(
  column: typeof cli_sessions_v2.organization_id | typeof cloud_agent_worktrees.organization_id,
  organizationId: Tenant
): SQL | undefined {
  if (organizationId === undefined) return undefined;
  return organizationId === null ? isNull(column) : eq(column, organizationId);
}

function accessibleRootConditions(kiloUserId: string): SQL[] {
  return [
    eq(cli_sessions_v2.kilo_user_id, kiloUserId),
    isNull(cli_sessions_v2.parent_session_id),
    isNotNull(cli_sessions_v2.cloud_agent_session_id),
    isNotNull(cli_sessions_v2.cloud_agent_worktree_id),
    personalOrAccessibleOrganizationCondition(),
  ];
}

function safeGitUrl(value: string | null): string | null {
  if (value === null || !isValidGitUrl(value)) return null;
  const sanitized = sanitizeGitUrl(value);
  return sanitized.length <= 2048 ? sanitized : null;
}

function safeGitBranch(value: string | null): string | null {
  if (value === null || value.length === 0 || value.length > 512) {
    return null;
  }
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && (codePoint < 32 || codePoint === 127)) return null;
  }
  return value;
}

function repositoryProvider(
  value: string | null
): CloudAgentWorkspaceSummary['repositoryProvider'] {
  const sanitized = safeGitUrl(value);
  if (!sanitized) return null;
  try {
    const hostname = new URL(sanitized).hostname.toLowerCase();
    if (hostname === 'github.com') return 'github';
    if (hostname === 'gitlab.com') return 'gitlab';
    if (hostname === 'bitbucket.org') return 'bitbucket';
    return 'git';
  } catch {
    return null;
  }
}

/**
 * True when an existing destination root row cannot be claimed by this Cloud
 * Agent create. Mirrors the identity check inside the insert transaction so the
 * pre-clone read and the transactional check agree on what "conflict" means.
 */
function destinationIdentityConflicts(
  existing: Pick<
    CliSessionsV2Row,
    | 'parent_session_id'
    | 'cloud_agent_session_id'
    | 'cloud_agent_session_scope_id'
    | 'cloud_agent_worktree_id'
    | 'organization_id'
  >,
  parsed: CreateSessionForCloudAgentParams
): boolean {
  return (
    existing.parent_session_id !== null ||
    existing.cloud_agent_session_id !== parsed.cloudAgentSessionId ||
    (existing.cloud_agent_session_scope_id !== null &&
      existing.cloud_agent_session_scope_id !== parsed.cloudAgentSessionId) ||
    existing.organization_id !== (parsed.organizationId ?? null) ||
    (existing.cloud_agent_worktree_id ?? null) !== (parsed.cloudAgentWorktreeId ?? null)
  );
}

function worktreeDeletionSqlState(error: unknown): string | null {
  let current = error;
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth++) {
    const code = 'code' in current ? current.code : undefined;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = 'cause' in current ? current.cause : undefined;
  }
  return null;
}

async function withWorktreeDeletionDiagnostic<T>(
  method: keyof SessionIngestRpcMethods,
  worktreeId: string,
  run: () => Promise<T>
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    try {
      console.error({
        event: 'cloud_agent_worktree_deletion_failed',
        method,
        worktreeId,
        errorClass: errorClass(error),
        sqlState: worktreeDeletionSqlState(error),
      });
    } catch {
      // A thrown value can have getters that throw. Do not replace the RPC failure.
    }
    throw error;
  }
}

const sessionIngestRpcReceiver = createInternalRpcReceiver({
  receiver: 'session-ingest',
  audience: STS_SESSION_INGEST_RPC_CLOUD_AGENT.audience,
});
const sessionIngestRpcRoute = {
  scope: STS_SESSION_INGEST_RPC_CLOUD_AGENT.scope,
  workloads: ['cloud-agent-next'],
};

export class SessionIngestRPC extends WorkerEntrypoint<Env> implements SessionIngestRpcMethods {
  async #authorize(methodLabel: keyof SessionIngestRpcMethods, auth: unknown): Promise<void> {
    const parsedCaller = cloudAgentBindingCaller.safeParse(this.ctx.props);
    if (!parsedCaller.success) {
      throw new Error('Session Ingest RPC caller refused');
    }
    const admission = await sessionIngestRpcReceiver.admit(
      auth,
      this.env,
      { ...sessionIngestRpcRoute, label: methodLabel },
      {
        waitUntil: p => this.ctx.waitUntil(p),
        mode: this.env.SESSION_INGEST_RPC_AUTH_MODE,
        expectedCaller: parsedCaller.data.caller,
      }
    );
    if (admission.status === 'refused') {
      throw new Error('Session Ingest RPC caller refused');
    }
    if (admission.status === 'unavailable') {
      throw new Error('Session Ingest RPC authentication unavailable');
    }
  }

  async inspectCloudAgentWorktreeDeletion(
    params: BeginCloudAgentWorktreeDeletionParams,
    auth?: unknown
  ) {
    await this.#authorize('inspectCloudAgentWorktreeDeletion', auth);
    const parsed = beginCloudAgentWorktreeDeletionSchema.parse(params);
    return withWorktreeDeletionDiagnostic(
      'inspectCloudAgentWorktreeDeletion',
      parsed.worktreeId,
      () => inspectWorktreeDeletion(this.env, parsed)
    );
  }

  async beginCloudAgentWorktreeDeletion(
    params: BeginCloudAgentWorktreeDeletionParams,
    auth?: unknown
  ) {
    await this.#authorize('beginCloudAgentWorktreeDeletion', auth);
    const parsed = beginCloudAgentWorktreeDeletionSchema.parse(params);
    return withWorktreeDeletionDiagnostic(
      'beginCloudAgentWorktreeDeletion',
      parsed.worktreeId,
      () => beginWorktreeDeletion(this.env, parsed)
    );
  }

  async recordCloudAgentWorktreeCleanup(
    params: RecordCloudAgentWorktreeCleanupParams,
    auth?: unknown
  ) {
    await this.#authorize('recordCloudAgentWorktreeCleanup', auth);
    const parsed = recordCloudAgentWorktreeCleanupSchema.parse(params);
    return withWorktreeDeletionDiagnostic(
      'recordCloudAgentWorktreeCleanup',
      parsed.worktreeId,
      () => recordWorktreeCleanup(this.env, parsed)
    );
  }

  async completeCloudAgentWorktreeDeletion(
    params: CloudAgentWorktreeDeletionParams,
    auth?: unknown
  ) {
    await this.#authorize('completeCloudAgentWorktreeDeletion', auth);
    const parsed = cloudAgentWorktreeDeletionSchema.parse(params);
    return withWorktreeDeletionDiagnostic(
      'completeCloudAgentWorktreeDeletion',
      parsed.worktreeId,
      () => completeWorktreeDeletion(this.env, parsed, this.ctx)
    );
  }

  async deleteCloudAgentWorktreeContent(params: CloudAgentWorktreeDeletionParams, auth?: unknown) {
    await this.#authorize('deleteCloudAgentWorktreeContent', auth);
    const parsed = cloudAgentWorktreeDeletionSchema.parse(params);
    return withWorktreeDeletionDiagnostic(
      'deleteCloudAgentWorktreeContent',
      parsed.worktreeId,
      () => deleteWorktreeContent(this.env, parsed, this.ctx)
    );
  }

  async canDestroyCloudAgentWorktreeSandbox(
    params: CanDestroyCloudAgentWorktreeSandboxParams,
    auth?: unknown
  ) {
    await this.#authorize('canDestroyCloudAgentWorktreeSandbox', auth);
    const parsed = canDestroyCloudAgentWorktreeSandboxSchema.parse(params);
    return withWorktreeDeletionDiagnostic(
      'canDestroyCloudAgentWorktreeSandbox',
      parsed.worktreeId,
      () => canDestroyWorktreeSandbox(this.env, parsed)
    );
  }

  async retireCloudAgentWorktreeIfSoleMember(
    params: RetireCloudAgentWorktreeIfSoleMemberParams,
    auth?: unknown
  ) {
    await this.#authorize('retireCloudAgentWorktreeIfSoleMember', auth);
    return retireWorktreeIfSoleMember(
      this.env,
      retireCloudAgentWorktreeIfSoleMemberSchema.parse(params)
    );
  }

  // Delegate HTTP requests to the Hono app so callers using the service
  // binding can `.fetch()` against this entrypoint (not just call RPC methods).
  fetch(request: Request): Response | Promise<Response> {
    return app.fetch(request, this.env, this.ctx);
  }

  /**
   * RPC method: register a workspace before its first chat. The worktree row
   * and its initial placed runtime location are written in one transaction, so
   * a zero-chat workspace can be deleted without missing runtime history.
   */
  async registerCloudAgentWorkspace(
    params: RegisterCloudAgentWorkspaceParams,
    auth?: unknown
  ): Promise<RegisterCloudAgentWorkspaceResult> {
    await this.#authorize('registerCloudAgentWorkspace', auth);
    return registerCloudAgentWorkspace(this.env, params);
  }

  /**
   * RPC method: create a cli_sessions_v2 record for a cloud-agent-next session.
   * Called via service binding from cloud-agent-next during session preparation.
   *
   * Concurrent retries are idempotent, but an existing session cannot be rebound
   * to another Cloud Agent session scope.
   *
   * When `cloneFromKiloSessionId` is absent the legacy empty-storage path runs
   * unchanged and returns a zero-item clone acknowledgement. When present, the
   * source transcript is cloned into the destination Durable Object before the
   * PostgreSQL insert; the clone is finalized before the row is written. With
   * `cloneUpToMessageId`, only the transcript up to and including that message
   * is cloned and the session diff is dropped; an absent cut message rejects
   * with `clone_cut_not_found`.
   */
  async createSessionForCloudAgent(
    params: CreateSessionForCloudAgentParams,
    auth?: unknown
  ): Promise<CreateSessionForCloudAgentResult> {
    await this.#authorize('createSessionForCloudAgent', auth);
    const parsed = createSessionForCloudAgentSchema.parse(params);

    // The row and its worktree both carry this organization, so the create
    // confirms the acting user may act for it before any attribution. The
    // check runs before the clone so a refused create leaves no destination
    // work behind.
    if (parsed.organizationId !== undefined) {
      const db = getWorkerDb(this.env.HYPERDRIVE.connectionString);
      if (
        !(await hasOrganizationAccess(db, {
          kiloUserId: parsed.kiloUserId,
          organizationId: parsed.organizationId,
        }))
      ) {
        return { status: 'rejected', code: 'organization_access_denied' };
      }
    }

    const inputGitUrl = parsed.gitUrl === undefined ? undefined : normalizeGitUrl(parsed.gitUrl);

    if (
      parsed.cloneFromKiloSessionId !== undefined &&
      (await readCommittedSessionRetirement(this.env, parsed.kiloUserId, parsed.sessionId))
    ) {
      return { status: 'rejected', code: 'session_retired' };
    }

    // Keep the probe for worktree and older deletes that wrote only a DO tombstone.
    let destinationRetired = false;
    try {
      destinationRetired = await getSessionIngestDO(this.env, parsed).isDeleted();
    } catch (error) {
      console.error('Failed to probe destination availability before Cloud Agent session create', {
        kiloUserId: parsed.kiloUserId,
        sessionId: parsed.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (destinationRetired) {
      return { status: 'rejected', code: 'session_retired' };
    }

    let copiedItemCount = 0;
    if (parsed.cloneFromKiloSessionId !== undefined) {
      // Destination claim pre-check: read the existing destination root row
      // before any clone write. A conflicting identity rejects without touching
      // the destination Durable Object or R2; a matching identity is an
      // idempotent retry that returns ready without re-cloning.
      const existingDestination = await this.#findExistingDestinationRootRow(parsed);
      if (existingDestination) {
        if (destinationIdentityConflicts(existingDestination, parsed)) {
          return { status: 'rejected', code: 'destination_conflict' };
        }
        return { status: 'ready', clone: { sessionId: parsed.sessionId, copiedItemCount: 0 } };
      }

      const source = await this.#findOwnedAccessibleSession({
        kiloUserId: parsed.kiloUserId,
        kiloSessionId: parsed.cloneFromKiloSessionId,
      });
      if (!source) {
        return { status: 'rejected', code: 'source_access_denied' };
      }

      const outcome = await cloneSessionIntoDestination({
        env: this.env,
        kiloUserId: parsed.kiloUserId,
        sourceSessionId: parsed.cloneFromKiloSessionId,
        destinationSessionId: parsed.sessionId,
        sourceOrganizationId: source.organizationId,
        destinationOrganizationId: parsed.organizationId ?? null,
        destinationTitle: parsed.title,
        upToMessageId: parsed.cloneUpToMessageId,
      }).catch(async error => {
        if (await readCommittedSessionRetirement(this.env, parsed.kiloUserId, parsed.sessionId)) {
          return { status: 'rejected', code: 'session_retired' } as const;
        }
        throw error;
      });

      if (outcome.status === 'rejected') return { status: 'rejected', code: outcome.code };
      if (outcome.status === 'in_progress') return { status: 'in_progress' };
      copiedItemCount = outcome.copiedItemCount;
    }

    let existingRow: CliSessionsV2Row | undefined;
    let persistedRow: CliSessionsV2Row | undefined;
    try {
      const inserted = await this.#insertCloudAgentRootSession(parsed, inputGitUrl);
      if (!inserted) return { status: 'rejected', code: 'session_retired' };
      existingRow = inserted.existingRow;
      persistedRow = inserted.persistedRow;
    } catch (error) {
      if (parsed.cloneFromKiloSessionId === undefined) throw error;
      if (
        error instanceof Error &&
        error.message === CLOUD_AGENT_ROOT_SESSION_IDENTITY_CONFLICT_ERROR
      ) {
        // The destination session ID is already claimed by another session.
        // Never clear that other session's Durable Object data.
        return { status: 'rejected', code: 'destination_conflict' };
      }
      const committedRootSession = await this.#reconcileCommittedRootSession(parsed);
      if (committedRootSession === 'matching') {
        return { status: 'ready', clone: { sessionId: parsed.sessionId, copiedItemCount } };
      }
      if (committedRootSession === 'conflict') {
        return { status: 'rejected', code: 'destination_conflict' };
      }
      // The insert did not commit: reset the unpublished destination clone and
      // its R2 objects, then rethrow so the caller treats it as retryable.
      await getSessionIngestDO(this.env, {
        kiloUserId: parsed.kiloUserId,
        sessionId: parsed.sessionId,
      }).resetCloneStage(parsed.kiloUserId, parsed.sessionId);
      throw error;
    }

    const hasMeaningfulChange = existingRow
      ? existingRow.cloud_agent_session_scope_id !== persistedRow?.cloud_agent_session_id ||
        (inputGitUrl !== undefined && existingRow.git_url == null)
      : true;

    if (existingRow && hasMeaningfulChange && persistedRow) {
      try {
        await getSessionAccessCacheDO(this.env, {
          kiloUserId: parsed.kiloUserId,
        }).remove(parsed.sessionId);
      } catch (cacheError) {
        console.error('Failed to invalidate session access after Cloud Agent session write', {
          sessionId: parsed.sessionId,
          kiloUserId: parsed.kiloUserId,
          error: cacheError instanceof Error ? cacheError.message : String(cacheError),
        });
      }
    }

    if (hasMeaningfulChange && persistedRow) {
      const session = mapSessionEventRow(persistedRow);
      notifyUserSessionEvent(
        this.env,
        parsed.kiloUserId,
        {
          type: existingRow ? 'session.updated' : 'session.created',
          data: { source: 'v2', session, changedAt: session.updatedAt },
        },
        this.ctx
      );
    }

    return {
      status: 'ready',
      clone: { sessionId: parsed.sessionId, copiedItemCount },
      ...(parsed.preferWorkspaceAnchor !== undefined && persistedRow?.cloud_agent_session_id
        ? { cloudAgentSessionId: persistedRow.cloud_agent_session_id }
        : {}),
    };
  }

  /**
   * Read the existing destination root row for `(sessionId, kiloUserId)` without
   * writing. Used by the clone pre-check so a claimed destination is detected
   * before any Durable Object or R2 mutation.
   */
  async #findExistingDestinationRootRow(
    parsed: CreateSessionForCloudAgentParams
  ): Promise<CliSessionsV2Row | undefined> {
    const db = getWorkerDb(this.env.HYPERDRIVE.connectionString);
    const rows = await db
      .select()
      .from(cli_sessions_v2)
      .where(
        and(
          eq(cli_sessions_v2.session_id, parsed.sessionId),
          eq(cli_sessions_v2.kilo_user_id, parsed.kiloUserId)
        )
      )
      .limit(1);
    return rows[0];
  }

  /**
   * Insert (or idempotently claim) the cli_sessions_v2 root row for a Cloud
   * Agent session. Runs the admission check and the identity-conflict check in
   * one short transaction.
   */
  async #insertCloudAgentRootSession(
    parsed: CreateSessionForCloudAgentParams,
    inputGitUrl: string | undefined
  ) {
    const db = getWorkerDb(this.env.HYPERDRIVE.connectionString);

    return db.transaction(async tx => {
      const retirement = await sessionRetirementForCreation(tx, parsed);
      if (retirement.kind === 'retired') return undefined;
      if (!(await canCreateCliSessionForUser(tx, parsed.kiloUserId))) {
        throw new Error(USER_SESSION_ADMISSION_ERROR);
      }
      const workspace = await registerCloudAgentWorktree(tx, parsed);
      let cloudAgentSessionId = parsed.cloudAgentSessionId;
      if (
        workspace?.version === 2 &&
        parsed.cloudAgentWorktreeId !== undefined &&
        parsed.preferWorkspaceAnchor !== undefined
      ) {
        const [owned] = await tx
          .select({ cloudId: cli_sessions_v2.cloud_agent_session_id })
          .from(cli_sessions_v2)
          .where(
            and(
              eq(cli_sessions_v2.cloud_agent_worktree_id, parsed.cloudAgentWorktreeId),
              eq(cli_sessions_v2.session_id, parsed.sessionId),
              eq(cli_sessions_v2.kilo_user_id, parsed.kiloUserId)
            )
          )
          .limit(1);
        if (owned?.cloudId) {
          cloudAgentSessionId = owned.cloudId;
        } else if (parsed.preferWorkspaceAnchor) {
          const [sibling] = await tx
            .select({ sessionId: cli_sessions_v2.session_id })
            .from(cli_sessions_v2)
            .where(eq(cli_sessions_v2.cloud_agent_worktree_id, parsed.cloudAgentWorktreeId))
            .limit(1);
          if (sibling === undefined) {
            cloudAgentSessionId = firstWorktreeSessionId(parsed.cloudAgentWorktreeId);
          }
        }
      }

      const [created] = await tx
        .insert(cli_sessions_v2)
        .values({
          session_id: parsed.sessionId,
          kilo_user_id: parsed.kiloUserId,
          cloud_agent_session_id: cloudAgentSessionId,
          cloud_agent_session_scope_id: cloudAgentSessionId,
          cloud_agent_worktree_id: parsed.cloudAgentWorktreeId ?? null,
          organization_id: parsed.organizationId ?? null,
          profile_id: parsed.profileId ?? null,
          created_on_platform: parsed.createdOnPlatform,
          ...(parsed.title !== undefined ? { title: parsed.title } : {}),
          ...(inputGitUrl !== undefined ? { git_url: inputGitUrl } : {}),
          version: 0,
        })
        .onConflictDoNothing({
          target: [cli_sessions_v2.session_id, cli_sessions_v2.kilo_user_id],
        })
        .returning();
      if (created) {
        if (created.cloud_agent_worktree_id != null) {
          await tx
            .update(cloud_agent_worktrees)
            .set({ last_activity_at: created.created_at })
            .where(
              and(
                eq(cloud_agent_worktrees.worktree_id, created.cloud_agent_worktree_id),
                eq(cloud_agent_worktrees.kilo_user_id, parsed.kiloUserId),
                sql`${cloud_agent_worktrees.organization_id} IS NOT DISTINCT FROM ${created.organization_id}`,
                isNull(cloud_agent_worktrees.deletion_started_at),
                or(
                  isNull(cloud_agent_worktrees.last_activity_at),
                  lt(cloud_agent_worktrees.last_activity_at, created.created_at)
                )
              )
            );
        }
        await appendCloudAgentWorktreeSession(tx, { ...parsed, cloudAgentSessionId });
        return { existingRow: undefined, persistedRow: created };
      }

      const [existing] = await tx
        .select()
        .from(cli_sessions_v2)
        .where(
          and(
            eq(cli_sessions_v2.session_id, parsed.sessionId),
            eq(cli_sessions_v2.kilo_user_id, parsed.kiloUserId)
          )
        )
        .limit(1)
        .for('update');
      if (!existing || destinationIdentityConflicts(existing, { ...parsed, cloudAgentSessionId })) {
        throw new Error(CLOUD_AGENT_ROOT_SESSION_IDENTITY_CONFLICT_ERROR);
      }

      // Compatibility: old Cloud Agent workers omit gitUrl; remove after all deployed workers send it.
      const repositoryHealed = inputGitUrl !== undefined && existing.git_url == null;
      if (
        inputGitUrl !== undefined &&
        existing.git_url != null &&
        existing.git_url !== inputGitUrl
      ) {
        throw new Error(CLOUD_AGENT_ROOT_SESSION_IDENTITY_CONFLICT_ERROR);
      }

      const [updated] = await tx
        .update(cli_sessions_v2)
        .set({
          cloud_agent_session_scope_id: cloudAgentSessionId,
          ...(repositoryHealed ? { git_url: inputGitUrl } : {}),
        })
        .where(
          and(
            eq(cli_sessions_v2.session_id, parsed.sessionId),
            eq(cli_sessions_v2.kilo_user_id, parsed.kiloUserId)
          )
        )
        .returning();
      // The replay names the same immutable session, so the membership entry stays as created.
      await appendCloudAgentWorktreeSession(tx, { ...parsed, cloudAgentSessionId });
      return { existingRow: existing, persistedRow: updated };
    });
  }

  /**
   * Confirm whether the destination root row was committed despite a failed
   * insert (e.g. a transient error after the write). Used to keep same-source
   * retries idempotent across clone finalization and row insertion.
   */
  async #reconcileCommittedRootSession(
    parsed: CreateSessionForCloudAgentParams
  ): Promise<'matching' | 'conflict' | 'missing'> {
    const db = getWorkerDb(this.env.HYPERDRIVE.connectionString);
    const rows = await db
      .select({
        parent_session_id: cli_sessions_v2.parent_session_id,
        cloud_agent_session_id: cli_sessions_v2.cloud_agent_session_id,
        cloud_agent_session_scope_id: cli_sessions_v2.cloud_agent_session_scope_id,
        cloud_agent_worktree_id: cli_sessions_v2.cloud_agent_worktree_id,
        organization_id: cli_sessions_v2.organization_id,
      })
      .from(cli_sessions_v2)
      .where(
        and(
          eq(cli_sessions_v2.session_id, parsed.sessionId),
          eq(cli_sessions_v2.kilo_user_id, parsed.kiloUserId)
        )
      )
      .limit(1);
    const existing = rows[0];
    if (!existing) return 'missing';
    return destinationIdentityConflicts(existing, parsed) ? 'conflict' : 'matching';
  }

  async publishCloudAgentSessionStatus(
    params: PublishCloudAgentSessionStatusParams,
    auth?: unknown
  ): Promise<void> {
    await this.#authorize('publishCloudAgentSessionStatus', auth);
    const input = publishCloudAgentSessionStatusSchema.parse(params);
    await applyMetadataChanges(
      this.env,
      input.kiloUserId,
      input.sessionId,
      new Map([
        ['status', input.status],
        ['statusOccurredAt', input.occurredAt],
        ['statusTransitionId', input.transitionId],
        ...(input.gitBranch === undefined ? [] : [['gitBranch', input.gitBranch] as const]),
      ]),
      this.ctx,
      input.cloudAgentSessionId,
      { rename: input.rename, liveSummary: input.liveSummary }
    );
    // The Session DO's clock can run ahead of the database, and the active-session list treats a
    // future last_activity_at as live; no writer would lower it, so the report is clamped.
    const activity =
      input.lastActivityAt === undefined
        ? undefined
        : sql`LEAST(${input.lastActivityAt}::timestamptz, now())`;
    const cost = input.totalCostMicrodollars;
    if (activity === undefined && cost === undefined) return;
    // Both columns only move forward, so a late publication cannot lower them. The predicate
    // matches only when one of them advances, so a repeat writes no row version.
    await getWorkerDb(this.env.HYPERDRIVE.connectionString)
      .update(cli_sessions_v2)
      .set({
        ...(activity === undefined ? {} : { last_activity_at: laterLastActivityAt(activity) }),
        ...(cost === undefined
          ? {}
          : { total_cost_microdollars: higherTotalCostMicrodollars(cost) }),
      })
      .where(
        and(
          eq(cli_sessions_v2.session_id, input.sessionId),
          eq(cli_sessions_v2.kilo_user_id, input.kiloUserId),
          eq(cli_sessions_v2.cloud_agent_session_id, input.cloudAgentSessionId),
          or(
            activity === undefined
              ? undefined
              : or(
                  isNull(cli_sessions_v2.last_activity_at),
                  lt(cli_sessions_v2.last_activity_at, activity)
                ),
            cost === undefined
              ? undefined
              : or(
                  isNull(cli_sessions_v2.total_cost_microdollars),
                  lt(cli_sessions_v2.total_cost_microdollars, cost)
                )
          )
        )
      );
  }

  /**
   * One live-state publication for the owning user's browser sockets. The
   * Session DO owns the state; this worker validates the frame, proves the
   * owner still reaches the exact session and its organization, bounds the
   * frame and fans it out to that owner only.
   *
   * The read the frame replaces (`getWakeup`, `getBackgroundActivity`,
   * `getSandboxStatus`) enforces the same access, so a removed organization
   * member whose browser socket is still open must not receive payloads the
   * reads would refuse.
   */
  async publishCloudAgentSessionLiveState(
    params: PublishCloudAgentSessionLiveStateParams,
    auth?: unknown
  ): Promise<void> {
    await this.#authorize('publishCloudAgentSessionLiveState', auth);
    const input = publishCloudAgentSessionLiveStateSchema.parse(params);
    const update = input.update;
    const bytes = new TextEncoder().encode(JSON.stringify(update)).byteLength;
    if (bytes > MAX_CLOUD_AGENT_LIVE_STATE_BYTES) {
      console.warn('Dropped oversized cloud agent live-state publication', {
        event: 'cloud_agent_live_state_push',
        kind: update.kind,
        outcome: 'too_large',
        bytes,
      });
      return;
    }
    const accessible = await queryAccessibleCloudAgentSession(
      getWorkerDb(this.env.HYPERDRIVE.connectionString),
      { kiloUserId: input.kiloUserId, cloudAgentSessionId: update.cloudAgentSessionId }
    );
    if (accessible === null) {
      console.warn('Refused cloud agent live-state publication', {
        event: 'cloud_agent_live_state_push',
        kind: update.kind,
        outcome: 'refused',
        bytes,
      });
      return;
    }
    const event: SessionEventPayload =
      update.kind === 'wakeup'
        ? {
            type: 'cloud.wakeup.updated',
            data: {
              v: 1,
              cloudAgentSessionId: update.cloudAgentSessionId,
              organizationId: accessible.organizationId,
            },
          }
        : update.kind === 'background-activity'
          ? {
              type: 'cloud.background.activity.changed',
              data: {
                v: 1,
                cloudAgentSessionId: update.cloudAgentSessionId,
                organizationId: accessible.organizationId,
              },
            }
          : accessible.organizationId === null
            ? {
                type: 'cloud.sandbox.status',
                data: {
                  v: 1,
                  cloudAgentSessionId: update.cloudAgentSessionId,
                  worktreeId: update.worktreeId,
                  organizationId: null,
                  sandbox: update.sandbox,
                },
              }
            : {
                // An organization frame is a read trigger: the account-wide
                // socket delivers it to every non-subscription socket of the
                // owner, but only the authorized organization read proves the
                // shared worktree. Routing fields let a matching page read.
                type: 'cloud.sandbox.status',
                data: {
                  v: 1,
                  cloudAgentSessionId: update.cloudAgentSessionId,
                  worktreeId: update.worktreeId,
                  organizationId: accessible.organizationId,
                },
              };
    // A live-state publication is a replacement snapshot or a read trigger, so
    // a failed fan-out is recoverable by the caller's next publication and the
    // browser's connect/reconnect read. It must not fail the producer.
    const delivery = getUserConnectionDO(this.env, { kiloUserId: input.kiloUserId })
      .notifySessionEvent(event)
      .then(result => {
        console.log('Cloud agent live-state publication delivered', {
          event: 'cloud_agent_live_state_push',
          kind: update.kind,
          outcome: 'delivered',
          delivered: result.delivered,
          bytes,
        });
      })
      .catch(error => {
        console.warn('Cloud agent live-state publication failed', {
          event: 'cloud_agent_live_state_push',
          kind: update.kind,
          outcome: 'failed',
          bytes,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    this.ctx.waitUntil(delivery);
    console.log('Cloud agent live-state publication queued', {
      event: 'cloud_agent_live_state_push',
      kind: update.kind,
      outcome: 'queued',
      bytes,
    });
  }

  async recordCloudAgentSessionHarness(
    params: RecordCloudAgentSessionHarnessParams,
    auth?: unknown
  ): Promise<boolean> {
    await this.#authorize('recordCloudAgentSessionHarness', auth);
    const input = recordCloudAgentSessionHarnessSchema.parse(params);
    return setCloudAgentSessionVersion(getWorkerDb(this.env.HYPERDRIVE.connectionString), input);
  }

  async setGeneratedTitleForCloudAgent(
    params: SetGeneratedTitleForCloudAgentParams,
    auth?: unknown
  ): Promise<{ applied: boolean }> {
    await this.#authorize('setGeneratedTitleForCloudAgent', auth);
    const parsed = setGeneratedTitleForCloudAgentSchema.parse(params);
    const input = reportSessionTitleSchema.parse({ title: parsed.title, generated: true });
    const db = getWorkerDb(this.env.HYPERDRIVE.connectionString);
    const result = await applyReportedSessionTitle(db, {
      sessionId: parsed.sessionId,
      kiloUserId: parsed.kiloUserId,
      input,
      scope: eq(cli_sessions_v2.cloud_agent_session_id, parsed.cloudAgentSessionId),
    });
    if (result.kind !== 'applied') return { applied: false };

    const session = mapSessionEventRow(result.row);
    notifyUserSessionEvent(
      this.env,
      parsed.kiloUserId,
      {
        type: 'session.updated',
        data: { source: 'v2', session, changedAt: session.updatedAt },
      },
      this.ctx
    );
    return { applied: true };
  }

  async canGenerateTitleForCloudAgent(
    params: CanGenerateTitleForCloudAgentParams,
    auth?: unknown
  ): Promise<boolean> {
    await this.#authorize('canGenerateTitleForCloudAgent', auth);
    const parsed = canGenerateTitleForCloudAgentSchema.parse(params);
    const db = getWorkerDb(this.env.HYPERDRIVE.connectionString);

    const [current] = await db
      .select({
        session_id: cli_sessions_v2.session_id,
        title: cli_sessions_v2.title,
        cloud_agent_worktree_id: cli_sessions_v2.cloud_agent_worktree_id,
        organization_id: cli_sessions_v2.organization_id,
      })
      .from(cli_sessions_v2)
      .where(
        and(
          eq(cli_sessions_v2.session_id, parsed.sessionId),
          eq(cli_sessions_v2.kilo_user_id, parsed.kiloUserId),
          eq(cli_sessions_v2.cloud_agent_session_id, parsed.cloudAgentSessionId),
          isNull(cli_sessions_v2.parent_session_id)
        )
      )
      .limit(1);

    if (!current || !isDefaultSessionTitle(current.title)) return false;
    if (current.cloud_agent_worktree_id === null) return true;

    // Workspace defaultTitle comes only from the earliest root, so a later
    // chat must not generate a title once that root exists.
    const [earliestRoot] = await db
      .select({
        session_id: cli_sessions_v2.session_id,
        title: cli_sessions_v2.title,
        workspace_name: cloud_agent_worktrees.name,
      })
      .from(cli_sessions_v2)
      .leftJoin(
        cloud_agent_worktrees,
        and(
          eq(cloud_agent_worktrees.kilo_user_id, cli_sessions_v2.kilo_user_id),
          eq(cloud_agent_worktrees.worktree_id, cli_sessions_v2.cloud_agent_worktree_id),
          sql`${cloud_agent_worktrees.organization_id} IS NOT DISTINCT FROM ${cli_sessions_v2.organization_id}`
        )
      )
      .where(
        and(
          eq(cli_sessions_v2.kilo_user_id, parsed.kiloUserId),
          eq(cli_sessions_v2.cloud_agent_worktree_id, current.cloud_agent_worktree_id),
          isNull(cli_sessions_v2.parent_session_id),
          sql`${cli_sessions_v2.organization_id} IS NOT DISTINCT FROM ${current.organization_id}`
        )
      )
      .orderBy(asc(cli_sessions_v2.created_at), asc(cli_sessions_v2.session_id))
      .limit(1);

    if (!earliestRoot) return false;
    if (earliestRoot.session_id !== parsed.sessionId) return false;
    if (!isDefaultSessionTitle(earliestRoot.title)) return false;
    return earliestRoot.workspace_name === null || earliestRoot.workspace_name.length === 0;
  }

  async resolveCloudAgentRootSessionForKiloSession(
    params: ResolveCloudAgentRootSessionForKiloSessionParams,
    auth?: unknown
  ): Promise<ResolveCloudAgentRootSessionForKiloSessionResult> {
    await this.#authorize('resolveCloudAgentRootSessionForKiloSession', auth);
    const parsed = resolveCloudAgentRootSessionSchema.parse(params);
    const mapping = await this.#findOwnedRootCloudAgentMapping(parsed);
    return mapping ? { cloudAgentSessionId: mapping.cloudAgentSessionId } : null;
  }

  async resolveTenantCloudAgentRootSession(
    organizationId: HostedTenantOrganizationId,
    params: ResolveCloudAgentRootSessionForKiloSessionParams,
    auth?: unknown
  ): Promise<ResolveCloudAgentRootSessionForKiloSessionResult> {
    await this.#authorize('resolveTenantCloudAgentRootSession', auth);
    const mapping = await this.#findOwnedRootCloudAgentMapping({
      ...resolveCloudAgentRootSessionSchema.parse(params),
      organizationId: hostedTenantOrganizationIdSchema.parse(organizationId),
    });
    return mapping ? { cloudAgentSessionId: mapping.cloudAgentSessionId } : null;
  }

  async getCloudAgentRootSessionSnapshot(
    params: GetCloudAgentRootSessionSnapshotParams,
    auth?: unknown
  ): Promise<GetCloudAgentRootSessionSnapshotResult> {
    await this.#authorize('getCloudAgentRootSessionSnapshot', auth);
    const parsed = resolveCloudAgentRootSessionSchema.parse(params);
    const mapping = await this.#findOwnedRootCloudAgentMapping(parsed);
    if (!mapping) {
      return null;
    }

    return this.#hydrateCloudAgentRootSessionSnapshot({
      kiloUserId: parsed.kiloUserId,
      kiloSessionId: parsed.kiloSessionId,
      cloudAgentSessionId: mapping.cloudAgentSessionId,
    });
  }

  async getCloudAgentRootSessionMessages(
    params: GetCloudAgentRootSessionMessagesParams,
    auth?: unknown
  ): Promise<GetCloudAgentRootSessionMessagesResult> {
    await this.#authorize('getCloudAgentRootSessionMessages', auth);
    const parsed = getCloudAgentRootSessionMessagesSchema.parse(params);
    const mapping = await this.#findOwnedRootCloudAgentMapping(parsed);
    if (!mapping) {
      return null;
    }

    const rawHistory = await getSessionIngestDO(this.env, {
      kiloUserId: parsed.kiloUserId,
      sessionId: parsed.kiloSessionId,
    }).readKiloSdkMessages({ limit: parsed.limit, before: parsed.before });
    const parsedHistory = persistedKiloSdkMessageHistorySchema.nullable().safeParse(rawHistory);

    return {
      kiloSessionId: parsed.kiloSessionId,
      cloudAgentSessionId: mapping.cloudAgentSessionId,
      history: parsedHistory.success ? parsedHistory.data : { kind: 'invalid_data' },
    };
  }

  /**
   * Generic authorized paginated session history usable by `cliSessionsV2` for
   * any Kilo session the user owns (root cloud-agent, child, or remote CLI).
   * Mirrors `getCloudAgentRootSessionMessages` but enforces the same
   * `(owner, current organization membership)` boundary as the web router's
   * `getSessionWithAccessCheck` so the DO reader is only reached for sessions
   * the caller is allowed to read.
   *
   * Returns `null` for any access failure (missing owner row, lost org
   * membership) so the caller can surface `NOT_FOUND` without leaking which
   * side of the check failed.
   */
  async getSessionMessages(
    params: GetSessionMessagesParams,
    auth?: unknown
  ): Promise<GetSessionMessagesResult> {
    await this.#authorize('getSessionMessages', auth);
    const parsed = getSessionMessagesSchema.parse(params);
    const authorized = await this.#findOwnedAccessibleSession(parsed);
    if (!authorized) {
      return null;
    }

    const rawHistory = await getSessionIngestDO(this.env, {
      kiloUserId: parsed.kiloUserId,
      sessionId: parsed.kiloSessionId,
    }).readKiloSdkMessages({ limit: parsed.limit, before: parsed.before });
    const parsedHistory = persistedKiloSdkMessageHistorySchema.nullable().safeParse(rawHistory);

    return {
      kiloSessionId: parsed.kiloSessionId,
      history: parsedHistory.success ? parsedHistory.data : { kind: 'invalid_data' },
    };
  }

  async listCloudAgentRootSessions(
    params: ListCloudAgentRootSessionsParams,
    auth?: unknown
  ): Promise<CloudAgentRootSessionsPage> {
    await this.#authorize('listCloudAgentRootSessions', auth);
    return this.#listRootSessions(listCloudAgentRootSessionsSchema.parse(params), undefined);
  }

  async listTenantCloudAgentRootSessions(
    organizationId: HostedTenantOrganizationId,
    params: ListCloudAgentRootSessionsParams,
    auth?: unknown
  ): Promise<CloudAgentRootSessionsPage> {
    await this.#authorize('listTenantCloudAgentRootSessions', auth);
    return this.#listRootSessions(
      listCloudAgentRootSessionsSchema.parse(params),
      hostedTenantOrganizationIdSchema.parse(organizationId)
    );
  }

  async #listRootSessions(
    parsed: z.output<typeof listCloudAgentRootSessionsSchema>,
    tenant: Tenant
  ): Promise<CloudAgentRootSessionsPage> {
    const cursor = parsed.cursor ? decodeCloudAgentRootSessionsCursor(parsed.cursor) : undefined;
    const db = getWorkerDb(this.env.HYPERDRIVE.connectionString);
    const conditions: (SQL | undefined)[] = [
      eq(cli_sessions_v2.kilo_user_id, parsed.kiloUserId),
      isNull(cli_sessions_v2.parent_session_id),
      isNotNull(cli_sessions_v2.cloud_agent_session_id),
      personalOrAccessibleOrganizationCondition(),
      tenantCondition(cli_sessions_v2.organization_id, tenant),
    ];
    if (parsed.workspaceId !== undefined) {
      conditions.push(eq(cli_sessions_v2.cloud_agent_worktree_id, parsed.workspaceId));
    }
    if (parsed.start !== undefined) {
      conditions.push(gte(cli_sessions_v2.updated_at, new Date(parsed.start).toISOString()));
    }
    if (cursor !== undefined) {
      conditions.push(
        or(
          lt(cli_sessions_v2.updated_at, cursor.updatedAt),
          and(
            eq(cli_sessions_v2.updated_at, cursor.updatedAt),
            lt(cli_sessions_v2.session_id, cursor.sessionId)
          )
        )
      );
    }

    const rows = await db
      .select({
        kiloSessionId: cli_sessions_v2.session_id,
        cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
        workspaceId: cli_sessions_v2.cloud_agent_worktree_id,
        userId: cli_sessions_v2.kilo_user_id,
        organizationId: cli_sessions_v2.organization_id,
        title: sql<
          string | null
        >`left(${cli_sessions_v2.title}, ${MAX_CLOUD_AGENT_ROOT_SESSION_TITLE_CHARACTERS})`,
        gitUrl: cli_sessions_v2.git_url,
        gitBranch: cli_sessions_v2.git_branch,
        profileId: cli_sessions_v2.profile_id,
        createdOnPlatform: cli_sessions_v2.created_on_platform,
        createdAt: cli_sessions_v2.created_at,
        updatedAt: cli_sessions_v2.updated_at,
      })
      .from(cli_sessions_v2)
      .leftJoin(organization_memberships, organizationMembershipJoin(parsed.kiloUserId))
      .leftJoin(organizations, organizationJoin())
      .leftJoin(parentOrganizationsTable, parentOrganizationJoinCondition())
      .leftJoin(
        parentOrganizationMembershipsTable,
        parentOrganizationMembershipJoinCondition(parsed.kiloUserId)
      )
      .where(and(...conditions))
      .orderBy(desc(cli_sessions_v2.updated_at), desc(cli_sessions_v2.session_id))
      .limit(parsed.limit + 1);

    const hasNextPage = rows.length > parsed.limit;
    const sessions: CloudAgentRootSessionSummary[] = [];
    for (const row of rows.slice(0, parsed.limit)) {
      if (!row.cloudAgentSessionId) continue;
      const workspaceId = row.workspaceId
        ? cloudAgentWorktreeIdSchema.parse(row.workspaceId)
        : null;
      const title: string | null = row.title;
      sessions.push({
        kiloSessionId: row.kiloSessionId,
        cloudAgentSessionId: row.cloudAgentSessionId,
        workspaceId,
        userId: row.userId,
        organizationId: row.organizationId,
        title: title?.slice(0, MAX_CLOUD_AGENT_ROOT_SESSION_TITLE_CHARACTERS) ?? null,
        gitUrl: safeGitUrl(row.gitUrl),
        gitBranch: safeGitBranch(row.gitBranch),
        profileId: row.profileId,
        createdOnPlatform: row.createdOnPlatform,
        created: databaseTimestampToMilliseconds(row.createdAt),
        updated: databaseTimestampToMilliseconds(row.updatedAt),
      });
    }
    const lastRow = rows[Math.min(rows.length, parsed.limit) - 1];
    return {
      items: sessions,
      nextCursor:
        hasNextPage && lastRow
          ? encodeCloudAgentRootSessionsCursor({
              updatedAt: lastRow.updatedAt,
              sessionId: lastRow.kiloSessionId,
            })
          : null,
    };
  }

  async listCloudAgentWorkspaces(
    params: ListCloudAgentWorkspacesParams,
    auth?: unknown
  ): Promise<CloudAgentWorkspacesPage> {
    await this.#authorize('listCloudAgentWorkspaces', auth);
    return this.#listWorkspaces(listCloudAgentWorkspacesSchema.parse(params), undefined);
  }

  async listTenantCloudAgentWorkspaces(
    organizationId: HostedTenantOrganizationId,
    params: ListCloudAgentWorkspacesParams,
    auth?: unknown
  ): Promise<CloudAgentWorkspacesPage> {
    await this.#authorize('listTenantCloudAgentWorkspaces', auth);
    return this.#listWorkspaces(
      listCloudAgentWorkspacesSchema.parse(params),
      hostedTenantOrganizationIdSchema.parse(organizationId)
    );
  }

  async #listWorkspaces(
    parsed: z.output<typeof listCloudAgentWorkspacesSchema>,
    tenant: Tenant
  ): Promise<CloudAgentWorkspacesPage> {
    const cursor = parsed.cursor ? decodeCloudAgentWorkspacesCursor(parsed.cursor) : undefined;
    const db = getWorkerDb(this.env.HYPERDRIVE.connectionString);
    // The first chat can attach between the two projections. Both must see the
    // same snapshot so the workspace appears in exactly one of them.
    return db.transaction(tx => this.#readWorkspacePage(tx, parsed, tenant, cursor), {
      isolationLevel: 'repeatable read',
      accessMode: 'read only',
    });
  }

  async #readWorkspacePage(
    db: Pick<WorkerDb, 'select'>,
    parsed: z.output<typeof listCloudAgentWorkspacesSchema>,
    tenant: Tenant,
    cursor: ReturnType<typeof decodeCloudAgentWorkspacesCursor> | undefined
  ): Promise<CloudAgentWorkspacesPage> {
    const workspaceUpdatedAt = sql<string>`greatest(
      max(${cli_sessions_v2.updated_at}),
      coalesce(${cloud_agent_worktrees.updated_at}, '-infinity'::timestamptz)
    )`;
    const canonicalGitUrl = sql<
      string | null
    >`(array_agg(${cli_sessions_v2.git_url} order by ${cli_sessions_v2.created_at}, ${cli_sessions_v2.session_id}) filter (where ${cli_sessions_v2.git_url} is not null))[1]`;
    const conditions: (SQL | undefined)[] = [
      ...accessibleRootConditions(parsed.kiloUserId),
      tenantCondition(cli_sessions_v2.organization_id, tenant),
      or(
        isNull(cloud_agent_worktrees.worktree_id),
        isNull(cloud_agent_worktrees.deletion_completed_at)
      ),
      parsed.workspaceId === undefined
        ? undefined
        : eq(cli_sessions_v2.cloud_agent_worktree_id, parsed.workspaceId),
    ];
    const having = and(
      cursor
        ? or(
            lt(workspaceUpdatedAt, cursor.updatedAt),
            and(
              eq(workspaceUpdatedAt, cursor.updatedAt),
              lt(cli_sessions_v2.cloud_agent_worktree_id, cursor.workspaceId)
            )
          )
        : undefined,
      parsed.repositoryUrl === undefined
        ? undefined
        : eq(canonicalGitUrl, normalizeGitUrl(parsed.repositoryUrl))
    );

    const rows = await db
      .select({
        workspaceId: cli_sessions_v2.cloud_agent_worktree_id,
        userId: cli_sessions_v2.kilo_user_id,
        organizationId: cli_sessions_v2.organization_id,
        name: cloud_agent_worktrees.name,
        gitUrl: canonicalGitUrl,
        workspaceVersion: cloud_agent_worktrees.version,
        worktreeGitBranch: cloud_agent_worktrees.git_branch,
        rootSessionGitBranch: sql<
          string | null
        >`(array_agg(${cli_sessions_v2.git_branch} order by ${cli_sessions_v2.created_at}, ${cli_sessions_v2.session_id}) filter (where ${cli_sessions_v2.git_branch} is not null))[1]`,
        profileId: sql<
          string | null
        >`(array_agg(${cli_sessions_v2.profile_id} order by ${cli_sessions_v2.created_at}, ${cli_sessions_v2.session_id}) filter (where ${cli_sessions_v2.profile_id} is not null))[1]`,
        deletionStartedAt: cloud_agent_worktrees.deletion_started_at,
        createdAt: sql<string>`coalesce(
          ${cloud_agent_worktrees.created_at},
          min(${cli_sessions_v2.created_at})
        )`,
        updatedAt: workspaceUpdatedAt,
        updatedAtMicros: sql<string>`(extract(epoch from ${workspaceUpdatedAt}) * 1000000)::bigint`,
        lastActivityAt: sql<string>`max(coalesce(
          ${cli_sessions_v2.last_activity_at},
          ${cli_sessions_v2.updated_at}
        ))`,
      })
      .from(cli_sessions_v2)
      .leftJoin(organization_memberships, organizationMembershipJoin(parsed.kiloUserId))
      .leftJoin(organizations, organizationJoin())
      .leftJoin(parentOrganizationsTable, parentOrganizationJoinCondition())
      .leftJoin(
        parentOrganizationMembershipsTable,
        parentOrganizationMembershipJoinCondition(parsed.kiloUserId)
      )
      .leftJoin(
        cloud_agent_worktrees,
        and(
          eq(cloud_agent_worktrees.worktree_id, cli_sessions_v2.cloud_agent_worktree_id),
          eq(cloud_agent_worktrees.kilo_user_id, cli_sessions_v2.kilo_user_id),
          sql`${cloud_agent_worktrees.organization_id} is not distinct from ${cli_sessions_v2.organization_id}`
        )
      )
      .where(and(...conditions))
      .groupBy(
        cli_sessions_v2.cloud_agent_worktree_id,
        cli_sessions_v2.kilo_user_id,
        cli_sessions_v2.organization_id,
        cloud_agent_worktrees.name,
        cloud_agent_worktrees.git_branch,
        cloud_agent_worktrees.created_at,
        cloud_agent_worktrees.updated_at,
        cloud_agent_worktrees.deletion_started_at,
        cloud_agent_worktrees.version
      )
      .having(having)
      .orderBy(desc(workspaceUpdatedAt), desc(cli_sessions_v2.cloud_agent_worktree_id))
      .limit(parsed.limit + 1);

    const visibleRows = rows.filter(
      (row): row is typeof row & { workspaceId: NonNullable<typeof row.workspaceId> } =>
        row.workspaceId !== null
    );
    const parsedRows = visibleRows.map(row => ({
      ...row,
      workspaceId: cloudAgentWorktreeIdSchema.parse(row.workspaceId),
    }));
    const sessionsByWorkspace = await this.#listWorkspaceRootSessions(db, {
      kiloUserId: parsed.kiloUserId,
      workspaceIds: parsedRows.map(row => row.workspaceId),
      limit: parsed.sessionLimit,
      tenant,
    });
    const entries: WorkspaceListEntry[] = parsedRows.map(row => {
      const sessionPage = sessionsByWorkspace.get(row.workspaceId);
      if (!sessionPage) throw new Error('Missing Cloud Agent workspace session page');
      return {
        updatedAt: row.updatedAt,
        updatedAtMicros: workspaceUpdatedAtMicros(row),
        item: {
          workspaceId: row.workspaceId,
          userId: row.userId,
          organizationId: row.organizationId,
          name: row.name,
          repositoryProvider: repositoryProvider(row.gitUrl),
          gitUrl: safeGitUrl(row.gitUrl),
          gitBranch:
            safeGitBranch(row.worktreeGitBranch) ?? safeGitBranch(row.rootSessionGitBranch),
          profileId: row.profileId,
          deletionState: row.deletionStartedAt === null ? 'active' : 'deleting',
          created: databaseTimestampToMilliseconds(row.createdAt),
          updated: databaseTimestampToMilliseconds(row.updatedAt),
          lastActivity: databaseTimestampToMilliseconds(row.lastActivityAt),
          ...(row.workspaceVersion === 2 ? { sandboxV1: true as const } : {}),
          ...sessionPage,
        },
      };
    });

    // A sandbox-v1 workspace exists before its first chat, so it has no root
    // row to group. Read those worktrees directly and merge them into the same
    // `(updatedAt, workspaceId)` order. Legacy roots keep their projection.
    const zeroChatRows = await db
      .select({
        workspaceId: cloud_agent_worktrees.worktree_id,
        userId: cloud_agent_worktrees.kilo_user_id,
        organizationId: cloud_agent_worktrees.organization_id,
        name: cloud_agent_worktrees.name,
        gitUrl: cloud_agent_worktrees.git_url,
        gitBranch: cloud_agent_worktrees.git_branch,
        deletionStartedAt: cloud_agent_worktrees.deletion_started_at,
        createdAt: cloud_agent_worktrees.created_at,
        updatedAt: cloud_agent_worktrees.updated_at,
        updatedAtMicros: sql<string>`(extract(epoch from ${cloud_agent_worktrees.updated_at}) * 1000000)::bigint`,
      })
      .from(cloud_agent_worktrees)
      .leftJoin(organization_memberships, worktreeOrganizationMembershipJoin(parsed.kiloUserId))
      .leftJoin(organizations, worktreeOrganizationJoin())
      .leftJoin(parentOrganizationsTable, parentOrganizationJoinCondition())
      .leftJoin(
        parentOrganizationMembershipsTable,
        parentOrganizationMembershipJoinCondition(parsed.kiloUserId)
      )
      .where(
        and(
          eq(cloud_agent_worktrees.kilo_user_id, parsed.kiloUserId),
          worktreePersonalOrAccessibleOrganizationCondition(),
          tenantCondition(cloud_agent_worktrees.organization_id, tenant),
          eq(cloud_agent_worktrees.version, 2),
          isNull(cloud_agent_worktrees.deletion_completed_at),
          // A workspace with any chat is projected from its root above.
          sql`not exists (
            select 1 from ${cli_sessions_v2}
            where ${cli_sessions_v2.cloud_agent_worktree_id} = ${cloud_agent_worktrees.worktree_id}
              and ${cli_sessions_v2.kilo_user_id} = ${cloud_agent_worktrees.kilo_user_id}
              and ${cli_sessions_v2.organization_id} is not distinct from ${cloud_agent_worktrees.organization_id}
          )`,
          parsed.workspaceId === undefined
            ? undefined
            : eq(cloud_agent_worktrees.worktree_id, parsed.workspaceId),
          parsed.repositoryUrl === undefined
            ? undefined
            : eq(cloud_agent_worktrees.git_url, normalizeGitUrl(parsed.repositoryUrl)),
          cursor === undefined
            ? undefined
            : or(
                lt(cloud_agent_worktrees.updated_at, cursor.updatedAt),
                and(
                  eq(cloud_agent_worktrees.updated_at, cursor.updatedAt),
                  lt(cloud_agent_worktrees.worktree_id, cursor.workspaceId)
                )
              )
        )
      )
      .orderBy(desc(cloud_agent_worktrees.updated_at), desc(cloud_agent_worktrees.worktree_id))
      .limit(parsed.limit + 1);

    const grouped = new Set(entries.map(entry => entry.item.workspaceId));
    for (const row of zeroChatRows) {
      const workspaceId = cloudAgentWorktreeIdSchema.parse(row.workspaceId);
      if (grouped.has(workspaceId)) continue;
      entries.push({
        updatedAt: row.updatedAt,
        updatedAtMicros: workspaceUpdatedAtMicros(row),
        item: {
          workspaceId,
          userId: row.userId,
          organizationId: row.organizationId,
          name: row.name,
          repositoryProvider: repositoryProvider(row.gitUrl),
          gitUrl: safeGitUrl(row.gitUrl),
          gitBranch: safeGitBranch(row.gitBranch),
          profileId: null,
          deletionState: row.deletionStartedAt === null ? 'active' : 'deleting',
          created: databaseTimestampToMilliseconds(row.createdAt),
          updated: databaseTimestampToMilliseconds(row.updatedAt),
          lastActivity: databaseTimestampToMilliseconds(row.updatedAt),
          sandboxV1: true,
          sessions: [],
          nextSessionCursor: null,
        },
      });
    }

    entries.sort((left, right) => {
      if (left.updatedAtMicros !== right.updatedAtMicros) {
        return left.updatedAtMicros < right.updatedAtMicros ? 1 : -1;
      }
      return left.item.workspaceId < right.item.workspaceId
        ? 1
        : left.item.workspaceId > right.item.workspaceId
          ? -1
          : 0;
    });
    const page = entries.slice(0, parsed.limit);
    const last = page.at(-1);
    return {
      items: page.map(entry => entry.item),
      nextCursor:
        entries.length > parsed.limit && last
          ? encodeCloudAgentWorkspacesCursor({
              updatedAt: last.updatedAt,
              workspaceId: last.item.workspaceId,
            })
          : null,
    };
  }

  async getCloudAgentWorkspace(
    params: GetCloudAgentWorkspaceParams,
    auth?: unknown
  ): Promise<GetCloudAgentWorkspaceResult> {
    await this.#authorize('getCloudAgentWorkspace', auth);
    return this.#getWorkspace(getCloudAgentWorkspaceSchema.parse(params), undefined);
  }

  async getTenantCloudAgentWorkspace(
    organizationId: HostedTenantOrganizationId,
    params: GetCloudAgentWorkspaceParams,
    auth?: unknown
  ): Promise<GetCloudAgentWorkspaceResult> {
    await this.#authorize('getTenantCloudAgentWorkspace', auth);
    return this.#getWorkspace(
      getCloudAgentWorkspaceSchema.parse(params),
      hostedTenantOrganizationIdSchema.parse(organizationId)
    );
  }

  async #getWorkspace(
    parsed: z.output<typeof getCloudAgentWorkspaceSchema>,
    tenant: Tenant
  ): Promise<GetCloudAgentWorkspaceResult> {
    const page = await this.#listWorkspaces(
      listCloudAgentWorkspacesSchema.parse({
        kiloUserId: parsed.kiloUserId,
        workspaceId: parsed.workspaceId,
        limit: 1,
        sessionLimit: parsed.sessionCursor ? 1 : parsed.sessionLimit,
      }),
      tenant
    );
    const workspace = page.items.find(item => item.workspaceId === parsed.workspaceId);
    if (!workspace)
      return this.#getDeletedCloudAgentWorkspace(parsed.kiloUserId, parsed.workspaceId, tenant);
    if (!parsed.sessionCursor) return workspace;

    const sessions = await this.#listRootSessions(
      listCloudAgentRootSessionsSchema.parse({
        kiloUserId: parsed.kiloUserId,
        workspaceId: parsed.workspaceId,
        limit: parsed.sessionLimit,
        cursor: parsed.sessionCursor,
      }),
      tenant
    );
    return { ...workspace, sessions: sessions.items, nextSessionCursor: sessions.nextCursor };
  }

  /**
   * Passive workspace lifecycle projection. Authorization is the catalog's
   * owner/current-organization rule; everything else is a stored row read.
   */
  async getCloudAgentWorkspaceStatus(
    params: GetCloudAgentWorkspaceStatusParams,
    auth?: unknown
  ): Promise<GetCloudAgentWorkspaceStatusResult> {
    await this.#authorize('getCloudAgentWorkspaceStatus', auth);
    const parsed = getCloudAgentWorkspaceStatusSchema.parse(params);
    const workspace =
      parsed.authorizedWorkspace === undefined
        ? await this.#getWorkspace(
            getCloudAgentWorkspaceSchema.parse({
              kiloUserId: parsed.kiloUserId,
              workspaceId: parsed.workspaceId,
              sessionLimit: 1,
            }),
            undefined
          )
        : { workspaceId: parsed.workspaceId, ...parsed.authorizedWorkspace };
    if (!workspace) return null;
    const db = getWorkerDb(this.env.HYPERDRIVE.connectionString);
    const [row] = await db
      .select({
        version: cloud_agent_worktrees.version,
        deletionStartedAt: cloud_agent_worktrees.deletion_started_at,
        deletionCompletedAt: cloud_agent_worktrees.deletion_completed_at,
        deletionManifest: cloud_agent_worktrees.deletion_manifest,
        runtimeLocations: cloud_agent_worktrees.runtime_locations,
        deletedSessionIds: cloud_agent_worktrees.deleted_session_ids,
      })
      .from(cloud_agent_worktrees)
      // The catalog above authorized the caller (owner or current organization
      // member) for this workspace's tenant; the row owner may be a different
      // member of the same organization.
      .where(
        and(
          eq(cloud_agent_worktrees.worktree_id, parsed.workspaceId),
          tenantCondition(cloud_agent_worktrees.organization_id, workspace.organizationId)
        )
      )
      .limit(1);
    const completed = row?.deletionCompletedAt != null;
    const manifest = row?.deletionManifest
      ? cloudAgentWorktreeDeletionManifestSchema.parse(row.deletionManifest)
      : null;
    const locationValues = row?.runtimeLocations ?? [];
    const runtimeLocations =
      row?.version === 2
        ? (Array.isArray(locationValues) ? locationValues : []).flatMap(location => {
            const parsedLocation = cloudAgentWorktreeLocationSchema.safeParse(location);
            return parsedLocation.success ? [parsedLocation.data] : [];
          })
        : z.array(cloudAgentWorktreeLocationSchema).parse(locationValues);
    const completedRuntimeLocationCount = completed
      ? 0
      : (manifest?.completedRuntimeLocations?.length ?? 0);
    const remainingRuntimeLocationCount = completed
      ? 0
      : Math.max(0, runtimeLocations.length - completedRuntimeLocationCount);
    const [activity] = completed
      ? [{ activeSessionCount: 0 }]
      : await db
          .select({
            activeSessionCount: sql<number>`count(*) filter (
              where ${cli_sessions_v2.status} in ('busy', 'question', 'permission', 'retry')
            )::int`,
          })
          .from(cli_sessions_v2)
          .where(
            and(
              eq(cli_sessions_v2.kilo_user_id, workspace.userId),
              eq(cli_sessions_v2.cloud_agent_worktree_id, parsed.workspaceId),
              tenantCondition(cli_sessions_v2.organization_id, workspace.organizationId),
              isNotNull(cli_sessions_v2.cloud_agent_session_scope_id)
            )
          );
    return {
      workspaceId: cloudAgentWorktreeIdSchema.parse(workspace.workspaceId),
      userId: workspace.userId,
      organizationId: workspace.organizationId,
      deletionState: workspace.deletionState,
      sandboxId: row?.version === 2 ? (runtimeLocations[0]?.sandboxId ?? null) : null,
      activeSessionCount: Number(activity?.activeSessionCount ?? 0),
      deletion: {
        started: row?.deletionStartedAt != null,
        completed,
        startedAt:
          row?.deletionStartedAt == null
            ? null
            : databaseTimestampToMilliseconds(row.deletionStartedAt),
        phase: completed
          ? 'completed'
          : row?.deletionStartedAt == null
            ? 'not_started'
            : remainingRuntimeLocationCount > 0
              ? 'runtime_cleanup'
              : 'finalizing',
        sessionCount: completed
          ? (row?.deletedSessionIds?.length ?? 0)
          : (manifest?.sessions.length ?? 0),
        runtimeLocationCount: completed ? 0 : runtimeLocations.length,
        completedRuntimeLocationCount,
        remainingRuntimeLocationCount,
        deletedSessionIds: completed
          ? sessionIdSchema.array().parse(row?.deletedSessionIds ?? [])
          : [],
      },
    };
  }

  async #getDeletedCloudAgentWorkspace(
    kiloUserId: string,
    workspaceId: GetCloudAgentWorkspaceParams['workspaceId'],
    tenant: Tenant
  ): Promise<GetCloudAgentWorkspaceResult> {
    const db = getWorkerDb(this.env.HYPERDRIVE.connectionString);
    const [row] = await db
      .select({
        workspaceId: cloud_agent_worktrees.worktree_id,
        userId: cloud_agent_worktrees.kilo_user_id,
        organizationId: cloud_agent_worktrees.organization_id,
        createdAt: cloud_agent_worktrees.created_at,
        updatedAt: cloud_agent_worktrees.updated_at,
      })
      .from(cloud_agent_worktrees)
      .leftJoin(organization_memberships, worktreeOrganizationMembershipJoin(kiloUserId))
      .leftJoin(organizations, worktreeOrganizationJoin())
      .leftJoin(parentOrganizationsTable, parentOrganizationJoinCondition())
      .leftJoin(
        parentOrganizationMembershipsTable,
        parentOrganizationMembershipJoinCondition(kiloUserId)
      )
      .where(
        and(
          eq(cloud_agent_worktrees.worktree_id, workspaceId),
          eq(cloud_agent_worktrees.kilo_user_id, kiloUserId),
          isNotNull(cloud_agent_worktrees.deletion_completed_at),
          worktreePersonalOrAccessibleOrganizationCondition(),
          tenantCondition(cloud_agent_worktrees.organization_id, tenant)
        )
      )
      .limit(1);
    if (!row) return null;

    return {
      workspaceId: cloudAgentWorktreeIdSchema.parse(row.workspaceId),
      userId: row.userId,
      organizationId: row.organizationId,
      name: null,
      repositoryProvider: null,
      gitUrl: null,
      gitBranch: null,
      profileId: null,
      deletionState: 'deleted',
      created: databaseTimestampToMilliseconds(row.createdAt),
      updated: databaseTimestampToMilliseconds(row.updatedAt),
      lastActivity: databaseTimestampToMilliseconds(row.updatedAt),
      sessions: [],
      nextSessionCursor: null,
    };
  }

  async #listWorkspaceRootSessions(
    db: Pick<WorkerDb, 'select'>,
    params: { kiloUserId: string; workspaceIds: string[]; limit: number; tenant: Tenant }
  ): Promise<Map<string, Pick<CloudAgentWorkspaceSummary, 'sessions' | 'nextSessionCursor'>>> {
    const output = new Map<
      string,
      Pick<CloudAgentWorkspaceSummary, 'sessions' | 'nextSessionCursor'>
    >();
    if (params.workspaceIds.length === 0) return output;

    const rankedRoots = db
      .select({
        kiloSessionId: cli_sessions_v2.session_id,
        cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
        workspaceId: cli_sessions_v2.cloud_agent_worktree_id,
        userId: cli_sessions_v2.kilo_user_id,
        organizationId: cli_sessions_v2.organization_id,
        title: sql<
          string | null
        >`left(${cli_sessions_v2.title}, ${MAX_CLOUD_AGENT_ROOT_SESSION_TITLE_CHARACTERS})`.as(
          'title'
        ),
        gitUrl: cli_sessions_v2.git_url,
        gitBranch: cli_sessions_v2.git_branch,
        profileId: cli_sessions_v2.profile_id,
        createdOnPlatform: cli_sessions_v2.created_on_platform,
        createdAt: cli_sessions_v2.created_at,
        updatedAt: cli_sessions_v2.updated_at,
        rank: sql<number>`row_number() over (
          partition by ${cli_sessions_v2.cloud_agent_worktree_id}
          order by ${cli_sessions_v2.updated_at} desc, ${cli_sessions_v2.session_id} desc
        )`.as('rank'),
      })
      .from(cli_sessions_v2)
      .leftJoin(organization_memberships, organizationMembershipJoin(params.kiloUserId))
      .leftJoin(organizations, organizationJoin())
      .leftJoin(parentOrganizationsTable, parentOrganizationJoinCondition())
      .leftJoin(
        parentOrganizationMembershipsTable,
        parentOrganizationMembershipJoinCondition(params.kiloUserId)
      )
      .where(
        and(
          ...accessibleRootConditions(params.kiloUserId),
          tenantCondition(cli_sessions_v2.organization_id, params.tenant),
          inArray(cli_sessions_v2.cloud_agent_worktree_id, params.workspaceIds)
        )
      )
      .as('ranked_cloud_agent_workspace_roots');
    const rows = await db
      .select()
      .from(rankedRoots)
      .where(lte(rankedRoots.rank, params.limit + 1))
      .orderBy(asc(rankedRoots.workspaceId), asc(rankedRoots.rank));

    for (const workspaceId of params.workspaceIds) {
      const workspaceRows = rows.filter(row => row.workspaceId === workspaceId);
      const visibleRows = workspaceRows.slice(0, params.limit);
      const sessions: CloudAgentRootSessionSummary[] = [];
      for (const row of visibleRows) {
        if (!row.cloudAgentSessionId || !row.workspaceId) continue;
        const parsedWorkspaceId = cloudAgentWorktreeIdSchema.parse(row.workspaceId);
        sessions.push({
          kiloSessionId: row.kiloSessionId,
          cloudAgentSessionId: row.cloudAgentSessionId,
          workspaceId: parsedWorkspaceId,
          userId: row.userId,
          organizationId: row.organizationId,
          title: row.title?.slice(0, MAX_CLOUD_AGENT_ROOT_SESSION_TITLE_CHARACTERS) ?? null,
          gitUrl: safeGitUrl(row.gitUrl),
          gitBranch: safeGitBranch(row.gitBranch),
          profileId: row.profileId,
          createdOnPlatform: row.createdOnPlatform,
          created: databaseTimestampToMilliseconds(row.createdAt),
          updated: databaseTimestampToMilliseconds(row.updatedAt),
        });
      }
      const lastRow = visibleRows.at(-1);
      output.set(workspaceId, {
        sessions,
        nextSessionCursor:
          workspaceRows.length > params.limit && lastRow
            ? encodeCloudAgentRootSessionsCursor({
                updatedAt: lastRow.updatedAt,
                sessionId: lastRow.kiloSessionId,
              })
            : null,
      });
    }
    return output;
  }

  async #hydrateCloudAgentRootSessionSnapshot(params: {
    kiloUserId: string;
    kiloSessionId: string;
    cloudAgentSessionId: string;
  }): Promise<CloudAgentRootSessionSnapshot> {
    const rawSnapshot = await getSessionIngestDO(this.env, {
      kiloUserId: params.kiloUserId,
      sessionId: params.kiloSessionId,
    }).readKiloSdkSessionSnapshot();
    const snapshot = kiloSdkSessionSnapshotOutcomeSchema.safeParse(rawSnapshot);

    return {
      kiloSessionId: params.kiloSessionId,
      cloudAgentSessionId: params.cloudAgentSessionId,
      snapshot: snapshot.success ? snapshot.data : { kind: 'invalid_data' },
    };
  }

  async #findOwnedRootCloudAgentMapping(params: {
    kiloUserId: string;
    kiloSessionId: string;
    organizationId?: string | null;
  }): Promise<{ cloudAgentSessionId: string } | null> {
    const db = getWorkerDb(this.env.HYPERDRIVE.connectionString);
    // A workspace chat's root identity is its workspace manifest entry. The retired row is
    // consulted only for a chat no manifest carries, for example one created before the registry.
    const [workspace] = await db
      .select({ sessionManifest: cloud_agent_worktrees.session_manifest })
      .from(cloud_agent_worktrees)
      .where(
        and(
          eq(cloud_agent_worktrees.kilo_user_id, params.kiloUserId),
          isNull(cloud_agent_worktrees.deletion_started_at),
          isNull(cloud_agent_worktrees.deletion_completed_at),
          sql`EXISTS (
            SELECT 1 FROM jsonb_array_elements(${cloud_agent_worktrees.session_manifest}) AS entry
            WHERE entry->>'sessionId' = ${params.kiloSessionId}
          )`,
          params.organizationId === undefined
            ? activeOrganizationAccessSql(cloud_agent_worktrees.organization_id, params.kiloUserId)
            : params.organizationId === null
              ? isNull(cloud_agent_worktrees.organization_id)
              : eq(cloud_agent_worktrees.organization_id, params.organizationId)
        )
      )
      .limit(1);
    if (workspace !== undefined) {
      const member = readWorktreeSessionManifest(workspace.sessionManifest).entries.find(
        entry => entry.sessionId === params.kiloSessionId
      );
      if (member !== undefined) return { cloudAgentSessionId: member.cloudAgentSessionId };
    }

    const rows = await db
      .select({ cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id })
      .from(cli_sessions_v2)
      .leftJoin(organization_memberships, organizationMembershipJoin(params.kiloUserId))
      .leftJoin(organizations, organizationJoin())
      .leftJoin(parentOrganizationsTable, parentOrganizationJoinCondition())
      .leftJoin(
        parentOrganizationMembershipsTable,
        parentOrganizationMembershipJoinCondition(params.kiloUserId)
      )
      .where(
        and(
          eq(cli_sessions_v2.session_id, params.kiloSessionId),
          eq(cli_sessions_v2.kilo_user_id, params.kiloUserId),
          isNull(cli_sessions_v2.parent_session_id),
          isNotNull(cli_sessions_v2.cloud_agent_session_id),
          personalOrAccessibleOrganizationCondition(),
          tenantCondition(cli_sessions_v2.organization_id, params.organizationId)
        )
      )
      .limit(1);

    const cloudAgentSessionId = rows[0]?.cloudAgentSessionId;
    return cloudAgentSessionId ? { cloudAgentSessionId } : null;
  }

  /**
   * Confirms the user owns the session and still has access to its
   * organization. Unlike `findOwnedRootCloudAgentMapping`, this does not
   * require a Cloud Agent mapping — it accepts any Kilo session kind so
   * remote CLI sessions and child sessions are also readable.
   */
  async #findOwnedAccessibleSession(params: {
    kiloUserId: string;
    kiloSessionId: string;
  }): Promise<{ kiloSessionId: string; organizationId: string | null } | null> {
    const db = getWorkerDb(this.env.HYPERDRIVE.connectionString);
    return queryAccessibleKiloSession(db, params);
  }

  /**
   * RPC method: delete a cli_sessions_v2 record for a cloud-agent-next session.
   * Called via service binding from cloud-agent-next for rollback when DO prepare() fails.
   *
   * Scoped to the user (composite PK: session_id + kilo_user_id).
   *
   * When `cloneSourceSessionId` is present this is a clone rollback: the row,
   * clone DO stage, and its R2 bodies are cleared only when the destination
   * clone matches that source. A session that belongs to another source is
   * never cleared.
   */
  async deleteSessionForCloudAgent(
    params: DeleteSessionForCloudAgentParams,
    auth?: unknown
  ): Promise<void> {
    await this.#authorize('deleteSessionForCloudAgent', auth);
    const parsed = deleteSessionForCloudAgentSchema.parse(params);
    if (
      await isWorktreeSessionDeleting(
        getWorkerDb(this.env.HYPERDRIVE.connectionString),
        parsed.kiloUserId,
        parsed.sessionId
      )
    ) {
      throw new Error(WORKTREE_DELETING);
    }

    if (parsed.cloneSourceSessionId !== undefined) {
      const cloneSourceSessionId = parsed.cloneSourceSessionId;
      const inspected: InspectCloneStageResult = await getSessionIngestDO(this.env, {
        kiloUserId: parsed.kiloUserId,
        sessionId: parsed.sessionId,
      }).inspectCloneStage({
        sourceSessionId: cloneSourceSessionId,
        destinationSessionId: parsed.sessionId,
      });

      // Rollback owns the destination by source and destination only. A stage
      // built with a message cut reports `mismatch` for a cut-less inspect, yet
      // it is still this source's clone and must be rolled back.
      const matches =
        inspected.status === 'complete' ||
        inspected.status === 'in_progress' ||
        (inspected.status === 'mismatch' &&
          inspected.storedSourceSessionId === cloneSourceSessionId &&
          inspected.storedDestinationSessionId === parsed.sessionId);
      if (!matches) return;

      await this.#deleteRootSessionRow(parsed);

      const errors: string[] = [];
      try {
        await getSessionIngestDO(this.env, {
          kiloUserId: parsed.kiloUserId,
          sessionId: parsed.sessionId,
        }).resetCloneStage(parsed.kiloUserId, parsed.sessionId);
      } catch (error) {
        errors.push(
          `SessionIngestDO.resetCloneStage: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      try {
        await getSessionAccessCacheDO(this.env, {
          kiloUserId: parsed.kiloUserId,
        }).remove(parsed.sessionId);
      } catch (error) {
        errors.push(
          `SessionAccessCacheDO.remove: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      if (errors.length > 0) {
        console.error('Failed to clear caches after clone rollback (non-fatal)', {
          sessionId: parsed.sessionId,
          kiloUserId: parsed.kiloUserId,
          errors,
        });
      }
      return;
    }

    // When onlyIfEmpty is set, atomically check emptiness and clear within a
    // single DO request to prevent a TOCTOU race where ingest data arrives
    // between an isEmpty() check and a subsequent clear() call.
    if (parsed.onlyIfEmpty) {
      const cleared = await getSessionIngestDO(this.env, {
        kiloUserId: parsed.kiloUserId,
        sessionId: parsed.sessionId,
      }).clearIfEmpty();
      if (!cleared) {
        return;
      }
    }

    await this.#deleteRootSessionRow(parsed);

    // Clear caches — best-effort; don't fail the delete if DOs are unavailable.
    const cacheErrors: string[] = [];
    try {
      await getSessionAccessCacheDO(this.env, {
        kiloUserId: parsed.kiloUserId,
      }).remove(parsed.sessionId);
    } catch (error) {
      cacheErrors.push(
        `SessionAccessCacheDO.remove: ${error instanceof Error ? error.message : String(error)}`
      );
    }

    // When onlyIfEmpty was set, the DO was already cleared atomically above.
    if (!parsed.onlyIfEmpty) {
      try {
        await getSessionIngestDO(this.env, {
          kiloUserId: parsed.kiloUserId,
          sessionId: parsed.sessionId,
        }).clear();
      } catch (error) {
        cacheErrors.push(
          `SessionIngestDO.clear: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }

    if (cacheErrors.length > 0) {
      console.error('Failed to clear caches after delete (non-fatal)', {
        sessionId: parsed.sessionId,
        kiloUserId: parsed.kiloUserId,
        errors: cacheErrors,
      });
    }
  }

  /**
   * RPC method: delete one hosted root session (and its descendants) from a
   * workspace without touching the workspace or its other roots.
   *
   * The final-root invariant and the row deletions share one transaction, so a
   * concurrent final-root delete cannot leave an active workspace rootless.
   * Ingest storage and caches are cleared after the commit. A missing row is
   * treated as already deleted so same-intent retries converge.
   */
  async deleteHostedWorkspaceSession(
    params: DeleteHostedWorkspaceSessionParams,
    auth?: unknown
  ): Promise<DeleteHostedWorkspaceSessionResult> {
    await this.#authorize('deleteHostedWorkspaceSession', auth);
    const parsed = deleteHostedWorkspaceSessionSchema.parse(params);
    const db = getWorkerDb(this.env.HYPERDRIVE.connectionString);
    let outcome: Awaited<ReturnType<typeof deleteHostedWorkspaceSessionRows>>;
    try {
      outcome = await deleteHostedWorkspaceSessionRows(db, parsed);
    } catch (error) {
      if (error instanceof HostedWorkspaceSessionDeleteError) throw new Error(error.code);
      if (
        parsed.requirePersonalSubtree &&
        (error instanceof SessionDeleteRaceError || isRetryableDeleteConflict(error))
      ) {
        throw new Error(SESSION_DELETE_RETRY);
      }
      // The transaction rolled back. The caller retries; no query text or bound value escapes.
      logHostedDeleteFailed('rpc_delete_hosted_workspace', error);
      throw new Error(SESSION_DELETE_RETRY);
    }

    if (outcome.deleted) {
      const deletedAt = new Date().toISOString();
      for (const row of outcome.rows) {
        notifyUserSessionEvent(
          this.env,
          parsed.kiloUserId,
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
          this.ctx
        );
      }
    }

    if (parsed.requirePersonalSubtree) {
      const complete = await drainSessionErases(
        this.env,
        'rpc_session_delete',
        Date.now() + 3_000,
        {
          kiloUserId: parsed.kiloUserId,
          rootSessionId: parsed.sessionId,
        }
      );
      if (!complete) throw new Error('session_erase_pending');
    } else {
      for (const sessionId of outcome.deleted ? outcome.deletedSessionIds : [parsed.sessionId]) {
        await clearSessionLocalState(this.env, parsed.kiloUserId, sessionId);
      }
    }

    // The rows, notifications and local cleanup are complete. The committed delete recorded the
    // exact binding and tenant, so the hosted tombstone replays from that record even after a
    // retry with no rows. A pending tombstone is a post-commit result: the scheduled sweep retries
    // it, and the caller must still run its own runtime teardown.
    let hostedCleanupPending = false;
    try {
      hostedCleanupPending =
        (await tombstoneHostedDeleteRecord(db, this.env, this.ctx, {
          kiloUserId: parsed.kiloUserId,
          sessionId: parsed.sessionId,
        })) === 'pending';
    } catch (error) {
      logHostedDeletePending('rpc_delete_hosted_workspace', error);
      hostedCleanupPending = true;
    }

    return {
      success: true,
      sessionId: parsed.sessionId,
      deletedSessionIds: outcome.deletedSessionIds,
      hostedCleanupPending,
    };
  }

  async prepareManagedPersonalSessionDelete(
    params: ManagedPersonalSessionDeleteParams,
    auth?: unknown
  ): Promise<Pick<ManagedPersonalSessionDeleteParams, 'generation'>> {
    await this.#authorize('prepareManagedPersonalSessionDelete', auth);
    const parsed = managedPersonalSessionDeleteSchema.parse(params);
    const db = getWorkerDb(this.env.HYPERDRIVE.connectionString);
    try {
      return await prepareManagedPersonalSessionDelete(db, parsed);
    } catch (error) {
      if (error instanceof SessionDeleteRaceError || isRetryableDeleteConflict(error)) {
        throw new Error(SESSION_DELETE_RETRY);
      }
      if (isFixedDeleteRefusal(error)) throw error;
      // The reservation transaction rolled back, so no retirement or ledger row remains.
      logHostedDeleteFailed('rpc_prepare_managed_personal_delete', error);
      throw new Error(SESSION_DELETE_RETRY);
    }
  }

  async confirmManagedPersonalSessionTeardown(
    params: ManagedPersonalSessionDeleteParams,
    auth?: unknown
  ): Promise<void> {
    await this.#authorize('confirmManagedPersonalSessionTeardown', auth);
    const parsed = managedPersonalSessionDeleteSchema.parse(params);
    try {
      await confirmManagedPersonalSessionTeardown(
        getWorkerDb(this.env.HYPERDRIVE.connectionString),
        parsed
      );
    } catch (error) {
      if (isFixedDeleteRefusal(error)) throw error;
      logHostedDeleteFailed('rpc_confirm_managed_personal_teardown', error);
      throw new Error(SESSION_DELETE_RETRY);
    }
  }

  async eraseManagedPersonalSession(
    params: AssertHostedWorkspaceSessionDeletableParams,
    auth?: unknown
  ): Promise<void> {
    await this.#authorize('eraseManagedPersonalSession', auth);
    const { kiloUserId, sessionId, cloudAgentSessionId } =
      assertHostedWorkspaceSessionDeletableSchema.parse(params);
    const db = getWorkerDb(this.env.HYPERDRIVE.connectionString);
    let erased: Awaited<ReturnType<typeof commitPersonalSessionErase>>;
    try {
      erased = await commitPersonalSessionErase(db, kiloUserId, sessionId, cloudAgentSessionId);
    } catch (error) {
      if (error instanceof SessionDeleteRaceError || isRetryableDeleteConflict(error)) {
        throw new Error(SESSION_DELETE_RETRY);
      }
      // The erase transaction rolled back: rows, retirements and the ledger are unchanged.
      logHostedDeleteFailed('rpc_erase_managed_personal_session', error);
      throw new Error(SESSION_DELETE_RETRY);
    }
    if (erased.kind === 'workspace_conflict') throw new Error(WORKSPACE_IDENTITY_CONFLICT);
    // Notifications describe the PostgreSQL deletion that already committed, so they are sent
    // before the hosted tombstone: a Session Sync failure must not lose them, and a retry with no
    // rows does not repeat them.
    if (erased.kind === 'deleted') {
      const deletedAt = new Date().toISOString();
      for (const row of erased.rows) {
        notifyUserSessionEvent(
          this.env,
          kiloUserId,
          {
            type: 'session.deleted',
            data: {
              source: 'v2',
              sessionId: row.session_id,
              parentSessionId: row.parent_session_id,
              organizationId: row.organization_id,
              gitUrl: row.git_url,
              gitBranch: row.git_branch,
              createdOnPlatform: row.created_on_platform,
              deletedAt,
            },
          },
          this.ctx,
          true
        );
      }
    }
    // The committed delete records its exact bindings, so the tombstone runs even after the rows
    // and their local cleanup are gone. The ledger settles only after every tombstone succeeds.
    for (const binding of erased.kind === 'deleted' ? erased.bindings : []) {
      assertTombstoneSettled(
        await tombstoneSessionSyncSession({
          env: this.env,
          ctx: this.ctx,
          kiloUserId,
          organizationId: binding.organizationId,
          kiloSessionId: binding.kiloSessionId,
          cloudAgentSessionId: binding.cloudAgentSessionId,
        })
      );
    }
    try {
      await settleManagedPersonalSessionErase(db, { kiloUserId, sessionId, cloudAgentSessionId });
    } catch (error) {
      if (error instanceof SessionDeleteRaceError) throw new Error(SESSION_DELETE_RETRY);
      logHostedDeleteFailed('rpc_erase_managed_personal_session', error);
      throw new Error(SESSION_DELETE_RETRY);
    }
    await drainSessionErases(this.env, 'rpc_session_delete', Date.now() + 3_000, {
      kiloUserId,
      rootSessionId: sessionId,
    });
  }

  /**
   * RPC method: answer whether a destructive session delete would remove the
   * final hosted root of an active workspace. Authorization stays with the
   * caller; this only enforces the workspace invariant before runtime teardown.
   */
  async assertHostedWorkspaceSessionDeletable(
    params: AssertHostedWorkspaceSessionDeletableParams,
    auth?: unknown
  ): Promise<AssertHostedWorkspaceSessionDeletableResult> {
    await this.#authorize('assertHostedWorkspaceSessionDeletable', auth);
    const parsed = assertHostedWorkspaceSessionDeletableSchema.parse(params);
    const db = getWorkerDb(this.env.HYPERDRIVE.connectionString);
    try {
      return await checkHostedWorkspaceSessionDeletable(db, parsed);
    } catch (error) {
      if (error instanceof HostedWorkspaceSessionDeleteError) throw new Error(error.code);
      throw error;
    }
  }

  /**
   * Delete the cli_sessions_v2 root row scoped to the user and emit the
   * session.deleted event when a row existed.
   */
  async #deleteRootSessionRow(parsed: DeleteSessionForCloudAgentParams): Promise<void> {
    const db = getWorkerDb(this.env.HYPERDRIVE.connectionString);

    // A create or clone rollback removes the ownership row, so the workspace manifest must lose
    // the same chat in one transaction. The workspace lock comes first, as every create path takes
    // it, so a same-id create and this rollback cannot deadlock.
    const deletedRow = await db.transaction(async tx => {
      const owned = and(
        eq(cli_sessions_v2.session_id, parsed.sessionId),
        eq(cli_sessions_v2.kilo_user_id, parsed.kiloUserId)
      );
      const [candidate] = await tx
        .select({ worktreeId: cli_sessions_v2.cloud_agent_worktree_id })
        .from(cli_sessions_v2)
        .where(owned)
        .limit(1);
      await lockWorktreeManifests(tx, candidate?.worktreeId == null ? [] : [candidate.worktreeId]);
      const [row] = await tx.select().from(cli_sessions_v2).where(owned).limit(1).for('update');
      if (!row) return undefined;
      await removeWorkspaceSessionTabs(tx, parsed.kiloUserId, row);
      await tx.delete(cli_sessions_v2).where(owned);
      await removeDeletedSessionsFromManifests(tx, [row]);
      return row;
    });

    if (deletedRow) {
      notifyUserSessionEvent(
        this.env,
        parsed.kiloUserId,
        {
          type: 'session.deleted',
          data: {
            source: 'v2',
            sessionId: deletedRow.session_id,
            worktreeId: deletedRow.cloud_agent_worktree_id,
            parentSessionId: deletedRow.parent_session_id,
            organizationId: deletedRow.organization_id,
            gitUrl: deletedRow.git_url,
            gitBranch: deletedRow.git_branch,
            createdOnPlatform: deletedRow.created_on_platform,
            deletedAt: new Date().toISOString(),
          },
        },
        this.ctx
      );
    }
  }
}
