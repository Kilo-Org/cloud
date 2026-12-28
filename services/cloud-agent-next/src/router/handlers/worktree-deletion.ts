import { TRPCError } from '@trpc/server';
import { cli_sessions_v2, cloud_agent_worktrees } from '@kilocode/db/schema';
import { and, isNotNull, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  cloudAgentWorktreeIdSchema,
  cloudAgentWorktreeDeletionStateSchema,
  cloudAgentWorktreeLocationSchema,
  cloudAgentChildSessionLineageSchema,
  sessionIdSchema,
  WORKTREE_RUNTIME_HISTORY_UNAVAILABLE,
  WORKTREE_UNREGISTERED_CHILD_SESSIONS,
  WORKTREE_CHILD_LINEAGE_CONFLICT,
  WORKTREE_MEMBERSHIP_CHANGED,
  type BeginCloudAgentWorktreeDeletionParams,
  type CloudAgentWorktreeDeletionState,
  type CloudAgentWorktreeDeletionParams,
  type CloudAgentWorktreeId,
  type RecordCloudAgentWorktreeCleanupParams,
} from '@kilocode/session-ingest-contracts';
import { sessionIngest } from '../../session-ingest-auth';
import { hasOrganizationAccess } from '@kilocode/worker-utils';
import { getPgDb } from '../../db/pg';
import { assertHostedTenant, effectiveHostedTenant } from '../../hosted-tenant';
import { requireInteractiveSessionSso } from '../../interactive-session-sso';
import {
  canonicalOrganizationId,
  canonicalOrganizationUuidSchema,
  sameOrganizationId,
} from '../../shared/organization-id';
import { getSandboxSessionStub } from '../../sandbox-session/session-stub';
import { getSandboxControlStub } from '../../sandbox-control/stub';
import { isControlSession } from '../../session-identity';
import { getWorkspaceStub } from '../../control-plane/workspace/workspace-stub';
import { invalidateWorkspaceAuthorityStatus } from '../../session/workspace-authority-renewal';
import { workspaceSessionIdForScope } from '../../cloud-agent-authority';
import {
  worktreeDeleteResultSchema,
  type WorktreeDeleteResult,
} from '../../shared/sandbox-control-protocol';
import { logControlDiagnostic } from '../../sandbox-control/diagnostics';
import { sessionRuntimeLocator } from '../../sandbox-control/worktree-ownership';
import type { Env, TRPCContext } from '../../types';
import { cloudAgentSoleWorktreeDeleteProcedure } from '../auth';

const ROOT_DELETION_CONCURRENCY = 8;
const WORKTREE_IDENTITY_CONFLICT = 'worktree_identity_conflict';
const SAFE_ERROR_CLASS = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
/** The journal outcome a caller classifies as a resumable pending deletion, not a refusal. */
export const WORKTREE_DELETION_PENDING = 'WORKTREE_DELETION_PENDING';
const KNOWN_DELETION_ERROR_CODES: ReadonlyArray<readonly [string, string]> = [
  [WORKTREE_UNREGISTERED_CHILD_SESSIONS, WORKTREE_UNREGISTERED_CHILD_SESSIONS],
  [WORKTREE_CHILD_LINEAGE_CONFLICT, WORKTREE_CHILD_LINEAGE_CONFLICT],
  [WORKTREE_MEMBERSHIP_CHANGED, WORKTREE_MEMBERSHIP_CHANGED],
  ['worktree_access_denied', 'worktree_access_denied'],
  ['Worktree identity conflict', WORKTREE_IDENTITY_CONFLICT],
  ['worktree_deletion_not_started', 'worktree_deletion_not_started'],
  ['worktree_cleanup_manifest_changed', 'worktree_cleanup_manifest_changed'],
  ['worktree_cleanup_session_conflict', 'worktree_cleanup_session_conflict'],
  ['worktree_deleting', 'worktree_deleting'],
];

function safeDeletionErrorClass(error: unknown): string {
  if (!(error instanceof Error)) return 'UnknownError';
  const name = error.name === 'Error' ? error.constructor.name : error.name;
  return SAFE_ERROR_CLASS.test(name) ? name : 'UnknownError';
}

