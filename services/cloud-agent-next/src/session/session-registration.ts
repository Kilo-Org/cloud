import { byocOwnerFields } from '../byoc/owner.js';
import { formatDefaultSessionTitle } from '../shared/default-session-title.js';
import { sameOrganizationId } from '../shared/organization-id.js';
import * as conflicts from './session-conflict.js';
/**
 * Session creation helpers for the grouped `start` path and retained split
 * `prepareSession` path.
 *
 * Both paths allocate canonical IDs and create the session report row before
 * creating the external `cli_sessions_v2` ownership row required
 * by stream-ticket authorization. `start` then asks its Durable Object to
 * register metadata and durably admit the already accepted initial turn through
 * one grouped operation. Split
 * `prepareSession` retains registration-only behavior and can queue later.
 *
 * Create preflight authorizes managed repositories (GitHub, GitLab, Bitbucket)
 * without keeping a credential. Credentials are issued lazily during workspace
 * preparation, because a GitHub capability binds the sandbox's outbound
 * container identity, which exists only after allocation. Provider credentials
 * are never stored in registration metadata; generic git repositories may still
 * carry an explicit token.
 */
import { networkSecretProviderError } from '@kilocode/worker-utils/network-secrets';
import { TRPCError } from '@trpc/server';
import {
  SESSION_AUTHORIZATION_UNAVAILABLE_MESSAGE,
  UNCONFIRMED_SESSION_REGISTRATION_MESSAGE,
} from '@kilocode/app-shared/cloud-agent-error';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { WorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2, kilocode_users, operation_ledgers } from '@kilocode/db/schema';
import { ByocAwsProviderError, fetchAwsByocConnection } from '../byoc/aws-credential-resolver.js';
import { readCloudAgentNextSecret, secretReadFailure, type SecretReadFailure } from '../secrets.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  getSandboxAllocation,
  isSelectableSandboxAllocation,
  sandboxAllocationSchema,
  type SandboxAllocation,
} from '@kilocode/worker-utils/sandbox-allocation';
import {
  assertSandboxAllocationAvailable,
  getSandboxSelectionSnapshot,
  isRetiredSandboxAllocation,
  isSandboxAllocationAvailable,
  RETIRED_SANDBOX_ALLOCATION_MESSAGE,
  selectionExemptFromContainerBillingFor,
  type SandboxSelectionSnapshot,
} from '../sandbox-selection.js';
import { assertOrganizationMembership } from '../router/handlers/organization-membership.js';
import {
  isOrganizationScopedCredential,
  profileResolutionPolicyForSessionCreateOrigin,
  resolveEffectiveSessionConfiguration,
} from '../router/handlers/session-creation-preflight.js';
import {
  admitOperation,
  markReconcilePending,
  recordOperationProgress,
  settleOperation,
  type OutboxEventInput,
  type SessionOperationIntent,
  type SettleOperationInput,
} from '@kilocode/db/operation-ledger';
import type { OperationLedgerRow } from '@kilocode/db/schema';
import {
  cloudAgentWorktreeProvider,
  cloudAgentWorktreeIdSchema,
  WORKTREE_ID_PREFIX as WORKTREE_PREFIX,
  CONTROL_PLANE_SESSION_PREFIX as SESSION_PREFIX,
  type CloudAgentWorktreeId,
  type CreateSessionForCloudAgentParams,
  type CreateSessionForCloudAgentResult,
  type SessionCloneRejectionCode,
} from '@kilocode/session-ingest-contracts';
import { normalizeGitUrl } from '@kilocode/worker-utils';
import { generateBranchSlugFromSeed } from '@kilocode/worker-utils/deployment-slug';
import {
  CLOUD_AGENT_STACK_TARGET_DENIED,
  type CloudAgentAuthority,
} from '@kilocode/worker-utils/cloud-agent-authority';
import {
  createRuntimeAuthorization,
  RuntimeAuthorizationRevokedError,
  sealRuntimeAuthorization,
} from '@kilocode/worker-utils/runtime-authorization';
import { resolveRuntimeEnvironment } from '@kilocode/worker-utils/runtime-authorization-contract';

import {
  agentSandboxProviderSchema,
  type Env,
  type SandboxId,
  type TRPCContext,
} from '../types.js';
import { sessionIngest } from '../session-ingest-auth.js';
import { precreateHostedSession } from '../session-sync-hosted-lifecycle.js';
import {
  getControlPlaneCredentialContainment,
  DEVCONTAINER_RETIRED_MESSAGE,
  CurrentSessionMetadataSchema,
  hasCredentialContainment,
  type CredentialContainment,
  type SessionMetadata,
} from '../persistence/session-metadata.js';
import { sameHostedGitHubRepositories } from '../persistence/hosted-github-repositories.js';
import {
  bindingFromLegacyProvider,
  SandboxProviderBindingSchema,
  type SandboxProviderBinding,
} from '../sandbox-provider-binding.js';
import { logger } from '../logger.js';
import { withCallScope } from '@kilocode/worker-utils';
import { readSessionMetadata as readSessionStubMetadata } from '../sandbox-session/session-rpc.js';
import { getSandboxSessionStub, type SessionStub } from '../sandbox-session/session-stub.js';
import type { ControlPlaneSessionRegisterResult } from '../control-plane/session/session-do.js';
import type { RegistrationRejectionReason } from '../control-plane/session/registration-rejection.js';
import { buildSignedPromptAttachments } from '../execution/attachment-prompt-parts.js';
import {
  buildControlPlaneCreateInput,
  buildControlPlaneRegisterInput,
  ControlPlaneRegistrationError,
} from './control-plane-session-input.js';
import { createWithInitialAdmissionReplay } from './initial-admission-rpc.js';
import type { GroupedRegisterSessionInput } from './session-registration-metadata.js';
import { getPgDb } from '../db/pg.js';
import {
  generateSessionId,
  isControlSession,
  isTrustedCodeReviewAllocationOrigin,
} from '../session-identity.js';
import { getWorktreeWorkspacePath } from '../workspace.js';
import {
  cloudflareSandboxSmallNativeReplacement,
  recordedSandboxAllocationMatchesRequest,
  resolveNewSessionSandboxAllocation,
  type SandboxSelection,
} from '../sandbox-id.js';
import {
  sandboxKindMatchesKey,
  sandboxKindSchema,
  selectControlPlaneSandbox,
  type PlacedSandboxKind,
} from '../sandbox-placement.js';
import { generateKiloSessionId } from '../utils/kilo-session-id.js';
import { sha256Hex } from '@kilocode/worker-utils/sha256';
import { assertKiloModelAvailable } from '../model-validation.js';
import { modelValidationAudience } from '../model-validation-audience.js';
import type { AutomationRepository } from '@kilocode/uts-contracts';
import {
  authorizeBotSession,
  botDependencyUnavailable,
  botGrantDenied,
  type BotWorkGrant,
} from '../bot-work-grant.js';
import { dispatchedKilocodeModelId } from '../persistence/model-utils.js';
import { initialAdmissionFailure } from './admission-failure.js';
import { logRuntimeAuthorizationDiagnostic } from './runtime-authorization-diagnostics.js';
import { runtimeAuthorizationLifetime } from './runtime-authorization-lifetime.js';
import {
  issuedRuntimeToken,
  issuedRuntimeTokenAuth,
  issuedRuntimeTokens,
  type DelegatedRuntimeTokens,
} from './runtime-authorization-persistence.js';
import { getWorkspaceStub } from '../control-plane/workspace/workspace-stub.js';
import { createCloudAgentReportStore } from '../telemetry/report-store.js';
import { createMessageId } from './message-id.js';
import { canonicalRequestedEnvironment } from './requested-environment-intent.js';
import { isPolicyBearingAuthToken } from './policy-bearing-token.js';
import type { MessageResultRPCResponse } from './message-result.js';
import { classifyStoredInitialTurn, initialTurnTerminalFailure } from './initial-turn-outcome.js';
import type {
  AcceptedExecutionTurn,
  ExecutionTurnSubmission,
  SessionMessageAdmissionResult,
} from '../execution/types.js';
import { throwAdmissionError } from './queue-message.js';
import {
  allocationCapabilityFor,
  assertEnvironmentSupportsSandbox,
  isTrustedCodeReviewAllocationRequest,
  requestedSandboxAllocation,
  requestNeedsEgressPolicy,
  withSavedSandboxAllocation,
  withTrustedCodeReviewAllocationFallback,
  withoutSandboxAllocation,
} from './sandbox-allocation-resolution.js';
import type { SessionCreateRequest, SessionRepositoryRequest } from './session-requests.js';
import { egressAllowlistSchema, egressPolicySchema } from '@kilocode/worker-utils/egress-allowlist';
import {
  egressRequestSupported,
  providerSupports,
  type EgressRequest,
} from '@kilocode/worker-utils/sandbox-provider-capabilities';
import { PROVIDER_DESCRIPTORS } from '../shared/sandbox-provider.js';
import {
  RUNTIME_BUILTIN_AGENT_SLUGS,
  type RuntimeBuiltinAgents,
} from '../shared/runtime-profile.js';

export type SessionRegistrationInput = SessionCreateRequest;

export function automationRepositoryIdentity(
  repository: SessionRepositoryRequest
): AutomationRepository {
  if (repository.type === 'github') return { platform: 'github', identity: repository.repo };
  if (repository.type !== 'gitlab' && repository.type !== 'bitbucket') throw botGrantDenied();
  const url = new URL(repository.url);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw botGrantDenied();
  return repository.type === 'gitlab'
    ? { platform: 'gitlab', identity: url.href }
    : { platform: 'bitbucket', identity: repository.repositoryUuid, cloneUrl: url.href };
}

/**
 * Whether this caller may combine a sandbox allocation with the code-review
 * origin. The trusted signals are the code-review Worker's service token and
 * its bot work grant; everything else keeps the rejection.
 */
function trustedCodeReviewAllocation(ctx: SessionRegistrationContext): boolean {
  return isTrustedCodeReviewAllocationOrigin({
    ...(ctx.internalServiceWorkload === undefined
      ? {}
      : { internalServiceWorkload: ctx.internalServiceWorkload }),
    ...(ctx.botWorkGrant === undefined ? {} : { botGrantPlatform: ctx.botWorkGrant.platform }),
  });
}

function assertSupportedSandboxAllocation(
  input: SessionRegistrationInput,
  options?: { billingOrigin?: string },
  trustedCodeReview?: boolean
): void {
  if (!egressPolicySchema.safeParse(input.runtime ?? {}).success) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid egress policy' });
  }
  if (input.runtime && 'devcontainer' in input.runtime && input.runtime.devcontainer === true) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: DEVCONTAINER_RETIRED_MESSAGE });
  }
  const allocation = input.runtime?.sandboxAllocation;
  if (allocation === undefined) return;
  if (!sandboxAllocationSchema.safeParse(allocation).success) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid sandbox allocation' });
  }
  // cloudflare-single is the compatibility alias for the native containers
  // default. The other retired allocations are rejected rather than silently
  // remapped; a saved legacy value is skipped before reaching this check.
  // A retired key from a public request keeps its specific refusal. A trusted
  // code-review choice is a saved value: it reaches the logged fallback, which
  // drops it to the default before registration.
  const trustedReviewChoice =
    trustedCodeReview === true &&
    (options?.billingOrigin === 'code-review' ||
      input.options?.createdOnPlatform === 'code-review');
  if (isRetiredSandboxAllocation(allocation) && !trustedReviewChoice) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: RETIRED_SANDBOX_ALLOCATION_MESSAGE });
  }
  if (
    (options?.billingOrigin === 'code-review' ||
      input.options?.createdOnPlatform === 'code-review') &&
    trustedCodeReview !== true
  ) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Sandbox allocations cannot be combined with specialized sandbox routing',
    });
  }
}

function assertEgressPolicyAllocation(
  input: SessionRegistrationInput,
  allocation: Pick<SessionRegistrationResult, 'sandboxProvider'>
): void {
  const secretError = networkSecretProviderError(
    allocation.sandboxProvider,
    input.profile?.resolved?.networkSecrets
  );
  if (secretError) throw new TRPCError({ code: 'BAD_REQUEST', message: secretError });
  const request = input.runtime ?? {};
  const provider = allocation.sandboxProvider;
  if (egressRequestSupported(provider, request)) return;
  throw new TRPCError({
    code: 'BAD_REQUEST',
    message: unsupportedEgressMessage(request, provider),
  });
}

function unsupportedEgressMessage(
  request: EgressRequest,
  provider: SessionRegistrationResult['sandboxProvider']
): string {
  const { label } = PROVIDER_DESCRIPTORS[provider];
  if (request.egressMode === 'allowlist') {
    return `Restricted network access is not available for ${label} sandboxes.`;
  }
  if (providerSupports(provider, 'egressProxy')) {
    return `Egress audit needs an allowlist on ${label} sandboxes.`;
  }
  return `Egress audit is not available for ${label} sandboxes.`;
}

export type SessionRegistrationContext = {
  cloudAgentAuthority?: CloudAgentAuthority;
  sidebarAdmission?: string;
  env: Env;
  /** The invocation's context, for a secret read's bundle revalidation. */
  executionCtx?: SecretsExecutionContext;
  signal?: AbortSignal;
  userId: string;
  authToken: string;
  utsPrepareBearer?: string;
  botWorkGrant?: BotWorkGrant;
  botId?: string;
  hostedTenant?: TRPCContext['hostedTenant'];
  legacyTokenOrganizationId?: string;
  utsSessionReaderOrganizationId?: string;
  /** The STS workload that admitted the internal call, when one did. */
  internalServiceWorkload?: string;
};

export type SessionRegistrationResult = {
  cloudAgentSessionId: string;
  kiloSessionId: string;
  sandboxId: SandboxId;
  sandboxKind?: PlacedSandboxKind;
  sandboxProvider: SandboxSelection['provider'];
  worktreeId?: CloudAgentWorktreeId;
  sandboxAllocation?: SandboxAllocation;
  sandboxProviderBinding: SandboxProviderBinding;
  /**
   * Canonical initial turn reserved for a later split initiation request.
   * Omitted for a clone-only create, which has no synthetic initial turn.
   */
  initialTurn?: AcceptedExecutionTurn;
};

export type StartedSessionResult = Omit<SessionRegistrationResult, 'initialTurn'> & {
  admission: Extract<SessionMessageAdmissionResult, { success: true }>;
};

function acceptInitialTurn(initialTurn: ExecutionTurnSubmission): AcceptedExecutionTurn {
  const messageId = initialTurn.id ?? createMessageId();
  return initialTurn.type === 'prompt'
    ? {
        type: 'prompt',
        messageId,
        prompt: initialTurn.prompt,
        attachments: initialTurn.attachments,
      }
    : {
        type: 'command',
        messageId,
        command: initialTurn.command,
        arguments: initialTurn.arguments,
      };
}

export function executionTurnSubmissionFromAcceptedTurn(
  turn: AcceptedExecutionTurn
): ExecutionTurnSubmission {
  return turn.type === 'prompt'
    ? {
        type: 'prompt',
        id: turn.messageId,
        prompt: turn.prompt,
        attachments: turn.attachments,
      }
    : {
        type: 'command',
        id: turn.messageId,
        command: turn.command,
        arguments: turn.arguments,
      };
}

type NewSessionAllocation = SessionRegistrationResult & {
  generatedBranch: string;
  credentialContainment: CredentialContainment;
  rollbackCliSession: () => Promise<void>;
  runtimeAuthorization?: DelegatedRuntimeTokens & { seal: string };
  botRuntimeToken?: string;
  builtinAgents?: RuntimeBuiltinAgents;
};

/**
 * Allocation failure stages reported to the operation ledger, matching the
 * `session_create_settled` `failure_stage` enum for pre-DO work.
 */
type SessionLedgerAllocationFailureStage = 'report' | 'sandbox' | 'ownership_row';

/** Session ledger `failure_stage` values (allocation + DO rejection). */
type SessionLedgerFailureStage =
  | SessionLedgerAllocationFailureStage
  | 'registration'
  | 'initial_admission';

type SessionReportStore = ReturnType<typeof createCloudAgentReportStore>;

/**
 * Optional ledger hooks threaded through creation so the create effect records
 * progress and settles the operation exactly once. Failure hooks are
 * best-effort: a ledger write failure must never mask the primary creation
 * outcome. `onSuccess` is not, because a lost settle would report success on a
 * non-terminal row.
 */
type SessionCreationLedgerHooks = {
  db: WorkerDb;
  reportStore: SessionReportStore;
  rowId: string;
  worktreeEnabled: boolean;
  finalizationVersion: 1 | 2;
  /** Settle the row `failed` at the given stage. */
  onFailure: (stage: SessionLedgerFailureStage, outcomeCode: string) => Promise<void>;
  /** The DO RPC threw; the commit outcome is unknown. */
  onTransportFailure: () => Promise<void>;
  /** The DO confirmed registration (and initial admission when one exists). */
  onSuccess: (result: {
    cloudAgentSessionId: string;
    kiloSessionId: string;
    admission?: { messageId: string; compatibilityDelivery: 'sent' | 'queued' };
  }) => Promise<void>;
};

/** Result returned to the prepare handler for ledger-guarded creates. */
export type LedgerSessionCreateResult = {
  cloudAgentSessionId: string;
  kiloSessionId: string;
  worktreeId?: CloudAgentWorktreeId;
  messageId?: string;
  delivery?: 'sent' | 'queued';
  replayed?: boolean;
};

export type SessionLedgerCreateOptions = {
  billingOrigin?: string;
  operationKey: string;
  includeInitialMessage?: boolean;
  resolveSavedAllocationBeforeAdmission?: boolean;
  /** Epoch ms when the user intent started, used for the outbox duration. */
  startedAt: number;
};

export function assertSessionOperationIdentity(
  row: OperationLedgerRow,
  expected: {
    userId: string;
    intent: SessionOperationIntent;
    organizationId?: string | null;
    resourceKey?: string | null;
  }
): void {
  if (
    row.domain !== 'session' ||
    row.kilo_user_id !== expected.userId ||
    row.intent !== expected.intent ||
    !sameOrganizationId(row.organization_id, expected.organizationId) ||
    row.resource_key !== (expected.resourceKey ?? null)
  ) {
    throw conflicts.sessionConflict(conflicts.OPERATION_KEY_REUSE_MISMATCH_MESSAGE);
  }
}

/** Lease for the `admitted` create claim (retry window). */
const SESSION_CREATE_LEDGER_LEASE_SECONDS = 120;

/**
 * Row age after which a reconcile that still sees no Durable Object state at all
 * treats the original `createSessionWithInitialAdmission` RPC as definitively
 * lost and settles the row `failed`. Below it, the same reconcile keeps
 * conflicting with `creation_in_progress`.
 *
 * 900 seconds is 7.5x the 120-second create lease and far longer than any
 * Durable Object RPC (or its retry budget) can survive, so a merely slow
 * or in-flight create is never abandoned. One call site, one value: do not make
 * it configurable.
 */
export const SESSION_CREATE_ABANDON_AFTER_SECONDS = 900;

/** Outcome code stored on a row abandoned because the create RPC was lost. */
export const SESSION_CREATE_ABANDONED_OUTCOME_CODE = 'create_rpc_abandoned';

/**
 * Ledger `canonical_result` key marking the recorded destination IDs as dead
 * after an explicit clone rejection. A same-key retry must never resume them;
 * the next intent allocates fresh IDs.
 */
export const SESSION_CREATE_TOMBSTONED_IDS_KEY = 'tombstonedDestinationIds';

