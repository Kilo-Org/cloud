import { TRPCError } from '@trpc/server';
import { creationInProgress, operationConflict } from '../../session/session-conflict.js';
import type { WorkerDb } from '@kilocode/db/client';
import {
  admitOperation,
  markReconcilePending,
  recordOperationProgress,
  settleOperation,
} from '@kilocode/db/operation-ledger';
import {
  cli_sessions_v2,
  cloud_agent_worktrees,
  type OperationLedgerRow,
} from '@kilocode/db/schema';
import {
  cloudAgentWorktreeProvider,
  clientKiloSessionIdSchema,
  cloudAgentSessionIdSchema,
  cloudAgentWorktreeIdSchema,
  CONTROL_PLANE_SESSION_PREFIX,
  sessionIdSchema as kiloSessionIdSchema,
  WORKSPACE_DELETING,
  WORKSPACE_IDENTITY_CONFLICT,
  WORKSPACE_REQUIRES_ROOT_SESSION,
  WORKSPACE_UNAVAILABLE,
  WORKTREE_CHAT_CREATION_FAILED_MESSAGE,
  WORKTREE_CHAT_REGISTRATION_FAILED_MESSAGE,
  WORKTREE_SOURCE_NOT_ELIGIBLE_MESSAGE,
  type CloudAgentWorktreeId,
} from '@kilocode/session-ingest-contracts';
import { normalizeGitUrl, sha256Hex } from '@kilocode/worker-utils';
import {
  createRuntimeAuthorization,
  sealRuntimeAuthorization,
} from '@kilocode/worker-utils/runtime-authorization';
import { verifyKiloTokenForPolicy } from '@kilocode/worker-utils/kilo-token-policy';
import { sandboxAllocationSchema } from '@kilocode/worker-utils/sandbox-allocation';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';

import { getPgDb } from '../../db/pg.js';
import { formatDefaultSessionTitle } from '../../shared/default-session-title.js';
import { assertHostedTenant, effectiveHostedTenant } from '../../hosted-tenant.js';
import { sameHostedGitHubRepositories } from '../../persistence/hosted-github-repositories.js';
import {
  CurrentSessionMetadataSchema,
  getSandboxProviderBinding,
  retiredRuntimeMessage,
  type SessionMetadata,
} from '../../persistence/session-metadata.js';
import { logControlDiagnostic } from '../../sandbox-control/diagnostics.js';
import { sameSandboxProviderBinding } from '../../sandbox-provider-binding.js';
import { readSessionMetadata } from '../../sandbox-session/session-rpc.js';
import { getSandboxSessionStub } from '../../sandbox-session/session-stub.js';
import { registrationRejectionReasonSchema } from '../../control-plane/session/registration-rejection.js';
import { getWorkspaceStub } from '../../control-plane/workspace/workspace-stub.js';
import { generateSessionId } from '../../session-identity.js';
import { buildControlPlaneSandboxSelection } from '../../session/control-plane-session-input.js';
import { createMessageId } from '../../session/message-id.js';
import { preflightAndQueuePromptMessage } from '../../session/queue-message.js';
import type { MessageResultRPCResponse } from '../../session/message-result.js';
import { classifyStoredInitialTurn } from '../../session/initial-turn-outcome.js';
import {
  assertSessionOperationIdentity,
  SESSION_CREATE_INTENT_FINGERPRINT_KEY,
} from '../../session/session-registration.js';
import type { Env, TRPCContext } from '../../types.js';
import { generateKiloSessionId } from '../../utils/kilo-session-id.js';
import { isInteractiveSessionOrigin } from '../../shared/control-plane-permission.js';
import { resolveRuntimeEnvironment } from '@kilocode/worker-utils/runtime-authorization-contract';
import { logRuntimeAuthorizationDiagnostic } from '../../session/runtime-authorization-diagnostics.js';
import { runtimeAuthorizationLifetime } from '../../session/runtime-authorization-lifetime.js';
import {
  issuedRuntimeTokenAuth,
  issuedRuntimeTokens,
  type DelegatedRuntimeTokens,
} from '../../session/runtime-authorization-persistence.js';
import { getWorktreeWorkspacePath } from '../../workspace.js';
import { cloudAgentManagedProcedure, protectedProcedure } from '../auth.js';
import { readCloudAgentNextSecret } from '../../secrets.js';
import { sessionIngest } from '../../session-ingest-auth.js';
import {
  AgentVariantSchema,
  AttachmentsSchema,
  Limits,
  MessageIdSchema,
  ModeSlugSchema,
  modelIdSchema,
} from '../schemas.js';
import { assertOrganizationMembership } from './organization-membership.js';
import { requireInteractiveSessionSso } from '../../interactive-session-sso.js';
import { assertModeAvailableForProfile } from './session-creation-preflight.js';
import {
  canonicalOrganizationId,
  canonicalOrganizationUuidSchema,
  sameOrganizationId,
} from '../../shared/organization-id.js';

export const CreateWorktreeChatInput = z
  .object({
    sourceKiloSessionId: kiloSessionIdSchema,
    sourceCloudAgentSessionId: cloudAgentSessionIdSchema,
    operationKey: z.uuid(),
    /** Client-proposed id, so the client can show the chat before this call returns. */
    kiloSessionId: clientKiloSessionIdSchema.optional(),
    kilocodeOrganizationId: canonicalOrganizationUuidSchema.optional(),
    clientProvenance: z.literal('browser'),
  })
  .strict();

export const CreateWorktreeChatOutput = z
  .object({
    cloudAgentSessionId: cloudAgentSessionIdSchema,
    kiloSessionId: kiloSessionIdSchema,
    worktreeId: cloudAgentWorktreeIdSchema,
    replayed: z.boolean().optional(),
  })
  .strict();

/**
 * Add another root chat to an existing hosted workspace.
 *
 * The workspace supplies repository, ref, profile, environment, sandbox and
 * clone. The caller supplies only session-scoped agent/model/prompt and a
 * client operation key; no workspace-wide field is accepted.
 */
export const CreateHostedWorkspaceSessionInput = z
  .object({
    workspaceId: cloudAgentWorktreeIdSchema,
    operationKey: z.uuid(),
    clientProvenance: z.literal('agent-manager'),
    message: z
      .object({
        prompt: z.string().min(1).max(Limits.MAX_PROMPT_LENGTH),
        attachments: AttachmentsSchema.optional(),
        id: MessageIdSchema.optional(),
      })
      .strict(),
    agent: z
      .object({
        mode: ModeSlugSchema,
        model: modelIdSchema,
        variant: AgentVariantSchema.optional(),
      })
      .strict(),
    kilocodeOrganizationId: canonicalOrganizationUuidSchema.optional(),
    kiloSessionId: clientKiloSessionIdSchema.optional(),
  })
  .strict();

export const CreateHostedWorkspaceSessionOutput = z
  .object({
    workspaceId: cloudAgentWorktreeIdSchema,
    cloudAgentSessionId: cloudAgentSessionIdSchema,
    kiloSessionId: kiloSessionIdSchema,
    messageId: MessageIdSchema,
    replayed: z.boolean().optional(),
  })
  .strict();

const ownershipRowSchema = z
  .object({
    kiloSessionId: kiloSessionIdSchema,
    cloudAgentSessionId: cloudAgentSessionIdSchema,
    userId: z.string().min(1),
    organizationId: z.uuid().nullable(),
    worktreeId: cloudAgentWorktreeIdSchema.nullable(),
    createdOnPlatform: z.string().min(1),
    parentSessionId: z.string().nullable(),
    cloudAgentSessionScopeId: cloudAgentSessionIdSchema.nullable(),
    gitUrl: z.string().nullable(),
    gitBranch: z.string().nullable().optional(),
    profileId: z.uuid().nullable().optional(),
  })
  .strict();

const operationProgressSchema = CreateWorktreeChatOutput.omit({ replayed: true })
  .extend({
    [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: z.string().regex(/^[a-f0-9]{64}$/),
    sandboxAllocation: sandboxAllocationSchema.optional(),
    initialMessageId: MessageIdSchema.optional(),
  })
  .strict();

const ingestResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('ready'),
      clone: z
        .object({
          sessionId: kiloSessionIdSchema,
          copiedItemCount: z.number().int().nonnegative(),
        })
        .strict(),
    })
    .strict(),
  z.object({ status: z.literal('in_progress') }).strict(),
  z.object({ status: z.literal('rejected'), code: z.string().min(1) }).strict(),
]);

const registrationResultSchema = z.discriminatedUnion('success', [
  z.object({ success: z.literal(true) }).strip(),
  z
    .object({
      success: z.literal(false),
      error: z.string().optional(),
      rejectionReason: registrationRejectionReasonSchema.catch('unknown'),
    })
    .strip(),
]);

type WorktreeInput = z.infer<typeof CreateWorktreeChatInput>;
type HostedWorkspaceSessionInput = z.infer<typeof CreateHostedWorkspaceSessionInput>;
type WorktreeResult = z.infer<typeof CreateWorktreeChatOutput>;
type HostedWorkspaceSessionResult = z.infer<typeof CreateHostedWorkspaceSessionOutput>;
type OwnershipRow = z.infer<typeof ownershipRowSchema>;
type OperationProgress = z.infer<typeof operationProgressSchema>;
export type WorktreeSource = {
  ownership: OwnershipRow;
  metadata: SessionMetadata;
  workspace: NonNullable<SessionMetadata['workspace']> & {
    sandboxId: NonNullable<NonNullable<SessionMetadata['workspace']>['sandboxId']>;
    sandboxProvider: NonNullable<NonNullable<SessionMetadata['workspace']>['sandboxProvider']>;
  };
  repository: NonNullable<SessionMetadata['repository']>;
  worktreeId: CloudAgentWorktreeId;
};
type SiblingAgentSelection = {
  mode: string;
  model: string;
  variant?: string;
};

