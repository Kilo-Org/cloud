import { TRPCError } from '@trpc/server';
import * as conflicts from '../../session/session-conflict.js';
import type { WorkerDb } from '@kilocode/db/client';
import {
  MANAGED_PERSONAL_SESSION_DELETE_INTENT,
  OPERATION_NON_TERMINAL_STATUSES,
  OPERATION_STATUS_ADMITTED,
  OPERATION_STATUS_COMPLETED,
  OPERATION_STATUS_FAILED,
  OPERATION_STATUS_RECONCILE_PENDING,
  SESSION_DELETE_CANONICAL_KEYS,
  SESSION_DELETE_LEASE_SECONDS,
  WORKSPACE_SESSION_DELETE_INTENT,
  admitOperation,
  canonicalResultKeySql,
  getOperation,
  markReconcilePending,
  readSessionDeleteProgress,
  recordOperationProgress,
  sessionDeleteLeaseExpiresAtSql,
  settleOperation,
} from '@kilocode/db/operation-ledger';
import {
  cli_session_retirements,
  cli_sessions_v2,
  cloud_agent_worktrees,
  operation_ledgers,
} from '@kilocode/db/schema';
import {
  clientKiloSessionIdSchema,
  managedPersonalSessionDeleteSchema,
  cloudAgentSessionIdSchema,
  cloudAgentWorktreeIdSchema,
  CONTROL_PLANE_SESSION_PREFIX,
  WORKTREE_ID_PREFIX,
  PERSONAL_SESSION_TENANT_CONFLICT,
  SESSION_DELETE_RETRY,
  WORKSPACE_DELETING,
  WORKSPACE_IDENTITY_CONFLICT,
  WORKSPACE_REQUIRES_ROOT_SESSION,
  type CloudAgentWorktreeId,
  sessionIdSchema as kiloSessionIdSchema,
} from '@kilocode/session-ingest-contracts';
import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';

import { getPgDb } from '../../db/pg.js';
import { getSandboxSessionStub } from '../../sandbox-session/session-stub.js';
import { logControlDiagnostic } from '../../sandbox-control/diagnostics.js';
import { requireCurrentSessionAccess } from '../../session-access.js';
import {
  assertHostedTenant,
  effectiveHostedTenant,
  type HostedTenant,
} from '../../hosted-tenant.js';
import {
  assertSessionOperationIdentity,
  createSessionWithLedger,
} from '../../session/session-registration.js';
import type { SessionCreateRequest } from '../../session/session-requests.js';
import { sessionIngest } from '../../session-ingest-auth.js';
import type { Env } from '../../types.js';
import { cloudAgentHostedWorkspaceDeleteProcedure, protectedProcedure } from '../auth.js';
import {
  AgentVariantSchema,
  AttachmentsSchema,
  Limits,
  MessageIdSchema,
  ModeSlugSchema,
  modelIdSchema,
  ProfileInputSchema,
  RepositoryInputSchema,
} from '../schemas.js';
import {
  profileInputToSessionProfile,
  repositoryInputToSessionRepository,
} from './session-start.js';
import { preflightSessionCreation } from './session-creation-preflight.js';
import { assertOrganizationMembership } from './organization-membership.js';
import {
  additionalHostedRepositoryIdsSchema,
  assertHostedWorkspaceUser,
} from './hosted-workspace-repositories.js';
import { hostedEnvironmentError } from './hosted-workspace-environments.js';
import {
  canonicalOrganizationUuidSchema,
  sameOrganizationId,
} from '../../shared/organization-id.js';

/** Authenticated IDE/Agent Manager Session Host origin. */
const AGENT_MANAGER_ORIGIN = 'agent-manager';

type HostedWorkspaceSessionId = z.infer<typeof cloudAgentSessionIdSchema>;
const RequiredProfileInput = ProfileInputSchema.unwrap()
  .extend({ id: z.uuid().describe('Existing Cloud profile to resolve for this workspace') })
  .strict();

const HostedWorkspaceEnvironmentSelection = z
  .object({
    id: z.uuid(),
    configurationRevision: z.int().positive(),
  })
  .strict();

export const CreateHostedWorkspaceInput = z
  .object({
    operationKey: z.uuid(),
    clientProvenance: z.literal('agent-manager'),
    repository: RepositoryInputSchema,
    additionalRepositoryIds: additionalHostedRepositoryIdsSchema.optional(),
    environment: HostedWorkspaceEnvironmentSelection.optional(),
    profile: RequiredProfileInput.optional(),
    message: z
      .object({
        prompt: z.string().min(1).max(Limits.MAX_PROMPT_LENGTH),
        attachments: AttachmentsSchema.optional(),
        id: MessageIdSchema.optional(),
      })
      .strict()
      .optional(),
    agent: z
      .object({
        mode: ModeSlugSchema,
        model: modelIdSchema,
        variant: AgentVariantSchema.optional(),
      })
      .strict(),
    options: z
      .object({
        kilocodeOrganizationId: canonicalOrganizationUuidSchema.optional(),
      })
      .strict()
      .optional(),
    kiloSessionId: clientKiloSessionIdSchema.optional(),
  })
  .strict();

