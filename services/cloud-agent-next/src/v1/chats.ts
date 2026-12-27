import {
  createRuntimeAuthorization,
  sealRuntimeAuthorization,
  RuntimeAuthorizationRevokedError,
} from '@kilocode/worker-utils/runtime-authorization';
import { resolveRuntimeEnvironment } from '@kilocode/worker-utils/runtime-authorization-contract';
import { hasLegacyRsaProfileEnvelope } from '../kms-envelope.js';
import { readCloudAgentNextSecret } from '../secrets.js';
import { sessionIngest } from '../session-ingest-auth.js';
import { runtimeAuthorizationLifetime } from '../session/runtime-authorization-lifetime.js';
import { runtimeTokenAuth } from '../session/runtime-authorization-persistence.js';
import {
  generateKiloSessionId,
  KILO_SESSION_ID_PREFIX,
  WORKSPACE_SESSION_ID_PREFIX,
  workspaceAnchorSessionId,
  cloudAgentWorktreeIdSchema,
  type CloudAgentMessageResultStatus,
} from '@kilocode/session-ingest-contracts';
import { getSandboxSessionStub } from '../sandbox-session/session-stub.js';
import { stubRetryForDeadline, withCallScope } from '@kilocode/worker-utils';
import { getSandboxControlStub } from '../sandbox-control/stub.js';
import { readFactoryQuestions, readPendingInteractions } from '../sandbox-session/session-rpc.js';
import { answerWithAdmission, type AnswerAdmissionOutcome } from '../session/answer-admission.js';
import { generateSessionId } from '../session-identity.js';
import { fetchSessionMetadata, InvalidSessionMetadataError } from '../session/metadata.js';
import { createMessageId } from '../session/message-id.js';
import { requestHash } from './idempotency.js';
import { buildControlPlaneSandboxSelection } from '../session/control-plane-session-input.js';
import {
  preflightAndQueuePromptMessage,
  type QueueMessageContext,
} from '../session/queue-message.js';
import type { SessionMetadata } from '../persistence/session-metadata.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type { Env } from '../types.js';
import { internalProviderOf } from '../sandbox-v1-catalog.js';
import {
  adoptedProvider,
  internalWorktreeProvider,
  requireSandbox,
  type SandboxHandle,
} from './workspaces.js';
import type { WorkspaceSpecPayload } from '../control-plane/sandbox/workspace-spec.js';
import { SandboxProviderBindingSchema } from '../sandbox-provider-binding.js';
import { sandboxAllocationSchema } from '@kilocode/worker-utils/sandbox-allocation';
import type { ControlPlaneAnswerReply } from '../shared/control-plane-protocol.js';
import {
  assertAccountHealthy,
  assertSandboxV1Enabled,
  assertWorkspaceEntitled,
} from './admission.js';
import {
  V1Failure,
  authenticationUnavailable,
  conflict,
  forbidden,
  invalid,
  notFound,
  unavailable,
} from './errors.js';
import type { ChatInfo, SendMessageResponse } from './schemas.js';
import type { V1Auth } from './auth.js';
import type { SessionEnvironmentReference } from '../environment-build/reference.js';
import type { SessionProfileBundle } from '../session-profile.js';
import { SessionProfileBundleSchema } from '../persistence/schemas.js';
import { getPgDb } from '../db/pg.js';
import {
  mergeExplicitProfileConfiguration,
  ProfileNotFoundError,
  profileMcpServersToClientRecord,
  type MergeProfileConfigurationResult,
} from '@kilocode/cloud-agent-profile';
import { environmentOwner, loadChatEnvironment } from './sandbox-layers.js';
import { logControlDiagnostic } from '../sandbox-control/diagnostics.js';
import { CLOUD_AGENT_INSUFFICIENT_CREDITS_MESSAGE } from '@kilocode/app-shared/cloud-agent';
import { assertFactoryRequestLive } from './factory-workflow.js';

type SessionStub = ReturnType<typeof getSandboxSessionStub>;