type SiblingCreateOptions = {
  fingerprint: string;
  requestedKiloSessionId: string | undefined;
  /** Server-only deterministic destination for callback-created chats. */
  requestedCloudAgentSessionId?: string;
  /** Session-scoped agent selection persisted on the new root's metadata. */
  agent?: SiblingAgentSelection;
  /**
   * Clone-only sibling: the destination copies the source transcript before its
   * ownership row is created. Set only by the continuation handler.
   */
  clone?: { cloneFromKiloSessionId: string };
  /** Server-only continuation marker projected onto the destination metadata. */
  continuation?: boolean;
  /** Ingest ownership title (`cli_sessions_v2.title`); defaults to the generated title. */
  title?: string;
  /** Idempotent initial-turn delivery for a sibling that starts with a prompt. */
  initialTurn?: {
    messageId: string;
    /** Client-supplied id; only this value pins the immutable intent. */
    requestedMessageId?: string;
    deliver: (progress: OperationProgress, rowId: string) => Promise<void>;
  };
};

const WORKTREE_CREATE_LEDGER_LEASE_SECONDS = 120;
const WORKTREE_DELETING_INGEST_CODE = 'worktree_deleting';

function sourceRejected(): TRPCError {
  return new TRPCError({ code: 'BAD_REQUEST', message: WORKTREE_SOURCE_NOT_ELIGIBLE_MESSAGE });
}

function creationFailed(): TRPCError {
  return new TRPCError({ code: 'BAD_REQUEST', message: WORKTREE_CHAT_CREATION_FAILED_MESSAGE });
}

async function findOwnershipRow(
  db: WorkerDb,
  userId: string,
  kiloSessionId: string,
  cloudAgentSessionId: string
): Promise<OwnershipRow | null> {
  const [row] = await db
    .select({
      kiloSessionId: cli_sessions_v2.session_id,
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      userId: cli_sessions_v2.kilo_user_id,
      organizationId: cli_sessions_v2.organization_id,
      worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
      createdOnPlatform: cli_sessions_v2.created_on_platform,
      parentSessionId: cli_sessions_v2.parent_session_id,
      cloudAgentSessionScopeId: cli_sessions_v2.cloud_agent_session_scope_id,
      gitUrl: cli_sessions_v2.git_url,
      profileId: cli_sessions_v2.profile_id,
    })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.kilo_user_id, userId),
        eq(cli_sessions_v2.session_id, kiloSessionId),
        eq(cli_sessions_v2.cloud_agent_session_id, cloudAgentSessionId)
      )
    )
    .limit(1);

  if (!row) return null;
  const parsed = ownershipRowSchema.safeParse(row);
  if (!parsed.success) throw sourceRejected();
  return parsed.data;
}

function canonicalRepositoryUrl(repository: WorktreeSource['repository']): string {
  return normalizeGitUrl(
    repository.type === 'github' ? `https://github.com/${repository.repo}` : repository.url
  );
}

/** Original source origins for each endpoint; inherited child origins are additive. */
const LEGACY_WORKTREE_SOURCE_ORIGINS = new Set(['cloud-agent-web']);
const HOSTED_WORKSPACE_SOURCE_ORIGINS = new Set(['cloud-agent-web', 'agent-manager', 'sandbox-v1']);

type SourceRequirements = {
  organizationId: string | undefined;
  /** Old sibling API only: the source must be its own workspace scope root. */
  requireSourceScopeId?: string;
  allowedOrigins: ReadonlySet<string>;
  /** Server-only callback path: any interactive workspace origin is eligible. */
  allowInteractiveOrigin?: boolean;
};

type SettledResult<T> = { ok: true; value: T } | { ok: false; error: unknown };

function settle<T>(promise: PromiseLike<T>): Promise<SettledResult<T>> {
  return Promise.resolve(promise).then(
    value => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error })
  );
}

async function fetchSourceMetadata(ctx: TRPCContext, ownership: OwnershipRow): Promise<unknown> {
  return getSandboxSessionStub(ctx.env, ctx.userId, ownership.cloudAgentSessionId).getMetadata();
}

function buildSourceFromMetadata(
  ctx: TRPCContext,
  ownership: OwnershipRow,
  worktreeId: CloudAgentWorktreeId,
  requirements: SourceRequirements,
  rawMetadata: unknown
): WorktreeSource | null {
  const parsedMetadata = CurrentSessionMetadataSchema.safeParse(rawMetadata);
  if (!parsedMetadata.success) return null;

  const metadata = parsedMetadata.data;
  const workspace = metadata.workspace;
  const repository = metadata.repository;
  const sourceOriginAllowed =
    ctx.cloudAgentAuthority !== undefined ||
    requirements.allowInteractiveOrigin === true ||
    requirements.allowedOrigins.has(ownership.createdOnPlatform) ||
    (metadata.parentCloudAgentSessionId !== undefined &&
      isInteractiveSessionOrigin(ownership.createdOnPlatform));
  if (
    !workspace ||
    !repository ||
    !workspace.sandboxId ||
    !workspace.sandboxProvider ||
    !metadata.agent?.mode ||
    !metadata.agent.model ||
    metadata.identity.userId !== ctx.userId ||
    !sameOrganizationId(metadata.identity.orgId, requirements.organizationId) ||
    metadata.identity.sessionId !== ownership.cloudAgentSessionId ||
    metadata.auth.kiloSessionId !== ownership.kiloSessionId ||
    metadata.identity.createdOnPlatform !== ownership.createdOnPlatform ||
    !sourceOriginAllowed ||
    (requirements.requireSourceScopeId !== undefined &&
      ownership.cloudAgentSessionScopeId !== requirements.requireSourceScopeId) ||
    (metadata.identity.botId !== undefined && requirements.allowInteractiveOrigin !== true) ||
    retiredRuntimeMessage(metadata) !== null ||
    workspace.worktreeId !== worktreeId ||
    workspace.workspacePath !==
      getWorktreeWorkspacePath(requirements.organizationId, ctx.userId, worktreeId) ||
    (ownership.gitUrl !== null &&
      normalizeGitUrl(ownership.gitUrl) !== canonicalRepositoryUrl(repository))
  ) {
    return null;
  }

  return {
    ownership,
    metadata,
    workspace: {
      ...workspace,
      sandboxId: workspace.sandboxId,
      sandboxProvider: workspace.sandboxProvider,
    },
    repository,
    worktreeId,
  };
}

async function loadSourceMetadata(
  ctx: TRPCContext,
  ownership: OwnershipRow,
  worktreeId: CloudAgentWorktreeId,
  requirements: SourceRequirements
): Promise<WorktreeSource | null> {
  const rawMetadata = await fetchSourceMetadata(ctx, ownership);
  return buildSourceFromMetadata(ctx, ownership, worktreeId, requirements, rawMetadata);
}

async function loadWorktreeSource(
  db: WorkerDb,
  ctx: TRPCContext,
  input: WorktreeInput
): Promise<WorktreeSource> {
  if (ctx.botId !== undefined) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
  }
  const organizationId =
    input.kilocodeOrganizationId === undefined
      ? undefined
      : canonicalOrganizationId(input.kilocodeOrganizationId);
  assertHostedTenant(effectiveHostedTenant(ctx), organizationId);

  if (organizationId) {
    await assertOrganizationMembership(db, ctx.userId, organizationId);
  }

  const ownership = await findOwnershipRow(
    db,
    ctx.userId,
    input.sourceKiloSessionId,
    input.sourceCloudAgentSessionId
  );
  if (!ownership || !sameOrganizationId(ownership.organizationId, organizationId)) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
  }

  const worktreeId = ownership.worktreeId;
  if (
    !worktreeId ||
    ownership.parentSessionId !== null ||
    ownership.cloudAgentSessionScopeId !== input.sourceCloudAgentSessionId
  ) {
    throw sourceRejected();
  }

  const source = await loadSourceMetadata(ctx, ownership, worktreeId, {
    organizationId,
    requireSourceScopeId: input.sourceCloudAgentSessionId,
    allowedOrigins: LEGACY_WORKTREE_SOURCE_ORIGINS,
  });
  if (!source) throw sourceRejected();
  return source;
}

function workspaceUnavailable(): TRPCError {
  return new TRPCError({ code: 'CONFLICT', message: WORKSPACE_UNAVAILABLE });
}

function workspaceDeleting(): TRPCError {
  return new TRPCError({ code: 'CONFLICT', message: WORKSPACE_DELETING });
}

function workspaceIdentityConflict(): TRPCError {
  return new TRPCError({ code: 'CONFLICT', message: WORKSPACE_IDENTITY_CONFLICT });
}

export type VerifiedWorkspaceDelegation = {
  ownerId: string;
  organizationId: string | null;
};

/**
 * Load a usable hosted source for `workspaceId` without a caller-supplied
 * source session. The immutable workspace identity (repository, ref, profile,
 * organization, placement) is derived from the workspace's roots; the caller
 * cannot override any of it.
 */