/** Bounded, sanitized cause fields. Never forwards a raw error message. */
function safeDeletionError(error: unknown): { errorClass: string; errorCode?: string } {
  const message = error instanceof Error ? error.message : '';
  const errorCode = KNOWN_DELETION_ERROR_CODES.find(([needle]) => message.includes(needle))?.[1];
  return { errorClass: safeDeletionErrorClass(error), ...(errorCode ? { errorCode } : {}) };
}

function deletionSqlState(error: unknown): string | undefined {
  let current = error;
  for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth++) {
    const code = 'code' in current ? current.code : undefined;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = 'cause' in current ? current.cause : undefined;
  }
  return undefined;
}

async function mapDeletionRoots<T, R>(
  items: T[],
  operation: (item: T) => Promise<R>
): Promise<R[]> {
  const output: R[] = [];
  for (let index = 0; index < items.length; index += ROOT_DELETION_CONCURRENCY) {
    const results = await Promise.allSettled(
      items.slice(index, index + ROOT_DELETION_CONCURRENCY).map(operation)
    );
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
      output.push(result.value);
    }
  }
  return output;
}

function isHardDeletionError(error: unknown): boolean {
  if (error instanceof TRPCError) return true;
  if (!(error instanceof Error)) return false;
  return (
    error.message.includes(WORKTREE_CHILD_LINEAGE_CONFLICT) ||
    error.message.includes(WORKTREE_UNREGISTERED_CHILD_SESSIONS) ||
    error.message.includes(WORKTREE_MEMBERSHIP_CHANGED) ||
    error.message.includes('worktree_access_denied') ||
    error.message.includes('Worktree identity conflict')
  );
}

function needsRuntimeInspection(state: CloudAgentWorktreeDeletionState): boolean {
  return (
    !state.completed &&
    state.runtimeLocations.length === 0 &&
    state.manifest.sessions.some(
      ({ cloudAgentSessionId }) =>
        cloudAgentSessionId !== null && !isControlSession(cloudAgentSessionId)
    )
  );
}

async function inspectRuntimeLocations(
  env: Env,
  params: BeginCloudAgentWorktreeDeletionParams,
  state: CloudAgentWorktreeDeletionState
) {
  const located = await mapDeletionRoots(state.manifest.sessions, async session => {
    const { cloudAgentSessionId, sessionId } = session;
    if (cloudAgentSessionId === null || !isControlSession(cloudAgentSessionId)) return null;
    const metadata = await getSandboxSessionStub(
      env,
      params.kiloUserId,
      cloudAgentSessionId
    ).getMetadata();
    const locator = metadata === null ? null : sessionRuntimeLocator(metadata);
    if (locator === null) return null;
    if (
      locator.kiloUserId !== params.kiloUserId ||
      !sameOrganizationId(locator.organizationId, params.organizationId) ||
      locator.worktreeId !== params.worktreeId ||
      locator.cloudAgentSessionId !== cloudAgentSessionId ||
      locator.sessionId !== sessionId
    )
      throw new Error('Worktree identity conflict');
    return { sessionId, cloudAgentSessionId, location: locator.location };
  });
  return located.filter(entry => entry !== null);
}

export const DeleteWorktreeInput = z
  .object({
    worktreeId: cloudAgentWorktreeIdSchema,
    kilocodeOrganizationId: canonicalOrganizationUuidSchema.optional(),
    onlyIfSoleSessionId: sessionIdSchema.optional(),
  })
  .strict();

export const DeleteWorktreeOutput = z
  .object({
    success: z.literal(true),
    deletedSessionIds: z.array(sessionIdSchema),
    cleanup: z.enum(['complete', 'pending']).default('complete'),
  })
  .strict();

/**
 * The owner and scope of a deletion already committed in the ingest journal.
 * The request path and the scheduled sweep both delete from this, so a retry
 * resumes the same journal without a fresh user request.
 */
export type WorktreeDeletionScope = {
  worktreeId: CloudAgentWorktreeId;
  kiloUserId: string;
  organizationId?: string;
};