/** The stored profile bundle's limits; a chat refuses an unstoreable bundle first. */
function assertChatProfileBundle(profile: SessionProfileBundle | undefined): void {
  if (profile === undefined) return;
  if (!SessionProfileBundleSchema.safeParse(profile).success) {
    logControlDiagnostic(
      'cloud_agent_sandbox_v1_chat_refused',
      { reason: 'invalid_profile' },
      'warn'
    );
    throw invalid('chat_not_created', 'The chat session was refused', {
      reason: 'invalid_profile',
    });
  }
}

function sessionStub(env: Env, userId: string, sessionId: string): SessionStub {
  return getSandboxSessionStub(env, userId, sessionId);
}

function chatStatusFromSnapshot(
  snapshot: Awaited<ReturnType<SessionStub['getSession']>>
): ChatInfo['status'] {
  if (snapshot.type !== 'found') return 'idle';
  if (snapshot.messages.some(message => message.state === 'accepted')) return 'running';
  if (snapshot.messages.some(message => message.state === 'queued')) return 'running';
  if (snapshot.messages.some(message => message.state === 'failed')) return 'failed';
  return 'idle';
}

function pendingCount(pending: { questions: unknown[]; permissions: unknown[] }): number {
  return pending.questions.length + pending.permissions.length;
}

/** The repository identity one chat's route prepares, as the session metadata records it. */
function metadataRepository(
  spec: WorkspaceSpecPayload,
  row: SandboxHandle['row']
): NonNullable<SessionMetadata['repository']> | undefined {
  const [launch] = spec.repositories;
  if (launch !== undefined && spec.environment !== null) {
    const environment = spec.environment;
    const member =
      environment.repositories === undefined
        ? environment.repository === undefined
          ? undefined
          : { identity: environment.repository, repoFullName: launch.fullName }
        : environment.repositories.find(
            candidate => candidate.repoFullName.toLowerCase() === launch.fullName.toLowerCase()
          );
    // The pinned member names its own platform and clone URL, including a
    // self-hosted GitLab instance that the worktree URL's host cannot reveal.
    if (member !== undefined && member.identity.platform === 'gitlab') {
      return {
        type: 'gitlab',
        url: member.identity.cloneUrl,
        ...(launch.branch === undefined ? {} : { upstreamBranch: launch.branch }),
      };
    }
    if (member !== undefined && member.identity.platform === 'github') {
      return {
        type: 'github',
        repo: member.repoFullName,
        ...(launch.branch === undefined ? {} : { upstreamBranch: launch.branch }),
      };
    }
  }
  const gitUrl = row.gitUrl === null ? null : new URL(row.gitUrl);
  if (gitUrl === null) return undefined;
  return {
    ...(gitUrl.hostname === 'gitlab.com'
      ? { type: 'gitlab' as const, url: gitUrl.toString() }
      : { type: 'github' as const, repo: gitUrl.pathname.slice(1).replace(/\.git$/, '') }),
    ...(row.gitBranch === null ? {} : { upstreamBranch: row.gitBranch }),
  };
}

/** Builds the grouped metadata for one chat on an existing workspace-owned sandbox. */
export function chatMetadata(input: {
  auth: V1Auth;
  runtimeAuth: ReturnType<typeof runtimeTokenAuth>;
  handle: SandboxHandle;
  spec: WorkspaceSpecPayload;
  cloudAgentSessionId: string;
  kiloSessionId: string;
  agent?: string;
  model: string;
  effort?: string;
  environment?: SessionEnvironmentReference;
  profile?: SessionProfileBundle;
}): SessionMetadata {
  const row = input.handle.row;
  const spec = input.spec;
  const provider = internalProviderOf(spec.provider);
  const allocation = sandboxAllocationSchema.parse(spec.allocation);
  const binding = SandboxProviderBindingSchema.parse(spec.providerBinding);
  const repository = metadataRepository(spec, row);
  return {
    metadataSchemaVersion: 2,
    identity: {
      sessionId: input.cloudAgentSessionId,
      userId: input.auth.principal.userId,
      ...(input.auth.principal.orgId === null ? {} : { orgId: input.auth.principal.orgId }),
      createdOnPlatform: 'sandbox-v1',
      billingOrigin: 'sandbox-v1',
    },
    auth: {
      kiloSessionId: input.kiloSessionId,
      ...(input.auth.factory ? { factoryGrantId: input.auth.factory.grantId } : {}),
      ...input.runtimeAuth,
    },
    agent: {
      mode: input.agent ?? 'code',
      model: input.model,
      ...(input.effort === undefined ? {} : { variant: input.effort }),
    },
    ...(input.environment === undefined ? {} : { environment: input.environment }),
    ...(input.profile === undefined ? {} : { profile: input.profile }),
    ...(repository === undefined ? {} : { repository }),
    workspace: {
      sandboxId: input.handle.sandboxId,
      sandboxProvider: provider,
      sandboxAllocation: allocation,
      sandboxProviderBinding: binding,
      worktreeId: cloudAgentWorktreeIdSchema.parse(row.worktreeId),
      workspacePath: spec.directory,
      ...(row.gitBranch === null ? {} : { branchName: row.gitBranch }),
      ...(spec.placement.egressMode === undefined
        ? {}
        : {
            egressMode: spec.placement.egressMode,
            egressAllowlist: spec.placement.egressAllowlist ?? [],
          }),
      ...(spec.placement.egressAudit === undefined
        ? {}
        : { egressAudit: spec.placement.egressAudit }),
    },
    lifecycle: { version: Date.now(), timestamp: Date.now() },
  };
}