export async function loadWorkspaceSource(
  db: WorkerDb,
  ctx: TRPCContext,
  workspaceId: CloudAgentWorktreeId,
  organizationId: string | undefined,
  options?: {
    allowInteractiveOrigin?: boolean;
    /** Same-attempt delegation minted by the workspace authority for this owner and org. */
    verifiedDelegation?: VerifiedWorkspaceDelegation;
  }
): Promise<WorktreeSource> {
  if (ctx.botId !== undefined || ctx.cloudAgentAuthority !== undefined) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
  }
  const normalizedOrganizationId =
    organizationId === undefined ? undefined : canonicalOrganizationId(organizationId);
  assertHostedTenant(effectiveHostedTenant(ctx), normalizedOrganizationId);
  const delegation = options?.verifiedDelegation;
  const delegatedMembership =
    delegation !== undefined &&
    delegation.ownerId === ctx.userId &&
    sameOrganizationId(delegation.organizationId ?? undefined, normalizedOrganizationId);
  const membershipRead = settle(
    normalizedOrganizationId === undefined
      ? Promise.resolve()
      : delegatedMembership
        ? requireInteractiveSessionSso(db, normalizedOrganizationId)
        : assertOrganizationMembership(db, ctx.userId, normalizedOrganizationId)
  );
  // Start each read inside an async boundary so a synchronous query-build
  // failure becomes a rejection and cannot preempt the membership refusal.
  const workspaceRead = settle(
    (async () =>
      db
        .select({
          organizationId: cloud_agent_worktrees.organization_id,
          deletionStartedAt: cloud_agent_worktrees.deletion_started_at,
        })
        .from(cloud_agent_worktrees)
        .where(
          and(
            eq(cloud_agent_worktrees.worktree_id, workspaceId),
            eq(cloud_agent_worktrees.kilo_user_id, ctx.userId)
          )
        )
        .limit(1))()
  );
  const rootsRead = settle(
    (async () =>
      db
        .select({
          kiloSessionId: cli_sessions_v2.session_id,
          cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
          userId: cli_sessions_v2.kilo_user_id,
          organizationId: cli_sessions_v2.organization_id,
          worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
          createdOnPlatform: cli_sessions_v2.created_on_platform,
          parentSessionId: cli_sessions_v2.parent_session_id,
          cloudAgentSessionScopeId: cli_sessions_v2.cloud_agent_session_scope_id,
          gitUrl: cli_sessions_v2.git_url,
          gitBranch: cli_sessions_v2.git_branch,
          profileId: cli_sessions_v2.profile_id,
        })
        .from(cli_sessions_v2)
        .where(
          and(
            eq(cli_sessions_v2.kilo_user_id, ctx.userId),
            eq(cli_sessions_v2.cloud_agent_worktree_id, workspaceId),
            isNull(cli_sessions_v2.parent_session_id)
          )
        )
        .orderBy(asc(cli_sessions_v2.created_at), asc(cli_sessions_v2.session_id)))()
  );

  const membershipResult = await membershipRead;
  if (!membershipResult.ok) throw membershipResult.error;
  const workspaceResult = await workspaceRead;
  if (!workspaceResult.ok) throw workspaceResult.error;
  const [workspace] = workspaceResult.value;
  if (!workspace) throw workspaceUnavailable();
  if (workspace.deletionStartedAt !== null) throw workspaceDeleting();

  const rootsResult = await rootsRead;
  if (!rootsResult.ok) throw rootsResult.error;
  const roots = rootsResult.value;
  if (roots.length === 0) throw workspaceUnavailable();

  const workspaceOrganizationId = roots[0]?.organizationId ?? null;
  if (
    !sameOrganizationId(workspaceOrganizationId, normalizedOrganizationId) ||
    roots.some(root => !sameOrganizationId(root.organizationId, workspaceOrganizationId))
  ) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
  }
  if (!sameOrganizationId(workspace.organizationId, workspaceOrganizationId)) {
    throw workspaceIdentityConflict();
  }

  const candidates: OwnershipRow[] = [];
  for (const root of roots) {
    const parsed = ownershipRowSchema.safeParse(root);
    if (!parsed.success || parsed.data.parentSessionId !== null) continue;
    candidates.push(parsed.data);
  }
  const sourceRequirements: SourceRequirements = {
    organizationId: normalizedOrganizationId,
    allowedOrigins: HOSTED_WORKSPACE_SOURCE_ORIGINS,
    allowInteractiveOrigin: options?.allowInteractiveOrigin,
  };
  const SOURCE_METADATA_PREFETCH = 2;
  const prefetched = new Map<number, Promise<SettledResult<unknown>>>();
  let nextToStart = 0;
  const fillPrefetch = () => {
    while (nextToStart < candidates.length && prefetched.size < SOURCE_METADATA_PREFETCH) {
      const index = nextToStart++;
      const ownership = candidates[index];
      if (ownership === undefined) return;
      prefetched.set(index, settle(fetchSourceMetadata(ctx, ownership)));
    }
  };
  fillPrefetch();
  let source: WorktreeSource | undefined;
  for (let index = 0; index < candidates.length; index++) {
    const ownership = candidates[index];
    const pending = prefetched.get(index);
    if (ownership === undefined || pending === undefined) break;
    const rawMetadata = await pending;
    prefetched.delete(index);
    if (!rawMetadata.ok) throw rawMetadata.error;
    const candidate = buildSourceFromMetadata(
      ctx,
      ownership,
      workspaceId,
      sourceRequirements,
      rawMetadata.value
    );
    if (candidate) {
      source = candidate;
      break;
    }
    fillPrefetch();
  }
  if (!source) throw workspaceUnavailable();

  const canonicalUrl = canonicalRepositoryUrl(source.repository);
  const canonicalProfileId = roots.find(root => root.profileId !== null)?.profileId ?? null;
  const canonicalRootBranch = roots.find(root => root.gitBranch !== null)?.gitBranch ?? null;
  for (const root of roots) {
    if (root.gitUrl !== null && normalizeGitUrl(root.gitUrl) !== canonicalUrl) {
      throw workspaceIdentityConflict();
    }
    if (
      canonicalRootBranch !== null &&
      root.gitBranch !== null &&
      root.gitBranch !== canonicalRootBranch
    ) {
      throw workspaceIdentityConflict();
    }
    if (root.profileId !== null && root.profileId !== canonicalProfileId) {
      throw workspaceIdentityConflict();
    }
  }

  return source;
}

async function worktreeIntentFingerprint(
  input: WorktreeInput,
  source: WorktreeSource
): Promise<string> {
  return sha256Hex(
    JSON.stringify({
      sourceKiloSessionId: input.sourceKiloSessionId,
      sourceCloudAgentSessionId: input.sourceCloudAgentSessionId,
      organizationId: input.kilocodeOrganizationId ?? null,
      worktreeId: source.worktreeId,
      clientProvenance: input.clientProvenance,
      // Only when proposed, so operations created before this field keep their fingerprint.
      ...(input.kiloSessionId ? { kiloSessionId: input.kiloSessionId } : {}),
      ...(source.workspace.sandboxAllocation
        ? { sandboxAllocation: source.workspace.sandboxAllocation }
        : {}),
      ...(source.workspace.egressMode === 'allowlist'
        ? {
            egressMode: source.workspace.egressMode,
            egressAllowlist: source.workspace.egressAllowlist ?? [],
          }
        : {}),
      ...(source.workspace.egressAudit === true ? { egressAudit: true } : {}),
    })
  );
}

async function workspaceSessionIntentFingerprint(
  input: HostedWorkspaceSessionInput,
  source: WorktreeSource
): Promise<string> {
  return sha256Hex(
    JSON.stringify({
      workspaceId: source.worktreeId,
      organizationId: input.kilocodeOrganizationId ?? null,
      clientProvenance: input.clientProvenance,
      agent: input.agent,
      message: {
        id: input.message.id ?? null,
        prompt: input.message.prompt,
        attachments: input.message.attachments ?? null,
      },
      ...(input.kiloSessionId ? { kiloSessionId: input.kiloSessionId } : {}),
      ...(source.workspace.sandboxAllocation
        ? { sandboxAllocation: source.workspace.sandboxAllocation }
        : {}),
      ...(source.workspace.egressMode === 'allowlist'
        ? {
            egressMode: source.workspace.egressMode,
            egressAllowlist: source.workspace.egressAllowlist ?? [],
          }
        : {}),
    })
  );
}

function readOperationProgress(
  row: OperationLedgerRow,
  source: WorktreeSource,
  fingerprint: string,
  initialMessageId?: string
): OperationProgress | undefined {
  if (row.canonical_result === null) return undefined;
  const progress = operationProgressSchema.safeParse(row.canonical_result);
  if (
    !progress.success ||
    progress.data.worktreeId !== source.worktreeId ||
    progress.data.sandboxAllocation !== source.workspace.sandboxAllocation ||
    progress.data[SESSION_CREATE_INTENT_FINGERPRINT_KEY] !== fingerprint ||
    (initialMessageId !== undefined && progress.data.initialMessageId !== initialMessageId)
  ) {
    throw operationConflict();
  }
  return progress.data;
}

function resultFromProgress(progress: OperationProgress, replayed = false): WorktreeResult {
  const result = {
    cloudAgentSessionId: progress.cloudAgentSessionId,
    kiloSessionId: progress.kiloSessionId,
    worktreeId: progress.worktreeId,
  };
  return replayed ? { ...result, replayed: true } : result;
}

type WorktreeRuntimeAuthorization = (DelegatedRuntimeTokens & { seal: string }) | undefined;

/**
 * Establish whether the current caller presented modern control authority.
 * This deliberately verifies the token instead of inferring its type from an
 * untrusted decoded JWT payload.  The actual authorization is re-created for
 * each registration RPC below, which also re-checks principal and membership
 * bindings.
 */
async function requiresRuntimeAuthorization(ctx: TRPCContext): Promise<boolean> {
  // A browser worktree-chat admission already proved the account; only its handler sees it.
  if (ctx.worktreeChatAdmission !== undefined) return true;
  const secret = await readCloudAgentNextSecret(ctx.env, 'NEXTAUTH_SECRET', ctx.executionCtx).catch(
    () => null
  );
  if (!secret) {
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Authentication unavailable' });
  }
  try {
    const verified = await verifyKiloTokenForPolicy(ctx.authToken, secret, {
      audience: 'cloud-agent-next',
      mode: 'allow-legacy',
    });
    const modern =
      verified.claims.tokenPurpose !== undefined ||
      verified.claims.credentialExchange !== undefined ||
      verified.claims.runtimeAdmission !== undefined;
    if (modern && verified.claims.runtimeAdmission === undefined) {
      throw new Error('Missing runtime admission');
    }
    return modern;
  } catch {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Runtime authorization denied' });
  }
}