/** Carries the allocation failure stage so the ledger can settle it. */
class SessionAllocationStageError extends Error {
  readonly stage: SessionLedgerAllocationFailureStage;

  constructor(stage: SessionLedgerAllocationFailureStage, cause: unknown) {
    super('Session allocation failed', { cause });
    this.name = 'SessionAllocationStageError';
    this.stage = stage;
  }
}

/** Re-throws the original error on the split path and the tagged error on the ledger path. */
function rethrowAllocationFailure(
  ledger: SessionCreationLedgerHooks | undefined,
  stage: SessionLedgerAllocationFailureStage,
  error: unknown
): never {
  if (ledger) {
    throw new SessionAllocationStageError(stage, error);
  }
  throw error;
}

/**
 * A ledger row recorded before the plane migration can carry `agent_*`
 * canonical IDs. Those sessions have no control-plane registration path, so a
 * takeover must reject them before any DO or ingest write.
 */
function assertStoredControlPlaneSessionId(sessionId: unknown): asserts sessionId is string {
  if (typeof sessionId !== 'string' || !isControlSession(sessionId)) {
    throw conflicts.creationInProgress();
  }
}

/** Stable message for the typed retryable internal settle-failure error. */
const SESSION_CREATE_SETTLE_FAILED_MESSAGE = 'session_creation_settle_failed';

/**
 * Terminal settle for an outcome the caller is about to report (a confirmed
 * success, or a reconcile-confirmed terminal failure). A settle failure must
 * not be swallowed: the row would stay non-terminal while the client treats the
 * key as finished. It surfaces a typed retryable internal error instead, and
 * the canonical IDs recorded by progress keep the same-key retry on the
 * reconcile ladder.
 */
async function settleTerminalOutcome(db: WorkerDb, input: SettleOperationInput): Promise<void> {
  try {
    await settleOperation(db, input);
  } catch (error) {
    logger
      .withFields({ error: error instanceof Error ? error.message : String(error) })
      .error('Failed to settle session create operation ledger row after a confirmed outcome');
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: SESSION_CREATE_SETTLE_FAILED_MESSAGE,
      cause: {
        error: 'SESSION_CREATE_SETTLE_FAILED',
        message: SESSION_CREATE_SETTLE_FAILED_MESSAGE,
        retryable: true,
      },
    });
  }
}

/**
 * Best-effort ledger write: a failure is logged and never masks the primary
 * creation outcome. The row then stays `admitted`/`reconcile_pending` and the
 * same-key retry ladder recovers it.
 */
async function bestEffortLedgerWrite(work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch (error) {
    logger
      .withFields({ error: error instanceof Error ? error.message : String(error) })
      .warn('Failed to write session create operation ledger row');
  }
}

/**
 * Marks the recorded destination IDs as dead after an explicit clone
 * rejection, before the terminal settle. Best-effort: a tombstone write failure
 * must never mask the primary rejection outcome.
 */
async function recordCloneTombstone(
  ledger: SessionCreationLedgerHooks,
  ids: { cloudAgentSessionId: string; kiloSessionId: string }
): Promise<void> {
  await bestEffortLedgerWrite(() =>
    recordOperationProgress(ledger.db, ledger.rowId, {
      [SESSION_CREATE_TOMBSTONED_IDS_KEY]: ids,
    })
  );
}

/** Resolves the analytics identity channel (user email); falls back to the user id. */
async function resolveSessionCreateDistinctId(db: WorkerDb, userId: string): Promise<string> {
  try {
    const [user] = await db
      .select({ email: kilocode_users.google_user_email })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, userId))
      .limit(1);
    return user?.email ?? userId;
  } catch (error) {
    logger
      .withFields({ error: error instanceof Error ? error.message : String(error) })
      .warn('Failed to resolve user email for session create outbox event');
    return userId;
  }
}

type SessionCreateSettledOutcome = 'completed' | 'failed';

function sessionCreateSettledOutboxEvent(params: {
  distinctId: string;
  outcome: SessionCreateSettledOutcome;
  admission: 'new' | 'takeover';
  failureStage?: SessionLedgerFailureStage;
  startedAt: number;
  inOrganization: boolean;
}): OutboxEventInput {
  return {
    eventName: 'session_create_settled',
    distinctId: params.distinctId,
    properties: {
      source: 'server',
      surface: 'session',
      phase: 'terminal',
      creation_target: 'cloud',
      outcome: params.outcome,
      admission: params.admission,
      ...(params.failureStage ? { failure_stage: params.failureStage } : {}),
      duration_ms: Math.max(0, Date.now() - params.startedAt),
      in_organization: params.inOrganization,
    },
  };
}

/**
 * Clone rejections that report an interrupted copy rather than a create the
 * caller got wrong, so the same create may run again. `source_digest_changed`
 * is the source transcript changing while the copy read it, which a session
 * that is still being written to does. `clone_setup_failed` is the copy's own
 * staging failing, including the destination stage being reset underneath it;
 * a source row too large to stage is the one permanent reason it carries, and
 * a second attempt reports that just as clearly. Every other code is a
 * permanent answer about the caller's input, the source, or the destination.
 */
const RETRYABLE_CLONE_REJECTION_CODES: Partial<Record<SessionCloneRejectionCode, true>> = {
  source_digest_changed: true,
  clone_setup_failed: true,
};

/** True when a clone rejection may succeed if the same create runs again. */
export function isRetryableCloneRejection(code: SessionCloneRejectionCode): boolean {
  return RETRYABLE_CLONE_REJECTION_CODES[code] === true;
}

/**
 * Create the Session Ingest ownership row, copying the source transcript when
 * the request is a clone.
 *
 * A copy that only failed because the source changed under it is retried once
 * here, against the source as it stands at the second attempt. The rejection
 * resets the destination stage and writes no PostgreSQL row, so the retry
 * copies from scratch instead of resuming work built on the old digest. One
 * attempt is the whole budget: a source that keeps changing still reports the
 * rejection, and every other outcome reaches the caller unchanged.
 */
export async function createIngestOwnershipRow(
  env: Env,
  params: CreateSessionForCloudAgentParams
): Promise<CreateSessionForCloudAgentResult | undefined> {
  const attempts = params.cloneFromKiloSessionId === undefined ? 1 : 2;
  for (let attempt = 1; ; attempt += 1) {
    let result: CreateSessionForCloudAgentResult | undefined;
    try {
      result = await sessionIngest(env).createSessionForCloudAgent(params);
    } catch (error) {
      logger
        .withFields({
          kiloSessionId: params.sessionId,
          cloudAgentSessionId: params.cloudAgentSessionId,
          kiloUserId: params.kiloUserId,
          error: error instanceof Error ? error.message : String(error),
        })
        .error('session-ingest RPC createSessionForCloudAgent failed');
      throw error;
    }
    if (
      attempt >= attempts ||
      result?.status !== 'rejected' ||
      result.code !== 'source_digest_changed'
    ) {
      return result;
    }
    logger
      .withFields({
        kiloSessionId: params.sessionId,
        cloudAgentSessionId: params.cloudAgentSessionId,
        sourceSessionId: params.cloneFromKiloSessionId,
        attempt,
      })
      .warn('Session clone source changed during the copy; copying the source again');
  }
}

/**
 * Turn an ingest rejection into the error the caller's surface shows. A refused
 * organization is a permanent authorization answer, so it keeps the same
 * forbidden message as the preflight membership check. An interrupted copy is
 * a conflict the caller can retry, not a request to correct; every other
 * rejection carries its stable code on the request error.
 */
export function ingestRejectionError(code: SessionCloneRejectionCode): TRPCError {
  if (code === 'organization_access_denied') {
    return new TRPCError({
      code: 'FORBIDDEN',
      message: 'You do not have access to this organization',
    });
  }
  if (isRetryableCloneRejection(code)) {
    return new TRPCError({ code: 'CONFLICT', message: code });
  }
  return new TRPCError({ code: 'BAD_REQUEST', message: code });
}

async function recordPostSetupFailure(record: () => Promise<unknown>): Promise<void> {
  try {
    await record();
  } catch {
    logger.warn('Failed to record Cloud Agent setup failure after Durable Object outcome');
  }
}

/**
 * Canonical repository URL for the session-ingest ownership row. GitHub builds
 * the URL from the `owner/repo` slug; every other provider already carries a
 * URL. The value is normalized before it leaves this module.
 */
function deriveCanonicalRepositoryUrl(repository: SessionRepositoryRequest): string | undefined {
  if (repository.type === 'github') {
    return normalizeGitUrl(`https://github.com/${repository.repo}`);
  }
  return normalizeGitUrl(repository.url);
}

/**
 * Stacked-workspace fields written on the worktree's first session-ingest
 * ownership row. Later rows for the same worktree never overwrite them.
 */
function stackedOwnershipFields(
  input: SessionRegistrationInput
): Pick<CreateSessionForCloudAgentParams, 'parentWorktreeId' | 'baseBranch' | 'baseSha'> {
  return {
    ...(input.parentWorktreeId === undefined ? {} : { parentWorktreeId: input.parentWorktreeId }),
    ...(input.repository?.baseBranch === undefined
      ? {}
      : { baseBranch: input.repository.baseBranch }),
    ...(input.repository?.baseSha === undefined ? {} : { baseSha: input.repository.baseSha }),
  };
}

/**
 * The one complete Session Ingest ownership request for a create. Fresh
 * allocation and both resume windows call this so every window sends the same
 * fields (clone source, title, organization, platform, git URL, resolved
 * profile id, and the worktree id plus location when the allocation has a
 * worktree). A continuation first session is a clone-only create that also
 * carries a worktree, so the resume path must include the worktree fields the
 * clone resume previously omitted.
 */
function ownershipRequestForCreate(
  input: SessionRegistrationInput,
  ctx: SessionRegistrationContext,
  allocation: {
    cloudAgentSessionId: string;
    kiloSessionId: string;
    sandboxId: SandboxId;
    sandboxProvider: SessionRegistrationResult['sandboxProvider'];
    worktreeId?: CloudAgentWorktreeId;
    generatedBranch: string;
  }
): CreateSessionForCloudAgentParams {
  const worktreeId = allocation.worktreeId;
  // With automatic branch creation off and no explicit branch, the wrapper
  // chooses the repository default branch. The row records no branch until the
  // outcome reports the one it checked out.
  const usesGeneratedBranch =
    input.finalization?.autoBranch !== false ||
    input.repository.baseBranch !== undefined ||
    input.hostedGitHubRepositories !== undefined;
  return {
    sessionId: allocation.kiloSessionId,
    kiloUserId: ctx.userId,
    cloudAgentSessionId: allocation.cloudAgentSessionId,
    organizationId: input.options?.kilocodeOrganizationId,
    createdOnPlatform: input.options?.createdOnPlatform ?? 'cloud-agent',
    title: input.ownershipTitle ?? formatDefaultSessionTitle(),
    gitUrl: deriveCanonicalRepositoryUrl(input.repository),
    gitBranch:
      input.repository.branch ?? (usesGeneratedBranch ? allocation.generatedBranch : undefined),
    ...stackedOwnershipFields(input),
    profileId: input.profile?.resolvedProfileId,
    // Always present (undefined when there is no clone), matching the previous
    // ingest request shape.
    cloneFromKiloSessionId: input.clone?.cloneFromKiloSessionId,
    ...(input.clone?.cloneUpToMessageId
      ? { cloneUpToMessageId: input.clone.cloneUpToMessageId }
      : {}),
    ...(worktreeId ? { cloudAgentWorktreeId: worktreeId } : {}),
    ...(worktreeId
      ? {
          cloudAgentWorktreeLocation: {
            sandboxId: allocation.sandboxId,
            provider: cloudAgentWorktreeProvider(allocation.sandboxProvider),
          },
        }
      : {}),
  };
}

function computeCredentialContainment(
  sessionId: string,
  input: SessionRegistrationInput
): CredentialContainment {
  const controlPlaneContainment = getControlPlaneCredentialContainment(
    sessionId,
    input.repository,
    true
  );
  if (controlPlaneContainment) return controlPlaneContainment;
  return {
    github: input.repository.type === 'github',
    gitlab: input.repository.type === 'gitlab',
    bitbucket: input.repository.type === 'bitbucket',
    kilocode: true,
  };
}

/**
 * Client provenance values trusted to create the first hosted session of a
 * workspace. Each provenance is only accepted with the origin its owning
 * endpoint sets server-side; a caller cannot select a trusted pair through a
 * public input field.
 */
const TRUSTED_WORKTREE_CREATE_ORIGINS: Readonly<Record<string, string>> = {
  browser: 'cloud-agent-web',
  'agent-manager': 'agent-manager',
};

export function isTrustedWorktreeCreateOrigin(
  provenance: string | undefined,
  createdOnPlatform: string | undefined
): boolean {
  return (
    provenance !== undefined && TRUSTED_WORKTREE_CREATE_ORIGINS[provenance] === createdOnPlatform
  );
}

/**
 * A scoped Cloud Agent launch is authenticated by the parent authority in the
 * request context, not by caller-selected provenance or origin.
 */
export function isAuthenticatedChildWorktreeCreate(
  input: Pick<SessionRegistrationInput, 'parentCloudAgentSessionId' | 'options'>,
  ctx: Pick<SessionRegistrationContext, 'cloudAgentAuthority'>
): boolean {
  return (
    ctx.cloudAgentAuthority !== undefined &&
    input.parentCloudAgentSessionId !== undefined &&
    input.parentCloudAgentSessionId === ctx.cloudAgentAuthority.parentSessionId
  );
}

export function isEligibleFirstWorktreeSession(
  input: SessionRegistrationInput,
  ctx: SessionRegistrationContext
): boolean {
  if (input.options?.operationKey === undefined || ctx.botId !== undefined) {
    return false;
  }
  // A continuation first session is a clone-only create placed in the
  // workspace worktree. Only the hosted continuation handler and the
  // internal browser prepare path set the marker.
  if (input.options?.workspaceContinuation === true) {
    return (
      (input.options.clientProvenance === 'agent-manager' ||
        (input.options.clientProvenance === 'browser' &&
          input.parentCloudAgentSessionId === undefined)) &&
      input.options.createdOnPlatform === 'cloud-agent-web' &&
      input.initialTurn === undefined &&
      input.clone !== undefined
    );
  }
  // Only the IDE Agent Manager may create a workspace with no first turn; the
  // first prompt arrives later through the same root session.
  return (
    (isTrustedWorktreeCreateOrigin(
      input.options?.clientProvenance,
      input.options?.createdOnPlatform
    ) ||
      isAuthenticatedChildWorktreeCreate(input, ctx)) &&
    (input.initialTurn !== undefined ||
      (input.parentCloudAgentSessionId === undefined &&
        input.options?.clientProvenance === 'agent-manager' &&
        input.options?.createdOnPlatform === 'agent-manager')) &&
    input.clone === undefined
  );
}

function worktreeEnabledForCreate(
  input: SessionRegistrationInput,
  ctx: SessionRegistrationContext,
  row: OperationLedgerRow
): boolean {
  const recorded = row.canonical_result?.[SESSION_CREATE_WORKTREE_ENABLED_KEY];
  if (recorded !== undefined) {
    if (typeof recorded !== 'boolean') throw conflicts.creationInProgress();
    if (recorded && ctx.botId !== undefined) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'session_creation_failed' });
    }
    return recorded;
  }
  if (
    !isEligibleFirstWorktreeSession(input, ctx) ||
    input.options?.operationKey !== row.operation_key
  ) {
    return false;
  }
  const recordedIds = canonicalSessionIds(row);
  if (recordedIds) return isControlSession(recordedIds.cloudAgentSessionId);

  return true;
}

function finalizationVersionForCreate(row: OperationLedgerRow): 1 | 2 {
  const recorded = row.canonical_result?.[SESSION_CREATE_FINALIZATION_VERSION_KEY];
  if (recorded !== undefined) {
    if (recorded !== 1 && recorded !== 2) throw conflicts.creationInProgress();
    return recorded;
  }
  return canonicalSessionIds(row) ? 1 : 2;
}

function effectiveSessionRegistrationInput(
  input: SessionRegistrationInput,
  worktreeEnabled: boolean,
  finalizationVersion: 1 | 2
): SessionRegistrationInput {
  if (!worktreeEnabled || finalizationVersion === 2) return input;
  return {
    ...input,
    finalization: { ...input.finalization, autoCommit: false },
  };
}

/**
 * The authority a trusted create path may use to mark its freshly registered
 * child as verified. A scoped create only qualifies when its own input names
 * that authority's parent, owner and organization.
 */
function verifiedChildAuthority(
  input: SessionRegistrationInput,
  ctx: SessionRegistrationContext
): CloudAgentAuthority | undefined {
  const authority = ctx.cloudAgentAuthority;
  if (
    authority === undefined ||
    input.parentCloudAgentSessionId !== authority.parentSessionId ||
    authority.ownerId !== ctx.userId ||
    !sameOrganizationId(input.options?.kilocodeOrganizationId ?? null, authority.organizationId)
  ) {
    return undefined;
  }
  return authority;
}

// Discovery hints must not fail an authorized create; ledger retries repair missed writes.
async function recordParentChildSession(
  input: SessionRegistrationInput,
  ctx: SessionRegistrationContext,
  child: {
    cloudAgentSessionId: string;
    initialMessageId?: string;
    worktreeId?: string;
  },
  options?: { verified?: boolean }
): Promise<void> {
  const parentSessionId = input.parentCloudAgentSessionId;
  if (parentSessionId === undefined) return;
  const authority =
    options?.verified === true &&
    (child.initialMessageId !== undefined || child.worktreeId !== undefined)
      ? verifiedChildAuthority(input, ctx)
      : undefined;
  const hint = {
    cloudAgentSessionId: child.cloudAgentSessionId,
    ...(child.initialMessageId === undefined ? {} : { initialMessageId: child.initialMessageId }),
    ...(child.worktreeId === undefined ? {} : { worktreeId: child.worktreeId }),
  };
  const stub = getWorkspaceStub(ctx.env, ctx.userId, parentSessionId);
  try {
    await stub.recordChild({ ...hint, ...(authority === undefined ? {} : { authority }) });
  } catch (error) {
    let failure = error;
    if (authority !== undefined) {
      // A rejected verified write must still leave a discovery hint; the
      // verification retry can repair it later.
      try {
        await stub.recordChild(hint);
        return;
      } catch (hintError) {
        failure = hintError;
      }
    }
    logger
      .withFields({
        parentCloudAgentSessionId: parentSessionId,
        cloudAgentSessionId: child.cloudAgentSessionId,
        ...(child.initialMessageId === undefined
          ? {}
          : { initialMessageId: child.initialMessageId }),
        ...(child.worktreeId === undefined ? {} : { worktreeId: child.worktreeId }),
        error: failure instanceof Error ? failure.message : String(failure),
      })
      .warn('Failed to record Cloud Agent child session registry hint');
  }
}

const worktreeIdOf = (id: string) => `${WORKTREE_PREFIX}${id.slice(SESSION_PREFIX.length)}`;
function recordedChildWorktreeId(
  row: OperationLedgerRow,
  cloudAgentSessionId: string
): CloudAgentWorktreeId | undefined {
  if (row.canonical_result?.[SESSION_CREATE_WORKTREE_ENABLED_KEY] !== true) return undefined;
  const parsed = cloudAgentWorktreeIdSchema.safeParse(worktreeIdOf(cloudAgentSessionId));
  return parsed.success ? parsed.data : undefined;
}