/** The profile-derived configuration a chat on a pinned workspace merges. */
export function chatProfileBundle(merged: MergeProfileConfigurationResult): SessionProfileBundle {
  const mcpServers = profileMcpServersToClientRecord(merged.mcpServers);
  return {
    ...(merged.resolvedProfileId === undefined
      ? {}
      : { resolvedProfileId: merged.resolvedProfileId }),
    ...(merged.envVars === undefined ? {} : { envVars: merged.envVars }),
    ...(merged.encryptedSecrets === undefined ? {} : { encryptedSecrets: merged.encryptedSecrets }),
    ...(merged.networkSecrets === undefined ? {} : { networkSecrets: merged.networkSecrets }),
    ...(mcpServers === undefined ? {} : { mcpServers }),
    ...(merged.skills === undefined ? {} : { runtimeSkills: merged.skills }),
    ...(merged.agents === undefined ? {} : { runtimeAgents: merged.agents }),
    ...(merged.kiloCommands === undefined ? {} : { kiloCommands: merged.kiloCommands }),
    ...(merged.instructions === undefined ? {} : { runtimeInstructions: merged.instructions }),
  };
}

export type ChatLayers = {
  environment?: SessionEnvironmentReference;
  profile?: SessionProfileBundle;
};

/**
 * The environment and profile a chat on a pinned sandbox merges. The workspace
 * recorded both at creation, so a chat reproduces the same configuration
 * instead of resolving today's defaults. A removed or changed environment or a
 * removed profile is a clear refusal, never a silent pin conflict.
 */
export async function resolveChatLayers(
  env: Env,
  auth: V1Auth,
  spec: WorkspaceSpecPayload
): Promise<ChatLayers> {
  const owner = environmentOwner(auth.principal);
  const environment =
    spec.environment === null
      ? undefined
      : await loadChatEnvironment(env, getPgDb(env), owner, spec.environment);
  if (environment === undefined && spec.profileId === null) return {};
  let merged: MergeProfileConfigurationResult;
  try {
    // A sandbox chat resolves profiles explicitly: only the profile the
    // workspace pinned is layered. A repository binding and a default profile
    // may not leak in, exactly as on the create.
    merged = await mergeExplicitProfileConfiguration(getPgDb(env), {
      ...(spec.profileId === null ? {} : { profileId: spec.profileId }),
      owner,
      ...(auth.principal.orgId === null ? {} : { userId: auth.principal.userId }),
      ...(environment === undefined ? {} : { environment: environment.environment.layer }),
    });
  } catch (error) {
    if (error instanceof ProfileNotFoundError) {
      throw new V1Failure(
        409,
        'profile_unavailable',
        'The profile of this sandbox no longer exists; create a new sandbox'
      );
    }
    throw error;
  }
  const profile = chatProfileBundle(merged);
  if (env.KMS_GCP && hasLegacyRsaProfileEnvelope(profile)) {
    throw new V1Failure(
      400,
      'invalid_configuration',
      'Legacy RSA credential envelopes are not accepted for new chats'
    );
  }
  return {
    ...(spec.environment === null ? {} : { environment: spec.environment }),
    profile,
  };
}