async function createDestinationRuntimeAuthorization(
  ctx: TRPCContext,
  progress: OperationProgress,
  organizationId: string | undefined
): Promise<WorktreeRuntimeAuthorization> {
  const admission = ctx.worktreeChatAdmission;
  if (admission !== undefined) {
    const secret = await readCloudAgentNextSecret(
      ctx.env,
      'NEXTAUTH_SECRET',
      ctx.executionCtx
    ).catch(() => null);
    if (!secret) {
      throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Authentication unavailable' });
    }
    try {
      const created = await admission.sealRuntimeAuthorization({
        secret,
        connectionString: ctx.env.HYPERDRIVE.connectionString,
        resourceId: progress.cloudAgentSessionId,
        ...(organizationId ? { organizationId } : {}),
        environment: resolveRuntimeEnvironment(ctx.env.ENVIRONMENT),
        ...runtimeAuthorizationLifetime(ctx.env),
        audienceMode: 'per-destination',
      });
      return {
        ...issuedRuntimeTokens(created.tokens),
        seal: await sealRuntimeAuthorization(created.authorization, secret),
      };
    } catch {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Runtime authorization denied' });
    }
  }
  if (!(await requiresRuntimeAuthorization(ctx))) return undefined;

  const secret = await readCloudAgentNextSecret(ctx.env, 'NEXTAUTH_SECRET', ctx.executionCtx).catch(
    () => null
  );
  if (!secret) {
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Authentication unavailable' });
  }
  try {
    const created = await createRuntimeAuthorization({
      token: ctx.authToken,
      secret,
      connectionString: ctx.env.HYPERDRIVE.connectionString,
      resourceKind: 'cloud-agent-next',
      resourceId: progress.cloudAgentSessionId,
      environment: resolveRuntimeEnvironment(ctx.env.ENVIRONMENT),
      ...runtimeAuthorizationLifetime(ctx.env),
      audienceMode: 'per-destination',
      onAdmissionRejected: reason =>
        logRuntimeAuthorizationDiagnostic(progress.cloudAgentSessionId, 'admission', reason),
      ...(organizationId ? { organizationId } : {}),
    });
    return {
      ...issuedRuntimeTokens(created.tokens),
      seal: await sealRuntimeAuthorization(created.authorization, secret),
    };
  } catch {
    // Membership, principal, and token admission can all change between a
    // lost response and a replay. Never revive a destination on stale control
    // authority.
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Runtime authorization denied' });
  }
}

async function assertNewDestinationRuntimeAdmission(ctx: TRPCContext): Promise<void> {
  await requiresRuntimeAuthorization(ctx);
}

/**
 * A source on a retired runtime, including a legacy shared sandbox, never loads
 * (`loadSourceMetadata`), so the sandbox needs no check here.
 */
function allowsSubagentSessionsForWorktree(source: WorktreeSource): boolean {
  return source.metadata.allowSubagentSessions === true;
}

function sourceWorktreeBranchName(source: WorktreeSource): string {
  return (
    source.workspace.observedBranchName ??
    source.workspace.branchName ??
    source.repository.upstreamBranch ??
    `session/${source.worktreeId}`
  );
}

function buildRegistrationInput(
  source: WorktreeSource,
  ctx: TRPCContext,
  progress: OperationProgress,
  runtimeAuthorization: WorktreeRuntimeAuthorization,
  agentOverride?: SiblingAgentSelection,
  continuation?: boolean
): Parameters<ReturnType<typeof getSandboxSessionStub>['registerSessionFromMetadata']>[0] {
  const repository = { ...source.repository };
  if ('token' in repository) delete repository.token;

  const workspace = { ...source.workspace };
  workspace.branchName = sourceWorktreeBranchName(source);

  const baseAgent = source.metadata.agent;
  if (!baseAgent) throw operationConflict();
  const agent: typeof baseAgent = agentOverride
    ? {
        mode: agentOverride.mode,
        model: agentOverride.model,
        ...(agentOverride.variant !== undefined ? { variant: agentOverride.variant } : {}),
        ...(baseAgent.appendSystemPrompt !== undefined
          ? { appendSystemPrompt: baseAgent.appendSystemPrompt }
          : {}),
      }
    : baseAgent;

  const now = Date.now();
  // Explicit field list: a sibling session inherits route/agent/profile but not
  // the parent's callback, clone source, devcontainer runtime or initial
  // message. Siblings reuse their workspace's exclusive sandbox, never another workspace's.
  const metadata: SessionMetadata = {
    metadataSchemaVersion: 2,
    ...(ctx.cloudAgentAuthority
      ? { parentCloudAgentSessionId: ctx.cloudAgentAuthority.parentSessionId }
      : {}),
    allowSubagentSessions:
      allowsSubagentSessionsForWorktree(source) && runtimeAuthorization !== undefined,
    identity: { ...source.metadata.identity, sessionId: progress.cloudAgentSessionId },
    // A sibling never inherits its source's runtime tokens.
    auth: {
      kiloSessionId: progress.kiloSessionId,
      ...(runtimeAuthorization
        ? issuedRuntimeTokenAuth(runtimeAuthorization)
        : { kilocodeToken: ctx.authToken }),
    },
    agent,
    repository,
    ...(source.metadata.profile ? { profile: source.metadata.profile } : {}),
    ...(source.metadata.environment ? { environment: source.metadata.environment } : {}),
    ...(source.metadata.hostedGitHubRepositories
      ? { hostedGitHubRepositories: source.metadata.hostedGitHubRepositories }
      : {}),
    ...(source.metadata.finalization ? { finalization: source.metadata.finalization } : {}),
    workspace,
    ...(continuation ? { continuation: true as const } : {}),
    lifecycle: { version: now, timestamp: now },
  };

  return {
    metadata,
    sandboxSelection: buildControlPlaneSandboxSelection(metadata, ctx.env, workspace.sandboxId),
    ...(runtimeAuthorization ? { runtimeAuthorizationSeal: runtimeAuthorization.seal } : {}),
  };
}

async function assertDestinationRuntimeAuthorizationActive(
  ctx: TRPCContext,
  sessionId: string,
  preissued = false
): Promise<void> {
  if (!preissued && !(await requiresRuntimeAuthorization(ctx))) return;
  const status = await getSandboxSessionStub(
    ctx.env,
    ctx.userId,
    sessionId
  ).getRuntimeAuthorizationStatus();
  if (status.state !== 'active') {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Runtime authorization denied' });
  }
}

function assertRegisteredMetadata(
  rawMetadata: unknown,
  source: WorktreeSource,
  progress: OperationProgress
): void {
  const parsed = CurrentSessionMetadataSchema.safeParse(rawMetadata);
  if (!parsed.success) throw operationConflict();

  const metadata = parsed.data;
  const workspace = metadata.workspace;
  if (
    metadata.identity.sessionId !== progress.cloudAgentSessionId ||
    metadata.identity.userId !== source.metadata.identity.userId ||
    !sameOrganizationId(metadata.identity.orgId, source.metadata.identity.orgId) ||
    metadata.identity.createdOnPlatform !== source.metadata.identity.createdOnPlatform ||
    metadata.auth.kiloSessionId !== progress.kiloSessionId ||
    !workspace ||
    workspace.worktreeId !== source.worktreeId ||
    workspace.workspacePath !== source.workspace.workspacePath ||
    workspace.sandboxId !== source.workspace.sandboxId ||
    workspace.sandboxProvider !== source.workspace.sandboxProvider ||
    workspace.sandboxAllocation !== source.workspace.sandboxAllocation ||
    (workspace.egressMode ?? 'unrestricted') !== (source.workspace.egressMode ?? 'unrestricted') ||
    (workspace.egressAudit ?? false) !== (source.workspace.egressAudit ?? false) ||
    JSON.stringify(workspace.egressAllowlist ?? []) !==
      JSON.stringify(source.workspace.egressAllowlist ?? []) ||
    !sameSandboxProviderBinding(
      getSandboxProviderBinding(metadata),
      getSandboxProviderBinding(source.metadata)
    ) ||
    workspace.branchName !== sourceWorktreeBranchName(source) ||
    !sameHostedGitHubRepositories(
      metadata.hostedGitHubRepositories,
      source.metadata.hostedGitHubRepositories
    ) ||
    (source.metadata.hostedGitHubRepositories !== undefined &&
      workspace.generatedBranchName !== source.workspace.generatedBranchName) ||
    JSON.stringify(workspace.sandboxRoute) !== JSON.stringify(source.workspace.sandboxRoute) ||
    workspace.sandboxKind !== source.workspace.sandboxKind ||
    !metadata.repository ||
    canonicalRepositoryUrl(metadata.repository) !== canonicalRepositoryUrl(source.repository) ||
    (source.repository.type === 'github' &&
      (metadata.repository.type !== 'github' ||
        metadata.repository.githubIntegrationId !== source.repository.githubIntegrationId ||
        metadata.repository.allowUserAuthorization !== source.repository.allowUserAuthorization ||
        (metadata.repository.githubAccessPurpose ?? 'workflow') !==
          (source.repository.githubAccessPurpose ?? 'workflow'))) ||
    metadata.repository.upstreamBranch !== source.repository.upstreamBranch
  ) {
    throw operationConflict();
  }
}

async function markPending(db: WorkerDb, rowId: string): Promise<void> {
  const startedAt = Date.now();
  try {
    const row = await markReconcilePending(db, { rowId });
    logControlDiagnostic('worktree_chat_reconciliation', {
      operationRowId: rowId,
      result: row?.status === 'reconcile_pending' ? 'pending' : 'not_pending',
      durationMs: Date.now() - startedAt,
    });
  } catch {
    logControlDiagnostic(
      'worktree_chat_reconciliation',
      {
        operationRowId: rowId,
        result: 'mark_failed',
        stage: 'reconciliation_mark',
        durationMs: Date.now() - startedAt,
      },
      'warn'
    );
    return;
  }
}