export const CreateHostedWorkspaceOutput = z
  .object({
    workspaceId: cloudAgentWorktreeIdSchema,
    cloudAgentSessionId: cloudAgentSessionIdSchema,
    kiloSessionId: z.string(),
    messageId: MessageIdSchema.optional(),
    replayed: z.boolean().optional(),
  })
  .strict();

export const DeleteHostedWorkspaceSessionInput = z
  .object({
    workspaceId: cloudAgentWorktreeIdSchema,
    sessionId: cloudAgentSessionIdSchema,
    operationKey: z.uuid(),
    kiloSessionId: kiloSessionIdSchema.optional(),
  })
  .strict();

export const DeleteHostedWorkspaceSessionOutput = z
  .object({
    success: z.literal(true),
    workspaceId: cloudAgentWorktreeIdSchema,
    sessionId: cloudAgentSessionIdSchema,
    cleanup: z.enum(['complete', 'pending']).default('complete'),
  })
  .strict();

type HostedWorkspaceCreate = z.infer<typeof CreateHostedWorkspaceInput>;
type HostedWorkspaceCreateResult = z.infer<typeof CreateHostedWorkspaceOutput>;

export function workspaceIdForSession(cloudAgentSessionId: string): CloudAgentWorktreeId {
  const parsed = cloudAgentWorktreeIdSchema.safeParse(
    `${WORKTREE_ID_PREFIX}${cloudAgentSessionId.slice(CONTROL_PLANE_SESSION_PREFIX.length)}`
  );
  if (!parsed.success) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'hosted_workspace_creation_failed',
    });
  }
  return parsed.data;
}

export function hostedWorkspaceCreateRequest(input: HostedWorkspaceCreate): SessionCreateRequest {
  return {
    ...(input.message
      ? {
          initialTurn: {
            type: 'prompt',
            prompt: input.message.prompt,
            ...(input.message.attachments ? { attachments: input.message.attachments } : {}),
            ...(input.message.id ? { id: input.message.id } : {}),
          },
        }
      : {}),
    agent: input.agent,
    repository: repositoryInputToSessionRepository(input.repository),
    ...(input.environment
      ? {
          requestedEnvironment: {
            id: input.environment.id,
            configurationRevision: input.environment.configurationRevision,
          },
        }
      : {}),
    profile: profileInputToSessionProfile(input.profile),
    options: {
      ...(input.options?.kilocodeOrganizationId
        ? { kilocodeOrganizationId: input.options.kilocodeOrganizationId }
        : {}),
      createdOnPlatform: AGENT_MANAGER_ORIGIN,
      clientProvenance: 'agent-manager',
      operationKey: input.operationKey,
      ...(input.kiloSessionId ? { kiloSessionId: input.kiloSessionId } : {}),
    },
  };
}

export async function verifyWorkspaceIdentity(
  db: WorkerDb,
  userId: string,
  kiloSessionId: string,
  workspaceId: CloudAgentWorktreeId
): Promise<void> {
  const [row] = await db
    .select({ worktreeId: cli_sessions_v2.cloud_agent_worktree_id })
    .from(cli_sessions_v2)
    .where(
      and(eq(cli_sessions_v2.kilo_user_id, userId), eq(cli_sessions_v2.session_id, kiloSessionId))
    )
    .limit(1);
  if (!row || row.worktreeId !== workspaceId) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: WORKSPACE_IDENTITY_CONFLICT,
    });
  }
}

const createHostedWorkspaceHandler = protectedProcedure
  .input(CreateHostedWorkspaceInput)
  .output(CreateHostedWorkspaceOutput)
  .mutation(async ({ input, ctx }): Promise<HostedWorkspaceCreateResult> => {
    assertHostedWorkspaceUser(ctx);
    if (input.environment !== undefined && (input.additionalRepositoryIds?.length ?? 0) > 0) {
      throw hostedEnvironmentError('repository_conflict');
    }
    const request = await preflightSessionCreation(
      hostedWorkspaceCreateRequest(input),
      ctx,
      'createHostedWorkspace',
      undefined,
      {
        hostedAdditionalRepositoryIds: input.additionalRepositoryIds,
        ...(input.environment !== undefined ? { hostedEnvironmentSelection: true } : {}),
      }
    );
    const registration = await createSessionWithLedger(
      request,
      {
        env: ctx.env,
        executionCtx: ctx.executionCtx,
        signal: ctx.request.signal,
        userId: ctx.userId,
        authToken: ctx.authToken,
        botId: ctx.botId,
      },
      {
        billingOrigin: AGENT_MANAGER_ORIGIN,
        operationKey: input.operationKey,
        includeInitialMessage: input.message !== undefined,
        resolveSavedAllocationBeforeAdmission: true,
        startedAt: Date.now(),
      }
    );
    if (input.message !== undefined && !registration.messageId) {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'hosted_workspace_creation_failed',
      });
    }
    const workspaceId = workspaceIdForSession(registration.cloudAgentSessionId);
    await verifyWorkspaceIdentity(
      getPgDb(ctx.env),
      ctx.userId,
      registration.kiloSessionId,
      workspaceId
    );
    return {
      workspaceId,
      cloudAgentSessionId: cloudAgentSessionIdSchema.parse(registration.cloudAgentSessionId),
      kiloSessionId: registration.kiloSessionId,
      ...(registration.messageId ? { messageId: registration.messageId } : {}),
      ...(registration.replayed === true ? { replayed: true } : {}),
    };
  });