export type WorktreeDeletionOptions = {
  onlyIfSoleSessionId?: string;
  requireSoleRootProof?: boolean;
};

type OwnerDeletionOptions = WorktreeDeletionOptions & {
  /** The sweep continues a journal whose initiation was already authorized. */
  resumed?: boolean;
};

export async function deleteWorktreeResources(
  input: z.infer<typeof DeleteWorktreeInput>,
  ctx: TRPCContext,
  options: WorktreeDeletionOptions = {}
): Promise<z.infer<typeof DeleteWorktreeOutput>> {
  if (ctx.botId !== undefined)
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Worktree access denied' });
  const organizationId =
    input.kilocodeOrganizationId === undefined
      ? undefined
      : canonicalOrganizationId(input.kilocodeOrganizationId);
  // Session ingest refuses a worktree outside the named organization (or outside personal).
  assertHostedTenant(effectiveHostedTenant(ctx), organizationId);
  return deleteWorktreeResourcesForOwner(
    {
      worktreeId: input.worktreeId,
      kiloUserId: ctx.userId,
      ...(organizationId ? { organizationId } : {}),
    },
    ctx.env,
    {
      ...options,
      ...(input.onlyIfSoleSessionId ? { onlyIfSoleSessionId: input.onlyIfSoleSessionId } : {}),
    }
  );
}