async function createOwnershipRow(
  db: WorkerDb,
  rowId: string,
  source: WorktreeSource,
  ctx: TRPCContext,
  progress: OperationProgress,
  options: Pick<SiblingCreateOptions, 'clone' | 'title'>
): Promise<void> {
  const startedAt = Date.now();
  const diagnostic = {
    operationRowId: rowId,
    worktreeId: source.worktreeId,
    sourceCloudAgentSessionId: source.ownership.cloudAgentSessionId,
    sourceKiloSessionId: source.ownership.kiloSessionId,
    cloudAgentSessionId: progress.cloudAgentSessionId,
    kiloSessionId: progress.kiloSessionId,
  };
  const cloneFromKiloSessionId = options.clone?.cloneFromKiloSessionId;
  let response: unknown;
  try {
    response = await sessionIngest(ctx.env, ctx.executionCtx).createSessionForCloudAgent({
      sessionId: progress.kiloSessionId,
      kiloUserId: ctx.userId,
      cloudAgentSessionId: progress.cloudAgentSessionId,
      cloudAgentWorktreeId: source.worktreeId,
      cloudAgentWorktreeLocation: {
        sandboxId: source.workspace.sandboxId,
        provider: cloudAgentWorktreeProvider(source.workspace.sandboxProvider),
      },
      organizationId: source.ownership.organizationId ?? undefined,
      createdOnPlatform: source.ownership.createdOnPlatform,
      profileId: source.ownership.profileId ?? undefined,
      title: options.title ?? formatDefaultSessionTitle(),
      gitUrl: source.ownership.gitUrl ?? canonicalRepositoryUrl(source.repository),
      ...(cloneFromKiloSessionId ? { cloneFromKiloSessionId } : {}),
    });
  } catch (error) {
    if (error instanceof Error && error.message === WORKTREE_DELETING_INGEST_CODE) {
      response = { status: 'rejected', code: WORKTREE_DELETING_INGEST_CODE };
    } else {
      logControlDiagnostic(
        'worktree_chat_result',
        {
          ...diagnostic,
          result: 'reconciliation_pending',
          stage: 'ownership',
          reason: 'ownership_outcome_unknown',
          durationMs: Date.now() - startedAt,
        },
        'warn'
      );
      await markPending(db, rowId);
      throw error;
    }
  }

  const parsed = ingestResultSchema.safeParse(response);
  if (!parsed.success || parsed.data.status === 'in_progress') {
    logControlDiagnostic(
      'worktree_chat_result',
      {
        ...diagnostic,
        result: 'reconciliation_pending',
        stage: 'ownership',
        reason: parsed.success ? 'ownership_in_progress' : 'ownership_response_invalid',
        durationMs: Date.now() - startedAt,
      },
      'warn'
    );
    await markPending(db, rowId);
    throw creationInProgress();
  }
  if (parsed.data.status === 'rejected') {
    try {
      const settlement = await settleOperation(db, {
        rowId,
        status: 'failed',
        outcomeCode: 'ownership_row_rejected',
      });
      logControlDiagnostic('worktree_chat_settlement', {
        ...diagnostic,
        requestedStatus: 'failed',
        outcomeCode: 'ownership_row_rejected',
        settled: settlement.settled,
        durationMs: Date.now() - startedAt,
      });
    } catch (error) {
      logControlDiagnostic(
        'worktree_chat_settlement',
        {
          ...diagnostic,
          result: 'failed',
          stage: 'ownership_settlement',
          durationMs: Date.now() - startedAt,
        },
        'warn'
      );
      throw error;
    }
    logControlDiagnostic(
      'worktree_chat_result',
      {
        ...diagnostic,
        result: 'rejected',
        stage: 'ownership',
        reason: 'ownership_row_rejected',
        durationMs: Date.now() - startedAt,
      },
      'warn'
    );
    if (parsed.data.code === WORKTREE_DELETING_INGEST_CODE) throw workspaceDeleting();
    throw creationFailed();
  }
  if (
    parsed.data.clone.sessionId !== progress.kiloSessionId ||
    // A non-clone sibling destination is empty (`copiedItemCount === 0`). A
    // clone-only sibling legitimately copies items, so any non-negative count is
    // accepted.
    (!cloneFromKiloSessionId && parsed.data.clone.copiedItemCount !== 0)
  ) {
    logControlDiagnostic(
      'worktree_chat_result',
      {
        ...diagnostic,
        result: 'reconciliation_pending',
        stage: 'ownership',
        reason: 'ownership_result_mismatch',
        durationMs: Date.now() - startedAt,
      },
      'warn'
    );
    await markPending(db, rowId);
    throw creationInProgress();
  }
}

async function completeOperation(
  db: WorkerDb,
  rowId: string,
  progress: OperationProgress
): Promise<void> {
  const startedAt = Date.now();
  const diagnostic = {
    operationRowId: rowId,
    worktreeId: progress.worktreeId,
    cloudAgentSessionId: progress.cloudAgentSessionId,
    kiloSessionId: progress.kiloSessionId,
  };
  logControlDiagnostic('worktree_chat_settlement', {
    ...diagnostic,
    requestedStatus: 'completed',
    result: 'started',
  });
  try {
    const settlement = await settleOperation(db, {
      rowId,
      status: 'completed',
      outcomeCode: 'ok',
      canonicalResult: resultFromProgress(progress),
    });
    logControlDiagnostic('worktree_chat_settlement', {
      ...diagnostic,
      requestedStatus: 'completed',
      outcomeCode: 'ok',
      settled: settlement.settled,
      durationMs: Date.now() - startedAt,
    });
    if (!settlement.settled) throw creationInProgress();
  } catch (error) {
    logControlDiagnostic(
      'worktree_chat_result',
      {
        ...diagnostic,
        result: 'reconciliation_pending',
        stage: 'completion_settlement',
        durationMs: Date.now() - startedAt,
      },
      'warn'
    );
    await markPending(db, rowId);
    throw error;
  }
}

function isAmbiguousRegistrationFailure(error: unknown): boolean {
  return (
    error instanceof Error &&
    'retryable' in error &&
    error.retryable === true &&
    !('overloaded' in error && error.overloaded === true)
  );
}

async function registerWorktreeSession(
  db: WorkerDb,
  rowId: string,
  source: WorktreeSource,
  ctx: TRPCContext,
  progress: OperationProgress,
  options?: Pick<SiblingCreateOptions, 'agent' | 'initialTurn' | 'continuation' | 'clone'>,
  preissuedRuntimeAuthorization?: WorktreeRuntimeAuthorization
): Promise<void> {
  const startedAt = Date.now();
  const diagnostic = {
    operationRowId: rowId,
    worktreeId: source.worktreeId,
    sourceCloudAgentSessionId: source.ownership.cloudAgentSessionId,
    sourceKiloSessionId: source.ownership.kiloSessionId,
    cloudAgentSessionId: progress.cloudAgentSessionId,
    kiloSessionId: progress.kiloSessionId,
  };
  let response: unknown;

  const destinationStub = getSandboxSessionStub(ctx.env, ctx.userId, progress.cloudAgentSessionId);
  try {
    const initialCommands = await getSandboxSessionStub(
      ctx.env,
      ctx.userId,
      source.ownership.cloudAgentSessionId
    )
      .getAvailableCommands()
      .catch(() => {
        logControlDiagnostic(
          'worktree_chat_command_catalog',
          { ...diagnostic, result: 'unavailable', reason: 'source_catalog_read_failed' },
          'warn'
        );
        return undefined;
      });
    const runtimeAuthorization =
      preissuedRuntimeAuthorization ??
      (await createDestinationRuntimeAuthorization(
        ctx,
        progress,
        source.ownership.organizationId ?? undefined
      ));
    response = await destinationStub.registerSessionFromMetadata({
      ...buildRegistrationInput(
        source,
        ctx,
        progress,
        runtimeAuthorization,
        options?.agent,
        options?.continuation
      ),
      initialCommands,
    });
  } catch (error) {
    const recovered = isAmbiguousRegistrationFailure(error)
      ? await readSessionMetadata(destinationStub).catch(() => null)
      : null;
    if (recovered) {
      try {
        assertRegisteredMetadata(recovered, source, progress);
        await assertDestinationRuntimeAuthorizationActive(
          ctx,
          progress.cloudAgentSessionId,
          preissuedRuntimeAuthorization !== undefined
        );
      } catch (recoveryError) {
        await markPending(db, rowId);
        throw recoveryError;
      }
      logControlDiagnostic('worktree_chat_reconciliation', {
        ...diagnostic,
        result: 'registration_recovered',
        durationMs: Date.now() - startedAt,
      });
      response = { success: true };
    } else {
      logControlDiagnostic(
        'worktree_chat_result',
        {
          ...diagnostic,
          result: 'reconciliation_pending',
          stage: 'registration',
          reason: 'registration_outcome_unknown',
          durationMs: Date.now() - startedAt,
        },
        'warn'
      );
      await markPending(db, rowId);
      throw error;
    }
  }

  const result = registrationResultSchema.safeParse(response);
  if (!result.success) {
    logControlDiagnostic(
      'worktree_chat_result',
      {
        ...diagnostic,
        result: 'reconciliation_pending',
        stage: 'registration',
        reason: 'registration_response_invalid',
        durationMs: Date.now() - startedAt,
      },
      'warn'
    );
    await markPending(db, rowId);
    throw creationInProgress();
  }
  if (!result.data.success) {
    try {
      const cloneFromKiloSessionId = options?.clone?.cloneFromKiloSessionId;
      await sessionIngest(ctx.env, ctx.executionCtx).deleteSessionForCloudAgent({
        sessionId: progress.kiloSessionId,
        kiloUserId: ctx.userId,
        // A clone destination is not empty, so `onlyIfEmpty` would leave it
        // orphaned. Match the root owner and delete by the clone source instead.
        ...(cloneFromKiloSessionId
          ? { cloneSourceSessionId: cloneFromKiloSessionId }
          : { onlyIfEmpty: true }),
      });
    } catch (error) {
      logControlDiagnostic(
        'worktree_chat_result',
        {
          ...diagnostic,
          result: 'reconciliation_pending',
          stage: 'registration_cleanup',
          durationMs: Date.now() - startedAt,
        },
        'warn'
      );
      await markPending(db, rowId);
      throw error;
    }
    try {
      const settlement = await settleOperation(db, {
        rowId,
        status: 'failed',
        outcomeCode: 'registration_rejected',
      });
      logControlDiagnostic('worktree_chat_settlement', {
        ...diagnostic,
        requestedStatus: 'failed',
        outcomeCode: 'registration_rejected',
        settled: settlement.settled,
        durationMs: Date.now() - startedAt,
      });
    } catch (error) {
      logControlDiagnostic(
        'worktree_chat_settlement',
        {
          ...diagnostic,
          result: 'failed',
          stage: 'registration_settlement',
          durationMs: Date.now() - startedAt,
        },
        'warn'
      );
      throw error;
    }
    logControlDiagnostic(
      'worktree_chat_result',
      {
        ...diagnostic,
        result: 'rejected',
        stage: 'registration',
        reason: 'registration_rejected',
        rejectionReason: result.data.rejectionReason,
        durationMs: Date.now() - startedAt,
      },
      'warn'
    );
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: WORKTREE_CHAT_REGISTRATION_FAILED_MESSAGE,
    });
  }

  if (options?.initialTurn) {
    try {
      await options.initialTurn.deliver(progress, rowId);
    } catch (error) {
      logControlDiagnostic(
        'worktree_chat_result',
        {
          ...diagnostic,
          result: 'reconciliation_pending',
          stage: 'initial_turn',
          durationMs: Date.now() - startedAt,
        },
        'warn'
      );
      await markPending(db, rowId);
      throw error;
    }
  }

  await completeOperation(db, rowId, progress);
}