type HostedWorkspaceRow = {
  sessionId: string;
  cloudAgentSessionId: string;
  organizationId: string | null;
  worktreeId: string | null;
  parentSessionId: string | null;
};

async function findHostedWorkspaceSession(
  db: WorkerDb,
  userId: string,
  cloudAgentSessionId: string
): Promise<HostedWorkspaceRow | null> {
  const [row] = await db
    .select({
      sessionId: cli_sessions_v2.session_id,
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      organizationId: cli_sessions_v2.organization_id,
      worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
      parentSessionId: cli_sessions_v2.parent_session_id,
    })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.kilo_user_id, userId),
        eq(cli_sessions_v2.cloud_agent_session_id, cloudAgentSessionId)
      )
    )
    .limit(1);
  if (!row || row.cloudAgentSessionId === null) return null;
  return { ...row, cloudAgentSessionId: row.cloudAgentSessionId };
}

function deletionConflict(code: string | null | undefined): TRPCError {
  switch (code) {
    case WORKSPACE_REQUIRES_ROOT_SESSION:
      return new TRPCError({ code: 'CONFLICT', message: WORKSPACE_REQUIRES_ROOT_SESSION });
    case WORKSPACE_DELETING:
      return new TRPCError({ code: 'CONFLICT', message: WORKSPACE_DELETING });
    case WORKSPACE_IDENTITY_CONFLICT:
      return new TRPCError({ code: 'NOT_FOUND', message: 'workspace_session_not_found' });
    case PERSONAL_SESSION_TENANT_CONFLICT:
      return new TRPCError({ code: 'CONFLICT', message: PERSONAL_SESSION_TENANT_CONFLICT });
    default:
      return new TRPCError({ code: 'CONFLICT', message: 'session_deletion_failed' });
  }
}

function rpcErrorCode(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const SAFE_ERROR_CLASS = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
const KNOWN_HOSTED_DELETION_ERROR_CODES: ReadonlyArray<readonly [string, string]> = [
  [PERSONAL_SESSION_TENANT_CONFLICT, PERSONAL_SESSION_TENANT_CONFLICT],
  [WORKSPACE_IDENTITY_CONFLICT, WORKSPACE_IDENTITY_CONFLICT],
  [WORKSPACE_REQUIRES_ROOT_SESSION, WORKSPACE_REQUIRES_ROOT_SESSION],
  [WORKSPACE_DELETING, WORKSPACE_DELETING],
  ['worktree_access_denied', 'worktree_access_denied'],
  ['session_deletion_unavailable', 'session_deletion_unavailable'],
  ['session_deletion_incomplete', 'session_deletion_incomplete'],
  ['session_deletion_in_progress', 'session_deletion_in_progress'],
  ['session_deletion_failed', 'session_deletion_failed'],
  [conflicts.OPERATION_KEY_REUSE_MISMATCH_MESSAGE, conflicts.OPERATION_KEY_REUSE_MISMATCH_MESSAGE],
];

/** Bounded, sanitized cause fields. Never forwards a raw error message. */
function safeHostedDeletionError(error: unknown): { errorClass: string; errorCode?: string } {
  const errorClass =
    error instanceof Error && SAFE_ERROR_CLASS.test(error.name) ? error.name : 'UnknownError';
  const message = rpcErrorCode(error);
  const errorCode = KNOWN_HOSTED_DELETION_ERROR_CODES.find(([needle]) =>
    message.includes(needle)
  )?.[1];
  return { errorClass, ...(errorCode ? { errorCode } : {}) };
}

/** Authorization and identity failures must never be downgraded to pending cleanup. */
function hardTeardownFailure(error: unknown): TRPCError | null {
  if (error instanceof TRPCError) {
    if (
      error.code === 'FORBIDDEN' ||
      error.code === 'UNAUTHORIZED' ||
      error.code === 'NOT_FOUND' ||
      error.code === 'CONFLICT'
    ) {
      return error;
    }
    return null;
  }
  const code = rpcErrorCode(error);
  if (code.includes(WORKSPACE_IDENTITY_CONFLICT))
    return deletionConflict(WORKSPACE_IDENTITY_CONFLICT);
  if (code.includes(WORKSPACE_REQUIRES_ROOT_SESSION))
    return deletionConflict(WORKSPACE_REQUIRES_ROOT_SESSION);
  if (code.includes(WORKSPACE_DELETING)) return deletionConflict(WORKSPACE_DELETING);
  if (/forbidden|access denied|membership|worktree_access_denied/i.test(code)) {
    return new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
  }
  return null;
}

async function deleteHostedWorkspaceSessionInIngest(input: {
  db: WorkerDb;
  env: Env;
  rowId: string;
  userId: string;
  workspaceId: CloudAgentWorktreeId;
  sessionId: HostedWorkspaceSessionId;
  kiloSessionId: string;
  organizationId?: string | null;
  personalOnly?: true;
}): Promise<{ hostedCleanupPending: boolean }> {
  try {
    const result = await sessionIngest(input.env).deleteHostedWorkspaceSession({
      kiloUserId: input.userId,
      workspaceId: input.workspaceId,
      sessionId: input.kiloSessionId,
      ...(input.organizationId ? { organizationId: input.organizationId } : {}),
      cloudAgentSessionId: input.sessionId,
      ...(input.personalOnly ? { requirePersonalSubtree: input.personalOnly } : {}),
    });
    return { hostedCleanupPending: result.hostedCleanupPending };
  } catch (error) {
    const code = rpcErrorCode(error);
    const conflict = [
      PERSONAL_SESSION_TENANT_CONFLICT,
      WORKSPACE_REQUIRES_ROOT_SESSION,
      WORKSPACE_DELETING,
      WORKSPACE_IDENTITY_CONFLICT,
    ].find(value => code.includes(value));
    if (conflict !== undefined) {
      if (input.personalOnly && conflict !== WORKSPACE_IDENTITY_CONFLICT) {
        await markReconcilePending(input.db, { rowId: input.rowId });
        throw deletionConflict(conflict);
      }
      await settleOperation(input.db, {
        rowId: input.rowId,
        status: OPERATION_STATUS_FAILED,
        outcomeCode: conflict,
      }).catch(() => undefined);
      throw deletionConflict(conflict);
    }
    if (code.includes(SESSION_DELETE_RETRY)) {
      // A pre-commit failure stops before teardown. Forward the known retry code instead of a
      // captured unavailable failure, so the caller retries without session or workspace ids.
      await markReconcilePending(input.db, { rowId: input.rowId }).catch(() => undefined);
      throw new TRPCError({ code: 'CONFLICT', message: SESSION_DELETE_RETRY });
    }
    await markReconcilePending(input.db, { rowId: input.rowId }).catch(() => undefined);
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'session_deletion_unavailable',
    });
  }
}