/**
 * The runtime-authorization signing secret could not be read. The read is classified and
 * the caller owns the answer: only a retained split preparation may invite a retry.
 */
class RuntimeAuthorizationSecretUnavailableError extends Error {
  constructor(readonly secretFailure: SecretReadFailure) {
    super(SESSION_AUTHORIZATION_UNAVAILABLE_MESSAGE);
    this.name = 'RuntimeAuthorizationSecretUnavailableError';
  }
}

/**
 * Reads the secret that seals the runtime authorization. A failure is always classified:
 * the bundle's typed reason, `empty` for an empty value, or `unclassified` otherwise, so
 * the caller's log always names a bounded reason.
 */
async function readRuntimeAuthorizationSecret(
  ctx: SessionRegistrationContext
): Promise<{ type: 'read'; secret: string } | { type: 'failed'; failure: SecretReadFailure }> {
  try {
    const secret = await readCloudAgentNextSecret(ctx.env, 'NEXTAUTH_SECRET', ctx.executionCtx);
    return secret === ''
      ? { type: 'failed', failure: { reason: 'empty', retryable: false } }
      : { type: 'read', secret };
  } catch (error) {
    return {
      type: 'failed',
      failure: secretReadFailure(error) ?? { reason: 'unclassified', retryable: false },
    };
  }
}

/**
 * The answer for a failed runtime-authorization secret read. A retryable read answers
 * SERVICE_UNAVAILABLE only where the caller allowed it; every other caller keeps the base
 * internal error.
 */
function runtimeAuthorizationSecretError(
  secretFailure: SecretReadFailure,
  allowRetry: boolean
): TRPCError {
  return new TRPCError({
    code: allowRetry && secretFailure.retryable ? 'SERVICE_UNAVAILABLE' : 'INTERNAL_SERVER_ERROR',
    message: SESSION_AUTHORIZATION_UNAVAILABLE_MESSAGE,
  });
}

function rethrowRuntimeAuthorizationSecret(error: unknown, allowRetry: boolean): never {
  if (error instanceof RuntimeAuthorizationSecretUnavailableError) {
    throw runtimeAuthorizationSecretError(error.secretFailure, allowRetry);
  }
  throw error;
}

async function issueSessionRuntimeAuthorization(
  input: SessionRegistrationInput,
  ctx: SessionRegistrationContext,
  cloudAgentSessionId: string,
  initialTurn: AcceptedExecutionTurn | undefined
): Promise<NewSessionAllocation['runtimeAuthorization']> {
  const orgId = input.options?.kilocodeOrganizationId;
  if (input.parentCloudAgentSessionId !== undefined && !isPolicyBearingAuthToken(ctx.authToken)) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Cloud Agent spawn requires modern workspace authorization',
    });
  }
  if (ctx.cloudAgentAuthority) {
    const authority = ctx.cloudAgentAuthority;
    const runtimeAuthorization = await getWorkspaceStub(
      ctx.env,
      ctx.userId,
      authority.parentSessionId
    )
      .authorizeChild({
        authority,
        childSessionId: cloudAgentSessionId,
        stackOnWorktreeId: input.parentWorktreeId,
      })
      .catch((error: unknown) => {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message:
            error instanceof Error && error.message === CLOUD_AGENT_STACK_TARGET_DENIED
              ? CLOUD_AGENT_STACK_TARGET_DENIED
              : 'Cloud Agent parent authorization unavailable',
        });
      });
    await assertKiloModelAvailable({
      env: ctx.env,
      ctx: ctx.executionCtx,
      submittedModel: input.agent.model,
      originalToken: issuedRuntimeToken(
        runtimeAuthorization,
        modelValidationAudience(ctx.env, orgId)
      ),
      originalOrganizationId: orgId,
      createdOnPlatform: input.options?.createdOnPlatform,
      procedure: 'scoped_child_session_create',
    });
    return runtimeAuthorization;
  }
  let runtimeAuthorization: NewSessionAllocation['runtimeAuthorization'];
  if (isPolicyBearingAuthToken(ctx.authToken)) {
    const secretRead = await readRuntimeAuthorizationSecret(ctx);
    if (secretRead.type === 'failed') {
      logger
        .withFields({
          logTag: 'session_runtime_authorization_secret_unavailable',
          secretReason: secretRead.failure.reason,
          retryable: secretRead.failure.retryable,
        })
        .error('Runtime authorization signing secret could not be read');
      throw new RuntimeAuthorizationSecretUnavailableError(secretRead.failure);
    }
    const nextAuthSecret = secretRead.secret;
    const created = await createRuntimeAuthorization({
      token: ctx.authToken,
      secret: nextAuthSecret,
      connectionString: ctx.env.HYPERDRIVE.connectionString,
      resourceKind: 'cloud-agent-next',
      resourceId: cloudAgentSessionId,
      environment: resolveRuntimeEnvironment(ctx.env.ENVIRONMENT),
      ...runtimeAuthorizationLifetime(ctx.env),
      audienceMode: 'per-destination',
      onAdmissionRejected: reason =>
        logRuntimeAuthorizationDiagnostic(cloudAgentSessionId, 'admission', reason),
      ...(orgId ? { organizationId: orgId } : {}),
      onBindingRejected: reason =>
        logRuntimeAuthorizationDiagnostic(cloudAgentSessionId, 'binding_check', reason),
    }).catch((error: unknown) => {
      if (error instanceof RuntimeAuthorizationRevokedError) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Runtime authorization denied' });
      }
      throw error;
    });
    runtimeAuthorization = {
      ...issuedRuntimeTokens(created.tokens),
      seal: await sealRuntimeAuthorization(created.authorization, nextAuthSecret),
    };
    // Only a model the caller's organization catalogue makes available may serve a
    // session. This create-time check answers that for a prompt turn, which carries
    // the model in this request. The AI gateway enforces the same requirement for
    // the session at inference time (`resolveProviderAndPolicy` ->
    // `getEffectiveModelDecision`), before any upstream request.
    if (initialTurn?.type === 'prompt') {
      await assertKiloModelAvailable({
        env: ctx.env,
        ctx: ctx.executionCtx,
        submittedModel: input.agent.model,
        originalToken: issuedRuntimeToken(
          runtimeAuthorization,
          modelValidationAudience(ctx.env, orgId)
        ),
        originalOrganizationId: orgId,
        createdOnPlatform: input.options?.createdOnPlatform,
        procedure: 'runtime_authorized_session_create',
      });
    }
  }

  return runtimeAuthorization;
}

async function filterUnavailableBuiltinAgentModels(
  builtinAgents: RuntimeBuiltinAgents | undefined,
  input: SessionRegistrationInput,
  ctx: SessionRegistrationContext,
  sessionId: string,
  runtimeAuthorization: NewSessionAllocation['runtimeAuthorization']
): Promise<RuntimeBuiltinAgents | undefined> {
  if (builtinAgents === undefined) return undefined;
  const organizationId = input.options?.kilocodeOrganizationId;
  const availability = new Map<string, Promise<boolean>>();
  const filtered: RuntimeBuiltinAgents = {};
  await Promise.all(
    RUNTIME_BUILTIN_AGENT_SLUGS.map(async slug => {
      const override = builtinAgents[slug];
      if (override === undefined) return;
      const model = override.model;
      if (typeof model !== 'string') {
        filtered[slug] = override;
        return;
      }
      const modelId = dispatchedKilocodeModelId(model) ?? model;
      const procedure = ctx.botWorkGrant
        ? 'builtin_agent_model_bot_grant'
        : 'builtin_agent_model_validation';
      let validation = availability.get(model);
      if (!validation) {
        const grant = ctx.botWorkGrant;
        const check = grant
          ? authorizeBotSession({
              env: ctx.env,
              ctx: ctx.executionCtx,
              binding: grant.binding,
              sessionId,
              phase: 'prepare',
              modelId,
              ...('scope' in grant.binding
                ? { repository: automationRepositoryIdentity(input.repository) }
                : {}),
            })
          : assertKiloModelAvailable({
              env: ctx.env,
              ctx: ctx.executionCtx,
              submittedModel: model,
              originalToken: runtimeAuthorization
                ? issuedRuntimeToken(
                    runtimeAuthorization,
                    modelValidationAudience(ctx.env, organizationId)
                  )
                : ctx.authToken,
              originalOrganizationId: organizationId,
              createdOnPlatform: input.options?.createdOnPlatform,
              procedure,
            });
        validation = check.then(
          () => true,
          (error: unknown) => {
            logger
              .withFields({
                userId: ctx.userId,
                orgId: organizationId,
                slug,
                model: modelId,
                procedure,
                errorClass: error instanceof Error ? error.name : typeof error,
                ...(error instanceof TRPCError ? { errorCode: error.code } : {}),
              })
              .warn('Dropping built-in agent model override that failed availability validation');
            return false;
          }
        );
        availability.set(model, validation);
      }
      if (await validation) {
        filtered[slug] = override;
      } else if (override.disable !== undefined) {
        filtered[slug] = { disable: override.disable };
      }
    })
  );
  return filtered;
}

async function assertSandboxAllocationMembership(
  input: SessionRegistrationInput,
  ctx: SessionRegistrationContext
): Promise<void> {
  if (input.runtime?.sandboxAllocation === undefined) return;
  const orgId = input.options?.kilocodeOrganizationId;
  if (!orgId) return;
  await assertOrganizationMembership(getPgDb(ctx.env), ctx.userId, orgId);
}

function sandboxSmallReplacementForSession(
  input: SessionRegistrationInput,
  ctx: SessionRegistrationContext,
  sessionId: string,
  options?: { billingOrigin?: string }
): SandboxAllocation | undefined {
  return cloudflareSandboxSmallNativeReplacement({
    env: ctx.env,
    orgId: input.options?.kilocodeOrganizationId,
    userId: ctx.userId,
    sessionId,
    requestedAllocation: requestedSandboxAllocation(input),
    contained: hasCredentialContainment(computeCredentialContainment(sessionId, input)),
    createdOnPlatform: input.options?.createdOnPlatform,
    billingOrigin: options?.billingOrigin,
  });
}

async function allocateNewSession(
  input: SessionRegistrationInput,
  ctx: SessionRegistrationContext,
  reportStore: SessionReportStore,
  options?: { billingOrigin?: string },
  ledger?: SessionCreationLedgerHooks,
  precomputedSnapshot?: SandboxSelectionSnapshot
): Promise<NewSessionAllocation> {
  await assertSandboxAllocationMembership(input, ctx);
  const requestedAllocation = requestedSandboxAllocation(input);
  const orgId = input.options?.kilocodeOrganizationId;
  const capability = allocationCapabilityFor(input, options?.billingOrigin);
  // Every allocation is validated when it is allocated, whether the client chose
  // it or saved settings resolved it, so a pinned retry cannot outlive the
  // owner's access to sandbox selection.
  if (requestedAllocation !== undefined) {
    await assertSandboxAllocationAvailable(
      ctx.env,
      { userId: ctx.userId, orgId },
      requestedAllocation,
      capability,
      ctx.executionCtx,
      precomputedSnapshot
    );
  }
  const initialTurn = input.initialTurn ? acceptInitialTurn(input.initialTurn) : undefined;
  const grant = ctx.botWorkGrant;
  if (grant && !grant.launch) throw botGrantDenied();
  const cloudAgentSessionId = grant?.launch?.sessionId ?? generateSessionId();
  let kiloSessionId = input.options?.kiloSessionId ?? generateKiloSessionId();
  let botRuntimeToken: string | undefined;
  if (grant?.launch) {
    const { sessionId, deadline } = grant.launch;
    const modelId = dispatchedKilocodeModelId(input.agent.model);
    if (initialTurn?.type !== 'prompt' || !modelId || input.clone) throw botGrantDenied();
    await authorizeBotSession({
      env: ctx.env,
      ctx: ctx.executionCtx,
      binding: grant.binding,
      sessionId,
      phase: 'prepare',
      modelId,
      ...('scope' in grant.binding
        ? { repository: automationRepositoryIdentity(input.repository) }
        : {}),
    });
    const secret = await readCloudAgentNextSecret(
      ctx.env,
      'NEXTAUTH_SECRET',
      ctx.executionCtx
    ).catch(() => undefined);
    if (!secret) throw botDependencyUnavailable();
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const mac = await crypto.subtle.sign(
      'HMAC',
      key,
      encoder.encode(
        canonicalJson([
          'cloud-agent-next:bot-launch-intent:v1',
          sessionId,
          await sessionCreateIntentFingerprint(input),
          input.options?.callbackTarget ?? null,
          input.initialTurn?.id ?? null,
          input.profile?.resolved?.envVars ?? input.profile?.overrides?.envVars ?? {},
        ])
      )
    );
    const intentFingerprint = Buffer.from(mac).toString('hex');
    const reservation = {
      binding: grant.binding,
      sessionId,
      deadline,
      kiloSessionId,
      initialMessageId: initialTurn.messageId,
      intentFingerprint,
    };
    const result = await getSandboxSessionStub(ctx.env, ctx.userId, sessionId).reserveBotRuntime(
      reservation,
      grant.token
    );
    if (result.kind === 'denied') throw botGrantDenied();
    if (result.kind === 'unavailable') throw botDependencyUnavailable();
    botRuntimeToken = result.token;
    kiloSessionId = result.kiloSessionId;
    initialTurn.messageId = result.initialMessageId;
  }
  const sandboxAllocation = resolveNewSessionSandboxAllocation({
    env: ctx.env,
    orgId,
    userId: ctx.userId,
    sessionId: cloudAgentSessionId,
    requestedAllocation,
    contained: hasCredentialContainment(computeCredentialContainment(cloudAgentSessionId, input)),
    createdOnPlatform: input.options?.createdOnPlatform,
    billingOrigin: options?.billingOrigin,
  });
  try {
    assertEnvironmentSupportsSandbox({
      environment: input.environment,
      allocation: sandboxAllocation,
    });
  } catch (error) {
    // A saved allocation resolved after admission can still fail here; the ledger
    // row must settle failed so a retry does not wait on its lease.
    rethrowAllocationFailure(ledger, 'sandbox', error);
  }
  const worktreeId = ledger?.worktreeEnabled
    ? cloudAgentWorktreeIdSchema.parse(worktreeIdOf(cloudAgentSessionId))
    : undefined;
  const generatedBranch = `kilo/${await generateBranchSlugFromSeed(worktreeId ?? cloudAgentSessionId)}`;
  const runtimeAuthorization =
    ctx.botWorkGrant || ctx.utsPrepareBearer !== undefined
      ? undefined
      : await issueSessionRuntimeAuthorization(input, ctx, cloudAgentSessionId, initialTurn);
  const builtinAgents = await filterUnavailableBuiltinAgentModels(
    input.profile?.resolved?.builtinAgents,
    input,
    ctx,
    cloudAgentSessionId,
    runtimeAuthorization
  );

  try {
    if (ledger) {
      // Record progress immediately after ID generation (plan P1-A-08b step 3):
      // the ladder treats missing IDs as "nothing external happened". A failure
      // here still fails the create at the report allocation stage and settles
      // the admitted row so the client gets a terminal result. The immutable
      // A clone-only create has no initial turn, so no initialMessageId is
      // recorded.
      await recordOperationProgress(ledger.db, ledger.rowId, {
        cloudAgentSessionId,
        kiloSessionId,
        generatedBranch,
        ...(initialTurn ? { initialMessageId: initialTurn.messageId } : {}),
        [SESSION_CREATE_WORKTREE_ENABLED_KEY]: worktreeId !== undefined,
        [SESSION_CREATE_FINALIZATION_VERSION_KEY]: ledger.finalizationVersion,
        [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: await sessionCreateIntentFingerprint(
          input,
          ctx.utsPrepareBearer !== undefined
        ),
        ...(hasEnvironmentReplayIntentFingerprint(input)
          ? {
              [SESSION_CREATE_ENVIRONMENT_REPLAY_FINGERPRINT_KEY]:
                await sessionCreateIntentFingerprint(input, ctx.utsPrepareBearer !== undefined, {
                  clientDeclaredProfileOnly: true,
                }),
            }
          : {}),
        ...(isSelectableSandboxAllocation(input.savedSandboxAllocation ?? undefined)
          ? { [SESSION_CREATE_SAVED_ALLOCATION_KEY]: input.savedSandboxAllocation }
          : {}),
        ...(isSelectableSandboxAllocation(sandboxAllocation) ? { sandboxAllocation } : {}),
      });
    }

    if (initialTurn) {
      await reportStore.createSessionReport({
        cloudAgentSessionId,
        kiloSessionId,
        initialMessageId: initialTurn.messageId,
        occurredAt: new Date().toISOString(),
      });
    }
  } catch (error) {
    rethrowAllocationFailure(ledger, 'report', error);
  }

  const credentialContainment = computeCredentialContainment(cloudAgentSessionId, input);
  let sandboxId: SandboxId;
  let sandboxKind: PlacedSandboxKind | undefined;
  let sandboxProvider: SandboxSelection['provider'] = 'cloudflare';
  let sandboxProviderBinding: SandboxProviderBinding = { kind: 'cloudflare' };
  try {
    const decision = await selectControlPlaneSandbox({
      env: ctx.env,
      sessionId: cloudAgentSessionId,
      userId: ctx.userId,
      orgId,
      codeReview: options?.billingOrigin === 'code-review',
      sandboxAllocation,
      ...(requestedAllocation !== undefined ? { requestedAllocation } : {}),
    });
    sandboxId = decision.sandboxId;
    sandboxKind = decision.sandboxKind;
    sandboxProvider = decision.provider;
    if (sandboxProvider === 'vercel') {
      throw new TRPCError({ code: 'BAD_REQUEST', message: RETIRED_SANDBOX_ALLOCATION_MESSAGE });
    } else if (sandboxProvider === 'aws-ec2') {
      let connection: Awaited<ReturnType<typeof fetchAwsByocConnection>>;
      try {
        connection = await fetchAwsByocConnection(
          ctx.env,
          orgId !== undefined ? { organizationId: orgId } : { userId: ctx.userId },
          undefined,
          ctx.executionCtx
        );
      } catch (error) {
        if (error instanceof ByocAwsProviderError && error.reason === 'byoc_credential_missing') {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'byoc_aws_not_ready' });
        }
        throw error;
      }
      if (connection.setupStatus !== 'ready')
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'byoc_aws_not_ready' });
      sandboxProviderBinding = {
        kind: sandboxProvider,
        source: {
          kind: 'byoc',
          ...byocOwnerFields(connection),
          credentialId: connection.credentialId,
        },
      };
    } else {
      sandboxProviderBinding = bindingFromLegacyProvider(sandboxProvider);
    }
  } catch (error) {
    await recordPostSetupFailure(() =>
      reportStore.recordSessionFailure({
        cloudAgentSessionId,
        failure: { stage: 'sandbox_identity', code: 'sandbox_id_derivation_failed' },
        occurredAt: new Date().toISOString(),
      })
    );
    rethrowAllocationFailure(ledger, 'sandbox', error);
  }

  try {
    await reportStore.recordSandboxIdentity({ cloudAgentSessionId, sandboxId });
  } catch (error) {
    rethrowAllocationFailure(ledger, 'sandbox', error);
  }

  try {
    assertEgressPolicyAllocation(input, { sandboxProvider });
  } catch (error) {
    rethrowAllocationFailure(ledger, 'sandbox', error);
  }

  if (ledger) {
    // Record the non-secret sandbox allocation before the ownership row is
    // created so a same-key retry can reconcile the same allocation instead of
    // deriving a second one. A failure here still fails the create at the
    // sandbox stage and settles the admitted row.
    try {
      await recordOperationProgress(ledger.db, ledger.rowId, {
        sandboxId,
        sandboxProvider,
        sandboxProviderBinding,
        ...(sandboxKind ? { sandboxKind } : {}),
      });
    } catch (error) {
      rethrowAllocationFailure(ledger, 'sandbox', error);
    }
  }

  logger.setTags({
    cloudAgentSessionId,
    kiloSessionId,
    userId: ctx.userId,
    orgId: input.options?.kilocodeOrganizationId ?? '(personal)',
    sandboxId,
  });

  const cloneFromKiloSessionId = input.clone?.cloneFromKiloSessionId;
  let ingestResult: CreateSessionForCloudAgentResult | undefined;
  try {
    if (!grant) {
      logger.info('Creating new session ownership row');
      ingestResult = await createIngestOwnershipRow(
        ctx.env,
        ownershipRequestForCreate(input, ctx, {
          cloudAgentSessionId,
          kiloSessionId,
          sandboxId,
          sandboxProvider,
          generatedBranch,
          ...(worktreeId ? { worktreeId } : {}),
        })
      );
    }
  } catch (error) {
    await recordPostSetupFailure(() =>
      reportStore.recordSessionFailure({
        cloudAgentSessionId,
        failure: { stage: 'transport', code: 'do_rpc_outcome_unknown' },
        occurredAt: new Date().toISOString(),
      })
    );
    if (worktreeId && ledger) {
      await ledger.onTransportFailure();
      throw error;
    }
    if (cloneFromKiloSessionId) {
      // A clone create must never settle the row failed on a thrown ingest
      // outcome: the clone may have committed. Keep the row reconcile-pending
      // and rethrow the raw error.
      if (ledger) {
        await ledger.onTransportFailure();
      }
      throw error;
    }
    rethrowAllocationFailure(ledger, 'ownership_row', error);
  }

  if (cloneFromKiloSessionId) {
    if (ingestResult === undefined) {
      // Old worker with no clone acknowledgement: the clone outcome is unknown.
      // Delete the empty destination row best-effort so a same-key retry does
      // not treat it as a finished clone with zero copied items.
      try {
        await sessionIngest(ctx.env, ctx.executionCtx).deleteSessionForCloudAgent({
          sessionId: kiloSessionId,
          kiloUserId: ctx.userId,
          onlyIfEmpty: true,
        });
      } catch (deleteError) {
        logger
          .withFields({
            error: deleteError instanceof Error ? deleteError.message : String(deleteError),
          })
          .error('Failed to remove empty destination row after missing clone acknowledgement');
      }
      if (ledger) {
        await ledger.onTransportFailure();
      }
      throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'session_clone_unavailable' });
    }
    if (ingestResult.status === 'rejected') {
      if (ledger) {
        await recordCloneTombstone(ledger, { cloudAgentSessionId, kiloSessionId });
        await ledger.onFailure('ownership_row', 'session_clone_failed');
      }
      throw ingestRejectionError(ingestResult.code);
    }
    if (ingestResult.status === 'in_progress') {
      if (ledger) {
        await ledger.onTransportFailure();
      }
      throw conflicts.creationInProgress();
    }
    // `ready` continues normally.
  } else if (ingestResult !== undefined && ingestResult.status === 'rejected') {
    // The ingest plane declined this create (the destination is not accepting
    // data, the source is unreadable, or the identity conflicts). Record the
    // destination IDs as retired so a same-key retry allocates fresh ones
    // instead of resuming IDs the ingest plane will not admit.
    if (ledger) {
      await recordCloneTombstone(ledger, { cloudAgentSessionId, kiloSessionId });
      await ledger.onFailure('ownership_row', ingestResult.code);
    }
    throw ingestRejectionError(ingestResult.code);
  }

  return {
    cloudAgentSessionId,
    kiloSessionId,
    sandboxId,
    generatedBranch,
    ...(sandboxKind ? { sandboxKind } : {}),
    sandboxProvider,
    ...(worktreeId ? { worktreeId } : {}),
    ...(sandboxAllocation ? { sandboxAllocation } : {}),
    sandboxProviderBinding,
    initialTurn,
    credentialContainment,
    builtinAgents,
    rollbackCliSession: async () => {
      try {
        await sessionIngest(ctx.env, ctx.executionCtx).deleteSessionForCloudAgent({
          sessionId: kiloSessionId,
          kiloUserId: ctx.userId,
          ...(cloneFromKiloSessionId
            ? { cloneSourceSessionId: cloneFromKiloSessionId }
            : { onlyIfEmpty: true }),
        });
      } catch (rollbackError: unknown) {
        logger
          .withFields({
            error: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
          })
          .error('Failed to rollback cli_sessions_v2 record');
      }
    },
    ...(runtimeAuthorization ? { runtimeAuthorization } : {}),
    ...(botRuntimeToken === undefined ? {} : { botRuntimeToken }),
  };
}