async function executeWorktreeCreate(
  db: WorkerDb,
  row: OperationLedgerRow,
  source: WorktreeSource,
  ctx: TRPCContext,
  options: SiblingCreateOptions,
  preissuedRuntimeAuthorization?: WorktreeRuntimeAuthorization
): Promise<OperationProgress> {
  const startedAt = Date.now();
  if (preissuedRuntimeAuthorization === undefined) {
    await assertNewDestinationRuntimeAdmission(ctx);
  }
  const progress = operationProgressSchema.parse({
    cloudAgentSessionId: options.requestedCloudAgentSessionId ?? generateSessionId(),
    kiloSessionId: options.requestedKiloSessionId ?? generateKiloSessionId(),
    worktreeId: source.worktreeId,
    [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: options.fingerprint,
    ...(options.initialTurn ? { initialMessageId: options.initialTurn.messageId } : {}),
    ...(source.workspace.sandboxAllocation
      ? { sandboxAllocation: source.workspace.sandboxAllocation }
      : {}),
  });
  const diagnostic = {
    operationRowId: row.id,
    worktreeId: source.worktreeId,
    sourceCloudAgentSessionId: source.ownership.cloudAgentSessionId,
    sourceKiloSessionId: source.ownership.kiloSessionId,
    cloudAgentSessionId: progress.cloudAgentSessionId,
    kiloSessionId: progress.kiloSessionId,
  };
  try {
    const recorded = await recordOperationProgress(db, row.id, progress);
    if (!recorded) throw creationInProgress();
  } catch (error) {
    logControlDiagnostic(
      'worktree_chat_result',
      {
        ...diagnostic,
        result: 'reconciliation_pending',
        stage: 'progress_recording',
        durationMs: Date.now() - startedAt,
      },
      'warn'
    );
    throw error;
  }
  logControlDiagnostic('worktree_chat_progress', {
    ...diagnostic,
    result: 'recorded',
    durationMs: Date.now() - startedAt,
  });
  await createOwnershipRow(db, row.id, source, ctx, progress, options);
  await registerWorktreeSession(
    db,
    row.id,
    source,
    ctx,
    progress,
    options,
    preissuedRuntimeAuthorization
  );
  logControlDiagnostic('worktree_chat_result', {
    ...diagnostic,
    result: 'new',
    durationMs: Date.now() - startedAt,
  });
  return progress;
}

async function reconcileWorktreeCreate(
  db: WorkerDb,
  row: OperationLedgerRow,
  source: WorktreeSource,
  ctx: TRPCContext,
  progress: OperationProgress | undefined,
  options: SiblingCreateOptions,
  preissuedRuntimeAuthorization?: WorktreeRuntimeAuthorization
): Promise<OperationProgress> {
  const startedAt = Date.now();
  const diagnostic = {
    operationRowId: row.id,
    worktreeId: source.worktreeId,
    sourceCloudAgentSessionId: source.ownership.cloudAgentSessionId,
    sourceKiloSessionId: source.ownership.kiloSessionId,
    cloudAgentSessionId: progress?.cloudAgentSessionId,
    kiloSessionId: progress?.kiloSessionId,
  };
  logControlDiagnostic('worktree_chat_reconciliation', {
    ...diagnostic,
    result: progress ? 'started' : 'no_progress',
  });
  if (!progress) {
    return executeWorktreeCreate(db, row, source, ctx, options, preissuedRuntimeAuthorization);
  }

  const existingMetadata = await getSandboxSessionStub(
    ctx.env,
    ctx.userId,
    progress.cloudAgentSessionId
  )
    .getMetadata()
    .catch(error => {
      logControlDiagnostic(
        'worktree_chat_reconciliation',
        {
          ...diagnostic,
          result: 'failed',
          stage: 'reconciliation_metadata_read',
          durationMs: Date.now() - startedAt,
        },
        'warn'
      );
      throw error;
    });
  if (existingMetadata) {
    try {
      assertRegisteredMetadata(existingMetadata, source, progress);
    } catch (error) {
      logControlDiagnostic(
        'worktree_chat_result',
        {
          ...diagnostic,
          result: 'rejected',
          stage: 'reconciliation_metadata',
          durationMs: Date.now() - startedAt,
        },
        'warn'
      );
      throw error;
    }
    await assertDestinationRuntimeAuthorizationActive(
      ctx,
      progress.cloudAgentSessionId,
      preissuedRuntimeAuthorization !== undefined
    );
  } else if (preissuedRuntimeAuthorization === undefined) {
    await assertNewDestinationRuntimeAdmission(ctx);
  }

  const ownership = await findOwnershipRow(
    db,
    ctx.userId,
    progress.kiloSessionId,
    progress.cloudAgentSessionId
  ).catch(error => {
    logControlDiagnostic(
      'worktree_chat_reconciliation',
      {
        ...diagnostic,
        result: 'failed',
        stage: 'reconciliation_ownership_read',
        durationMs: Date.now() - startedAt,
      },
      'warn'
    );
    throw error;
  });
  logControlDiagnostic('worktree_chat_reconciliation', {
    ...diagnostic,
    result: 'observed',
    hasRegisteredMetadata: Boolean(existingMetadata),
    hasOwnership: Boolean(ownership),
    durationMs: Date.now() - startedAt,
  });
  if (ownership) {
    if (
      !sameOrganizationId(ownership.organizationId, source.ownership.organizationId) ||
      ownership.worktreeId !== source.worktreeId ||
      ownership.parentSessionId !== null ||
      ownership.cloudAgentSessionScopeId !== progress.cloudAgentSessionId
    ) {
      logControlDiagnostic(
        'worktree_chat_result',
        {
          ...diagnostic,
          result: 'rejected',
          stage: 'reconciliation_ownership',
          durationMs: Date.now() - startedAt,
        },
        'warn'
      );
      throw operationConflict();
    }
  } else {
    await createOwnershipRow(db, row.id, source, ctx, progress, options);
  }

  if (existingMetadata) {
    if (options.initialTurn) {
      try {
        await options.initialTurn.deliver(progress, row.id);
      } catch (error) {
        logControlDiagnostic(
          'worktree_chat_result',
          {
            ...diagnostic,
            result: 'reconciliation_pending',
            stage: 'initial_turn',
            durationMs: Date.now() - startedAt,
          },
          'warn'
        );
        await markPending(db, row.id);
        throw error;
      }
    }
    await completeOperation(db, row.id, progress);
  } else {
    await registerWorktreeSession(
      db,
      row.id,
      source,
      ctx,
      progress,
      options,
      preissuedRuntimeAuthorization
    );
  }

  logControlDiagnostic('worktree_chat_result', {
    ...diagnostic,
    result: 'replayed',
    durationMs: Date.now() - startedAt,
  });
  return progress;
}

export type SiblingCreateRun = {
  db: WorkerDb;
  ctx: TRPCContext;
  source: WorktreeSource;
  intent: 'create_worktree_chat' | 'create_workspace_session' | 'continue_workspace_session';
  operationKey: string;
  organizationId: string | undefined;
  options: SiblingCreateOptions;
  sourceSession?: { kiloSessionId: string; cloudAgentSessionId: string };
  /**
   * Server-minted runtime authorization for a sibling created outside a user
   * request, such as a child-completion callback. Skips control-token
   * re-authorization and uses the supplied authorization directly.
   */
  preissuedRuntimeAuthorization?: WorktreeRuntimeAuthorization;
  mapProgress: (
    progress: OperationProgress,
    replayed: boolean
  ) => WorktreeResult | HostedWorkspaceSessionResult;
};

export async function runSiblingCreate(
  run: SiblingCreateRun
): Promise<WorktreeResult | HostedWorkspaceSessionResult> {
  const { db, ctx, source, intent, operationKey, organizationId } = run;
  const hostedGitHubRepositories = source.metadata.hostedGitHubRepositories;
  const options =
    hostedGitHubRepositories === undefined
      ? run.options
      : {
          ...run.options,
          fingerprint: await sha256Hex(
            JSON.stringify({
              fingerprint: run.options.fingerprint,
              hostedGitHubRepositories,
              generatedBranchName: source.workspace.generatedBranchName,
            })
          ),
        };
  const preissuedRuntimeAuthorization = run.preissuedRuntimeAuthorization;
  const startedAt = Date.now();
  const admission = await admitOperation(db, {
    userId: ctx.userId,
    orgId: organizationId,
    domain: 'session',
    intent,
    operationKey,
    resourceKey: source.worktreeId,
    taxonomy: 'safe-retry',
    leaseSeconds: WORKTREE_CREATE_LEDGER_LEASE_SECONDS,
  }).catch(error => {
    logControlDiagnostic(
      'worktree_chat_admission',
      {
        operationKey,
        intent,
        worktreeId: source.worktreeId,
        sourceCloudAgentSessionId: run.sourceSession?.cloudAgentSessionId,
        sourceKiloSessionId: run.sourceSession?.kiloSessionId,
        result: 'failed',
        stage: 'admission',
        durationMs: Date.now() - startedAt,
      },
      'warn'
    );
    throw error;
  });
  // A row admitted in another organization scope belongs to a different
  // operation, so it is refused before any stored state is honored.
  if (admission.admission === 'organization_mismatch') {
    logControlDiagnostic(
      'worktree_chat_result',
      {
        operationKey,
        intent,
        worktreeId: source.worktreeId,
        sourceCloudAgentSessionId: run.sourceSession?.cloudAgentSessionId,
        sourceKiloSessionId: run.sourceSession?.kiloSessionId,
        result: 'rejected',
        stage: 'operation_identity',
        durationMs: Date.now() - startedAt,
      },
      'warn'
    );
    throw operationConflict();
  }
  const diagnostic = {
    operationKey,
    operationRowId: admission.row.id,
    intent,
    worktreeId: source.worktreeId,
    sourceCloudAgentSessionId: run.sourceSession?.cloudAgentSessionId,
    sourceKiloSessionId: run.sourceSession?.kiloSessionId,
    admission: admission.admission,
  };
  logControlDiagnostic('worktree_chat_admission', {
    ...diagnostic,
    durationMs: Date.now() - startedAt,
  });

  let progress: OperationProgress | undefined;
  try {
    assertSessionOperationIdentity(admission.row, {
      userId: ctx.userId,
      intent,
      organizationId,
      resourceKey: source.worktreeId,
    });
    progress = readOperationProgress(
      admission.row,
      source,
      options.fingerprint,
      options.initialTurn?.requestedMessageId
    );
  } catch (error) {
    logControlDiagnostic(
      'worktree_chat_result',
      {
        ...diagnostic,
        result: 'rejected',
        stage: 'operation_identity',
        durationMs: Date.now() - startedAt,
      },
      'warn'
    );
    throw error;
  }
  const resultDiagnostic = {
    ...diagnostic,
    cloudAgentSessionId: progress?.cloudAgentSessionId,
    kiloSessionId: progress?.kiloSessionId,
  };

  switch (admission.admission) {
    case 'admitted':
      if (progress) {
        logControlDiagnostic(
          'worktree_chat_result',
          {
            ...resultDiagnostic,
            result: 'rejected',
            stage: 'admission',
            reason: 'unexpected_progress',
            durationMs: Date.now() - startedAt,
          },
          'warn'
        );
        throw operationConflict();
      }
      return run.mapProgress(
        await executeWorktreeCreate(
          db,
          admission.row,
          source,
          ctx,
          options,
          preissuedRuntimeAuthorization
        ),
        false
      );
    case 'duplicate_settled':
      if (admission.row.status !== 'completed' || !progress) {
        logControlDiagnostic(
          'worktree_chat_result',
          {
            ...resultDiagnostic,
            result: 'rejected',
            stage: 'replay',
            reason: 'settled_result_unavailable',
            durationMs: Date.now() - startedAt,
          },
          'warn'
        );
        throw creationFailed();
      }
      logControlDiagnostic('worktree_chat_result', {
        ...resultDiagnostic,
        result: 'replayed',
        durationMs: Date.now() - startedAt,
      });
      return run.mapProgress(progress, true);
    case 'duplicate_in_flight':
    case 'duplicate_reconcile_in_progress':
      logControlDiagnostic('worktree_chat_result', {
        ...resultDiagnostic,
        result: 'reconciliation_pending',
        stage: 'admission',
        durationMs: Date.now() - startedAt,
      });
      throw creationInProgress();
    case 'takeover':
    case 'duplicate_reconcile_pending':
      return run.mapProgress(
        await reconcileWorktreeCreate(
          db,
          admission.row,
          source,
          ctx,
          progress,
          options,
          preissuedRuntimeAuthorization
        ),
        true
      );
  }
}

function hostedResultFromProgress(
  progress: OperationProgress,
  replayed: boolean
): HostedWorkspaceSessionResult {
  if (!progress.initialMessageId) throw creationInProgress();
  return {
    workspaceId: progress.worktreeId,
    cloudAgentSessionId: progress.cloudAgentSessionId,
    kiloSessionId: progress.kiloSessionId,
    messageId: progress.initialMessageId,
    ...(replayed ? { replayed: true } : {}),
  };
}

async function initialTurnState(
  ctx: TRPCContext,
  progress: OperationProgress,
  messageId: string
): Promise<'admitted' | 'missing' | 'failed'> {
  const result: MessageResultRPCResponse = await getSandboxSessionStub(
    ctx.env,
    ctx.userId,
    progress.cloudAgentSessionId
  ).getMessageResult(messageId);
  if (result.type === 'state-invalid') throw creationInProgress();
  if (result.type !== 'found') return 'missing';
  return classifyStoredInitialTurn(result.result).type === 'terminal-failure'
    ? 'failed'
    : 'admitted';
}

function rpcErrorCode(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isNonRetryableInitialTurnFailure(error: unknown): boolean {
  if (!(error instanceof TRPCError)) return false;
  const code = String(error.code);
  return (
    code === 'BAD_REQUEST' ||
    code === 'FORBIDDEN' ||
    code === 'UNAUTHORIZED' ||
    code === 'NOT_FOUND' ||
    code === 'PAYMENT_REQUIRED' ||
    code === 'TOO_MANY_REQUESTS'
  );
}

async function discardUnadmittedSibling(
  ctx: TRPCContext,
  progress: OperationProgress,
  organizationId: string | undefined
): Promise<void> {
  const startedAt = Date.now();
  try {
    await sessionIngest(ctx.env, ctx.executionCtx).deleteHostedWorkspaceSession({
      kiloUserId: ctx.userId,
      workspaceId: progress.worktreeId,
      sessionId: progress.kiloSessionId,
      cloudAgentSessionId: progress.cloudAgentSessionId,
      ...(organizationId ? { organizationId } : {}),
    });
  } catch (error) {
    // Keep the only remaining root instead of leaving the workspace rootless.
    if (rpcErrorCode(error).includes(WORKSPACE_REQUIRES_ROOT_SESSION)) return;
    throw error;
  }
  try {
    const result = await getSandboxSessionStub(
      ctx.env,
      ctx.userId,
      progress.cloudAgentSessionId
    ).deleteSession();
    if (result === 'revocation-pending') {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'bot_runtime_revocation_pending',
      });
    }
  } catch (error) {
    logControlDiagnostic(
      'worktree_chat_result',
      {
        worktreeId: progress.worktreeId,
        cloudAgentSessionId: progress.cloudAgentSessionId,
        kiloSessionId: progress.kiloSessionId,
        result: 'reconciliation_pending',
        stage: 'initial_turn_cleanup',
        durationMs: Date.now() - startedAt,
      },
      'warn'
    );
    throw error;
  }
}