/** Idempotent for a missing ingest row, so a reconcile retry may re-run it. */
async function teardownHostedWorkspaceSession(input: {
  db: WorkerDb;
  env: Env;
  rowId: string;
  userId: string;
  sessionId: HostedWorkspaceSessionId;
  workspaceId: CloudAgentWorktreeId;
  kiloSessionId: string;
  organizationId?: string | null;
  generation: string | null | undefined;
}): Promise<'complete' | 'pending'> {
  try {
    const getStub = () => getSandboxSessionStub(input.env, input.userId, input.sessionId);
    if (input.generation === undefined) {
      const result = await getStub().deleteSession();
      if (result === 'revocation-pending') {
        await markReconcilePending(input.db, { rowId: input.rowId });
        return 'pending';
      }
    } else {
      const receipt = {
        generation: input.generation,
        ownerId: input.userId,
        cloudAgentSessionId: input.sessionId,
        kiloSessionId: input.kiloSessionId,
        workspaceId: input.workspaceId,
      };
      const deleted = await getStub().deletePersonalSessionIfCurrent(receipt);
      if (deleted === 'revocation-pending') {
        await markReconcilePending(input.db, { rowId: input.rowId });
        return 'pending';
      }
      if (!deleted) {
        await settleOperation(input.db, {
          rowId: input.rowId,
          status: OPERATION_STATUS_FAILED,
          outcomeCode: WORKSPACE_IDENTITY_CONFLICT,
        });
        throw new TRPCError({ code: 'CONFLICT', message: WORKSPACE_IDENTITY_CONFLICT });
      }
    }
    return 'complete';
  } catch (error) {
    const failure = hardTeardownFailure(error);
    await markReconcilePending(input.db, { rowId: input.rowId }).catch(() => undefined);
    logControlDiagnostic(
      'hosted_session_deletion',
      {
        phase: failure ? 'teardown_failed' : 'teardown_pending',
        workspaceSessionId: input.sessionId,
        ...safeHostedDeletionError(error),
      },
      failure ? 'error' : 'warn'
    );
    if (failure) throw failure;
    return 'pending';
  }
}

async function settleHostedWorkspaceDeletion(input: {
  db: WorkerDb;
  rowId: string;
  workspaceId: CloudAgentWorktreeId;
  sessionId: HostedWorkspaceSessionId;
  kiloSessionId: string;
  generation?: string | null;
}) {
  const settlement = await settleOperation(input.db, {
    rowId: input.rowId,
    status: OPERATION_STATUS_COMPLETED,
    outcomeCode: 'ok',
    canonicalResult: {
      workspaceId: input.workspaceId,
      [SESSION_DELETE_CANONICAL_KEYS.cloudAgentSessionId]: input.sessionId,
      [SESSION_DELETE_CANONICAL_KEYS.kiloSessionId]: input.kiloSessionId,
      ...(input.generation === undefined
        ? {}
        : { [SESSION_DELETE_CANONICAL_KEYS.generation]: input.generation }),
    },
  });
  if (!settlement.settled && settlement.row?.status !== OPERATION_STATUS_COMPLETED) {
    throw new TRPCError({ code: 'CONFLICT', message: 'session_deletion_in_progress' });
  }
  return {
    success: true as const,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    cleanup: 'complete' as const,
  };
}