/**
 * Rebuilds an allocation from the ledger progress recorded by the
 * original create, so a same-key retry can resume the stored destination IDs
 * instead of allocating fresh ones. When the create carried an initial turn it
 * keeps the stored `initialMessageId` (the retry's own message id is never
 * used) with the turn content from `input.initialTurn`, which the intent
 * fingerprint already proved unchanged. A prompt-less create recorded no
 * `initialMessageId` and rebuilds no initial turn.
 */
async function rebuildRecordedSessionAllocation(
  input: SessionRegistrationInput,
  ctx: SessionRegistrationContext,
  row: OperationLedgerRow,
  options?: { billingOrigin?: string }
): Promise<NewSessionAllocation> {
  const canonical = row.canonical_result ?? {};
  const cloudAgentSessionId = canonical.cloudAgentSessionId;
  assertStoredControlPlaneSessionId(cloudAgentSessionId);
  const kiloSessionId = canonical.kiloSessionId;
  const initialMessageId = canonical.initialMessageId;
  const sandboxId = canonical.sandboxId;
  const sandboxProvider = canonical.sandboxProvider;
  const sandboxProviderBinding = canonical.sandboxProviderBinding;
  // A legacy prefixed key recorded no kind; a placed key never rebuilds without one.
  const recordedKind = sandboxKindSchema.optional().safeParse(canonical.sandboxKind);
  if (
    !recordedKind.success ||
    typeof sandboxId !== 'string' ||
    !sandboxKindMatchesKey(sandboxId, recordedKind.data)
  ) {
    throw conflicts.creationInProgress();
  }
  // A create recorded before shared sandboxes were retired cannot be replayed
  // onto one: every sandbox serves one workspace.
  if (recordedKind.data === 'shared') {
    throw new TRPCError({ code: 'BAD_REQUEST', message: RETIRED_SANDBOX_ALLOCATION_MESSAGE });
  }
  const sandboxKind = recordedKind.data;
  const requestedChoice = requestedSandboxAllocation(input);
  const requested = isExplicitSandboxAllocationChoice(requestedChoice)
    ? requestedChoice
    : undefined;
  const recorded = sandboxAllocationSchema.optional().safeParse(canonical.sandboxAllocation);
  const replacement = sandboxSmallReplacementForSession(input, ctx, cloudAgentSessionId, options);
  if (
    !recorded.success ||
    !recordedSandboxAllocationMatchesRequest(recorded.data, requested, replacement)
  ) {
    throw conflicts.creationInProgress();
  }
  if (recorded.data !== undefined) {
    const metadata = CurrentSessionMetadataSchema.safeParse({
      metadataSchemaVersion: 2,
      identity: {
        sessionId: cloudAgentSessionId,
        userId: ctx.userId,
        orgId: input.options?.kilocodeOrganizationId,
      },
      auth: {},
      workspace: {
        sandboxId,
        sandboxProvider,
        sandboxKind,
        sandboxAllocation: recorded.data,
      },
      lifecycle: { version: 1, timestamp: Date.now() },
    });
    if (!metadata.success) throw conflicts.creationInProgress();
  }
  const worktreeCreate = worktreeEnabledForCreate(input, ctx, row);
  const recordedProvider = agentSandboxProviderSchema.safeParse(sandboxProvider);

  if (
    typeof kiloSessionId !== 'string' ||
    kiloSessionId.length === 0 ||
    typeof sandboxId !== 'string' ||
    sandboxId.length === 0 ||
    !recordedProvider.success
  ) {
    throw conflicts.creationInProgress();
  }

  let worktreeId: CloudAgentWorktreeId | undefined;
  if (worktreeCreate) {
    const parsed = cloudAgentWorktreeIdSchema.safeParse(worktreeIdOf(cloudAgentSessionId));
    if (!parsed.success) {
      throw conflicts.creationInProgress();
    }
    worktreeId = parsed.data;
  }

  let initialTurn: AcceptedExecutionTurn | undefined;
  if (input.initialTurn !== undefined) {
    if (typeof initialMessageId !== 'string' || initialMessageId.length === 0) {
      throw conflicts.creationInProgress();
    }
    const accepted = acceptInitialTurn(input.initialTurn);
    initialTurn = { ...accepted, messageId: initialMessageId };
  }

  assertEgressPolicyAllocation(input, { sandboxProvider: recordedProvider.data });
  const cloneFromKiloSessionId = input.clone?.cloneFromKiloSessionId;

  const parsedBinding = SandboxProviderBindingSchema.safeParse(
    sandboxProviderBinding === undefined
      ? bindingFromLegacyProvider(recordedProvider.data)
      : sandboxProviderBinding
  );
  if (!parsedBinding.success || parsedBinding.data.kind !== recordedProvider.data) {
    throw conflicts.creationInProgress();
  }
  const normalizedBinding = parsedBinding.data;
  const recordedBranch = z.string().min(1).optional().safeParse(canonical.generatedBranch);
  if (!recordedBranch.success) throw conflicts.creationInProgress();
  const generatedBranch =
    recordedBranch.data ??
    `kilo/${await generateBranchSlugFromSeed(worktreeId ?? cloudAgentSessionId)}`;

  return {
    cloudAgentSessionId,
    kiloSessionId,
    generatedBranch,
    sandboxId: sandboxId as SandboxId,
    ...(sandboxKind ? { sandboxKind } : {}),
    sandboxProvider: recordedProvider.data,
    ...(worktreeId ? { worktreeId } : {}),
    ...(recorded.data ? { sandboxAllocation: recorded.data } : {}),
    sandboxProviderBinding: normalizedBinding,
    initialTurn,
    credentialContainment: computeCredentialContainment(cloudAgentSessionId, input),
    rollbackCliSession: async () => {
      try {
        await sessionIngest(ctx.env, ctx.executionCtx).deleteSessionForCloudAgent({
          sessionId: kiloSessionId,
          kiloUserId: ctx.userId,
          ...(cloneFromKiloSessionId
            ? { cloneSourceSessionId: cloneFromKiloSessionId }
            : { onlyIfEmpty: true }),
        });
      } catch (rollbackError: unknown) {
        logger
          .withFields({
            error: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
          })
          .error('Failed to rollback cli_sessions_v2 record');
      }
    },
  };
}

function buildSessionRegistrationCommand(
  input: SessionRegistrationInput,
  ctx: SessionRegistrationContext,
  allocation: NewSessionAllocation,
  options?: { billingOrigin?: string }
) {
  return {
    generatedBranch: allocation.generatedBranch,
    allowSubagentSessions:
      ctx.botWorkGrant === undefined &&
      ctx.botId === undefined &&
      isPolicyBearingAuthToken(ctx.authToken),
    parentCloudAgentSessionId: input.parentCloudAgentSessionId,
    ...(input.parentWorktreeId === undefined ? {} : { parentWorktreeId: input.parentWorktreeId }),
    identity: {
      sessionId: allocation.cloudAgentSessionId,
      userId: ctx.userId,
      orgId: input.options?.kilocodeOrganizationId,
      botId:
        ctx.botWorkGrant && 'purpose' in ctx.botWorkGrant.binding
          ? ctx.botWorkGrant.binding.purpose
          : ctx.botId,
      createdOnPlatform: input.options?.createdOnPlatform,
      billingOrigin: options?.billingOrigin,
    },
    auth: {
      kiloSessionId: allocation.kiloSessionId,
      ...(allocation.runtimeAuthorization
        ? issuedRuntimeTokenAuth(allocation.runtimeAuthorization)
        : allocation.botRuntimeToken !== undefined
          ? { kilocodeToken: allocation.botRuntimeToken, botRuntime: true as const }
          : ctx.utsPrepareBearer === undefined
            ? { kilocodeToken: ctx.authToken }
            : {}),
    },
    ...(allocation.runtimeAuthorization
      ? { runtimeAuthorizationSeal: allocation.runtimeAuthorization.seal }
      : {}),
    clone: input.clone
      ? {
          cloneFromKiloSessionId: input.clone.cloneFromKiloSessionId,
          ...(input.clone.cloneUpToMessageId
            ? { cloneUpToMessageId: input.clone.cloneUpToMessageId }
            : {}),
        }
      : undefined,
    // A hosted continuation's pushed branch is the source of truth, so the
    // wrapper skips ingest file restoration. A browser continuation clones a
    // read-only session, whose file state exists only in the cloned snapshot,
    // so it must restore.
    continuation:
      input.options?.workspaceContinuation === true &&
      input.options.clientProvenance === 'agent-manager'
        ? true
        : undefined,
    ...(allocation.initialTurn
      ? {
          message: {
            initialMessageId: allocation.initialTurn.messageId,
            turn: executionTurnSubmissionFromAcceptedTurn(allocation.initialTurn),
          },
        }
      : {}),
    agent: {
      ...input.agent,
      appendSystemPrompt: input.profile?.overrides?.appendSystemPrompt,
    },
    repository: input.repository,
    profile: input.profile?.resolved
      ? {
          ...input.profile.resolved,
          ...(input.profile.resolvedProfileId
            ? { resolvedProfileId: input.profile.resolvedProfileId }
            : {}),
          builtinAgents: allocation.builtinAgents,
        }
      : input.profile?.resolved,
    ...(input.environment
      ? {
          environment: input.environment,
          requestedEnvironmentRepositories: input.requestedEnvironment?.repositories ?? [],
        }
      : {}),
    environmentSetup: input.environmentSetup,
    hostedGitHubRepositories: input.hostedGitHubRepositories,
    finalization: input.finalization,
    callback: input.options?.callbackTarget ? { target: input.options.callbackTarget } : undefined,
    workspace: {
      sandboxId: allocation.sandboxId,
      sandboxProvider: allocation.sandboxProvider,
      ...(input.runtime?.egressMode === undefined ? {} : { egressMode: input.runtime.egressMode }),
      ...(input.runtime?.egressAudit === undefined
        ? {}
        : { egressAudit: input.runtime.egressAudit }),
      ...(input.runtime?.egressMode === 'allowlist'
        ? { egressAllowlist: egressAllowlistSchema.parse(input.runtime.egressAllowlist ?? []) }
        : {}),
      ...(allocation.sandboxAllocation ? { sandboxAllocation: allocation.sandboxAllocation } : {}),
      sandboxProviderBinding: allocation.sandboxProviderBinding,
      shallow: input.options?.shallow,
      ...(allocation.worktreeId
        ? {
            worktreeId: allocation.worktreeId,
            workspacePath: getWorktreeWorkspacePath(
              input.options?.kilocodeOrganizationId,
              ctx.userId,
              allocation.worktreeId
            ),
          }
        : {}),
      ...(allocation.sandboxKind ? { sandboxKind: allocation.sandboxKind } : {}),
      credentialContainment: allocation.credentialContainment,
      ...(allocation.sandboxAllocation
        ? { sandboxAllocation: allocation.sandboxAllocation }
        : requestedSandboxAllocation(input)
          ? { sandboxAllocation: requestedSandboxAllocation(input) }
          : {}),
    },
  };
}

const SPLIT_REGISTRATION_RETRY_BUDGET_MS = 500;
type RegisterSessionRpc = (stub: SessionStub) => Promise<ControlPlaneSessionRegisterResult>;

/** Platform failures a repeated register can clear; the register is idempotent per stored intent. */
function canReplaySplitRegistration(error: unknown): boolean {
  if (!(error instanceof Error) || ('overloaded' in error && error.overloaded === true)) {
    return false;
  }
  const message = error.message.replace(/^remote exception: /, '');
  return (
    /^Durable Object reset because its code was updated\.?$/.test(message) ||
    /^Internal error (?:in|while starting up) Durable Object storage caused object to be reset(?:; reference = \S+)?$/.test(
      message
    ) ||
    ('retryable' in error &&
      error.retryable === true &&
      /^internal error; reference = \S+$/.test(message))
  );
}

function unconfirmedSplitRegistration(cause: unknown): TRPCError {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: UNCONFIRMED_SESSION_REGISTRATION_MESSAGE,
    cause: { error: 'SERVICE_UNAVAILABLE', retryable: false, cause },
  });
}

async function registerSplitSessionWithReplay(
  getStub: () => SessionStub,
  register: RegisterSessionRpc,
  signal?: AbortSignal
): Promise<ControlPlaneSessionRegisterResult> {
  try {
    return await register(getStub());
  } catch (firstError) {
    if (!canReplaySplitRegistration(firstError) || signal?.aborted) {
      throw unconfirmedSplitRegistration(firstError);
    }
    const deadlineAt = Date.now() + SPLIT_REGISTRATION_RETRY_BUDGET_MS;
    for (;;) {
      let replay: ControlPlaneSessionRegisterResult;
      try {
        replay = await withCallScope(
          { deadlineAt, ...(signal === undefined ? {} : { signal }) },
          async scopeSignal => {
            const waited = Promise.withResolvers<void>();
            setTimeout(waited.resolve, 25 + Math.random() * 75);
            await waited.promise;
            scopeSignal.throwIfAborted();
            return register(getStub());
          }
        );
      } catch (replayError) {
        // A code rollout resets the object again while it propagates, so a repeated
        // reset is replayed again inside the same budget; every other failure ends
        // the attempt as unconfirmed.
        if (!canReplaySplitRegistration(replayError) || Date.now() >= deadlineAt) {
          throw unconfirmedSplitRegistration(replayError);
        }
        continue;
      }
      if (replay.success) return replay;
      // A replay rejection cannot prove that the first call did not commit.
      throw unconfirmedSplitRegistration(firstError);
    }
  }
}

type ControlPlaneRegisterOutcome =
  | { success: true }
  | {
      success: false;
      error: string;
      rejectionReason?: RegistrationRejectionReason;
      secretFailure?: SecretReadFailure;
    };

/**
 * Registers a control-plane session without an initial turn through the V2
 * `registerSessionFromMetadata` RPC. A metadata rejection maps to the split
 * registration rejection shape so the retry/idempotency handling is unchanged;
 * the session's typed rejection reason travels with it.
 */
async function registerControlPlaneSession(
  command: GroupedRegisterSessionInput,
  ctx: SessionRegistrationContext,
  allocation: NewSessionAllocation,
  invoke: (
    getStub: () => SessionStub,
    register: RegisterSessionRpc
  ) => Promise<ControlPlaneSessionRegisterResult>,
  botOwnership?: CreateSessionForCloudAgentParams
): Promise<ControlPlaneRegisterOutcome> {
  let input: Awaited<ReturnType<typeof buildControlPlaneRegisterInput>>;
  try {
    input = await buildControlPlaneRegisterInput({ command, env: ctx.env });
  } catch (error) {
    if (!(error instanceof ControlPlaneRegistrationError)) throw error;
    return { success: false, error: error.detail };
  }
  return invoke(
    () => getSandboxSessionStub(ctx.env, ctx.userId, allocation.cloudAgentSessionId),
    stub =>
      ctx.utsPrepareBearer !== undefined || ctx.sidebarAdmission !== undefined
        ? stub.registerSessionFromMetadata(
            input,
            botOwnership,
            ctx.utsPrepareBearer,
            ctx.sidebarAdmission
          )
        : botOwnership === undefined
          ? stub.registerSessionFromMetadata(input)
          : stub.registerSessionFromMetadata(input, botOwnership)
  );
}