export type CreateChatInput = {
  prompt: string;
  agent?: string;
  model: string;
  effort?: string;
  unattendedMode?: 'pause' | 'fail';
  messageId?: string;
};

/**
 * Creates one root chat on the workspace sandbox and queues its first turn. The chat owns no
 * compute; the workspace already owns the sandbox. The first chat of a zero-chat workspace is
 * registered here, which is what makes the workspace reachable by the Session DO.
 */
export async function createChat(
  env: Env,
  auth: V1Auth,
  handle: SandboxHandle,
  input: CreateChatInput,
  executionCtx?: SecretsExecutionContext
): Promise<{ chat: ChatInfo; initialTurn: { messageId: string | null } }> {
  const spec = handle.runtime?.workspace?.spec;
  if (spec === undefined)
    throw unavailable('workspace_not_ready', 'The workspace is unavailable', 2);
  if (spec.factoryGrantId !== auth.factory?.grantId) throw notFound('No such sandbox');
  if (auth.factory && input.messageId === undefined) {
    throw invalid('invalid_idempotency_key', 'Workflow requests require an Idempotency-Key');
  }
  // A profile or environment the workspace was created with is pinned here, so a
  // chat merges the same configuration and the workspace pin cannot conflict.
  const layers = await resolveChatLayers(env, auth, spec);
  // The profile bundle is stored with the session metadata. Refuse one the store
  // cannot hold before the chat writes ownership, runtime authorization or any
  // other side effect.
  assertChatProfileBundle(layers.profile);
  const initialMessageId = input.messageId ?? createMessageId();
  // A reclaimed create uses the same ownership row and initial turn.
  const kiloSessionId =
    input.messageId === undefined
      ? generateKiloSessionId()
      : `${KILO_SESSION_ID_PREFIX}${(0xffffffffffffn - BigInt(`0x${initialMessageId.slice(4, 16)}`)).toString(16).padStart(12, '0')}${initialMessageId.slice(16)}`;
  const anchor = workspaceAnchorSessionId(handle.row.worktreeId);
  const uid =
    auth.factory || input.messageId === undefined ? null : await requestHash(kiloSessionId);
  const proposedId = auth.factory
    ? anchor
    : uid === null
      ? generateSessionId()
      : `${WORKSPACE_SESSION_ID_PREFIX}${uid.slice(0, 8)}-${uid.slice(8, 12)}-4${uid.slice(13, 16)}-8${uid.slice(17, 20)}-${uid.slice(20, 32)}`;
  if (proposedId === undefined) throw notFound('No such sandbox');
  const preferWorkspaceAnchor =
    !auth.factory &&
    anchor !== undefined &&
    (await sessionStub(env, auth.principal.userId, anchor).getSession()).type ===
      'session-not-found';
  const secret = await readCloudAgentNextSecret(env, 'NEXTAUTH_SECRET', executionCtx).catch(
    () => null
  );
  if (secret === null) throw authenticationUnavailable();
  const authorizeRuntime = async (cloudAgentSessionId: string) => {
    const runtime = await createRuntimeAuthorization({
      token: auth.token,
      secret,
      connectionString: env.HYPERDRIVE.connectionString,
      resourceKind: 'cloud-agent-next',
      resourceId: cloudAgentSessionId,
      environment: resolveRuntimeEnvironment(env.ENVIRONMENT),
      ...runtimeAuthorizationLifetime(env),
      audienceMode: 'per-destination',
      ...(auth.principal.orgId === null ? {} : { organizationId: auth.principal.orgId }),
    }).catch((error: unknown) => {
      if (error instanceof RuntimeAuthorizationRevokedError)
        throw forbidden('runtime_authorization_denied', 'Runtime authorization denied');
      throw error;
    });
    return {
      runtimeAuth: runtimeTokenAuth(runtime.tokens),
      runtimeAuthorizationSeal: await sealRuntimeAuthorization(runtime.authorization, secret),
    };
  };
  const ownershipInput = {
    sessionId: kiloSessionId,
    kiloUserId: auth.principal.userId,
    cloudAgentSessionId: proposedId,
    preferWorkspaceAnchor,
    cloudAgentWorktreeId: cloudAgentWorktreeIdSchema.parse(handle.row.worktreeId),
    cloudAgentWorktreeLocation: {
      sandboxId: handle.sandboxId,
      provider: internalWorktreeProvider(adoptedProvider(spec)),
    },
    ...(auth.principal.orgId === null ? {} : { organizationId: auth.principal.orgId }),
    createdOnPlatform: 'sandbox-v1',
    ...(handle.row.gitUrl === null ? {} : { gitUrl: handle.row.gitUrl }),
    ...(handle.row.gitBranch === null ? {} : { gitBranch: handle.row.gitBranch }),
  };
  const ingest = sessionIngest(env, executionCtx);
  const claim = auth.factory && {
    grantId: auth.factory.grantId,
    sessionId: proposedId,
    kiloSessionId,
    rollbackToken: crypto.randomUUID(),
  };
  const factoryRuntime = claim && (await authorizeRuntime(proposedId));
  if (claim) {
    const reservation = await handle.control.claimFactoryChat(claim);
    if (reservation === 'workspace_not_found') throw notFound('No such sandbox');
    if (reservation === 'chat_conflict') {
      throw conflict('workspace_chat_exists', 'This Factory sandbox already has a chat');
    }
  }
  const ownership = await ingest.createSessionForCloudAgent(ownershipInput);
  if (ownership.status !== 'ready') {
    // These non-clone refusals happen before the ownership transaction commits.
    if (
      claim &&
      ownership.status === 'rejected' &&
      (ownership.code === 'organization_access_denied' || ownership.code === 'session_retired')
    ) {
      await handle.control.releaseFactoryChat(claim).catch(() => {
        logControlDiagnostic('cloud_agent_sandbox_v1_chat_claim_release_failed', {}, 'warn');
      });
    }
    throw invalid('chat_not_created', 'The chat ownership row was refused');
  }

  const cloudAgentSessionId = ownership.cloudAgentSessionId;
  if (cloudAgentSessionId === undefined || (auth.factory && cloudAgentSessionId !== proposedId)) {
    throw unavailable('chat_registration_unavailable', 'Chat registration is unavailable', 2);
  }
  const { runtimeAuth, runtimeAuthorizationSeal } =
    factoryRuntime ?? (await authorizeRuntime(cloudAgentSessionId));
  const metadata = chatMetadata({
    auth,
    handle,
    spec,
    cloudAgentSessionId,
    kiloSessionId,
    runtimeAuth,
    agent: input.agent,
    model: input.model,
    effort: input.effort,
    ...layers,
  });
  const stub = sessionStub(env, auth.principal.userId, cloudAgentSessionId);
  const registered = await stub.registerSessionFromMetadata({
    metadata,
    runtimeAuthorizationSeal,
    sandboxSelection: buildControlPlaneSandboxSelection(metadata, env, handle.sandboxId),
  });
  if (!registered.success) {
    throw invalid('chat_not_created', 'The chat session was refused', {
      reason: registered.code,
    });
  }

  const queued = await preflightAndQueuePromptMessage(
    {
      cloudAgentSessionId,
      turn: { type: 'prompt', prompt: input.prompt, id: initialMessageId },
      ...(input.unattendedMode === undefined ? {} : { unattendedMode: input.unattendedMode }),
      agent: {
        ...(input.agent === undefined ? {} : { mode: input.agent }),
        model: input.model,
        ...(input.effort === undefined ? {} : { variant: input.effort }),
      },
    },
    queueContext(env, auth, executionCtx),
    'v1.chats.create'
  );
  return {
    chat: {
      id: cloudAgentSessionId,
      sandboxId: handle.row.worktreeId.replace(/^worktree_/, ''),
      kiloSessionId,
      status: 'running',
      createdAt: null,
    },
    initialTurn: { messageId: queued.messageId ?? null },
  };
}