/**
 * Resumes a delete whose ownership row is already gone.
 *
 * The Session Ingest delete commits before the Session DO teardown, so a
 * teardown failure leaves no `cli_sessions_v2` row while the ledger is
 * `reconcile_pending`. A recorded runtime can only resume from its original
 * ledger row: verify and claim that row without expiry-based admission.
 */
async function resumeMissingSessionDeletion(input: {
  db: WorkerDb;
  env: Env;
  userId: string;
  organizationId: string | null;
  operationKey: string;
  workspaceId: CloudAgentWorktreeId;
  sessionId: HostedWorkspaceSessionId;
  kiloSessionId: string;
  recorded?: { rowId: string; generation: string | null };
}) {
  const recorded = input.recorded;
  if (recorded !== undefined) {
    const state = await input.db.transaction(async tx => {
      const ledger = operation_ledgers;
      const [row] = await tx
        .select()
        .from(ledger)
        .where(eq(ledger.id, recorded.rowId))
        .for('update')
        .limit(1);
      if (!row || row.operation_key !== input.operationKey) {
        throw new TRPCError({ code: 'CONFLICT', message: WORKSPACE_IDENTITY_CONFLICT });
      }
      assertSessionOperationIdentity(row, {
        userId: input.userId,
        intent: WORKSPACE_SESSION_DELETE_INTENT,
        organizationId: input.organizationId,
        resourceKey: input.workspaceId,
      });
      const progress = readSessionDeleteProgress(row);
      if (
        progress?.generation !== recorded.generation ||
        progress.kiloSessionId !== input.kiloSessionId ||
        progress.cloudAgentSessionId !== input.sessionId
      ) {
        throw new TRPCError({ code: 'CONFLICT', message: WORKSPACE_IDENTITY_CONFLICT });
      }
      if (row.status === OPERATION_STATUS_COMPLETED) return 'complete';
      if (
        row.status !== OPERATION_STATUS_ADMITTED &&
        row.status !== OPERATION_STATUS_RECONCILE_PENDING
      ) {
        throw deletionConflict(row.outcome_code);
      }
      const [claim] = await tx
        .update(ledger)
        .set({
          lease_expires_at: sessionDeleteLeaseExpiresAtSql(),
        })
        .where(and(eq(ledger.id, row.id), sql`${ledger.lease_expires_at} <= now()`))
        .returning({ id: ledger.id });
      if (!claim)
        throw new TRPCError({ code: 'CONFLICT', message: 'session_deletion_in_progress' });
      return 'claimed';
    });
    if (state === 'complete') {
      return {
        success: true as const,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        cleanup: 'complete' as const,
      };
    }
    return finishHostedWorkspaceDeletion({
      ...input,
      rowId: recorded.rowId,
      generation: recorded.generation,
    });
  }
  const admission = await admitOperation(input.db, {
    userId: input.userId,
    orgId: input.organizationId ?? undefined,
    domain: 'session',
    intent: WORKSPACE_SESSION_DELETE_INTENT,
    operationKey: input.operationKey,
    resourceKey: input.workspaceId,
    taxonomy: 'safe-retry',
    leaseSeconds: SESSION_DELETE_LEASE_SECONDS,
  });
  if (
    admission.admission === 'organization_mismatch' ||
    admission.admission === 'identity_mismatch'
  ) {
    throw conflicts.operationConflict();
  }
  assertSessionOperationIdentity(admission.row, {
    userId: input.userId,
    intent: WORKSPACE_SESSION_DELETE_INTENT,
    organizationId: input.organizationId ?? undefined,
    resourceKey: input.workspaceId,
  });
  if (readSessionDeleteProgress(admission.row)?.generation !== undefined) {
    throw new TRPCError({ code: 'CONFLICT', message: 'session_deletion_in_progress' });
  }
  if (admission.admission === 'duplicate_settled') {
    if (admission.row.status === OPERATION_STATUS_COMPLETED) {
      return {
        success: true as const,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        cleanup: 'complete' as const,
      };
    }
    throw deletionConflict(admission.row.outcome_code);
  }
  if (
    admission.admission === 'duplicate_in_flight' ||
    admission.admission === 'duplicate_reconcile_in_progress'
  ) {
    throw new TRPCError({ code: 'CONFLICT', message: 'session_deletion_in_progress' });
  }

  return finishHostedWorkspaceDeletion({
    ...input,
    rowId: admission.row.id,
    generation: undefined,
  });
}

async function finishHostedWorkspaceDeletion(
  input: Parameters<typeof teardownHostedWorkspaceSession>[0]
) {
  const ingest = await deleteHostedWorkspaceSessionInIngest({
    ...input,
    personalOnly: input.generation === undefined ? undefined : true,
  });
  const cleanup = await teardownHostedWorkspaceSession(input);
  if (cleanup === 'pending') {
    return {
      success: true as const,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      cleanup,
    };
  }
  // Runtime teardown is complete, so the Cloud Agent operation settles even when Session Ingest
  // still owns the pending hosted tombstone. The response still reports that pending cleanup.
  const settled = await settleHostedWorkspaceDeletion(input);
  return ingest.hostedCleanupPending ? { ...settled, cleanup: 'pending' as const } : settled;
}