/**
 * The error for a registration the session explicitly rejected. A refused authorization (the
 * issuer denied the runtime delegation, or the credential does not match the session) is a
 * definite denial before any turn exists, so it answers FORBIDDEN and the caller can release
 * what it staged for the send. Every other rejection stays a server error.
 */
function registrationRejectedError(
  result: Extract<ControlPlaneRegisterOutcome, { success: false }>
) {
  const denied =
    result.rejectionReason === 'authorization_invalid' ||
    result.rejectionReason === 'authorization_revoked';
  return new TRPCError({
    code: denied ? 'FORBIDDEN' : 'INTERNAL_SERVER_ERROR',
    message: result.error,
  });
}

/**
 * Register a new cloud-agent session for a retained split preparation flow.
 * No initial turn is admitted until a subsequent initiation request queues it.
 * Only a definitive first-attempt rejection permits empty ownership-row cleanup.
 * A replay uses the same allocation and input, never a second prepare request.
 */
export async function registerNewSession(
  rawInput: SessionRegistrationInput,
  ctx: SessionRegistrationContext,
  options?: { billingOrigin?: string; signal?: AbortSignal }
): Promise<SessionRegistrationResult> {
  assertSupportedSandboxAllocation(rawInput, options, trustedCodeReviewAllocation(ctx));
  let snapshot: SandboxSelectionSnapshot | undefined;
  const input = await withTrustedCodeReviewAllocationFallback(rawInput, {
    ...trustedCodeReviewFallbackArgs(ctx, options),
    onCapabilities: resolved => {
      snapshot = resolved;
    },
  });
  const reportStore = createCloudAgentReportStore(getPgDb(ctx.env));
  let allocation: NewSessionAllocation;
  try {
    allocation = await allocateNewSession(input, ctx, reportStore, options, undefined, snapshot);
  } catch (error) {
    // A failed signing-secret read is the one allocate failure this caller may invite a
    // retry for: nothing is staged before that read.
    rethrowRuntimeAuthorizationSecret(error, true);
  }
  let registerResult: ControlPlaneRegisterOutcome;
  try {
    registerResult = await registerControlPlaneSession(
      buildSessionRegistrationCommand(input, ctx, allocation, options),
      ctx,
      allocation,
      ctx.botWorkGrant !== undefined
        ? (getStub, register) => register(getStub())
        : (getStub, register) => registerSplitSessionWithReplay(getStub, register, options?.signal),
      ctx.botWorkGrant ? ownershipRequestForCreate(input, ctx, allocation) : undefined
    );
  } catch (error) {
    await recordPostSetupFailure(() =>
      reportStore.recordSessionFailure({
        cloudAgentSessionId: allocation.cloudAgentSessionId,
        failure: { stage: 'transport', code: 'do_rpc_outcome_unknown' },
        occurredAt: new Date().toISOString(),
      })
    );
    throw error;
  }

  if (!registerResult.success) {
    const failure = { stage: 'registration', code: 'do_registration_rejected' } as const;
    await recordPostSetupFailure(() =>
      reportStore.recordSessionFailure({
        cloudAgentSessionId: allocation.cloudAgentSessionId,
        failure,
        occurredAt: new Date().toISOString(),
      })
    );
    // A bot retry uses the same ownership row as any concurrent prepare, so nothing was
    // staged for cleanup. Every other split prepare rolled back a staged ownership row.
    if (!ctx.botWorkGrant) await allocation.rollbackCliSession();
    logger
      .withFields({
        error: registerResult.error,
        rejectionReason: registerResult.rejectionReason ?? 'unknown',
        ...(registerResult.secretFailure === undefined
          ? {}
          : {
              secretReason: registerResult.secretFailure.reason,
              retryable: registerResult.secretFailure.retryable,
            }),
      })
      .error('Failed to register session in DO');
    throw registrationRejectedError(registerResult);
  }

  await recordParentChildSession(
    input,
    ctx,
    {
      cloudAgentSessionId: allocation.cloudAgentSessionId,
      ...(allocation.initialTurn === undefined
        ? {}
        : { initialMessageId: allocation.initialTurn.messageId }),
      ...(allocation.worktreeId === undefined ? {} : { worktreeId: allocation.worktreeId }),
    },
    { verified: true }
  );
  logger.info('Session registered for lazy preparation');
  return allocation;
}

/**
 * Admits the canonical initial turn on the control plane. The strict
 * Worker-facing create input carries the metadata plus a materialized prompt
 * payload and provider pin; a metadata rejection projects to the registration
 * failure the Durable Object would have returned.
 */
async function admitInitialTurn(
  command: GroupedRegisterSessionInput,
  ctx: SessionRegistrationContext,
  allocation: NewSessionAllocation,
  initialTurn: AcceptedExecutionTurn
): Promise<SessionMessageAdmissionResult> {
  let v2Input: Awaited<ReturnType<typeof buildControlPlaneCreateInput>>;
  try {
    const attachments =
      initialTurn.type === 'prompt'
        ? await buildSignedPromptAttachments({
            env: ctx.env,
            ctx: ctx.executionCtx,
            userId: command.identity.userId,
            sessionId: allocation.cloudAgentSessionId,
            attachments: initialTurn.attachments,
            createdOnPlatform: command.identity.createdOnPlatform,
          })
        : [];
    v2Input = await buildControlPlaneCreateInput({
      command,
      env: ctx.env,
      attachments,
      agent: command.agent,
    });
  } catch (error) {
    if (!(error instanceof ControlPlaneRegistrationError)) throw error;
    return {
      success: false,
      code: 'BAD_REQUEST',
      error: error.detail,
      failureBoundary: 'registration',
    };
  }
  return createWithInitialAdmissionReplay(
    () => getSandboxSessionStub(ctx.env, ctx.userId, allocation.cloudAgentSessionId),
    v2Input,
    ctx.signal,
    ctx.utsPrepareBearer,
    ctx.sidebarAdmission
  );
}

/**
 * Register the allocated session in its Durable Object and durably admit the
 * canonical initial turn through one grouped operation. The ownership row is an
 * external prerequisite; an explicit first-attempt rejection triggers
 * best-effort deletion of that row. RPC retries use the same DO key and
 * canonical message identity; an unrecovered transport error leaves the row in
 * place because the Durable Object commit outcome is unknown and may require
 * later operational cleanup.
 */
async function registerAndAdmitInitialTurn(
  input: SessionRegistrationInput,
  ctx: SessionRegistrationContext,
  reportStore: SessionReportStore,
  options: { billingOrigin?: string } | undefined,
  allocation: NewSessionAllocation,
  ledger: SessionCreationLedgerHooks | undefined
): Promise<StartedSessionResult> {
  const initialTurn = allocation.initialTurn;
  if (initialTurn === undefined) {
    // The admission path is only reachable for creates that carry an initial
    // turn; clone-only creates register through `registerAllocatedSession`.
    throw new Error('registerAndAdmitInitialTurn requires an initial turn');
  }
  let admission: SessionMessageAdmissionResult;
  try {
    admission = await admitInitialTurn(
      buildSessionRegistrationCommand(input, ctx, allocation, options),
      ctx,
      allocation,
      initialTurn
    );
  } catch (error) {
    await recordPostSetupFailure(() =>
      reportStore.recordSessionFailure({
        cloudAgentSessionId: allocation.cloudAgentSessionId,
        failure: { stage: 'transport', code: 'do_rpc_outcome_unknown' },
        occurredAt: new Date().toISOString(),
      })
    );
    if (ledger) {
      await ledger.onTransportFailure();
    }
    throw error;
  }

  if (!admission.success) {
    const failure =
      admission.failureBoundary === 'registration'
        ? ({ stage: 'registration', code: 'do_registration_rejected' } as const)
        : initialAdmissionFailure(admission);
    await recordPostSetupFailure(() =>
      reportStore.recordSessionFailure({
        cloudAgentSessionId: allocation.cloudAgentSessionId,
        failure,
        occurredAt: new Date().toISOString(),
      })
    );
    await allocation.rollbackCliSession();
    logger
      .withFields({ error: admission.error, resultCode: admission.code })
      .error('Failed to register session and admit initial turn in DO');
    if (ledger) {
      if (input.clone?.cloneFromKiloSessionId) {
        await recordCloneTombstone(ledger, {
          cloudAgentSessionId: allocation.cloudAgentSessionId,
          kiloSessionId: allocation.kiloSessionId,
        });
      }
      await ledger.onFailure(failure.stage, failure.code);
    }
    throwAdmissionError(admission);
  }

  await recordParentChildSession(
    input,
    ctx,
    {
      cloudAgentSessionId: allocation.cloudAgentSessionId,
      initialMessageId: admission.messageId,
      ...(allocation.worktreeId === undefined ? {} : { worktreeId: allocation.worktreeId }),
    },
    { verified: true }
  );

  logger.info('Session registered with initial message admitted');
  const result: StartedSessionResult = {
    cloudAgentSessionId: allocation.cloudAgentSessionId,
    kiloSessionId: allocation.kiloSessionId,
    ...(allocation.worktreeId === undefined ? {} : { worktreeId: allocation.worktreeId }),
    sandboxId: allocation.sandboxId,
    sandboxProvider: allocation.sandboxProvider,
    ...(allocation.sandboxAllocation ? { sandboxAllocation: allocation.sandboxAllocation } : {}),
    sandboxProviderBinding: allocation.sandboxProviderBinding,
    admission,
  };
  if (ledger) {
    await ledger.onSuccess(result);
  }
  return result;
}

/**
 * Allocates canonical IDs and external ownership for a create, translating a
 * ledger allocation failure into the settled stage error. Shared by the
 * admission path and the clone-only registration path.
 */
async function allocateSessionForCreate(
  input: SessionRegistrationInput,
  ctx: SessionRegistrationContext,
  reportStore: SessionReportStore,
  options: { billingOrigin?: string } | undefined,
  ledger: SessionCreationLedgerHooks | undefined,
  precomputedSnapshot?: SandboxSelectionSnapshot
): Promise<NewSessionAllocation> {
  try {
    return await allocateNewSession(input, ctx, reportStore, options, ledger, precomputedSnapshot);
  } catch (error) {
    if (ledger && error instanceof SessionAllocationStageError) {
      await ledger.onFailure(error.stage, error.stage);
      throw error.cause;
    }
    // Grouped start and keyed creation may not invite a retry for the signing-secret read.
    rethrowRuntimeAuthorizationSecret(error, false);
  }
}

/**
 * Registers an already allocated session in its Durable Object without
 * admitting an initial turn. Used by the clone-only create and the prompt-less
 * hosted workspace create, neither of which has a synthetic initial turn.
 * Mirrors `registerNewSession` but threads the ledger hooks so the create
 * effect settles exactly once.
 */
async function registerAllocatedSession(
  input: SessionRegistrationInput,
  ctx: SessionRegistrationContext,
  reportStore: SessionReportStore,
  options: { billingOrigin?: string } | undefined,
  allocation: NewSessionAllocation,
  ledger: SessionCreationLedgerHooks | undefined
): Promise<
  Pick<LedgerSessionCreateResult, 'cloudAgentSessionId' | 'kiloSessionId' | 'worktreeId'>
> {
  const command = buildSessionRegistrationCommand(input, ctx, allocation, options);
  let registerResult: ControlPlaneRegisterOutcome;
  try {
    registerResult = await registerControlPlaneSession(
      command,
      ctx,
      allocation,
      (getStub, register) => register(getStub())
    );
  } catch (error) {
    await recordPostSetupFailure(() =>
      reportStore.recordSessionFailure({
        cloudAgentSessionId: allocation.cloudAgentSessionId,
        failure: { stage: 'transport', code: 'do_rpc_outcome_unknown' },
        occurredAt: new Date().toISOString(),
      })
    );
    if (ledger) {
      await ledger.onTransportFailure();
    }
    throw error;
  }

  if (!registerResult.success) {
    const failure = { stage: 'registration', code: 'do_registration_rejected' } as const;
    await recordPostSetupFailure(() =>
      reportStore.recordSessionFailure({
        cloudAgentSessionId: allocation.cloudAgentSessionId,
        failure,
        occurredAt: new Date().toISOString(),
      })
    );
    await allocation.rollbackCliSession();
    logger.withFields({ error: registerResult.error }).error('Failed to register session in DO');
    if (ledger) {
      if (input.clone?.cloneFromKiloSessionId) {
        await recordCloneTombstone(ledger, {
          cloudAgentSessionId: allocation.cloudAgentSessionId,
          kiloSessionId: allocation.kiloSessionId,
        });
      }
      await ledger.onFailure(failure.stage, failure.code);
    }
    throw registrationRejectedError(registerResult);
  }

  // The registration RPC replays a repeated call with the stored intent, so a
  // retry whose first response was lost recovers here as a success.
  await recordParentChildSession(
    input,
    ctx,
    {
      cloudAgentSessionId: allocation.cloudAgentSessionId,
      ...(allocation.initialTurn === undefined
        ? {}
        : { initialMessageId: allocation.initialTurn.messageId }),
      ...(allocation.worktreeId === undefined ? {} : { worktreeId: allocation.worktreeId }),
    },
    { verified: true }
  );

  logger.info('Session registered for lazy preparation');
  const result = {
    cloudAgentSessionId: allocation.cloudAgentSessionId,
    kiloSessionId: allocation.kiloSessionId,
    ...(allocation.worktreeId === undefined ? {} : { worktreeId: allocation.worktreeId }),
  };
  if (ledger) {
    await ledger.onSuccess(result);
  }
  return result;
}

/**
 * Create a new session and ask its Durable Object to register metadata and
 * durably admit the canonical initial turn.
 */
export async function startNewSession(
  rawInput: SessionRegistrationInput,
  ctx: SessionRegistrationContext,
  options?: { billingOrigin?: string },
  ledger?: SessionCreationLedgerHooks
): Promise<StartedSessionResult> {
  return runStartNewSession(rawInput, ctx, options, ledger);
}

async function runStartNewSession(
  rawInput: SessionRegistrationInput,
  ctx: SessionRegistrationContext,
  options?: { billingOrigin?: string },
  ledger?: SessionCreationLedgerHooks,
  precomputedSnapshot?: SandboxSelectionSnapshot
): Promise<StartedSessionResult> {
  assertSupportedSandboxAllocation(rawInput, options, trustedCodeReviewAllocation(ctx));
  let snapshot = precomputedSnapshot;
  const saveCapabilities = (resolved: SandboxSelectionSnapshot) => {
    snapshot = resolved;
  };
  // A ledger create has resolved the saved allocation already; this is a no-op then.
  const resolved = await withSavedSandboxAllocation(rawInput, {
    ...savedAllocationArgs(ctx, options),
    ...(snapshot === undefined ? {} : { capabilities: snapshot }),
    onCapabilities: saveCapabilities,
  });
  const input = await withTrustedCodeReviewAllocationFallback(resolved, {
    ...trustedCodeReviewFallbackArgs(ctx, options),
    ...(snapshot === undefined ? {} : { capabilities: snapshot }),
    onCapabilities: saveCapabilities,
  });
  const reportStore = ledger?.reportStore ?? createCloudAgentReportStore(getPgDb(ctx.env));
  const allocation = await allocateSessionForCreate(
    input,
    ctx,
    reportStore,
    options,
    ledger,
    snapshot
  );
  return registerAndAdmitInitialTurn(input, ctx, reportStore, options, allocation, ledger);
}

/**
 * Ledger `canonical_result` key holding the SHA-256 fingerprint of the immutable
 * create intent, recorded atomically with admission. A same-key retry compares
 * its own intent before replaying, takeover, reconciliation, or effect execution.
 */
export const SESSION_CREATE_INTENT_FINGERPRINT_KEY = 'createIntentFingerprint';
/**
 * Client-intent fingerprint recorded alongside the main fingerprint for hosted
 * environment selections. It excludes server-resolved profile fields so a
 * stale-revision replay of a completed create does not conflict when an
 * environment edit changed those fields; the resolved environment is unused
 * by replay.
 */
export const SESSION_CREATE_ENVIRONMENT_REPLAY_FINGERPRINT_KEY =
  'createIntentEnvironmentReplayFingerprint';
export const SESSION_CREATE_WORKTREE_ENABLED_KEY = 'worktreeEnabled';
export const SESSION_CREATE_FINALIZATION_VERSION_KEY = 'finalizationVersion';
/**
 * The allocation that saved settings resolved for the create, recorded with the
 * original caller fingerprint so a retry restores it instead of reading settings
 * again.
 */
export const SESSION_CREATE_SAVED_ALLOCATION_KEY = 'savedSandboxAllocation';
/**
 * The allocation a trusted code-review create asked for but could not use when
 * it was first admitted. A same-key retry drops the same key, so its intent
 * stays comparable instead of conflicting with the recorded create.
 */
export const SESSION_CREATE_DROPPED_ALLOCATION_KEY = 'droppedSandboxAllocation';

function savedAllocationArgs(
  ctx: SessionRegistrationContext,
  options?: { billingOrigin?: string }
) {
  return {
    db: getPgDb(ctx.env),
    env: ctx.env,
    ctx: ctx.executionCtx,
    userId: ctx.userId,
    ...(options?.billingOrigin ? { billingOrigin: options.billingOrigin } : {}),
  };
}

function trustedCodeReviewFallbackArgs(
  ctx: SessionRegistrationContext,
  options?: { billingOrigin?: string }
) {
  return {
    env: ctx.env,
    userId: ctx.userId,
    ...(options?.billingOrigin === undefined ? {} : { billingOrigin: options.billingOrigin }),
    ...(ctx.internalServiceWorkload === undefined
      ? {}
      : { internalServiceWorkload: ctx.internalServiceWorkload }),
    ...(ctx.botWorkGrant === undefined ? {} : { botGrantPlatform: ctx.botWorkGrant.platform }),
    ...(ctx.executionCtx === undefined ? {} : { ctx: ctx.executionCtx }),
  };
}

/**
 * Settings are read only for a row this call just admitted, or one that has
 * recorded no progress yet. After that, the choice the row pinned (or none)
 * applies, so a retry never follows a settings change.
 */
async function withLedgerSavedAllocation(
  input: SessionRegistrationInput,
  ctx: SessionRegistrationContext,
  reportStore: SessionReportStore,
  row: OperationLedgerRow,
  options: SessionLedgerCreateOptions,
  freshAdmission: boolean,
  onCapabilities?: (capabilities: SandboxSelectionSnapshot) => void
): Promise<SessionRegistrationInput> {
  const pinned = row.canonical_result?.[SESSION_CREATE_SAVED_ALLOCATION_KEY];
  if (typeof pinned === 'string' && isSelectableSandboxAllocation(pinned)) {
    return { ...input, savedSandboxAllocation: pinned as SandboxAllocation };
  }
  // Admission always writes a canonical result, so its presence no longer means
  // progress was recorded; only a fresh admission may still read owner settings.
  if (freshAdmission) {
    try {
      return await withSavedSandboxAllocation(input, {
        ...savedAllocationArgs(ctx, options),
        ...(onCapabilities ? { onCapabilities } : {}),
      });
    } catch (error) {
      const hooks = await buildLedgerHooks(
        input,
        ctx,
        reportStore,
        options,
        getPgDb(ctx.env),
        row,
        'new'
      );
      await hooks.onFailure('sandbox', 'sandbox');
      throw error;
    }
  }
  return { ...input, savedSandboxAllocation: null };
}