function queueContext(
  env: Env,
  auth: V1Auth,
  executionCtx?: SecretsExecutionContext
): QueueMessageContext {
  return {
    env,
    userId: auth.principal.userId,
    authToken: auth.token,
    ...(executionCtx === undefined ? {} : { executionCtx }),
  };
}

export type ChatHandle = {
  sessionId: string;
  cloudAgentSessionId: string;
  worktreeId: string;
  stub: SessionStub;
  factorySandbox?: SandboxHandle;
};

/** One chat for its exact owner and tenant, with its Session DO stub. */
export async function requireChat(env: Env, auth: V1Auth, id: string): Promise<ChatHandle> {
  const { loadChat } = await import('./workspaces.js');
  const row = await loadChat(env, auth, id);
  if (row === null || row.cloudAgentSessionId === '') throw notFound('No such chat');
  const stub = sessionStub(env, auth.principal.userId, row.cloudAgentSessionId);
  let factorySandbox: SandboxHandle | undefined;
  if (auth.factory) {
    factorySandbox = await requireSandbox(env, auth, row.worktreeId);
    const { sandboxId } = factorySandbox;
    const deadlineAt = Date.now() + 5_000;
    const [metadata, claim] = await Promise.all([
      fetchSessionMetadata(env, auth.principal.userId, row.cloudAgentSessionId, { deadlineAt }),
      withCallScope({ deadlineAt }, () =>
        getSandboxControlStub(env, sandboxId, {
          retry: stubRetryForDeadline(deadlineAt),
        }).getFactoryChatClaim()
      ),
    ]).catch((error: unknown) => {
      if (error instanceof InvalidSessionMetadataError) throw error;
      throw unavailable('chat_unavailable', 'The chat could not be read; retry the request', 1);
    });
    if (
      claim?.grantId !== auth.factory.grantId ||
      claim.sessionId !== row.cloudAgentSessionId ||
      claim.kiloSessionId !== row.sessionId ||
      metadata?.auth.factoryGrantId !== auth.factory.grantId ||
      metadata.auth.kiloSessionId !== row.sessionId ||
      metadata.identity.sessionId !== row.cloudAgentSessionId ||
      metadata.identity.userId !== auth.principal.userId ||
      metadata.identity.orgId !== auth.principal.orgId ||
      metadata.workspace?.sandboxId !== sandboxId ||
      metadata.workspace?.worktreeId !== row.worktreeId ||
      metadata.repository?.type !== 'github' ||
      metadata.repository.repo.toLowerCase() !== auth.factory.repository
    )
      throw notFound('No such chat');
    await assertFactoryRequestLive(auth);
  }
  return {
    sessionId: row.sessionId,
    cloudAgentSessionId: row.cloudAgentSessionId,
    worktreeId: row.worktreeId,
    stub,
    factorySandbox,
  };
}