export async function reconcilePersonalSessionDeletes(env: Env): Promise<void> {
  const db = getPgDb(env);
  const ledger = operation_ledgers;
  const retired = cli_session_retirements;
  // Claim the bounded batch in one transaction: lock the due rows, then update
  // exactly the ids this transaction selected. A nested LIMIT subquery in the
  // UPDATE could be evaluated more than once, claiming more than eight rows.
  const claimed = await db.transaction(async tx => {
    const due = await tx
      .select({ id: ledger.id })
      .from(ledger)
      .innerJoin(
        retired,
        and(
          eq(retired.kilo_user_id, ledger.kilo_user_id),
          sql`${retired.session_id} = ${ledger.canonical_result}->>${canonicalResultKeySql(SESSION_DELETE_CANONICAL_KEYS.kiloSessionId)}`,
          eq(retired.erase_root_session_id, retired.session_id)
        )
      )
      .where(
        and(
          eq(ledger.domain, 'session'),
          isNull(ledger.organization_id),
          inArray(ledger.status, OPERATION_NON_TERMINAL_STATUSES),
          sql`${ledger.canonical_result} ? ${canonicalResultKeySql(SESSION_DELETE_CANONICAL_KEYS.generation)}`,
          sql`${ledger.lease_expires_at} < now()`,
          or(
            eq(ledger.intent, MANAGED_PERSONAL_SESSION_DELETE_INTENT),
            and(
              eq(ledger.intent, WORKSPACE_SESSION_DELETE_INTENT),
              sql`NOT EXISTS (SELECT 1 FROM ${cli_sessions_v2}
            WHERE ${cli_sessions_v2.kilo_user_id} = ${ledger.kilo_user_id}
              AND ${cli_sessions_v2.session_id} = ${retired.session_id})`
            )
          )
        )
      )
      .orderBy(asc(ledger.lease_expires_at), asc(ledger.id))
      .limit(8)
      .for('update', { of: ledger, skipLocked: true });
    if (due.length === 0) return [];
    return tx
      .update(ledger)
      .set({
        status: OPERATION_STATUS_RECONCILE_PENDING,
        lease_expires_at: sessionDeleteLeaseExpiresAtSql(),
      })
      .where(
        inArray(
          ledger.id,
          due.map(row => row.id)
        )
      )
      .returning();
  });

  const outcomes = await Promise.allSettled(
    claimed.map(async row => {
      if (row.intent === MANAGED_PERSONAL_SESSION_DELETE_INTENT) {
        const parsed = managedPersonalSessionDeleteSchema.safeParse({
          kiloUserId: row.kilo_user_id,
          sessionId: row.operation_key,
          cloudAgentSessionId: row.resource_key,
          generation: row.canonical_result?.[SESSION_DELETE_CANONICAL_KEYS.generation],
        });
        if (!parsed.success) throw new Error(WORKSPACE_IDENTITY_CONFLICT);
        const { kiloUserId, sessionId, cloudAgentSessionId, generation } = parsed.data;
        const acknowledged = await getSandboxSessionStub(
          env,
          kiloUserId,
          cloudAgentSessionId
        ).deletePersonalSessionIfCurrent({
          ownerId: kiloUserId,
          cloudAgentSessionId,
          kiloSessionId: sessionId,
          generation,
        });
        if (acknowledged === 'revocation-pending') throw new Error('Session deletion is retryable');
        if (!acknowledged) throw new Error(WORKSPACE_IDENTITY_CONFLICT);
        const ingest = sessionIngest(env);
        await ingest.confirmManagedPersonalSessionTeardown(parsed.data);
        await ingest.eraseManagedPersonalSession({
          kiloUserId,
          sessionId,
          cloudAgentSessionId,
        });
        return;
      }
      const recorded = readSessionDeleteProgress(row);
      const workspace = cloudAgentWorktreeIdSchema.safeParse(row.resource_key);
      if (recorded?.generation === undefined || !workspace.success)
        throw new Error(WORKSPACE_IDENTITY_CONFLICT);
      await finishHostedWorkspaceDeletion({
        db,
        env,
        rowId: row.id,
        userId: row.kilo_user_id,
        workspaceId: workspace.data,
        sessionId: recorded.cloudAgentSessionId,
        kiloSessionId: recorded.kiloSessionId,
        generation: recorded.generation,
      });
    })
  );
  if (outcomes.some(outcome => outcome.status === 'rejected')) {
    logControlDiagnostic('hosted_session_deletion', { phase: 'reconcile_incomplete' }, 'warn');
  }
}