/**
 * Deterministic JSON serialization: object keys are sorted and undefined
 * values are dropped (JSON semantics), so field order or an explicit
 * `undefined` never changes a fingerprint.
 */
function canonicalJson(value: unknown): string {
  if (value === undefined || value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .sort()
      .filter(key => record[key] !== undefined);
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Repository identity with all credential material removed. The explicit git
 * token is excluded so a refreshed credential on the same repository is the
 * same create intent.
 */
function repositoryCreateIntent(repository: SessionRepositoryRequest): Record<string, unknown> {
  switch (repository.type) {
    case 'github':
      return {
        type: 'github',
        repo: repository.repo,
        githubIntegrationId: repository.githubIntegrationId,
        githubRepositoryId: repository.githubRepositoryId,
        githubAccessPurpose: repository.githubAccessPurpose === 'agent' ? 'agent' : undefined,
        allowUserAuthorization: repository.allowUserAuthorization === true ? true : undefined,
        pullRequestNumber: repository.pullRequestNumber,
        expectedHeadSha: repository.expectedHeadSha,
        reviewBaseBranch: repository.reviewBaseBranch,
        branch: repository.branch,
      };
    case 'gitlab':
      return {
        type: 'gitlab',
        url: repository.url,
        mergeRequestIid: repository.mergeRequestIid,
        reviewBaseBranch: repository.reviewBaseBranch,
        branch: repository.branch,
      };
    case 'bitbucket':
      return {
        type: 'bitbucket',
        url: repository.url,
        workspaceUuid: repository.workspaceUuid,
        repositoryUuid: repository.repositoryUuid,
        bitbucketIntegrationId: repository.bitbucketIntegrationId,
        reviewTarget: repository.reviewTarget,
        branch: repository.branch,
      };
    case 'git':
      return { type: 'git', url: repository.url, branch: repository.branch };
  }
}

/**
 * Behavior-changing profile configuration with all credential material removed:
 * `envVars`, `encryptedSecrets`, and MCP `environment`/`headers` are excluded, so
 * a rotated secret on the same profile is the same create intent.
 */
type ProfileMcpServers = NonNullable<
  NonNullable<SessionCreateRequest['profile']>['resolved']
>['mcpServers'];

function mcpServersCreateIntent(
  mcpServers: ProfileMcpServers
): Record<string, unknown> | undefined {
  if (mcpServers === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(mcpServers).map(([name, server]) => {
      // Credential-only MCP `environment` (local) and `headers` (remote)
      // blocks are excluded; the remaining keys describe create behavior.
      const behavior: Record<string, unknown> =
        server.type === 'local'
          ? {
              type: server.type,
              command: server.command,
              ...(server.enabled !== undefined ? { enabled: server.enabled } : {}),
              ...(server.timeout !== undefined ? { timeout: server.timeout } : {}),
            }
          : {
              type: server.type,
              url: server.url,
              ...(server.enabled !== undefined ? { enabled: server.enabled } : {}),
              ...(server.timeout !== undefined ? { timeout: server.timeout } : {}),
            };
      return [name, behavior];
    })
  );
}

function profileCreateIntent(
  profile: SessionCreateRequest['profile']
): Record<string, unknown> | undefined {
  const resolved = profile?.resolved;
  if (!resolved) {
    return profile?.id ? { id: profile.id } : undefined;
  }
  const mcpServers = mcpServersCreateIntent(resolved.mcpServers);
  return {
    ...(profile?.id ? { id: profile.id } : {}),
    setupCommands: resolved.setupCommands,
    ...(resolved.startCommands ? { startCommands: resolved.startCommands } : {}),
    ...(resolved.environmentSetupCommandCount === undefined
      ? {}
      : { environmentSetupCommandCount: resolved.environmentSetupCommandCount }),
    ...(mcpServers ? { mcpServers } : {}),
    runtimeSkills: resolved.runtimeSkills,
    runtimeAgents: resolved.runtimeAgents,
    builtinAgents: resolved.builtinAgents,
    modelContextLimits: resolved.modelContextLimits,
    webSearchDisabled: resolved.webSearchDisabled,
    webSearchProvider: resolved.webSearchProvider,
    kiloCommands: resolved.kiloCommands,
    runtimeInstructions: resolved.runtimeInstructions,
  };
}

function clientProfileCreateIntent(
  profile: SessionCreateRequest['profile']
): Record<string, unknown> | undefined {
  const overrides = profile?.overrides;
  if (!overrides) return profile?.id ? { id: profile.id } : undefined;
  const mcpServers = mcpServersCreateIntent(overrides.mcpServers);
  return {
    ...(profile.id ? { id: profile.id } : {}),
    setupCommands: overrides.setupCommands,
    ...(mcpServers ? { mcpServers } : {}),
    runtimeSkills: overrides.runtimeSkills,
    runtimeAgents: overrides.runtimeAgents,
  };
}

/**
 * Stable fingerprint of the immutable create intent, compared before replay,
 * reconciliation, or effect execution on a same-key retry. It covers every
 * behavior-changing create input the Durable Object receives. Excluded by design:
 * server-allocated identity, the initial message id, credential-only material,
 * and mutable continuation fields such as `callbackTarget`.
 */
export async function sessionCreateIntentFingerprint(
  input: SessionRegistrationInput,
  utsRuntime = false,
  options?: { clientDeclaredProfileOnly?: boolean }
): Promise<string> {
  const initialTurn =
    input.initialTurn === undefined
      ? { type: 'none' as const }
      : input.initialTurn.type === 'prompt'
        ? {
            type: 'prompt' as const,
            prompt: input.initialTurn.prompt,
            attachments: input.initialTurn.attachments,
          }
        : {
            type: 'command' as const,
            command: input.initialTurn.command,
            arguments: input.initialTurn.arguments,
            attachments: input.initialTurn.attachments,
          };
  return sha256Hex(
    canonicalJson({
      ...(utsRuntime ? { utsRuntime: true } : {}),
      parentCloudAgentSessionId: input.parentCloudAgentSessionId,
      ...stackedOwnershipFields(input),
      initialTurn,
      // Undefined for creates without a proposed ID, so their fingerprint is unchanged.
      kiloSessionId: input.options?.kiloSessionId,
      // A different cut is a different intent: a same-key retry conflicts.
      clone: input.clone
        ? {
            cloneFromKiloSessionId: input.clone.cloneFromKiloSessionId,
            ...(input.clone.cloneUpToMessageId
              ? { cloneUpToMessageId: input.clone.cloneUpToMessageId }
              : {}),
          }
        : undefined,
      agent: {
        mode: input.agent.mode,
        model: input.agent.model,
        variant: input.agent.variant || undefined,
        // The DO stores the effective appended system prompt under `agent`;
        // it is immutable create input, so a changed system prompt must never
        // replay or reconcile a prior session.
        appendSystemPrompt: input.profile?.overrides?.appendSystemPrompt || undefined,
      },
      repository: repositoryCreateIntent(input.repository),
      hostedGitHubRepositories: input.hostedGitHubRepositories,
      // Only a client-sent selection is part of the intent; an implicit match is
      // not, so its fingerprint is unchanged. A different selection is a
      // different intent, so a same-key retry conflicts.
      requestedEnvironment: canonicalRequestedEnvironment(input.requestedEnvironment),
      requireEnvironmentChoice: input.requireEnvironmentChoice,
      finalization: input.finalization,
      runtime: options?.clientDeclaredProfileOnly
        ? undefined
        : input.runtime &&
            (input.runtime.sandboxAllocation || requestNeedsEgressPolicy(input.runtime))
          ? {
              ...(input.runtime.sandboxAllocation
                ? { sandboxAllocation: input.runtime.sandboxAllocation }
                : {}),
              ...(input.runtime.egressMode === 'allowlist'
                ? {
                    egressMode: input.runtime.egressMode,
                    egressAllowlist: egressAllowlistSchema.parse(
                      input.runtime.egressAllowlist ?? []
                    ),
                  }
                : {}),
              ...(input.runtime.egressAudit === true ? { egressAudit: true } : {}),
            }
          : undefined,
      options: input.options
        ? {
            kilocodeOrganizationId: input.options.kilocodeOrganizationId || undefined,
            createdOnPlatform: input.options.createdOnPlatform || undefined,
            clientProvenance:
              input.options.clientProvenance === 'browser' ||
              input.options.clientProvenance === 'agent-manager'
                ? input.options.clientProvenance
                : undefined,
            shallow: input.options.shallow === true ? true : undefined,
            ...(input.options.clientProvenance === 'browser' && input.options.workspaceContinuation
              ? { workspaceContinuation: true }
              : {}),
          }
        : undefined,
      profile: options?.clientDeclaredProfileOnly
        ? clientProfileCreateIntent(input.profile)
        : profileCreateIntent(input.profile),
    })
  );
}

/**
 * Explicit create choices include the retired-name compatibility alias so a
 * retry cannot drop it and inherit an unrelated recorded allocation.
 */
function isExplicitSandboxAllocationChoice(
  allocation: SandboxAllocation | undefined
): allocation is SandboxAllocation {
  return allocation === 'cloudflare-single' || isSelectableSandboxAllocation(allocation);
}

/** One operation-ledger row for this session create, or `undefined` when none exists. */
async function findOperationLedgerRow(
  db: WorkerDb,
  userId: string,
  operationKey: string
): Promise<OperationLedgerRow | undefined> {
  const [row] = await db
    .select()
    .from(operation_ledgers)
    .where(
      and(
        eq(operation_ledgers.kilo_user_id, userId),
        eq(operation_ledgers.domain, 'session'),
        eq(operation_ledgers.operation_key, operationKey)
      )
    )
    .limit(1);
  return row;
}

/**
 * The allocation an admitted code-review create dropped, when this request
 * names exactly that key. The retry then resolves to the same default sandbox.
 */
function recordedDroppedAllocation(
  input: SessionRegistrationInput,
  row: OperationLedgerRow
): SandboxAllocation | undefined {
  const dropped = row.canonical_result?.[SESSION_CREATE_DROPPED_ALLOCATION_KEY];
  const allocation = input.runtime?.sandboxAllocation;
  return typeof dropped === 'string' && dropped === allocation ? allocation : undefined;
}

/**
 * Rejects a same-key retry whose create intent differs from the admitted
 * fingerprint. Rows admitted before the fingerprint contract carry no
 * comparison data and keep the legacy replay/reconcile behavior.
 */
async function assertCreateIntentUnchanged(
  input: SessionRegistrationInput,
  row: OperationLedgerRow,
  ctx: SessionRegistrationContext,
  options?: {
    billingOrigin?: string;
    freshAdmission?: boolean;
    environmentRevisionStale?: boolean;
  }
): Promise<void> {
  const stored = row.canonical_result?.[SESSION_CREATE_INTENT_FINGERPRINT_KEY];
  if (input.hostedGitHubRepositories && (typeof stored !== 'string' || stored.length === 0)) {
    throw conflicts.sessionConflict(conflicts.SESSION_CREATE_INTENT_CONFLICT_MESSAGE);
  }
  if (row.canonical_result === null) return;
  const selectable = isExplicitSandboxAllocationChoice(input.runtime?.sandboxAllocation)
    ? input.runtime?.sandboxAllocation
    : undefined;
  const requestedChoice = requestedSandboxAllocation(input);
  const requested = isExplicitSandboxAllocationChoice(requestedChoice)
    ? requestedChoice
    : undefined;
  const recorded = sandboxAllocationSchema
    .optional()
    .safeParse(row.canonical_result?.sandboxAllocation);
  const sessionId = row.canonical_result?.cloudAgentSessionId;
  const replacement =
    typeof sessionId === 'string'
      ? sandboxSmallReplacementForSession(input, ctx, sessionId, options)
      : undefined;
  if (
    !recorded.success ||
    // A row this call just admitted has nothing to compare against: the owner's
    // saved choice is resolved after admission and is not part of the fingerprint.
    (!options?.freshAdmission &&
      !recordedSandboxAllocationMatchesRequest(recorded.data, requested, replacement)) ||
    ((selectable !== undefined || requestNeedsEgressPolicy(input.runtime)) &&
      (typeof stored !== 'string' || stored.length === 0))
  ) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'session_creation_failed' });
  }
  if (typeof stored !== 'string' || stored.length === 0) {
    if (ctx.utsPrepareBearer !== undefined)
      throw conflicts.sessionConflict(conflicts.SESSION_CREATE_INTENT_CONFLICT_MESSAGE);
    return;
  }
  const current = await sessionCreateIntentFingerprint(input, ctx.utsPrepareBearer !== undefined);
  if (current === stored) return;
  if (options?.environmentRevisionStale) {
    const replayStored = row.canonical_result?.[SESSION_CREATE_ENVIRONMENT_REPLAY_FINGERPRINT_KEY];
    if (typeof replayStored === 'string' && replayStored.length > 0) {
      const replayCurrent = await sessionCreateIntentFingerprint(
        input,
        ctx.utsPrepareBearer !== undefined,
        { clientDeclaredProfileOnly: true }
      );
      if (replayCurrent === replayStored) return;
    }
  }
  // Deployed scoped children used the forced origin's profile policy, without web defaults.
  const scopedChild =
    ctx.cloudAgentAuthority !== undefined &&
    input.parentCloudAgentSessionId === ctx.cloudAgentAuthority.parentSessionId;
  // Deployed organization-scoped credentials used personal-default precedence.
  const orgScopedLegacy = isOrganizationScopedCredential(ctx);
  // A scoped child can also carry an organization-scoped credential, so both
  // pre-change resolutions must be compared.
  const legacyOrigins: Array<string | undefined> = [];
  if (scopedChild) legacyOrigins.push('cloud-agent');
  if (orgScopedLegacy && !legacyOrigins.includes(input.options?.createdOnPlatform)) {
    legacyOrigins.push(input.options?.createdOnPlatform);
  }
  for (const createdOnPlatform of legacyOrigins) {
    const legacyInput = await resolveEffectiveSessionConfiguration(
      { env: ctx.env, userId: ctx.userId },
      {
        ...input,
        ...(createdOnPlatform !== undefined || input.options !== undefined
          ? { options: { ...input.options, createdOnPlatform } }
          : {}),
        profile: { id: input.profile?.id, overrides: input.profile?.overrides },
      },
      profileResolutionPolicyForSessionCreateOrigin(createdOnPlatform)
    );
    const legacyFingerprint = await sessionCreateIntentFingerprint(
      legacyInput,
      Boolean(ctx.utsPrepareBearer)
    );
    if (legacyFingerprint === stored) return;
  }
  throw conflicts.sessionConflict(conflicts.SESSION_CREATE_INTENT_CONFLICT_MESSAGE);
}

function hasEnvironmentReplayIntentFingerprint(input: SessionRegistrationInput): boolean {
  return (
    input.requestedEnvironment?.configurationRevision !== undefined &&
    input.environment !== undefined
  );
}

function hostedEnvironmentRevisionStale(input: SessionRegistrationInput): boolean {
  const requestedRevision = input.requestedEnvironment?.configurationRevision;
  const resolvedRevision = input.environment?.configurationRevision;
  return (
    requestedRevision !== undefined &&
    resolvedRevision !== undefined &&
    requestedRevision !== resolvedRevision
  );
}

function environmentRevisionStaleError(): TRPCError {
  return new TRPCError({ code: 'CONFLICT', message: 'hosted_workspace_environment_stale' });
}

/**
 * A stale environment revision may only replay a terminal completed create:
 * `replaySettledCreate` returns the recorded session without using the resolved
 * environment. Fresh creates and takeover/reconcile rows would execute with the
 * newer environment revision and must reject the stale selection instead.
 */
function allowsStaleEnvironmentReplay(
  row: OperationLedgerRow | undefined,
  input: SessionRegistrationInput
): boolean {
  if (row === undefined) return false;
  if (row.domain !== 'session' || row.intent !== 'create_cloud' || row.status !== 'completed') {
    return false;
  }
  if (!sameOrganizationId(row.organization_id, input.options?.kilocodeOrganizationId)) return false;
  return new Date(row.expires_at).getTime() >= Date.now();
}

async function discardFreshStaleEnvironmentAdmission(
  db: WorkerDb,
  row: OperationLedgerRow,
  ctx: SessionRegistrationContext,
  operationKey: string
): Promise<void> {
  await db
    .delete(operation_ledgers)
    .where(
      and(
        eq(operation_ledgers.id, row.id),
        eq(operation_ledgers.kilo_user_id, ctx.userId),
        eq(operation_ledgers.domain, 'session'),
        eq(operation_ledgers.operation_key, operationKey),
        eq(operation_ledgers.status, 'admitted')
      )
    );
}

/**
 * Creates a session under the operation ledger. Call only when the caller (the
 * prepare handler) has already gated on `operationKey` present AND effective
 * `autoInitiate` true. Replay and reconciliation happen only when the retry's
 * immutable create intent still matches the admitted one.
 */