/** One chat's public record and its live status. */
export async function getChat(chat: ChatHandle): Promise<ChatInfo> {
  const snapshot = await chat.stub.getSession();
  return {
    id: chat.cloudAgentSessionId,
    sandboxId: chat.worktreeId.replace(/^worktree_/, ''),
    kiloSessionId: chat.sessionId,
    status: chatStatusFromSnapshot(snapshot),
    createdAt: null,
  };
}

export type TurnInfo = {
  messageId: string;
  status: CloudAgentMessageResultStatus;
  createdAt: number;
  terminalAt: number | null;
  failure: { stage: string; code: string } | null;
  assistant: { messageId: string; text: string | null } | null;
  chatTotalCostMicrodollars: number | null;
  pendingInteractionsCount: number;
};

/** One turn result with the chat-level cost and the live pending-interaction count. */
export async function getTurn(
  chat: ChatHandle,
  messageId: string | undefined
): Promise<TurnInfo | null> {
  const result = await chat.stub.getTurnResult(messageId);
  if (result.type !== 'found') return null;
  const turn = result.result;
  const [snapshot, pending] = await Promise.all([
    chat.stub.getSession(),
    readPendingInteractions(chat.stub),
  ]);
  return {
    messageId: turn.messageId,
    status: turn.status,
    createdAt: turn.createdAt,
    terminalAt: turn.terminalAt ?? null,
    failure:
      turn.failure === undefined
        ? null
        : { stage: turn.failure.stage ?? 'unknown', code: turn.failure.code ?? 'unknown' },
    assistant:
      turn.assistant === undefined
        ? null
        : { messageId: turn.assistant.messageId, text: turn.assistant.text ?? null },
    chatTotalCostMicrodollars: snapshot.type === 'found' ? snapshot.totalCostMicrodollars : null,
    pendingInteractionsCount: pendingCount(pending),
  };
}