export async function deleteSandboxV1Chat(target: {
  env: Env;
  userId: string;
  organizationId: string | null;
  requestedId: string;
  operationKey: string;
  chat: { worktreeId: string; cloudAgentSessionId: string; sessionId: string } | null;
}) {
  const { env, userId, organizationId, requestedId, operationKey, chat } = target;
  let input: z.infer<typeof DeleteHostedWorkspaceSessionInput>;
  if (chat !== null) {
    input = {
      workspaceId: cloudAgentWorktreeIdSchema.parse(chat.worktreeId),
      sessionId: cloudAgentSessionIdSchema.parse(chat.cloudAgentSessionId),
      kiloSessionId: chat.sessionId,
      operationKey,
    };
  } else {
    const existing = await getOperation(getPgDb(env), { userId, domain: 'session', operationKey });
    const progress = existing && readSessionDeleteProgress(existing);
    if (
      !existing?.resource_key ||
      existing.intent !== WORKSPACE_SESSION_DELETE_INTENT ||
      !sameOrganizationId(existing.organization_id, organizationId) ||
      !progress ||
      (progress.cloudAgentSessionId !== requestedId && progress.kiloSessionId !== requestedId)
    ) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'workspace_session_not_found' });
    }
    input = {
      workspaceId: cloudAgentWorktreeIdSchema.parse(existing.resource_key),
      sessionId: progress.cloudAgentSessionId,
      kiloSessionId: progress.kiloSessionId,
      operationKey,
    };
  }
  return deleteHostedWorkspaceSession(input, env, userId, organizationId === null, {
    organizationId,
  });
}