async function deleteWorktreeResourcesForOwner(
  scope: WorktreeDeletionScope,
  env: Env,
  options: OwnerDeletionOptions = {}
): Promise<z.infer<typeof DeleteWorktreeOutput>> {
  const ingest = sessionIngest(env);
  const params: CloudAgentWorktreeDeletionParams = {
    worktreeId: scope.worktreeId,
    kiloUserId: scope.kiloUserId,
    ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
  };
  const startedAt = Date.now();
  let stage = 'authorize';
  let stageStartedAt = startedAt;
  const phaseDurations: Record<string, number> = {};
  const setStage = (next: string): void => {
    const now = Date.now();
    const field = `${stage.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())}Ms`;
    phaseDurations[field] = (phaseDurations[field] ?? 0) + Math.max(0, now - stageStartedAt);
    stageStartedAt = now;
    stage = next;
  };
  let outcome = 'failed';
  let sessionCount: number | undefined;
  let locationCount: number | undefined;
  let unreachableRootCount = 0;
  let errorCode: string | undefined;
  let errorClass: string | undefined;
  let sqlState: string | undefined;
  let retryable: boolean | undefined;
  logControlDiagnostic('worktree_deletion', { worktreeId: params.worktreeId, phase: 'started' });
  try {
    // A membership that ended after the deletion started must not strand the runtime.
    if (params.organizationId && options.resumed !== true) {
      if (
        !(await hasOrganizationAccess(getPgDb(env), {
          kiloUserId: params.kiloUserId,
          organizationId: params.organizationId,
        }))
      ) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Worktree access denied' });
      }
      await requireInteractiveSessionSso(env, params.organizationId);
    }
    const beginParams: BeginCloudAgentWorktreeDeletionParams = {
      ...params,
      ...(options.onlyIfSoleSessionId ? { onlyIfSoleSessionId: options.onlyIfSoleSessionId } : {}),
      ...(options.requireSoleRootProof ? { requireSoleRootProof: true } : {}),
    };
    setStage('begin_deletion');
    let state: CloudAgentWorktreeDeletionState;
    try {
      state = cloudAgentWorktreeDeletionStateSchema.parse(
        await ingest.beginCloudAgentWorktreeDeletion(beginParams)
      );
    } catch (error) {
      if (!(error instanceof Error && error.message.includes(WORKTREE_RUNTIME_HISTORY_UNAVAILABLE)))
        throw error;
      setStage('inspect_runtime_history');
      const inspected = cloudAgentWorktreeDeletionStateSchema.parse(
        await ingest.inspectCloudAgentWorktreeDeletion(beginParams)
      );
      const inspectedRuntimeLocations = needsRuntimeInspection(inspected)
        ? await inspectRuntimeLocations(env, beginParams, inspected)
        : undefined;
      if (inspectedRuntimeLocations?.length === 0) throw error;
      setStage('begin_deletion');
      state = cloudAgentWorktreeDeletionStateSchema.parse(
        await ingest.beginCloudAgentWorktreeDeletion({
          ...beginParams,
          ...(inspectedRuntimeLocations && { inspectedRuntimeLocations }),
        })
      );
    }
    if (needsRuntimeInspection(state)) throw new Error(WORKTREE_RUNTIME_HISTORY_UNAVAILABLE);
    sessionCount = state.manifest.sessions.length;
    locationCount = state.runtimeLocations.length;
    // Deletion is now the workspace's committed intent: end its Cloud Agent
    // authority before any chat that could be adopted from is torn down.
    const workspaceSessionId = workspaceSessionIdForScope(params.worktreeId, params.worktreeId);
    if (workspaceSessionId !== undefined) {
      setStage('end_workspace_authority');
      await getWorkspaceStub(env, params.kiloUserId, workspaceSessionId).markDeleted();
      invalidateWorkspaceAuthorityStatus(params.kiloUserId, workspaceSessionId);
    }
    if (state.completed) {
      outcome = 'replayed';
      return {
        success: true,
        deletedSessionIds: state.manifest.sessions.map(session => session.sessionId),
        cleanup: 'complete',
      };
    }
    const runtimeLocations = [...state.runtimeLocations];
    const childSessions: NonNullable<RecordCloudAgentWorktreeCleanupParams['childSessions']> = [];
    const refusedRoots = new Set<string>();
    setStage('collect_sessions');
    const discoveries = await mapDeletionRoots(state.manifest.sessions, async session => {
      const cloudAgentSessionId = session.cloudAgentSessionId;
      if (cloudAgentSessionId === null || !isControlSession(cloudAgentSessionId)) return null;
      let rawBegin: { location: unknown; children: unknown };
      try {
        rawBegin = await getSandboxSessionStub(
          env,
          params.kiloUserId,
          cloudAgentSessionId
        ).beginWorktreeDeletion({
          worktreeId: params.worktreeId,
          ownerId: params.kiloUserId,
          kiloSessionId: session.sessionId,
          ...(params.organizationId ? { organizationId: params.organizationId } : {}),
        });
      } catch (error) {
        if (isHardDeletionError(error)) throw error;
        refusedRoots.add(cloudAgentSessionId);
        unreachableRootCount += 1;
        logControlDiagnostic(
          'worktree_deletion',
          {
            worktreeId: params.worktreeId,
            phase: 'discovery_unavailable',
            cloudAgentSessionId,
            ...safeDeletionError(error),
          },
          'warn'
        );
        return null;
      }
      const location = cloudAgentWorktreeLocationSchema.nullable().parse(rawBegin.location);
      const children = z.array(cloudAgentChildSessionLineageSchema).parse(rawBegin.children);
      return { cloudAgentSessionId, location, children };
    });
    for (const discovery of discoveries) {
      if (!discovery) continue;
      const { cloudAgentSessionId, location, children } = discovery;
      childSessions.push(...children.map(child => ({ ...child, cloudAgentSessionId })));
      if (
        location &&
        !runtimeLocations.some(
          item => item.sandboxId === location.sandboxId && item.provider === location.provider
        )
      ) {
        runtimeLocations.push(location);
      }
    }
    setStage('record_manifest');
    state = cloudAgentWorktreeDeletionStateSchema.parse(
      await ingest.recordCloudAgentWorktreeCleanup({
        ...params,
        runtimeLocations,
        ...(childSessions.length > 0 ? { childSessions } : {}),
      })
    );
    sessionCount = state.manifest.sessions.length;
    locationCount = state.runtimeLocations.length;

    setStage('content_deletion');
    const content = await ingest.deleteCloudAgentWorktreeContent(params);
    sessionCount = content.deletedSessionIds.length;

    let runtimeComplete = state.runtimeLocations.length > 0;
    const completed = new Set(
      (state.manifest.completedRuntimeLocations ?? []).map(
        location => `${location.provider}:${location.sandboxId}`
      )
    );
    for (const location of state.runtimeLocations) {
      if (completed.has(`${location.provider}:${location.sandboxId}`)) continue;
      setStage('runtime_cleanup');
      const locationStartedAt = Date.now();
      let cleanup: WorktreeDeleteResult | undefined;
      try {
        cleanup = worktreeDeleteResultSchema.parse(
          await getSandboxControlStub(env, location.sandboxId).deleteWorktreeResources({
            ...params,
            location,
            sessionIds: state.manifest.sessions.map(session => session.sessionId),
          })
        );
      } catch (error) {
        if (isHardDeletionError(error)) throw error;
        runtimeComplete = false;
        logControlDiagnostic(
          'worktree_cleanup_location',
          {
            worktreeId: params.worktreeId,
            sandboxId: location.sandboxId,
            provider: location.provider,
            result: 'pending',
            durationMs: Date.now() - locationStartedAt,
            ...safeDeletionError(error),
          },
          'warn'
        );
        continue;
      }
      logControlDiagnostic('worktree_cleanup_location', {
        worktreeId: params.worktreeId,
        sandboxId: location.sandboxId,
        provider: location.provider,
        result: 'resources_cleaned',
        sessionCount: cleanup.sessionIds.length,
        durationMs: Date.now() - locationStartedAt,
      });
      setStage('record_cleanup');
      try {
        state = cloudAgentWorktreeDeletionStateSchema.parse(
          await ingest.recordCloudAgentWorktreeCleanup({
            ...params,
            sessionIds: cleanup.sessionIds,
            completedRuntimeLocation: location,
          })
        );
      } catch (error) {
        if (isHardDeletionError(error)) throw error;
        logControlDiagnostic(
          'worktree_deletion',
          {
            worktreeId: params.worktreeId,
            phase: 'record_cleanup_pending',
            sandboxId: location.sandboxId,
            provider: location.provider,
            ...safeDeletionError(error),
          },
          'warn'
        );
        outcome = 'pending';
        return {
          success: true,
          deletedSessionIds: content.deletedSessionIds,
          cleanup: 'pending',
        };
      }
      sessionCount = state.manifest.sessions.length;
      locationCount = state.runtimeLocations.length;
      completed.add(`${location.provider}:${location.sandboxId}`);
    }

    if (runtimeComplete) {
      setStage('finish_sessions');
      const finished = await mapDeletionRoots(state.manifest.sessions, async session => {
        const cloudAgentSessionId = session.cloudAgentSessionId;
        if (cloudAgentSessionId === null || !isControlSession(cloudAgentSessionId)) return true;
        if (refusedRoots.has(cloudAgentSessionId)) return false;
        try {
          await getSandboxSessionStub(
            env,
            params.kiloUserId,
            cloudAgentSessionId
          ).finishWorktreeDeletion(params.worktreeId);
          return true;
        } catch (error) {
          if (isHardDeletionError(error)) throw error;
          logControlDiagnostic(
            'worktree_deletion',
            {
              worktreeId: params.worktreeId,
              phase: 'finish_pending',
              cloudAgentSessionId,
              ...safeDeletionError(error),
            },
            'warn'
          );
          return false;
        }
      });
      runtimeComplete = finished.every(Boolean);
    }

    if (!runtimeComplete) {
      if (state.runtimeLocations.length === 0) {
        logControlDiagnostic(
          'worktree_deletion',
          {
            worktreeId: params.worktreeId,
            phase: 'runtime_history_missing',
            unreachableRootCount,
          },
          'warn'
        );
      }
      outcome = 'pending';
      return {
        success: true,
        deletedSessionIds: content.deletedSessionIds,
        cleanup: 'pending',
      };
    }

    setStage('complete_deletion');
    let output: z.infer<typeof DeleteWorktreeOutput>;
    try {
      output = DeleteWorktreeOutput.parse(await ingest.completeCloudAgentWorktreeDeletion(params));
    } catch (error) {
      if (isHardDeletionError(error)) throw error;
      logControlDiagnostic(
        'worktree_deletion',
        {
          worktreeId: params.worktreeId,
          phase: 'complete_pending',
          ...safeDeletionError(error),
        },
        'warn'
      );
      outcome = 'pending';
      return {
        success: true,
        deletedSessionIds: content.deletedSessionIds,
        cleanup: 'pending',
      };
    }
    sessionCount = output.deletedSessionIds.length;
    outcome = 'completed';
    return { ...output, cleanup: 'complete' };
  } catch (error) {
    if (error instanceof TRPCError) {
      outcome =
        error.code === 'FORBIDDEN' || error.code === 'UNAUTHORIZED' || error.code === 'BAD_REQUEST'
          ? 'rejected'
          : 'failed';
      errorCode = error.code;
      throw error;
    }
    if (error instanceof Error && error.message.includes('worktree_access_denied')) {
      outcome = 'rejected';
      errorCode = 'FORBIDDEN';
      retryable = false;
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Worktree access denied' });
    }
    if (error instanceof Error && error.message.includes(WORKTREE_MEMBERSHIP_CHANGED)) {
      outcome = 'rejected';
      errorCode = 'WORKTREE_MEMBERSHIP_CHANGED';
      retryable = false;
      throw new TRPCError({
        code: 'CONFLICT',
        message: WORKTREE_MEMBERSHIP_CHANGED,
        cause: { error: errorCode, retryable: false },
      });
    }
    if (error instanceof Error && error.message.includes('Worktree identity conflict')) {
      outcome = 'rejected';
      errorCode = 'WORKTREE_IDENTITY_CONFLICT';
      retryable = false;
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: WORKTREE_IDENTITY_CONFLICT,
        cause: { error: errorCode, retryable: false },
      });
    }
    if (error instanceof Error && error.message.includes(WORKTREE_UNREGISTERED_CHILD_SESSIONS)) {
      outcome = 'rejected';
      errorCode = 'WORKTREE_UNREGISTERED_CHILD_SESSIONS';
      retryable = false;
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Worktree has child sessions without registered workspace ownership',
        cause: { error: errorCode, retryable: false },
      });
    }
    if (error instanceof Error && error.message.includes(WORKTREE_CHILD_LINEAGE_CONFLICT)) {
      outcome = 'rejected';
      errorCode = 'WORKTREE_CHILD_LINEAGE_CONFLICT';
      retryable = false;
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Worktree child session ownership or lineage conflicts with persisted state',
        cause: { error: errorCode, retryable: false },
      });
    }
    if (error instanceof Error && error.message.includes(WORKTREE_RUNTIME_HISTORY_UNAVAILABLE)) {
      outcome = 'rejected';
      errorCode = WORKTREE_RUNTIME_HISTORY_UNAVAILABLE;
      retryable = false;
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: WORKTREE_RUNTIME_HISTORY_UNAVAILABLE,
        cause: { error: errorCode, retryable: false },
      });
    }
    outcome = 'pending';
    errorCode = WORKTREE_DELETION_PENDING;
    errorClass = safeDeletionErrorClass(error);
    sqlState = deletionSqlState(error);
    retryable = true;
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Worktree deletion is incomplete; retry the same worktree',
      cause: {
        error: WORKTREE_DELETION_PENDING,
        message: 'Worktree deletion is incomplete; retry the same worktree',
        retryable: true,
      },
    });
  } finally {
    setStage(stage);
    logControlDiagnostic(
      'worktree_deletion',
      {
        worktreeId: params.worktreeId,
        phase: 'finished',
        stage,
        result: outcome,
        sessionCount,
        locationCount,
        unreachableRootCount,
        errorCode,
        errorClass,
        sqlState,
        retryable,
        durationMs: Date.now() - startedAt,
        ...phaseDurations,
      },
      outcome === 'completed' || outcome === 'replayed' || outcome === 'rejected' ? 'info' : 'warn'
    );
  }
}