export type InteractionInfo = {
  id: string;
  kind: 'question' | 'permission';
  createdAt: number | null;
  payload: unknown;
};

function interactionId(value: unknown, keys: readonly string[]): string | null {
  if (value === null || typeof value !== 'object') return null;
  for (const key of keys) {
    const candidate = (value as Record<string, unknown>)[key];
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return null;
}

export async function getInteractions(
  chat: ChatHandle,
  factoryGrantId?: string
): Promise<InteractionInfo[]> {
  if (factoryGrantId !== undefined) {
    const questions = await readFactoryQuestions(chat.stub, factoryGrantId).catch(() => {
      throw unavailable('chat_unavailable', 'The chat could not be read; retry the request', 1);
    });
    if (questions === null) throw notFound('No such chat');
    return questions.map(question => ({
      id: question.id,
      kind: 'question',
      createdAt: null,
      payload: question,
    }));
  }
  const pending = await readPendingInteractions(chat.stub);
  const items: InteractionInfo[] = [];
  for (const question of pending.questions) {
    const id = interactionId(question, ['id', 'questionId']);
    if (id !== null) {
      items.push({
        id,
        kind: 'question',
        createdAt: null,
        payload: question,
      });
    }
  }
  for (const permission of pending.permissions) {
    const id = interactionId(permission, ['id', 'permissionId']);
    if (id !== null) {
      items.push({
        id,
        kind: 'permission',
        createdAt: null,
        payload: permission,
      });
    }
  }
  return items;
}

/** Projects one admission outcome as the public `/v1` refusal, so a reply is never silently lost. */
function interactionRefusal(
  outcome: Exclude<AnswerAdmissionOutcome, { outcome: 'sent' }>
): V1Failure {
  switch (outcome.outcome) {
    case 'not_found':
      return notFound('No such chat');
    case 'not_pending':
      return invalid('interaction_not_accepted', 'The interaction is no longer pending');
    case 'queue-full':
      return new V1Failure(429, 'queue_full', 'The pending message queue is full; retry', {
        retryable: true,
        retryAfterSeconds: 1,
      });
    case 'balance':
      if (outcome.status === 402)
        return new V1Failure(402, 'insufficient_credits', CLOUD_AGENT_INSUFFICIENT_CREDITS_MESSAGE);
      if (outcome.status === 404) return notFound('No such chat');
      // A balance read that failed is retryable, exactly like the /v1 balance gate; the
      // interaction is still pending and the same reply can be sent again.
      return unavailable('balance_unavailable', 'The account balance is unavailable', 2);
    case 'invalid':
      return invalid('interaction_invalid', 'The reply carries no answer text');
    case 'retryable':
      return unavailable('interaction_retry', 'The interaction is still waiting; retry', 1);
    case 'unavailable':
      return unavailable(
        'prompt_admission_unavailable',
        'The reply could not be admitted; retry',
        1
      );
  }
}

/** The pending interaction a reply or reject targets, or a refusal when the chat no longer waits. */
async function pendingInteraction(chat: ChatHandle, id: string): Promise<InteractionInfo> {
  const interactions = await getInteractions(chat);
  const target = interactions.find(interaction => interaction.id === id);
  if (target === undefined) throw notFound('No such pending interaction');
  return target;
}

/**
 * Sends one reply through the shared answer admission. A live turn takes it directly; a reply
 * whose turn already settled is admitted as a continuation, and `beforeContinuation` requires
 * what a billable turn needs before that happens.
 */
async function answerPendingInteraction(input: {
  env: Env;
  auth: V1Auth;
  chat: ChatHandle;
  reply: ControlPlaneAnswerReply;
  beforeContinuation?: () => Promise<void>;
  executionCtx?: SecretsExecutionContext;
}): Promise<AnswerAdmissionOutcome> {
  return await answerWithAdmission({
    env: input.env,
    ...(input.executionCtx === undefined ? {} : { ctx: input.executionCtx }),
    userId: input.auth.principal.userId,
    authToken: input.auth.token,
    cloudAgentSessionId: input.chat.cloudAgentSessionId,
    resolvedPayer: { organizationId: input.auth.principal.orgId },
    reply: input.reply,
    ...(input.beforeContinuation === undefined
      ? {}
      : { beforeContinuation: input.beforeContinuation }),
  });
}

/**
 * Answers one pending interaction. Success is reported only when the answer reached the session,
 * so a continuation or a full queue is never reported as a delivered reply.
 */
export async function replyInteraction(
  env: Env,
  auth: V1Auth,
  chat: ChatHandle,
  id: string,
  answers: string[][],
  executionCtx?: SecretsExecutionContext
): Promise<void> {
  const target = await pendingInteraction(chat, id);
  const outcome = await answerPendingInteraction({
    env,
    auth,
    chat,
    reply:
      target.kind === 'permission'
        ? { action: 'permission', permissionId: id, response: 'once' }
        : { action: 'answer', questionId: id, answers },
    ...(executionCtx === undefined ? {} : { executionCtx }),
  });
  if (outcome.outcome !== 'sent') throw interactionRefusal(outcome);
}

/**
 * Rejects one pending interaction. A rejection of a live turn queues nothing, so it stays
 * available after entitlement loss. A rejection whose turn already settled queues a billable
 * continuation, so it requires the rollout, the live account and the workspace's compute
 * entitlement first; the workspace lookup happens inside that gate too, so a live reject never
 * depends on it. The shared answer admission requires the payer balance before that turn.
 */
export async function rejectInteraction(
  env: Env,
  auth: V1Auth,
  chat: ChatHandle,
  id: string,
  executionCtx?: SecretsExecutionContext
): Promise<void> {
  const target = await pendingInteraction(chat, id);
  const outcome = await answerPendingInteraction({
    env,
    auth,
    chat,
    reply:
      target.kind === 'permission'
        ? { action: 'permission', permissionId: id, response: 'reject' }
        : { action: 'reject', questionId: id },
    beforeContinuation: async () => {
      assertSandboxV1Enabled(env, auth.principal);
      // The account-health gate stays ahead of the sandbox lookup so an
      // unhealthy account never triggers Sandbox DO activity.
      await assertAccountHealthy(env, auth.principal.userId);
      const handle = await requireSandbox(env, auth, chat.worktreeId);
      await assertWorkspaceEntitled(env, auth.principal, handle.runtime?.workspace ?? null);
    },
    ...(executionCtx === undefined ? {} : { executionCtx }),
  });
  // A settled reject queues a continuation, which the gate above admits only for an entitled
  // workspace; a live reject reaches the turn directly and queues nothing.
  if (outcome.outcome !== 'sent') throw interactionRefusal(outcome);
}

/** Aborts only the executing turn; later queued turns stay queued. */
export async function interruptChat(chat: ChatHandle): Promise<{ interrupted: boolean }> {
  return await chat.stub.interrupt();
}

/** Cancels this chat's open messages, queued and executing, without stopping the workspace. */
export async function stopChat(
  chat: ChatHandle
): Promise<{ dropped: number; interrupted: boolean }> {
  return await chat.stub.stopMessages();
}

/** Queues one more user turn on an existing chat. */
export async function sendMessage(
  env: Env,
  auth: V1Auth,
  chat: ChatHandle,
  input: CreateChatInput,
  executionCtx?: SecretsExecutionContext
): Promise<SendMessageResponse> {
  const queued = await preflightAndQueuePromptMessage(
    {
      cloudAgentSessionId: chat.cloudAgentSessionId,
      turn: { type: 'prompt', prompt: input.prompt, id: input.messageId },
      ...(input.unattendedMode === undefined ? {} : { unattendedMode: input.unattendedMode }),
      agent: {
        ...(input.agent === undefined ? {} : { mode: input.agent }),
        model: input.model,
        ...(input.effort === undefined ? {} : { variant: input.effort }),
      },
    },
    queueContext(env, auth, executionCtx),
    'v1.chats.messages'
  );
  return { messageId: queued.messageId ?? null, delivery: queued.delivery };
}