async function deleteHostedWorkspaceSession(
  input: z.infer<typeof DeleteHostedWorkspaceSessionInput>,
  env: Env,
  userId: string,
  personalOnly: boolean,
  tenant: HostedTenant | undefined
) {
  if (personalOnly && input.kiloSessionId === undefined) {
    throw new TRPCError({ code: 'BAD_REQUEST' });
  }
  const db = getPgDb(env);
  if (personalOnly) {
    assertHostedTenant(tenant, null);
    const existing = await getOperation(db, {
      userId,
      domain: 'session',
      operationKey: input.operationKey,
    });
    const recorded = existing && readSessionDeleteProgress(existing);
    if (existing && recorded && recorded.generation !== undefined) {
      assertSessionOperationIdentity(existing, {
        userId,
        intent: WORKSPACE_SESSION_DELETE_INTENT,
        resourceKey: input.workspaceId,
      });
      if (
        recorded.cloudAgentSessionId !== input.sessionId ||
        recorded.kiloSessionId !== input.kiloSessionId
      ) {
        throw new TRPCError({ code: 'CONFLICT', message: WORKSPACE_IDENTITY_CONFLICT });
      }
      return resumeMissingSessionDeletion({
        db,
        env,
        userId,
        organizationId: null,
        operationKey: input.operationKey,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        kiloSessionId: recorded.kiloSessionId,
        recorded: { rowId: existing.id, generation: recorded.generation },
      });
    }
  }
  const [workspace] = await db
    .select({
      organizationId: cloud_agent_worktrees.organization_id,
      deletionStartedAt: cloud_agent_worktrees.deletion_started_at,
    })
    .from(cloud_agent_worktrees)
    .where(
      and(
        eq(cloud_agent_worktrees.worktree_id, input.workspaceId),
        eq(cloud_agent_worktrees.kilo_user_id, userId)
      )
    )
    .limit(1);
  if (!workspace) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'workspace_not_found' });
  }
  assertHostedTenant(tenant, workspace.organizationId);
  if (workspace.deletionStartedAt !== null) {
    throw new TRPCError({ code: 'CONFLICT', message: WORKSPACE_DELETING });
  }
  if (personalOnly && workspace.organizationId !== null) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
  }
  if (workspace.organizationId) {
    await assertOrganizationMembership(db, userId, workspace.organizationId);
  }

  const row = await findHostedWorkspaceSession(db, userId, input.sessionId);
  if (!row || (input.kiloSessionId !== undefined && row.sessionId !== input.kiloSessionId)) {
    const existing = await getOperation(db, {
      userId,
      domain: 'session',
      operationKey: input.operationKey,
    });
    if (!existing) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'workspace_session_not_found' });
    }
    assertSessionOperationIdentity(existing, {
      userId,
      intent: WORKSPACE_SESSION_DELETE_INTENT,
      organizationId: workspace.organizationId ?? undefined,
      resourceKey: input.workspaceId,
    });
    const recorded = readSessionDeleteProgress(existing);
    if (
      recorded?.cloudAgentSessionId !== input.sessionId ||
      (input.kiloSessionId !== undefined && recorded.kiloSessionId !== input.kiloSessionId) ||
      (recorded.generation === undefined && (personalOnly || row !== null))
    ) {
      if (!personalOnly && row === null && recorded?.generation === undefined) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'workspace_session_not_found' });
      }
      throw new TRPCError({ code: 'CONFLICT', message: WORKSPACE_IDENTITY_CONFLICT });
    }
    if (existing.status === OPERATION_STATUS_COMPLETED) {
      return {
        success: true as const,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        cleanup: 'complete' as const,
      };
    }
    if (existing.status === OPERATION_STATUS_FAILED) throw deletionConflict(existing.outcome_code);

    return resumeMissingSessionDeletion({
      db,
      env,
      userId,
      organizationId: workspace.organizationId,
      operationKey: input.operationKey,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      kiloSessionId: recorded.kiloSessionId,
      recorded:
        recorded.generation === undefined
          ? undefined
          : { rowId: existing.id, generation: recorded.generation },
    });
  }
  if (row.worktreeId !== input.workspaceId || row.parentSessionId !== null) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'workspace_session_not_found' });
  }
  await requireCurrentSessionAccess({
    env,
    kiloUserId: userId,
    cloudAgentSessionId: input.sessionId,
    expectedKiloSessionId: row.sessionId,
    expectedOrganizationId: workspace.organizationId,
  });

  const getStub = () => getSandboxSessionStub(env, userId, input.sessionId);
  const target = personalOnly
    ? await getStub().preparePersonalSessionDeletion({
        ownerId: userId,
        cloudAgentSessionId: input.sessionId,
        kiloSessionId: row.sessionId,
        workspaceId: input.workspaceId,
      })
    : undefined;
  if (target === null) {
    throw new TRPCError({ code: 'CONFLICT', message: WORKSPACE_IDENTITY_CONFLICT });
  }

  const admission = await admitOperation(db, {
    userId,
    orgId: workspace.organizationId ?? undefined,
    domain: 'session',
    intent: WORKSPACE_SESSION_DELETE_INTENT,
    operationKey: input.operationKey,
    resourceKey: input.workspaceId,
    taxonomy: 'safe-retry',
    leaseSeconds: SESSION_DELETE_LEASE_SECONDS,
  });
  if (
    admission.admission === 'organization_mismatch' ||
    admission.admission === 'identity_mismatch'
  ) {
    throw conflicts.operationConflict();
  }
  assertSessionOperationIdentity(admission.row, {
    userId,
    intent: WORKSPACE_SESSION_DELETE_INTENT,
    organizationId: workspace.organizationId ?? undefined,
    resourceKey: input.workspaceId,
  });

  const recorded = readSessionDeleteProgress(admission.row);
  const replacedKiloSession = recorded !== undefined && recorded.kiloSessionId !== row.sessionId;
  if (
    recorded &&
    (recorded.cloudAgentSessionId !== input.sessionId ||
      replacedKiloSession ||
      (personalOnly && recorded.generation !== target?.receipt.generation))
  ) {
    if (!personalOnly && !replacedKiloSession && recorded.generation === undefined) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'workspace_session_not_found' });
    }
    throw new TRPCError({ code: 'CONFLICT', message: WORKSPACE_IDENTITY_CONFLICT });
  }

  if (admission.admission === 'duplicate_settled') {
    if (admission.row.status === OPERATION_STATUS_COMPLETED) {
      return {
        success: true as const,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        cleanup: 'complete' as const,
      };
    }
    throw deletionConflict(admission.row.outcome_code);
  }
  if (
    admission.admission === 'duplicate_in_flight' ||
    admission.admission === 'duplicate_reconcile_in_progress'
  ) {
    throw new TRPCError({ code: 'CONFLICT', message: 'session_deletion_in_progress' });
  }

  const generation = recorded === undefined ? target?.receipt.generation : recorded.generation;
  if (!recorded) {
    const progress = await recordOperationProgress(db, admission.row.id, {
      [SESSION_DELETE_CANONICAL_KEYS.cloudAgentSessionId]: input.sessionId,
      [SESSION_DELETE_CANONICAL_KEYS.kiloSessionId]: row.sessionId,
      ...(generation === undefined
        ? {}
        : { [SESSION_DELETE_CANONICAL_KEYS.generation]: generation }),
    });
    if (generation !== undefined && progress === null) {
      throw new TRPCError({ code: 'CONFLICT', message: 'session_deletion_in_progress' });
    }
  }

  return finishHostedWorkspaceDeletion({
    db,
    env,
    rowId: admission.row.id,
    userId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    kiloSessionId: recorded?.kiloSessionId ?? row.sessionId,
    organizationId: workspace.organizationId,
    generation,
  });
}

const deleteHostedWorkspaceSessionHandler = cloudAgentHostedWorkspaceDeleteProcedure
  .input(DeleteHostedWorkspaceSessionInput)
  .output(DeleteHostedWorkspaceSessionOutput)
  .mutation(async ({ input, ctx }) => {
    if (ctx.botId !== undefined || ctx.cloudAgentAuthority !== undefined) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
    }
    const scopedUserId = ctx.utsHostedWorkspaceDeleteUserId;
    return deleteHostedWorkspaceSession(
      input,
      ctx.env,
      scopedUserId ?? ctx.userId,
      scopedUserId !== undefined,
      effectiveHostedTenant(ctx)
    );
  });

export function createHostedWorkspaceMutationHandlers(): {
  createHostedWorkspace: typeof createHostedWorkspaceHandler;
  deleteHostedWorkspaceSession: typeof deleteHostedWorkspaceSessionHandler;
} {
  return {
    createHostedWorkspace: createHostedWorkspaceHandler,
    deleteHostedWorkspaceSession: deleteHostedWorkspaceSessionHandler,
  };
}