export async function createSessionWithLedger(
  rawInput: SessionRegistrationInput,
  ctx: SessionRegistrationContext,
  options: SessionLedgerCreateOptions
): Promise<LedgerSessionCreateResult> {
  assertSupportedSandboxAllocation(
    rawInput,
    { billingOrigin: options.billingOrigin },
    trustedCodeReviewAllocation(ctx)
  );
  await assertSandboxAllocationMembership(rawInput, ctx);
  const db = getPgDb(ctx.env);
  const reportStore = createCloudAgentReportStore(db);
  const environmentRevisionStale = hostedEnvironmentRevisionStale(rawInput);
  if (environmentRevisionStale) {
    const existing = await findOperationLedgerRow(db, ctx.userId, options.operationKey);
    if (!allowsStaleEnvironmentReplay(existing, rawInput)) {
      throw environmentRevisionStaleError();
    }
  }
  let input = options.resolveSavedAllocationBeforeAdmission
    ? await withSavedSandboxAllocation(rawInput, savedAllocationArgs(ctx, options))
    : rawInput;
  const trustedReviewAllocation = isTrustedCodeReviewAllocationRequest(input, {
    ...(options.billingOrigin === undefined ? {} : { billingOrigin: options.billingOrigin }),
    ...(ctx.internalServiceWorkload === undefined
      ? {}
      : { internalServiceWorkload: ctx.internalServiceWorkload }),
    ...(ctx.botWorkGrant === undefined ? {} : { botGrantPlatform: ctx.botWorkGrant.platform }),
  });
  let precomputedSnapshot: SandboxSelectionSnapshot | undefined;
  const allocation = input.runtime?.sandboxAllocation;
  const owner = { userId: ctx.userId, orgId: input.options?.kilocodeOrganizationId };
  let droppedAllocationNow: SandboxAllocation | undefined;
  const capability =
    allocation === undefined ? undefined : allocationCapabilityFor(input, options.billingOrigin);
  let preAdmissionSelectionExempt: boolean | undefined;
  if (allocation !== undefined) {
    preAdmissionSelectionExempt = selectionExemptFromContainerBillingFor(
      ctx.env,
      owner,
      capability
    );
    // Admission judges a review allocation exactly as the settings picker does,
    // so the trusted review drops an unavailable one here instead of failing
    // after admission.
    const snapshot = await getSandboxSelectionSnapshot(ctx.env, owner, {
      ...(capability ? { capability } : {}),
      ...(ctx.executionCtx === undefined ? {} : { ctx: ctx.executionCtx }),
    });
    precomputedSnapshot = snapshot;
    const capabilities = snapshot.capabilities;
    const available = isSandboxAllocationAvailable(capabilities, allocation);
    const existing =
      trustedReviewAllocation || !available
        ? await findOperationLedgerRow(db, ctx.userId, options.operationKey)
        : undefined;
    const live = existing !== undefined && new Date(existing.expires_at).getTime() > Date.now();
    // A recorded drop pins the intent even if the entitlement returns later: the
    // first attempt ran on the default, so the same-key retry must too.
    if (live && recordedDroppedAllocation(input, existing) !== undefined) {
      input = withoutSandboxAllocation(input);
    }
    if (!available) {
      if (!live) {
        if (trustedReviewAllocation) {
          // The review must still run when a saved choice lapses. One record
          // names the owner and the reason; the sandbox defaults to the
          // dedicated review container.
          logger
            .withFields({
              orgId: input.options?.kilocodeOrganizationId ?? '(personal)',
              sandboxAllocation: allocation,
              reason:
                capabilities.options.find(
                  option => getSandboxAllocation(option.allocation) === allocation
                )?.unavailableReason ?? 'Sandbox allocation is unavailable',
            })
            .warn('Code review compute allocation is unavailable; using the default');
          droppedAllocationNow = allocation;
          input = withoutSandboxAllocation(input);
        } else {
          await assertSandboxAllocationAvailable(
            ctx.env,
            owner,
            allocation,
            capability,
            ctx.executionCtx,
            snapshot
          );
        }
      } else {
        assertSessionOperationIdentity(existing, {
          userId: ctx.userId,
          intent: 'create_cloud',
          organizationId: input.options?.kilocodeOrganizationId,
          resourceKey: null,
        });
        await assertCreateIntentUnchanged(
          effectiveSessionRegistrationInput(
            input,
            worktreeEnabledForCreate(input, ctx, existing),
            finalizationVersionForCreate(existing)
          ),
          existing,
          ctx,
          options
        );
      }
    }
  }
  // A V2 environment that no allocation can serve fails before the ledger admits
  // the create, so the client sees the reason and no row waits on a lease. A
  // stale completed replay never uses the resolved environment.
  if (!environmentRevisionStale) {
    assertEnvironmentSupportsSandbox({
      environment: input.environment,
      allocation: requestedSandboxAllocation(input),
    });
  }
  const initialWorktreeEnabled = isEligibleFirstWorktreeSession(input, ctx);
  const initialEffectiveInput = effectiveSessionRegistrationInput(input, initialWorktreeEnabled, 2);
  const savedSandboxAllocation = input.savedSandboxAllocation;
  // The client's requested choice is part of the immutable intent, so pin it with
  // the fingerprint: a freshly admitted row must satisfy the same replay check
  // that a recorded row does.
  const requestedSandboxAllocationChoice = input.runtime?.sandboxAllocation;
  const admission = await admitOperation(db, {
    userId: ctx.userId,
    orgId: input.options?.kilocodeOrganizationId,
    domain: 'session',
    intent: 'create_cloud',
    operationKey: options.operationKey,
    taxonomy: 'safe-retry',
    leaseSeconds: SESSION_CREATE_LEDGER_LEASE_SECONDS,
    initialCanonicalResult: {
      [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: await sessionCreateIntentFingerprint(
        initialEffectiveInput,
        ctx.utsPrepareBearer !== undefined
      ),
      ...(hasEnvironmentReplayIntentFingerprint(initialEffectiveInput)
        ? {
            [SESSION_CREATE_ENVIRONMENT_REPLAY_FINGERPRINT_KEY]:
              await sessionCreateIntentFingerprint(
                initialEffectiveInput,
                ctx.utsPrepareBearer !== undefined,
                { clientDeclaredProfileOnly: true }
              ),
          }
        : {}),
      [SESSION_CREATE_WORKTREE_ENABLED_KEY]: initialWorktreeEnabled,
      [SESSION_CREATE_FINALIZATION_VERSION_KEY]: 2,
      // Match the replay comparison, which only considers explicit choices.
      // `cloudflare-single` is pinned as the compatibility alias so a retry
      // keeps the same intent; its resolved runtime is the native default.
      ...(requestedSandboxAllocationChoice !== undefined &&
      (isSelectableSandboxAllocation(requestedSandboxAllocationChoice) ||
        requestedSandboxAllocationChoice === 'cloudflare-single')
        ? { sandboxAllocation: requestedSandboxAllocationChoice }
        : {}),
      ...(savedSandboxAllocation !== undefined
        ? { [SESSION_CREATE_SAVED_ALLOCATION_KEY]: savedSandboxAllocation }
        : {}),
      ...(droppedAllocationNow === undefined
        ? {}
        : { [SESSION_CREATE_DROPPED_ALLOCATION_KEY]: droppedAllocationNow }),
    },
  });
  // A row admitted in another organization scope belongs to a different
  // operation, so it is refused before any stored state is honored.
  if (admission.admission === 'organization_mismatch') {
    throw conflicts.sessionConflict(conflicts.OPERATION_KEY_REUSE_MISMATCH_MESSAGE);
  }
  assertSessionOperationIdentity(admission.row, {
    userId: ctx.userId,
    intent: 'create_cloud',
    organizationId: input.options?.kilocodeOrganizationId,
    resourceKey: null,
  });
  if (environmentRevisionStale && admission.admission !== 'duplicate_settled') {
    if (admission.admission === 'admitted') {
      await discardFreshStaleEnvironmentAdmission(db, admission.row, ctx, options.operationKey);
    }
    throw environmentRevisionStaleError();
  }
  // A selection snapshot is reused for one request: dynamic billing and BYOC
  // readiness read before admission are not re-fetched after the ledger wait.
  // The static allowlist exemption is still re-checked against the same
  // capability predicate so a changed allowlist invalidates the snapshot and
  // the allocation check fetches fresh capabilities before any side effect.
  if (
    preAdmissionSelectionExempt !== undefined &&
    preAdmissionSelectionExempt !==
      selectionExemptFromContainerBillingFor(ctx.env, owner, capability)
  ) {
    precomputedSnapshot = undefined;
  }
  const resolvedInput = await withLedgerSavedAllocation(
    input,
    ctx,
    reportStore,
    admission.row,
    options,
    admission.admission === 'admitted',
    capabilities => {
      precomputedSnapshot = capabilities;
    }
  );
  const effectiveInput = effectiveSessionRegistrationInput(
    resolvedInput,
    worktreeEnabledForCreate(resolvedInput, ctx, admission.row),
    finalizationVersionForCreate(admission.row)
  );
  await assertCreateIntentUnchanged(effectiveInput, admission.row, ctx, {
    ...options,
    freshAdmission: admission.admission === 'admitted',
    ...(environmentRevisionStale ? { environmentRevisionStale: true } : {}),
  });

  switch (admission.admission) {
    case 'admitted':
      return executeLedgerCreate(
        effectiveInput,
        ctx,
        reportStore,
        options,
        db,
        admission.row,
        'new',
        precomputedSnapshot
      );
    case 'duplicate_settled':
      return replaySettledCreate(db, admission.row, effectiveInput, ctx, {
        ...options,
        ...(environmentRevisionStale ? { environmentRevisionStale: true } : {}),
      });
    case 'duplicate_in_flight':
    case 'duplicate_reconcile_in_progress':
      throw conflicts.creationInProgress();
    case 'takeover':
    case 'duplicate_reconcile_pending':
      return reconcileLedgerCreate(
        effectiveInput,
        ctx,
        reportStore,
        options,
        db,
        admission.row,
        precomputedSnapshot
      );
  }
}

/**
 * Replays the idempotent, allocation-free precreate for a create the ledger already settled.
 *
 * The first attempt runs in the Session DO's registration as a background call, so a failure there
 * never fails the create and a later replay would otherwise never try again. The precreate names
 * no allocation and reports an existing identity as hosted, so replaying it is safe.
 */
async function replayHostedPrecreate(
  db: WorkerDb,
  ctx: SessionRegistrationContext,
  ids: Pick<LedgerSessionCreateResult, 'cloudAgentSessionId' | 'kiloSessionId'>
): Promise<void> {
  const ownership = await findCliSessionOwnershipRow(db, ctx.userId, ids.kiloSessionId);
  if (
    !ownership ||
    ownership.parentSessionId !== null ||
    ownership.cloudAgentSessionId !== ids.cloudAgentSessionId
  ) {
    return;
  }
  try {
    await precreateHostedSession(ctx.env, ctx.executionCtx, {
      kiloSessionId: ids.kiloSessionId,
      cloudAgentSessionId: ids.cloudAgentSessionId,
      userId: ctx.userId,
      organizationId: ownership.organizationId,
      ...(ownership.createdOnPlatform ? { createdOnPlatform: ownership.createdOnPlatform } : {}),
      ...(ownership.title ? { title: ownership.title } : {}),
    });
  } catch {
    // The create is already settled; the backfill remains the reconciliation owner.
  }
}

async function replaySettledCreate(
  db: WorkerDb,
  row: OperationLedgerRow,
  input: SessionRegistrationInput,
  ctx: SessionRegistrationContext,
  options?: {
    billingOrigin?: string;
    includeInitialMessage?: boolean;
    environmentRevisionStale?: boolean;
  }
): Promise<LedgerSessionCreateResult> {
  // Only a `completed` settle may replay a successful create. Failed, no_op,
  // interrupted, and superseded terminal rows must surface the typed
  // non-retryable failure even when progress recorded canonical IDs before the
  // failure: progress IDs prove allocation, never success.
  if (row.status !== 'completed') {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'session_creation_failed' });
  }
  // A changed same-key create intent must never replay the prior session; the
  // typed non-retryable failure lets the client clear the key and start fresh.
  await assertCreateIntentUnchanged(input, row, ctx, options);
  const ids = canonicalSessionIds(row);
  if (!ids) {
    // A completed settle without canonical IDs has no session to replay. Treat
    // the retry as a fresh intent by surfacing a non-retryable typed rejection
    // so the client clears the key.
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'session_creation_failed' });
  }
  const initialMessage = canonicalInitialMessage(row);
  const worktreeId = recordedChildWorktreeId(row, ids.cloudAgentSessionId);
  await replayHostedPrecreate(db, ctx, ids);
  await recordParentChildSession(input, ctx, {
    cloudAgentSessionId: ids.cloudAgentSessionId,
    ...(initialMessage === undefined ? {} : { initialMessageId: initialMessage.messageId }),
    ...(worktreeId === undefined ? {} : { worktreeId }),
  });
  return {
    ...ids,
    ...(options?.includeInitialMessage ? (initialMessage ?? {}) : {}),
    replayed: true,
  };
}

/** Canonical session IDs recorded by the create's progress write, when present. */
function canonicalSessionIds(
  row: OperationLedgerRow
):
  | Pick<LedgerSessionCreateResult, 'cloudAgentSessionId' | 'kiloSessionId' | 'worktreeId'>
  | undefined {
  const canonical = row.canonical_result ?? {};
  if (
    typeof canonical.cloudAgentSessionId !== 'string' ||
    typeof canonical.kiloSessionId !== 'string'
  ) {
    return undefined;
  }
  const worktreeId = isControlSession(canonical.cloudAgentSessionId)
    ? recordedChildWorktreeId(row, canonical.cloudAgentSessionId)
    : undefined;
  return {
    cloudAgentSessionId: canonical.cloudAgentSessionId,
    kiloSessionId: canonical.kiloSessionId,
    ...(worktreeId === undefined ? {} : { worktreeId }),
  };
}

function canonicalInitialMessage(
  row: OperationLedgerRow
): { messageId: string; delivery: 'sent' | 'queued' } | undefined {
  const messageId = row.canonical_result?.initialMessageId;
  const delivery = row.canonical_result?.delivery;
  if (typeof messageId !== 'string') return undefined;
  return { messageId, delivery: delivery === 'sent' ? 'sent' : 'queued' };
}

/**
 * Builds the ledger hooks threaded through creation so the create effect
 * records progress and settles the operation exactly once. Shared by the fresh
 * create and the clone resume so both settle with the same outbox shape.
 */
async function buildLedgerHooks(
  input: SessionRegistrationInput,
  ctx: SessionRegistrationContext,
  reportStore: SessionReportStore,
  options: SessionLedgerCreateOptions,
  db: WorkerDb,
  row: OperationLedgerRow,
  admissionKind: 'new' | 'takeover'
): Promise<SessionCreationLedgerHooks> {
  const worktreeEnabled = worktreeEnabledForCreate(input, ctx, row);
  const distinctId = await resolveSessionCreateDistinctId(db, ctx.userId);
  const inOrganization = input.options?.kilocodeOrganizationId != null;

  return {
    db,
    reportStore,
    rowId: row.id,
    worktreeEnabled,
    finalizationVersion: finalizationVersionForCreate(row),
    onFailure: (stage, outcomeCode) =>
      bestEffortLedgerWrite(() =>
        settleOperation(db, {
          rowId: row.id,
          status: 'failed',
          outcomeCode,
          outboxEvent: sessionCreateSettledOutboxEvent({
            distinctId,
            outcome: 'failed',
            admission: admissionKind,
            failureStage: stage,
            startedAt: options.startedAt,
            inOrganization,
          }),
        })
      ),
    onTransportFailure: () =>
      bestEffortLedgerWrite(() => markReconcilePending(db, { rowId: row.id })),
    onSuccess: result =>
      settleTerminalOutcome(db, {
        rowId: row.id,
        status: 'completed',
        outcomeCode: 'ok',
        canonicalResult: {
          cloudAgentSessionId: result.cloudAgentSessionId,
          kiloSessionId: result.kiloSessionId,
          ...(result.admission
            ? {
                initialMessageId: result.admission.messageId,
                delivery: result.admission.compatibilityDelivery,
              }
            : {}),
        },
        outboxEvent: sessionCreateSettledOutboxEvent({
          distinctId,
          outcome: 'completed',
          admission: admissionKind,
          startedAt: options.startedAt,
          inOrganization,
        }),
      }),
  };
}

/**
 * Runs the create effect under an already-admitted row and settles it:
 * completed after registration + initial admission, failed on explicit
 * rejection or pre-DO allocation failure, reconcile-pending on an unknown
 * transport outcome. On `takeover`/reconcile rows the settle uses the
 * `takeover` admission kind.
 */
async function executeLedgerCreate(
  input: SessionRegistrationInput,
  ctx: SessionRegistrationContext,
  reportStore: SessionReportStore,
  options: SessionLedgerCreateOptions,
  db: WorkerDb,
  row: OperationLedgerRow,
  admissionKind: 'new' | 'takeover',
  precomputedSnapshot?: SandboxSelectionSnapshot
): Promise<LedgerSessionCreateResult> {
  const hooks = await buildLedgerHooks(input, ctx, reportStore, options, db, row, admissionKind);
  const billingOrigin = { billingOrigin: options.billingOrigin };
  if (input.initialTurn === undefined) {
    const allocation = await allocateSessionForCreate(
      input,
      ctx,
      reportStore,
      billingOrigin,
      hooks,
      precomputedSnapshot
    );
    return registerAllocatedSession(input, ctx, reportStore, billingOrigin, allocation, hooks);
  }
  const result = await runStartNewSession(input, ctx, billingOrigin, hooks, precomputedSnapshot);
  return {
    cloudAgentSessionId: result.cloudAgentSessionId,
    kiloSessionId: result.kiloSessionId,
    ...(result.worktreeId === undefined ? {} : { worktreeId: result.worktreeId }),
    ...(options.includeInitialMessage
      ? {
          messageId: result.admission.messageId,
          delivery: result.admission.compatibilityDelivery,
        }
      : {}),
  };
}

/** Looks up the `cli_sessions_v2` ownership row written before the DO call. */
async function findCliSessionOwnershipRow(
  db: WorkerDb,
  userId: string,
  kiloSessionId: string
): Promise<{
  sessionId: string;
  cloudAgentSessionId: string | null;
  cloudAgentSessionScopeId: string | null;
  organizationId: string | null;
  worktreeId: string | null;
  parentSessionId: string | null;
  title: string | null;
  createdOnPlatform: string;
} | null> {
  const [row] = await db
    .select({
      sessionId: cli_sessions_v2.session_id,
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      cloudAgentSessionScopeId: cli_sessions_v2.cloud_agent_session_scope_id,
      organizationId: cli_sessions_v2.organization_id,
      worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
      parentSessionId: cli_sessions_v2.parent_session_id,
      title: cli_sessions_v2.title,
      createdOnPlatform: cli_sessions_v2.created_on_platform,
    })
    .from(cli_sessions_v2)
    .where(
      and(eq(cli_sessions_v2.kilo_user_id, userId), eq(cli_sessions_v2.session_id, kiloSessionId))
    )
    .limit(1);
  return row ?? null;
}

/** Tombstoned destination IDs recorded by progress, when present and well-formed. */
function tombstonedDestinationIds(
  row: OperationLedgerRow
): { cloudAgentSessionId: string; kiloSessionId: string } | undefined {
  const marker = row.canonical_result?.[SESSION_CREATE_TOMBSTONED_IDS_KEY];
  if (typeof marker !== 'object' || marker === null) {
    return undefined;
  }
  const { cloudAgentSessionId, kiloSessionId } = marker as Record<string, unknown>;
  return typeof cloudAgentSessionId === 'string' && typeof kiloSessionId === 'string'
    ? { cloudAgentSessionId, kiloSessionId }
    : undefined;
}

/** True when the row tombstones exactly the recorded destination IDs. */
function hasTombstoneForIds(
  row: OperationLedgerRow,
  ids: { cloudAgentSessionId: string; kiloSessionId: string }
): boolean {
  const tombstone = tombstonedDestinationIds(row);
  return (
    tombstone !== undefined &&
    tombstone.cloudAgentSessionId === ids.cloudAgentSessionId &&
    tombstone.kiloSessionId === ids.kiloSessionId
  );
}

/**
 * Resumes a clone create whose ownership row is absent: re-issues the ingest
 * call with the stored destination IDs and clone source, then rebuilds the
 * allocation and re-runs registration plus initial admission. The outcome
 * mapping matches `allocateNewSession` exactly.
 */