/**
 * Let a request that started the deletion finish before the sweep takes it. A
 * request that is still running must keep its own attempt.
 */
const WORKTREE_DELETION_RETRY_QUIET_MS = 2 * 60_000;
/** A runtime the provider never confirms stops being retried after this window. */
const WORKTREE_DELETION_RETRY_WINDOW_MS = 6 * 60 * 60_000;
const WORKTREE_DELETION_RETRY_BATCH = 8;

/**
 * Worker cron: drive the runtime cleanup of deletions that the request path
 * left `cleanup: 'pending'`. The provider destroy is asynchronous, so one
 * bounded request attempt cannot confirm it; without this sweep a deletion whose
 * provider stopped async never finishes (control-plane.md, "Billing,
 * credentials and deletion").
 *
 * The ingest journal is the queue, but only a deletion whose content removal
 * already committed is selected: no session row may still exist for the
 * worktree. Before that commit the deletion is not logically final, and a
 * rejected request must keep the workspace instead of being deleted later by a
 * sweep. Every step after that commit is idempotent, so a retry resumes the
 * recorded manifest and skips a location already confirmed. A deletion that
 * recorded no runtime location asks its sessions for one again; it runs after
 * the others, because it can stay unresolved until the window ends.
 */
export async function resumePendingWorktreeDeletions(env: Env): Promise<void> {
  const db = getPgDb(env);
  const due = await db
    .select({
      worktreeId: cloud_agent_worktrees.worktree_id,
      kiloUserId: cloud_agent_worktrees.kilo_user_id,
      organizationId: cloud_agent_worktrees.organization_id,
    })
    .from(cloud_agent_worktrees)
    .where(
      and(
        isNotNull(cloud_agent_worktrees.deletion_started_at),
        isNull(cloud_agent_worktrees.deletion_completed_at),
        sql`NOT EXISTS (
          SELECT 1 FROM ${cli_sessions_v2}
          WHERE ${cli_sessions_v2.kilo_user_id} = ${cloud_agent_worktrees.kilo_user_id}
            AND ${cli_sessions_v2.cloud_agent_worktree_id} = ${cloud_agent_worktrees.worktree_id}
        )`,
        sql`${cloud_agent_worktrees.deletion_started_at} <= now() - make_interval(secs => ${WORKTREE_DELETION_RETRY_QUIET_MS / 1000})`,
        sql`${cloud_agent_worktrees.deletion_started_at} > now() - make_interval(secs => ${WORKTREE_DELETION_RETRY_WINDOW_MS / 1000})`
      )
    )
    .orderBy(
      sql`jsonb_array_length(${cloud_agent_worktrees.runtime_locations}) = 0`,
      cloud_agent_worktrees.deletion_started_at
    )
    .limit(WORKTREE_DELETION_RETRY_BATCH);
  if (due.length === 0) return;
  let completed = 0;
  let pending = 0;
  let failed = 0;
  await Promise.all(
    due.map(async row => {
      try {
        const result = await deleteWorktreeResourcesForOwner(
          {
            worktreeId: cloudAgentWorktreeIdSchema.parse(row.worktreeId),
            kiloUserId: row.kiloUserId,
            ...(row.organizationId === null ? {} : { organizationId: row.organizationId }),
          },
          env,
          { resumed: true }
        );
        if (result.cleanup === 'complete') completed += 1;
        else pending += 1;
      } catch (error) {
        // A hard failure will not clear on its own; the request path already
        // reported it, so this sweep only records it and leaves the row alone.
        failed += 1;
        logControlDiagnostic(
          'worktree_deletion_retry',
          { worktreeId: row.worktreeId, result: 'failed', ...safeDeletionError(error) },
          'warn'
        );
      }
    })
  );
  logControlDiagnostic(
    'worktree_deletion_retry',
    { result: failed > 0 ? 'incomplete' : 'ok', due: due.length, completed, pending, failed },
    failed > 0 ? 'warn' : 'info'
  );
}

export const deleteWorktree = cloudAgentSoleWorktreeDeleteProcedure
  .input(DeleteWorktreeInput)
  .output(DeleteWorktreeOutput)
  .mutation(({ input, ctx }) => {
    const scopedUserId = ctx.utsSoleWorktreeDeleteUserId;
    if (scopedUserId === undefined) return deleteWorktreeResources(input, ctx);
    if (input.kilocodeOrganizationId !== undefined || input.onlyIfSoleSessionId === undefined) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Worktree access denied' });
    }
    return deleteWorktreeResources(
      input,
      { ...ctx, userId: scopedUserId },
      { requireSoleRootProof: true }
    );
  });