const createWorktreeChatHandler = cloudAgentManagedProcedure
  .input(CreateWorktreeChatInput)
  .output(CreateWorktreeChatOutput)
  .mutation(async ({ input, ctx }) => {
    const admission = ctx.worktreeChatAdmission;
    if (admission !== undefined) {
      if (
        admission.userId !== ctx.userId ||
        !sameOrganizationId(admission.organizationId, input.kilocodeOrganizationId)
      ) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
      }
      // Re-read the account before the first write: a block or pepper rotation after admission
      // must refuse here instead of leaving a session without its runtime authorization.
      try {
        await admission.assertStillAdmitted({
          connectionString: ctx.env.HYPERDRIVE.connectionString,
        });
      } catch {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Runtime authorization denied' });
      }
      // The destination seal needs the signing secret. Require it before the create writes a
      // session; the later seal read stays as the authority for the actual signing.
      const signingSecret = await readCloudAgentNextSecret(
        ctx.env,
        'NEXTAUTH_SECRET',
        ctx.executionCtx
      ).catch(() => null);
      if (!signingSecret) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Authentication unavailable',
        });
      }
    }
    const db = getPgDb(ctx.env);
    const source = await loadWorktreeSource(db, ctx, input);
    const sourceFingerprint = await worktreeIntentFingerprint(input, source);
    const authority = ctx.cloudAgentAuthority;
    const fingerprint = authority
      ? await sha256Hex(`${sourceFingerprint}:${authority.parentSessionId}`)
      : sourceFingerprint;
    const authorization = authority
      ? await (async () => {
          const hex = await sha256Hex(
            `child-chat:${ctx.userId}:${authority.parentSessionId}:${input.operationKey}`
          );
          const chatSessionId = `${CONTROL_PLANE_SESSION_PREFIX}${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
          const runtimeAuthorization = await getWorkspaceStub(
            ctx.env,
            ctx.userId,
            authority.parentSessionId
          ).authorizeChildChat({
            authority,
            childSessionId: input.sourceCloudAgentSessionId,
            chatSessionId,
          });
          return { chatSessionId, runtimeAuthorization };
        })()
      : undefined;
    const result = CreateWorktreeChatOutput.parse(
      await runSiblingCreate({
        db,
        ctx,
        source,
        intent: 'create_worktree_chat',
        operationKey: input.operationKey,
        organizationId: input.kilocodeOrganizationId,
        options: {
          fingerprint,
          requestedKiloSessionId: input.kiloSessionId,
          requestedCloudAgentSessionId: authorization?.chatSessionId,
        },
        preissuedRuntimeAuthorization: authorization?.runtimeAuthorization,
        sourceSession: {
          kiloSessionId: input.sourceKiloSessionId,
          cloudAgentSessionId: input.sourceCloudAgentSessionId,
        },
        mapProgress: (progress, replayed) => resultFromProgress(progress, replayed),
      })
    );
    if (authority) {
      try {
        await getWorkspaceStub(ctx.env, ctx.userId, authority.parentSessionId).recordChild({
          cloudAgentSessionId: result.cloudAgentSessionId,
          worktreeId: result.worktreeId,
        });
      } catch {
        logControlDiagnostic(
          'worktree_chat_child_registry_write_failed',
          { cloudAgentSessionId: result.cloudAgentSessionId, worktreeId: result.worktreeId },
          'warn'
        );
      }
    }
    return result;
  });

const createHostedWorkspaceSessionHandler = protectedProcedure
  .input(CreateHostedWorkspaceSessionInput)
  .output(CreateHostedWorkspaceSessionOutput)
  .mutation(async ({ input, ctx }) => {
    const db = getPgDb(ctx.env);
    const source = await loadWorkspaceSource(
      db,
      ctx,
      input.workspaceId,
      input.kilocodeOrganizationId
    );
    assertModeAvailableForProfile(input.agent.mode, source.metadata.profile ?? {}, false);
    const requestedMessageId = input.message.id;
    const initialMessageId = requestedMessageId ?? createMessageId();
    const fingerprint = await workspaceSessionIntentFingerprint(input, source);

    const deliver = async (progress: OperationProgress, rowId: string): Promise<void> => {
      const messageId = progress.initialMessageId;
      if (!messageId) throw creationInProgress();
      const state = await initialTurnState(ctx, progress, messageId);
      if (state === 'admitted') return;
      if (state === 'failed') {
        await settleOperation(db, {
          rowId,
          status: 'failed',
          outcomeCode: 'initial_turn_failed',
        }).catch(() => undefined);
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'session_creation_failed' });
      }
      try {
        await preflightAndQueuePromptMessage(
          {
            cloudAgentSessionId: progress.cloudAgentSessionId,
            turn: {
              type: 'prompt',
              id: messageId,
              prompt: input.message.prompt,
              ...(input.message.attachments ? { attachments: input.message.attachments } : {}),
            },
            agent: input.agent,
          },
          {
            env: ctx.env,
            executionCtx: ctx.executionCtx,
            userId: ctx.userId,
            botId: ctx.botId,
            authToken: ctx.authToken,
          },
          'createHostedWorkspaceSession'
        );
      } catch (error) {
        if (isNonRetryableInitialTurnFailure(error)) {
          await discardUnadmittedSibling(
            ctx,
            progress,
            source.ownership.organizationId ?? undefined
          ).catch(() => undefined);
          await settleOperation(db, {
            rowId,
            status: 'failed',
            outcomeCode: 'initial_turn_rejected',
          }).catch(() => undefined);
        }
        throw error;
      }
    };

    return CreateHostedWorkspaceSessionOutput.parse(
      await runSiblingCreate({
        db,
        ctx,
        source,
        intent: 'create_workspace_session',
        operationKey: input.operationKey,
        organizationId: input.kilocodeOrganizationId,
        options: {
          fingerprint,
          requestedKiloSessionId: input.kiloSessionId,
          agent: input.agent,
          initialTurn: {
            messageId: initialMessageId,
            ...(requestedMessageId ? { requestedMessageId } : {}),
            deliver,
          },
        },
        mapProgress: (progress, replayed) => hostedResultFromProgress(progress, replayed),
      })
    );
  });

/**
 * Immutable intent fingerprint of a continuation sibling. It includes the clone
 * source and the explicit agent selection. The display title is deliberately
 * excluded: ordinary sibling creation derives display titles outside its intent
 * fingerprint, and a nullable source title gets a generated fallback, so a
 * same-key retry must not conflict on a title that only affects display.
 */
export async function continuedSiblingIntentFingerprint(input: {
  workspaceId: CloudAgentWorktreeId;
  organizationId: string | undefined;
  sourceKiloSessionId: string;
  agent: SiblingAgentSelection;
}): Promise<string> {
  return sha256Hex(
    JSON.stringify({
      workspaceId: input.workspaceId,
      organizationId: input.organizationId ?? null,
      sourceKiloSessionId: input.sourceKiloSessionId,
      agent: input.agent,
      continuation: true,
    })
  );
}

/**
 * Creates one clone-only continuation sibling in an existing workspace. Reuses
 * the hosted sibling owner ({@link loadWorkspaceSource} + {@link runSiblingCreate})
 * with the `continue_workspace_session` intent, the source title and the
 * continuation marker. The destination copies the source transcript and is
 * registered without an initial turn.
 */
export async function createContinuedWorkspaceSibling(args: {
  db: WorkerDb;
  ctx: TRPCContext;
  workspaceId: CloudAgentWorktreeId;
  organizationId: string | undefined;
  operationKey: string;
  sourceKiloSessionId: string;
  title: string;
  agent: SiblingAgentSelection;
  source?: WorktreeSource;
}): Promise<WorktreeResult> {
  const source =
    args.source ??
    (await loadWorkspaceSource(args.db, args.ctx, args.workspaceId, args.organizationId));
  const fingerprint = await continuedSiblingIntentFingerprint({
    workspaceId: args.workspaceId,
    organizationId: args.organizationId,
    sourceKiloSessionId: args.sourceKiloSessionId,
    agent: args.agent,
  });
  return (await runSiblingCreate({
    db: args.db,
    ctx: args.ctx,
    source,
    intent: 'continue_workspace_session',
    operationKey: args.operationKey,
    organizationId: args.organizationId,
    options: {
      fingerprint,
      requestedKiloSessionId: undefined,
      agent: args.agent,
      clone: { cloneFromKiloSessionId: args.sourceKiloSessionId },
      continuation: true,
      title: args.title,
    },
    mapProgress: (progress, replayed) => resultFromProgress(progress, replayed),
  })) as WorktreeResult;
}

/**
 * Opens a new chat in an existing workspace for a child-completion callback.
 * The runtime authorization is minted by the workspace's canonical parent DO;
 * the callback result is queued as the new chat's initial prompt.
 */
export async function createWorkspaceCallbackSession(input: {
  env: Env;
  userId: string;
  authToken: string;
  organizationId: string | undefined;
  workspaceId: CloudAgentWorktreeId;
  operationKey: string;
  siblingSessionId: string;
  messageId: string;
  prompt: string;
  title: string;
  runtimeAuthorization: DelegatedRuntimeTokens & { seal: string };
  verifiedDelegation?: VerifiedWorkspaceDelegation;
}): Promise<WorktreeResult> {
  const db = getPgDb(input.env);
  const ctx: TRPCContext = {
    env: input.env,
    userId: input.userId,
    authToken: input.authToken,
    request: new Request('https://cloud-agent-next.internal/callback-workspace-session'),
  };
  const source = await loadWorkspaceSource(db, ctx, input.workspaceId, input.organizationId, {
    allowInteractiveOrigin: true,
    ...(input.verifiedDelegation === undefined
      ? {}
      : { verifiedDelegation: input.verifiedDelegation }),
  });
  const fingerprint = await sha256Hex(
    JSON.stringify({
      intent: 'callback_workspace_session',
      workspaceId: source.worktreeId,
      organizationId: input.organizationId ?? null,
      messageId: input.messageId,
      prompt: input.prompt,
    })
  );
  const deliver = async (progress: OperationProgress, rowId: string): Promise<void> => {
    const state = await initialTurnState(ctx, progress, input.messageId);
    if (state === 'admitted') return;
    if (state === 'failed') {
      await settleOperation(db, {
        rowId,
        status: 'failed',
        outcomeCode: 'initial_turn_failed',
      }).catch(() => undefined);
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'session_creation_failed' });
    }
    try {
      await preflightAndQueuePromptMessage(
        {
          cloudAgentSessionId: progress.cloudAgentSessionId,
          turn: { type: 'prompt', id: input.messageId, prompt: input.prompt },
        },
        {
          env: ctx.env,
          executionCtx: ctx.executionCtx,
          userId: ctx.userId,
          authToken: ctx.authToken,
        },
        'workspace_callback'
      );
    } catch (error) {
      if (isNonRetryableInitialTurnFailure(error)) {
        await discardUnadmittedSibling(
          ctx,
          progress,
          source.ownership.organizationId ?? undefined
        ).catch(() => undefined);
        await settleOperation(db, {
          rowId,
          status: 'failed',
          outcomeCode: 'initial_turn_rejected',
        }).catch(() => undefined);
      }
      throw error;
    }
  };

  return (await runSiblingCreate({
    db,
    ctx,
    source,
    intent: 'create_workspace_session',
    operationKey: input.operationKey,
    organizationId: input.organizationId,
    options: {
      fingerprint,
      requestedKiloSessionId: undefined,
      requestedCloudAgentSessionId: input.siblingSessionId,
      initialTurn: { messageId: input.messageId, deliver },
      title: input.title,
    },
    preissuedRuntimeAuthorization: input.runtimeAuthorization,
    mapProgress: (progress, replayed) => resultFromProgress(progress, replayed),
  })) as WorktreeResult;
}

export function createSessionWorktreeHandlers(): {
  createWorktreeChat: typeof createWorktreeChatHandler;
  createHostedWorkspaceSession: typeof createHostedWorkspaceSessionHandler;
} {
  return {
    createWorktreeChat: createWorktreeChatHandler,
    createHostedWorkspaceSession: createHostedWorkspaceSessionHandler,
  };
}