async function resumeCloneCreate(
  input: SessionRegistrationInput,
  ctx: SessionRegistrationContext,
  reportStore: SessionReportStore,
  options: SessionLedgerCreateOptions,
  db: WorkerDb,
  row: OperationLedgerRow,
  ids: { cloudAgentSessionId: string; kiloSessionId: string }
): Promise<LedgerSessionCreateResult> {
  const cloneFromKiloSessionId = input.clone?.cloneFromKiloSessionId;
  if (!cloneFromKiloSessionId) {
    throw conflicts.creationInProgress();
  }
  assertStoredControlPlaneSessionId(ids.cloudAgentSessionId);

  const allocation = await rebuildRecordedSessionAllocation(input, ctx, row, options);
  const hooks = await buildLedgerHooks(input, ctx, reportStore, options, db, row, 'takeover');

  let ingestResult: CreateSessionForCloudAgentResult | undefined;
  try {
    ingestResult = await createIngestOwnershipRow(
      ctx.env,
      ownershipRequestForCreate(input, ctx, allocation)
    );
  } catch (error) {
    await recordPostSetupFailure(() =>
      hooks.reportStore.recordSessionFailure({
        cloudAgentSessionId: ids.cloudAgentSessionId,
        failure: { stage: 'transport', code: 'do_rpc_outcome_unknown' },
        occurredAt: new Date().toISOString(),
      })
    );
    await hooks.onTransportFailure();
    throw error;
  }

  if (ingestResult === undefined) {
    // Old worker with no clone acknowledgement: the clone outcome is unknown.
    // Delete the empty destination row best-effort so a same-key retry does
    // not treat it as a finished clone with zero copied items.
    try {
      await sessionIngest(ctx.env, ctx.executionCtx).deleteSessionForCloudAgent({
        sessionId: ids.kiloSessionId,
        kiloUserId: ctx.userId,
        onlyIfEmpty: true,
      });
    } catch (deleteError) {
      logger
        .withFields({
          error: deleteError instanceof Error ? deleteError.message : String(deleteError),
        })
        .error('Failed to remove empty destination row after missing clone acknowledgement');
    }
    await hooks.onTransportFailure();
    throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'session_clone_unavailable' });
  }
  if (ingestResult.status === 'rejected') {
    await recordCloneTombstone(hooks, ids);
    await hooks.onFailure('ownership_row', 'session_clone_failed');
    throw ingestRejectionError(ingestResult.code);
  }
  if (ingestResult.status === 'in_progress') {
    await hooks.onTransportFailure();
    throw conflicts.creationInProgress();
  }
  return resumeAllocatedSession(input, ctx, options, allocation, hooks);
}

async function resumeFirstWorktreeCreate(
  input: SessionRegistrationInput,
  ctx: SessionRegistrationContext,
  reportStore: SessionReportStore,
  options: SessionLedgerCreateOptions,
  db: WorkerDb,
  row: OperationLedgerRow,
  allocation: NewSessionAllocation,
  ownershipExists: boolean
): Promise<LedgerSessionCreateResult> {
  const worktreeId = allocation.worktreeId;
  if (!worktreeId) {
    throw conflicts.creationInProgress();
  }

  const hooks = await buildLedgerHooks(input, ctx, reportStore, options, db, row, 'takeover');
  if (!ownershipExists) {
    let ingestResult: CreateSessionForCloudAgentResult | undefined;
    try {
      ingestResult = await createIngestOwnershipRow(
        ctx.env,
        ownershipRequestForCreate(input, ctx, allocation)
      );
    } catch (error) {
      await recordPostSetupFailure(() =>
        hooks.reportStore.recordSessionFailure({
          cloudAgentSessionId: allocation.cloudAgentSessionId,
          failure: { stage: 'transport', code: 'do_rpc_outcome_unknown' },
          occurredAt: new Date().toISOString(),
        })
      );
      await hooks.onTransportFailure();
      throw error;
    }

    if (ingestResult === undefined) {
      // The ingest outcome is unknown without the acknowledgement. Leave the
      // recorded destination in place: a first worktree create copies nothing,
      // and the create is idempotent for the recorded ids, so the destination
      // is either absent or the row this session already owns. The ledger row
      // stays non-terminal so a same-key retry re-issues the create and the
      // typed unavailable error tells the caller to retry.
      await hooks.onTransportFailure();
      throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'session_clone_unavailable' });
    }
    if (ingestResult.status === 'rejected') {
      // A destination the ingest plane refuses must not be resumed: record
      // the IDs as retired so a same-key retry allocates fresh ones.
      if (ingestResult.code === 'session_retired') {
        await recordCloneTombstone(hooks, {
          cloudAgentSessionId: allocation.cloudAgentSessionId,
          kiloSessionId: allocation.kiloSessionId,
        });
      }
      await hooks.onFailure('ownership_row', ingestResult.code);
      throw ingestRejectionError(ingestResult.code);
    }
    if (ingestResult.status === 'in_progress') {
      await hooks.onTransportFailure();
      throw conflicts.creationInProgress();
    }
  }

  return resumeAllocatedSession(input, ctx, options, allocation, hooks);
}

async function resumeAllocatedSession(
  input: SessionRegistrationInput,
  ctx: SessionRegistrationContext,
  options: SessionLedgerCreateOptions,
  allocation: NewSessionAllocation,
  hooks: SessionCreationLedgerHooks
): Promise<LedgerSessionCreateResult> {
  if (ctx.utsPrepareBearer === undefined) {
    try {
      allocation.runtimeAuthorization = await issueSessionRuntimeAuthorization(
        input,
        ctx,
        allocation.cloudAgentSessionId,
        allocation.initialTurn
      );
    } catch (error) {
      // A keyed resume may not invite a retry for the signing-secret read.
      rethrowRuntimeAuthorizationSecret(error, false);
    }
  }
  allocation.builtinAgents = await filterUnavailableBuiltinAgentModels(
    input.profile?.resolved?.builtinAgents,
    input,
    ctx,
    allocation.cloudAgentSessionId,
    allocation.runtimeAuthorization
  );
  const billingOrigin = { billingOrigin: options.billingOrigin };
  if (input.initialTurn === undefined) {
    const result = await registerAllocatedSession(
      input,
      ctx,
      hooks.reportStore,
      billingOrigin,
      allocation,
      hooks
    );
    return { ...result, replayed: true };
  }
  const result = await registerAndAdmitInitialTurn(
    input,
    ctx,
    hooks.reportStore,
    billingOrigin,
    allocation,
    hooks
  );
  return {
    cloudAgentSessionId: result.cloudAgentSessionId,
    kiloSessionId: result.kiloSessionId,
    ...(result.worktreeId === undefined ? {} : { worktreeId: result.worktreeId }),
    ...(options.includeInitialMessage
      ? {
          messageId: result.admission.messageId,
          delivery: result.admission.compatibilityDelivery,
        }
      : {}),
    replayed: true,
  };
}

/**
 * Reads DO metadata with the standard retry wrapper. A transport failure keeps
 * the row reconcile-pending (`CONFLICT creation_in_progress`) because the DO
 * state is unknown; it must never settle the row.
 */
async function readSessionMetadata(
  ctx: SessionRegistrationContext,
  sessionId: string,
  input: SessionRegistrationInput
): Promise<SessionMetadata | null> {
  let metadata: SessionMetadata | null;
  try {
    metadata = await readSessionStubMetadata(getSandboxSessionStub(ctx.env, ctx.userId, sessionId));
  } catch {
    throw conflicts.creationInProgress();
  }
  if (
    metadata !== null &&
    !sameHostedGitHubRepositories(metadata.hostedGitHubRepositories, input.hostedGitHubRepositories)
  ) {
    throw conflicts.sessionConflict(conflicts.SESSION_CREATE_INTENT_CONFLICT_MESSAGE);
  }
  if (
    metadata !== null &&
    ((metadata.workspace?.egressMode ?? 'unrestricted') !==
      (input.runtime?.egressMode ?? 'unrestricted') ||
      (metadata.workspace?.egressAudit ?? false) !== (input.runtime?.egressAudit ?? false) ||
      JSON.stringify(metadata.workspace?.egressAllowlist ?? []) !==
        JSON.stringify(egressAllowlistSchema.parse(input.runtime?.egressAllowlist ?? [])))
  ) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'session_creation_failed' });
  }
  return metadata;
}

/**
 * True when the row is older than `SESSION_CREATE_ABANDON_AFTER_SECONDS`. An
 * unparsable `admitted_at` is never abandoned.
 */
function isCreateAbandonable(row: OperationLedgerRow): boolean {
  const admittedAt = new Date(row.admitted_at).getTime();
  if (!Number.isFinite(admittedAt)) {
    return false;
  }
  return Date.now() - admittedAt > SESSION_CREATE_ABANDON_AFTER_SECONDS * 1000;
}

/**
 * Settles a takeover that can never make progress as `failed` and throws the
 * typed terminal error, so the client rotates its operation key instead of
 * conflicting until the row expires. The ownership row is NOT deleted and no
 * fresh create is allocated, so nothing can double-admit the initial turn.
 */
async function failUnrecoverableCreate(
  input: SessionRegistrationInput,
  ctx: SessionRegistrationContext,
  options: SessionLedgerCreateOptions,
  db: WorkerDb,
  row: OperationLedgerRow
): Promise<never> {
  const distinctId = await resolveSessionCreateDistinctId(db, ctx.userId);
  await settleTerminalOutcome(db, {
    rowId: row.id,
    status: 'failed',
    outcomeCode: SESSION_CREATE_ABANDONED_OUTCOME_CODE,
    outboxEvent: sessionCreateSettledOutboxEvent({
      distinctId,
      outcome: 'failed',
      admission: 'takeover',
      failureStage: 'registration',
      startedAt: options.startedAt,
      inOrganization: input.options?.kilocodeOrganizationId != null,
    }),
  });
  throw new TRPCError({ code: 'BAD_REQUEST', message: 'session_creation_failed' });
}

/**
 * Takeover / reconcile-pending reconciliation ladder. It never deletes the
 * ownership row and never fresh-creates from absent DO state, because the
 * original create RPC may still commit and double-admit the initial turn:
 *   a. No progress IDs → nothing external happened → fresh create under the row.
 *   b. IDs recorded, ownership row absent → a tombstoned clone falls through to
 *      a fresh allocation; an un-tombstoned clone resumes its stored IDs;
 *      an old non-clone create keeps the existing fresh allocation.
 *   c. Ownership row present, both metadata reads absent → `creation_in_progress`
 *      (a UTS create instead resumes its recorded allocation in the same DO)
 *      while the row is younger than `SESSION_CREATE_ABANDON_AFTER_SECONDS`;
 *      older than that the create RPC is definitively lost, so the row settles
 *      `failed` and the client receives the typed terminal failure.
 *   d. Metadata present → the recorded `initialMessageId` decides the outcome.
 */
async function reconcileLedgerCreate(
  input: SessionRegistrationInput,
  ctx: SessionRegistrationContext,
  reportStore: SessionReportStore,
  options: SessionLedgerCreateOptions,
  db: WorkerDb,
  row: OperationLedgerRow,
  precomputedSnapshot?: SandboxSelectionSnapshot
): Promise<LedgerSessionCreateResult> {
  // A changed same-key create intent is rejected before ANY reconcile step: no
  // fresh create, no ownership-row lookup, and no DO metadata read.
  await assertCreateIntentUnchanged(input, row, ctx, options);

  const ids = canonicalSessionIds(row);

  // A row recorded before the plane migration may carry `agent_*` IDs. Never
  // resume those IDs through the control-plane DO or session ingest; they can
  // never make progress, so settle the row terminally.
  if (ids && !isControlSession(ids.cloudAgentSessionId)) {
    logger
      .withFields({ rowId: row.id })
      .warn('Legacy session create cannot resume on the control plane');
    return failUnrecoverableCreate(input, ctx, options, db, row);
  }

  // (a) No progress IDs recorded → nothing external happened.
  if (!ids) {
    return executeLedgerCreate(
      input,
      ctx,
      reportStore,
      options,
      db,
      row,
      'takeover',
      precomputedSnapshot
    );
  }

  const worktreeAllocation = worktreeEnabledForCreate(input, ctx, row)
    ? await rebuildRecordedSessionAllocation(input, ctx, row, options)
    : undefined;

  // (b) Ownership row lookup by kiloSessionId.
  const ownership = await findCliSessionOwnershipRow(db, ctx.userId, ids.kiloSessionId);
  if (
    ownership &&
    worktreeAllocation &&
    (ownership.cloudAgentSessionId !== ids.cloudAgentSessionId ||
      ownership.cloudAgentSessionScopeId !== ids.cloudAgentSessionId ||
      !sameOrganizationId(ownership.organizationId, input.options?.kilocodeOrganizationId) ||
      ownership.worktreeId !== worktreeAllocation.worktreeId)
  ) {
    throw conflicts.sessionConflict(conflicts.OPERATION_KEY_REUSE_MISMATCH_MESSAGE);
  }
  if (!ownership) {
    // A tombstoned destination must never be resumed: the clone was explicitly
    // rejected and its IDs are dead, so fall through to a fresh allocation.
    if (hasTombstoneForIds(row, ids)) {
      return executeLedgerCreate(
        input,
        ctx,
        reportStore,
        options,
        db,
        row,
        'takeover',
        precomputedSnapshot
      );
    }
    // A clone create with no ownership row resumes the stored destination IDs
    // instead of allocating fresh ones.
    if (input.clone?.cloneFromKiloSessionId) {
      return resumeCloneCreate(input, ctx, reportStore, options, db, row, ids);
    }
    if (worktreeAllocation) {
      return resumeFirstWorktreeCreate(
        input,
        ctx,
        reportStore,
        options,
        db,
        row,
        worktreeAllocation,
        false
      );
    }
    // Old non-clone create: the ownership row is absent, so the DO never
    // registered. Keep the existing fresh allocation. Remove this path only
    // once every non-clone create is tombstoned on rejection (out of scope).
    return executeLedgerCreate(
      input,
      ctx,
      reportStore,
      options,
      db,
      row,
      'takeover',
      precomputedSnapshot
    );
  }

  const confirm = () =>
    confirmInitialMessageAdmitted({
      input,
      ctx,
      db,
      row,
      ids,
      initialMessageId: row.canonical_result?.initialMessageId,
      startedAt: options.startedAt,
      inOrganization: input.options?.kilocodeOrganizationId != null,
      includeInitialMessage: options.includeInitialMessage === true,
    });

  // (c) Ownership present → read the DO state.
  if (!(await readSessionMetadata(ctx, ids.cloudAgentSessionId, input))) {
    if (worktreeAllocation && ctx.utsPrepareBearer === undefined) {
      return resumeFirstWorktreeCreate(
        input,
        ctx,
        reportStore,
        options,
        db,
        row,
        worktreeAllocation,
        true
      );
    }
    // A single null metadata read is NOT proof of no registration (a transient
    // read or a pending deletion intent can hide committed metadata), so read
    // once more before treating the ownership row as stale.
    if (await readSessionMetadata(ctx, ids.cloudAgentSessionId, input)) {
      return confirm();
    }

    // Both reads absent. They still do not fence a later DO registration: the
    // original create RPC may commit registration plus the initial admission
    // after these reads, so deleting the ownership row and allocating fresh IDs
    // could double-admit the initial turn. Preserve the row, keep the ledger row
    // non-terminal, and let a later same-key retry reconcile again.
    //
    // Past the abandonment age the RPC cannot still be in flight, so a row that
    // never produced DO state is definitively lost. The next attempt uses a new
    // operation key, new IDs, and a new DO. A UTS reservation the DO still holds
    // is bounded by the same age, never by its delegation deadline.
    if (isCreateAbandonable(row)) {
      logger
        .withFields({ rowId: row.id, cloudAgentSessionId: ids.cloudAgentSessionId })
        .error('Abandoned session create: the Durable Object create RPC was never delivered');
      return failUnrecoverableCreate(input, ctx, options, db, row);
    }

    if (ctx.utsPrepareBearer !== undefined) {
      // The same Session DO serializes retries against its exchange reservation. Only a
      // definite non-issuance can exchange again; a known abandoned handle is revoked there.
      if (worktreeAllocation) {
        return resumeFirstWorktreeCreate(
          input,
          ctx,
          reportStore,
          options,
          db,
          row,
          worktreeAllocation,
          true
        );
      }
      const allocation = await rebuildRecordedSessionAllocation(input, ctx, row, options);
      const hooks = await buildLedgerHooks(input, ctx, reportStore, options, db, row, 'takeover');
      return resumeAllocatedSession(input, ctx, options, allocation, hooks);
    }

    throw conflicts.creationInProgress();
  }

  // (d) Metadata present → completion requires the recorded initialMessageId.
  // A clone-only create never records one: with the ownership row and DO
  // metadata both present the create fully succeeded, so settle it completed
  // directly instead of conflicting with `creation_in_progress` forever.
  if (input.initialTurn === undefined) {
    const distinctId = await resolveSessionCreateDistinctId(db, ctx.userId);
    await settleTerminalOutcome(db, {
      rowId: row.id,
      status: 'completed',
      outcomeCode: 'ok',
      canonicalResult: ids,
      outboxEvent: sessionCreateSettledOutboxEvent({
        distinctId,
        outcome: 'completed',
        admission: 'takeover',
        startedAt: options.startedAt,
        inOrganization: input.options?.kilocodeOrganizationId != null,
      }),
    });
    const worktreeId = recordedChildWorktreeId(row, ids.cloudAgentSessionId);
    await recordParentChildSession(input, ctx, {
      cloudAgentSessionId: ids.cloudAgentSessionId,
      ...(worktreeId === undefined ? {} : { worktreeId }),
    });
    return {
      ...ids,
      ...(options.includeInitialMessage ? (canonicalInitialMessage(row) ?? {}) : {}),
      replayed: true,
    };
  }
  return confirm();
}

async function confirmInitialMessageAdmitted(args: {
  input: SessionRegistrationInput;
  ctx: SessionRegistrationContext;
  db: WorkerDb;
  row: OperationLedgerRow;
  ids: { cloudAgentSessionId: string; kiloSessionId: string };
  initialMessageId: unknown;
  startedAt: number;
  inOrganization: boolean;
  includeInitialMessage: boolean;
}): Promise<LedgerSessionCreateResult> {
  const { ctx, db, row, ids, initialMessageId } = args;
  if (typeof initialMessageId !== 'string' || initialMessageId.length === 0) {
    throw conflicts.creationInProgress();
  }

  let messageResult: MessageResultRPCResponse;
  try {
    messageResult = await getSandboxSessionStub(
      ctx.env,
      ctx.userId,
      ids.cloudAgentSessionId
    ).getMessageResult(initialMessageId);
  } catch {
    throw conflicts.creationInProgress();
  }

  if (messageResult.type !== 'found') {
    // Not admitted or not determinable.
    throw conflicts.creationInProgress();
  }

  // Only `queued`, `running`, or `completed` proves admission without a terminal
  // failure and may replay. `failed`/`interrupted` proves the initial turn was
  // admitted and then died: replaying success would hand back a dead session and
  // a later fresh create would double-admit the turn, so settle the row failed
  // and surface the typed non-retryable failure.
  const failed = classifyStoredInitialTurn(messageResult.result).type === 'terminal-failure';
  const distinctId = await resolveSessionCreateDistinctId(db, ctx.userId);
  await settleTerminalOutcome(db, {
    rowId: row.id,
    status: failed ? 'failed' : 'completed',
    outcomeCode: failed ? 'initial_admission_rejected' : 'ok',
    ...(failed ? {} : { canonicalResult: ids }),
    outboxEvent: sessionCreateSettledOutboxEvent({
      distinctId,
      outcome: failed ? 'failed' : 'completed',
      admission: 'takeover',
      ...(failed ? { failureStage: 'initial_admission' as const } : {}),
      startedAt: args.startedAt,
      inOrganization: args.inOrganization,
    }),
  });
  if (failed) {
    throw initialTurnTerminalFailure();
  }
  const worktreeId = recordedChildWorktreeId(row, ids.cloudAgentSessionId);
  await recordParentChildSession(args.input, ctx, {
    cloudAgentSessionId: ids.cloudAgentSessionId,
    initialMessageId,
    ...(worktreeId === undefined ? {} : { worktreeId }),
  });
  return {
    ...ids,
    ...(args.includeInitialMessage ? (canonicalInitialMessage(row) ?? {}) : {}),
    replayed: true,
  };
}
