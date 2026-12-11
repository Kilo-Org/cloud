/**
 * Ledger-guarded session creation ladder (plan P1-A-08b step 3):
 * `createSessionWithLedger` admission outcomes and the takeover /
 * reconcile-pending reconciliation ladder in `session-registration.ts`.
 *
 * The operation-ledger helpers, session-ingest path, sandbox routing, and the
 * Durable Object RPC transport are mocked so each ladder branch is exercised
 * deterministically; `startNewSession` and the reconcile ladder run real code.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { createHash } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { generateBranchSlugFromSeed } from '@kilocode/worker-utils/deployment-slug';
import {
  createRuntimeAuthorization,
  RuntimeAuthorizationRevokedError,
  sealRuntimeAuthorization,
} from '@kilocode/worker-utils/runtime-authorization';
import type * as RuntimeAuthorizationModule from '@kilocode/worker-utils/runtime-authorization';
import { assertKiloModelAvailable } from '../model-validation.js';
import type { WorkerDb } from '@kilocode/db/client';
import {
  SELECTABLE_SANDBOX_ALLOCATIONS,
  getSandboxAllocationProvider,
  getSandboxAllocationRequest,
  type SandboxAllocation,
} from '@kilocode/worker-utils/sandbox-allocation';
import { parseSessionMetadata } from '../persistence/session-metadata.js';
import type { OperationLedgerRow } from '@kilocode/db/schema';

import type { Env } from '../types.js';
import type { SessionMetadata } from '../persistence/session-metadata.js';
import type { MessageResultRPCResponse } from './message-result.js';
import type { SessionMessageAdmissionResult } from '../execution/types.js';
import type { SessionCreateRequest } from './session-requests.js';
import type * as SessionPlaneModule from '../session-identity.js';
import type * as ByocCredentialResolverModule from '../byoc/vercel-credential-resolver.js';
import { ByocCredentialMissingError } from '../byoc/vercel-credential-resolver.js';
import type * as SandboxPlacementModule from '../sandbox-placement.js';
import type * as MessageIdModule from './message-id.js';
import type * as SecretsModule from '../secrets.js';
import type * as CloudAgentProfileModule from '@kilocode/cloud-agent-profile';
import { SecretUnavailableError } from '@kilocode/secrets-client';
import { logger } from '../logger.js';
import { mergeProfileConfiguration } from '@kilocode/cloud-agent-profile';
import {
  assertSessionOperationIdentity,
  createSessionWithLedger,
  registerNewSession,
  sessionCreateIntentFingerprint,
  SESSION_CREATE_ABANDON_AFTER_SECONDS,
  SESSION_CREATE_DROPPED_ALLOCATION_KEY,
  SESSION_CREATE_ABANDONED_OUTCOME_CODE,
  SESSION_CREATE_SAVED_ALLOCATION_KEY,
  SESSION_CREATE_FINALIZATION_VERSION_KEY,
  SESSION_CREATE_INTENT_FINGERPRINT_KEY,
  SESSION_CREATE_TOMBSTONED_IDS_KEY,
  SESSION_CREATE_WORKTREE_ENABLED_KEY,
  startNewSession,
  type SessionRegistrationContext,
} from './session-registration.js';
import { prepareInputToSessionCreateRequest } from '../router/handlers/session-prepare.js';
import { CODE_REVIEW_WORKLOAD } from '../session-identity.js';
import { VERCEL_RUNTIME_UPGRADE_REASON } from '../sandbox-selection.js';
import { vercelRuntimeBaseDigest } from '../byoc/vercel-runtime-base.js';
import { PrepareSessionInput, StartSessionInput } from '../router/schemas.js';
import { projectTrpcErrorData } from '../trpc-error.js';
import type * as LoggerModule from '../logger.js';
import type * as BotWorkGrantModule from '../bot-work-grant.js';
import type * as HostedLifecycleModule from '../session-sync-hosted-lifecycle.js';
import type * as SessionAccessModule from '../session-access.js';

const precreateHostedSessionMock = vi.hoisted(() => vi.fn().mockResolvedValue(true));
vi.mock('../session-sync-hosted-lifecycle.js', async importOriginal => ({
  ...(await importOriginal<typeof HostedLifecycleModule>()),
  precreateHostedSession: precreateHostedSessionMock,
}));

vi.mock('../persistence/hosted-session-ownership.js', () => ({
  createHostedSessionOwnership: createCliSessionMock,
  rollbackHostedSessionOwnership: deleteCliSessionMock,
}));

const {
  admitOperationMock,
  settleOperationMock,
  markReconcilePendingMock,
  recordOperationProgressMock,
  getPgDbMock,
  createCliSessionMock,
  deleteCliSessionMock,
  generateSessionIdMock,
  generateKiloSessionIdMock,
  createSessionReportMock,
  recordSandboxIdentityMock,
  recordSessionFailureMock,
  getSandboxAllocationCandidatesMock,
  selectControlPlaneSandboxMock,
  fetchByocVercelEnrollmentMock,
  fetchByocVercelEnrollmentForUserMock,
  readSecretMock,
  resolveCloneSourceMock,
} = vi.hoisted(() => ({
  admitOperationMock: vi.fn(),
  settleOperationMock: vi.fn().mockResolvedValue({ settled: true }),
  markReconcilePendingMock: vi.fn().mockResolvedValue({}),
  recordOperationProgressMock: vi.fn().mockResolvedValue(undefined),
  getPgDbMock: vi.fn(),
  createCliSessionMock: vi.fn().mockResolvedValue({ status: 'ready' }),
  deleteCliSessionMock: vi.fn().mockResolvedValue(undefined),
  generateSessionIdMock: vi.fn(),
  generateKiloSessionIdMock: vi.fn(),
  createSessionReportMock: vi.fn().mockResolvedValue(undefined),
  recordSandboxIdentityMock: vi.fn().mockResolvedValue(undefined),
  recordSessionFailureMock: vi.fn().mockResolvedValue(undefined),
  getSandboxAllocationCandidatesMock: vi.fn().mockResolvedValue({}),
  selectControlPlaneSandboxMock: vi.fn(),
  fetchByocVercelEnrollmentMock: vi.fn(),
  fetchByocVercelEnrollmentForUserMock: vi.fn(),
  readSecretMock: vi.fn(),
  resolveCloneSourceMock: vi.fn(),
}));

vi.mock('../secrets.js', async importOriginal => {
  const actual = await importOriginal<typeof SecretsModule>();
  readSecretMock.mockImplementation(actual.readCloudAgentNextSecret);
  return { ...actual, readCloudAgentNextSecret: readSecretMock };
});

vi.mock('@kilocode/worker-utils/runtime-authorization', async importOriginal => ({
  ...(await importOriginal<typeof RuntimeAuthorizationModule>()),
  createRuntimeAuthorization: vi.fn(),
  sealRuntimeAuthorization: vi.fn(),
}));
vi.mock('../model-validation.js', () => ({ assertKiloModelAvailable: vi.fn() }));

vi.mock('../session-access.js', async importOriginal => ({
  ...(await importOriginal<typeof SessionAccessModule>()),
  resolveCloneSource: resolveCloneSourceMock,
}));

const logging = vi.hoisted(() => {
  const entries: { level: string; message: string; fields: Record<string, unknown> }[] = [];
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setTags: vi.fn(),
    setLogLevel: vi.fn(),
    getTags: vi.fn(() => ({})),
    withFields: vi.fn((fields: Record<string, unknown>) => ({
      debug: vi.fn(),
      info: (message: string) => void entries.push({ level: 'info', message, fields }),
      warn: (message: string) => void entries.push({ level: 'warn', message, fields }),
      error: (message: string) => void entries.push({ level: 'error', message, fields }),
    })),
  };
  return { entries, logger };
});

vi.mock('../logger.js', async importOriginal => ({
  ...(await importOriginal<typeof LoggerModule>()),
  logger: logging.logger,
}));

const authorizeBotSessionMock = vi.hoisted(() => vi.fn());
vi.mock('../bot-work-grant.js', async importOriginal => ({
  ...(await importOriginal<typeof BotWorkGrantModule>()),
  authorizeBotSession: authorizeBotSessionMock,
}));
// These cases cover allocation and ledger behavior, not the unverified Vercel SCM gate.
vi.mock('../scm-broker/vercel-identity.js', async importOriginal => ({
  ...(await importOriginal<object>()),
  verifiedVercelSandboxIdentityContract: { issuerForTeam: () => null, sandboxIdForRef: () => null },
}));

function modernContext(
  ctx: SessionRegistrationContext,
  organizationId?: string
): SessionRegistrationContext {
  ctx.env.NEXTAUTH_SECRET = 'registration-test-secret';
  ctx.env.ENVIRONMENT = 'development';
  ctx.authToken = jwt.sign(
    {
      kiloUserId: ctx.userId,
      ...(organizationId ? { organizationId } : {}),
      aud: 'cloud-agent-next',
      tokenPurpose: 'human-api',
      credentialExchange: false,
    },
    'registration-test-secret'
  );
  vi.mocked(createRuntimeAuthorization).mockResolvedValue({
    // A combined issuance: one token value for every destination.
    tokens: {
      'kilo-api': 'runtime-token',
      'kilo-gateway': 'runtime-token',
      'session-ingest': 'runtime-token',
    },
    authorization: { id: 'authorization-test' },
    expiresAt: '2099-01-01T00:00:00Z',
  } as Awaited<ReturnType<typeof createRuntimeAuthorization>>);
  vi.mocked(sealRuntimeAuthorization).mockResolvedValue('runtime-seal');
  vi.mocked(assertKiloModelAvailable).mockResolvedValue(undefined);
  return ctx;
}

vi.mock('@kilocode/db/operation-ledger', () => ({
  admitOperation: admitOperationMock,
  settleOperation: settleOperationMock,
  markReconcilePending: markReconcilePendingMock,
  recordOperationProgress: recordOperationProgressMock,
}));

vi.mock('../db/pg.js', () => ({
  getPgDb: getPgDbMock,
}));

vi.mock('../session-identity.js', async importOriginal => {
  const actual = await importOriginal<typeof SessionPlaneModule>();
  return {
    ...actual,
    generateSessionId: () => generateSessionIdMock(),
  };
});

vi.mock('../telemetry/session-reports.js', () => ({
  createCloudAgentSessionReport: createSessionReportMock,
  recordCloudAgentSandboxIdentity: recordSandboxIdentityMock,
  recordCloudAgentSessionFailure: recordSessionFailureMock,
}));

vi.mock('../utils/kilo-session-id.js', () => ({
  generateKiloSessionId: () => generateKiloSessionIdMock(),
}));

vi.mock('./message-id.js', async importOriginal => {
  const actual = await importOriginal<typeof MessageIdModule>();
  return {
    ...actual,
    createMessageId: () => 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
  };
});

vi.mock('../sandbox-placement.js', async importOriginal => {
  const actual = await importOriginal<typeof SandboxPlacementModule>();
  selectControlPlaneSandboxMock.mockImplementation(actual.selectControlPlaneSandbox);
  return { ...actual, selectControlPlaneSandbox: selectControlPlaneSandboxMock };
});

vi.mock('../byoc/vercel-credential-resolver.js', async importOriginal => {
  const actual = await importOriginal<typeof ByocCredentialResolverModule>();
  return {
    ...actual,
    fetchByocVercelEnrollment: fetchByocVercelEnrollmentMock,
    fetchByocVercelEnrollmentForUser: fetchByocVercelEnrollmentForUserMock,
  };
});

vi.mock('@kilocode/cloud-agent-profile', async importOriginal => {
  const actual = await importOriginal<typeof CloudAgentProfileModule>();
  return {
    ...actual,
    getSandboxAllocationCandidates: getSandboxAllocationCandidatesMock,
    mergeProfileConfiguration: vi.fn(),
  };
});

const OPERATION_KEY = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const USER_ID = 'test-user-123';
const AUTH_TOKEN = 'test-auth-token';
const SANDBOX_SESSION_ID = 'workspace_12345678-1234-4234-8234-123456789abc';
const WORKSPACE_SESSION_ID = 'workspace_420ae020-e3c4-4e67-878b-66672c3d997e';
const PLACED_SANDBOX_ID = `sbx-${'b'.repeat(48)}`;
const PLACED_SANDBOX_DECISION = {
  sandboxId: PLACED_SANDBOX_ID,
  provider: 'cloudflare-containers',
  sandboxKind: 'isolated',
} as const;
const WORKTREE_ID = 'worktree_420ae020-e3c4-4e67-878b-66672c3d997e';
const CONTROL_CLOUD_AGENT_SESSION_ID = 'workspace_12345678-1234-1234-1234-123456789abc';
const KILO_SESSION_ID = 'ses_12345678901234567890123456';
const INITIAL_MESSAGE_ID = 'msg_018f1e2d3c4bAbCdEfGhIjKlMn';
const ROW_ID = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';

function makeLedgerRow(overrides: Partial<OperationLedgerRow> = {}): OperationLedgerRow {
  return {
    id: ROW_ID,
    operation_key: OPERATION_KEY,
    domain: 'session',
    intent: 'create_cloud',
    kilo_user_id: USER_ID,
    organization_id: null,
    resource_key: null,
    provider_ref: null,
    taxonomy: 'safe-retry',
    status: 'admitted',
    outcome_code: null,
    canonical_result: null,
    // Freshly admitted by default: the reconcile ladder abandons a row only
    // once it is older than `SESSION_CREATE_ABANDON_AFTER_SECONDS`, and every
    // test except the abandonment one exercises the in-flight-age behavior.
    admitted_at: new Date().toISOString(),
    settled_at: null,
    lease_expires_at: new Date(Date.now() + 120_000).toISOString(),
    expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    ...overrides,
  };
}

/** Fake Drizzle db: `.limit(1)` returns the next queued result per query. */
function makeDb(limitResults: (unknown[] | Error)[]): WorkerDb {
  const limit = vi.fn(async () => {
    const result = limitResults.shift() ?? [];
    if (result instanceof Error) throw result;
    return result;
  });
  const select = vi.fn(() => ({
    from: vi.fn(() => ({
      where: vi.fn(() => ({ limit })),
    })),
  }));
  return { select } as unknown as WorkerDb;
}

type DoStubOverrides = {
  registerSessionFromMetadata?: ReturnType<typeof vi.fn>;
  createSessionWithInitialAdmission?: ReturnType<typeof vi.fn>;
  getMetadata?: ReturnType<typeof vi.fn>;
  getMessageResult?: ReturnType<typeof vi.fn>;
  recordChild?: ReturnType<typeof vi.fn>;
  authorizeChild?: ReturnType<typeof vi.fn>;
  seedClonedHistory?: ReturnType<typeof vi.fn>;
  hasCompletedCloneSeed?: ReturnType<typeof vi.fn>;
  getSessionHistorySource?: ReturnType<typeof vi.fn>;
};

function makeDoStub(overrides: DoStubOverrides = {}) {
  return {
    registerSessionFromMetadata:
      overrides.registerSessionFromMetadata ?? vi.fn().mockResolvedValue({ success: true }),
    createSessionWithInitialAdmission:
      overrides.createSessionWithInitialAdmission ??
      vi.fn().mockResolvedValue({
        success: true,
        outcome: 'queued',
        messageId: INITIAL_MESSAGE_ID,
        compatibilityDelivery: 'queued',
      } satisfies SessionMessageAdmissionResult),
    recordChild: overrides.recordChild ?? vi.fn().mockResolvedValue({ success: true }),
    authorizeChild:
      overrides.authorizeChild ??
      vi.fn().mockResolvedValue({ token: 'runtime-token', seal: 'runtime-seal' }),
    seedClonedHistory: overrides.seedClonedHistory ?? vi.fn().mockResolvedValue({ success: true }),
    hasCompletedCloneSeed: overrides.hasCompletedCloneSeed ?? vi.fn().mockResolvedValue(false),
    getSessionHistorySource: overrides.getSessionHistorySource ?? vi.fn().mockResolvedValue(null),
    getMetadata:
      overrides.getMetadata ??
      vi.fn().mockResolvedValue({
        identity: { sessionId: SANDBOX_SESSION_ID },
      } as SessionMetadata),
    getMessageResult:
      overrides.getMessageResult ??
      vi.fn().mockResolvedValue({
        type: 'found',
        result: {
          messageId: INITIAL_MESSAGE_ID,
          status: 'queued',
          createdAt: 1,
          cloudAgentSessionId: SANDBOX_SESSION_ID,
        },
      } satisfies MessageResultRPCResponse),
  };
}

/**
 * The create/register RPC arg in whichever plane wrote it: the control plane
 * nests the persisted metadata under `metadata`, the legacy plane sends the
 * grouped command directly. Tests assert against the persisted metadata.
 */
function createdRpcInput(doStub: ReturnType<typeof makeDoStub>): {
  metadata?: SessionMetadata;
  message?: unknown;
  runtimeAuthorizationSeal?: string;
} & SessionMetadata {
  const arg =
    doStub.createSessionWithInitialAdmission.mock.calls[0]?.[0] ??
    doStub.registerSessionFromMetadata.mock.calls[0]?.[0];
  if (arg && typeof arg === 'object' && 'metadata' in arg) {
    return arg as {
      metadata?: SessionMetadata;
      message?: unknown;
      runtimeAuthorizationSeal?: string;
    } & SessionMetadata;
  }
  return {
    metadata: arg as SessionMetadata,
  } as {
    metadata?: SessionMetadata;
    message?: unknown;
    runtimeAuthorizationSeal?: string;
  } & SessionMetadata;
}

function createdMetadata(doStub: ReturnType<typeof makeDoStub>): SessionMetadata | undefined {
  return createdRpcInput(doStub).metadata;
}

function makeEnv(doStub: ReturnType<typeof makeDoStub>): Env {
  return {
    CONTAINER_USAGE_METER: { getBillingMode: vi.fn().mockResolvedValue('shadow') },
    SANDBOX_SESSION: {
      idFromName: vi.fn((name: string) => ({ toString: () => name })),
      get: vi.fn(() => doStub),
    } as unknown as Env['SANDBOX_SESSION'],
    // One fake answers for the workspace authority and its chats.
    CLOUD_AGENT_WORKSPACE: {
      idFromName: vi.fn((name: string) => ({ toString: () => name })),
      get: vi.fn(() => doStub),
    } as unknown as Env['CLOUD_AGENT_WORKSPACE'],
    HYPERDRIVE: {
      connectionString: 'postgres://session-create-test',
    } as Env['HYPERDRIVE'],
  } as unknown as Env;
}

function makeContext(doStub: ReturnType<typeof makeDoStub>): SessionRegistrationContext {
  return {
    env: makeEnv(doStub),
    userId: USER_ID,
    authToken: AUTH_TOKEN,
  };
}

const PARENT_SESSION_ID = 'workspace_11111111-1111-4111-8111-111111111111';

function scopedChildContext(ctx: SessionRegistrationContext): SessionRegistrationContext {
  return {
    ...ctx,
    cloudAgentAuthority: {
      version: 1,
      ownerId: ctx.userId,
      parentSessionId: PARENT_SESSION_ID,
      organizationId: null,
      authorizationId: '22222222-2222-4222-8222-222222222222',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    },
  };
}

function scopedChildRequest(): SessionCreateRequest {
  return makeRequest({
    parentCloudAgentSessionId: PARENT_SESSION_ID,
    options: { operationKey: OPERATION_KEY, createdOnPlatform: 'cloud-agent-web' },
  });
}

function makeRequest(overrides: Partial<SessionCreateRequest> = {}): SessionCreateRequest {
  return {
    initialTurn: { type: 'prompt', prompt: 'Build the feature' },
    agent: { mode: 'code', model: 'claude-3' },
    repository: { type: 'github', repo: 'acme/repo' },
    ...overrides,
  };
}

const CREATE_OPTIONS = { operationKey: OPERATION_KEY, startedAt: 1_700_000_000_000 };

const DROP_WARNING = 'Dropping built-in agent model override that failed availability validation';

function expectDropWarning(procedure: string) {
  expect(logging.entries).toContainEqual({
    level: 'warn',
    message: DROP_WARNING,
    fields: expect.objectContaining({
      slug: 'plan',
      model: 'blocked/model',
      procedure,
    }),
  });
}

beforeEach(() => {
  // Every describe owns its own resets; clone source reads keep one default.
  resolveCloneSourceMock.mockReset();
  resolveCloneSourceMock.mockResolvedValue({
    kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
    organizationId: null,
  });
});

afterEach(() => {
  vi.useRealTimers();
});

/** Runs the ledger-guarded create with the standard operation options. */
function runCreate(
  ctx: SessionRegistrationContext,
  request: SessionCreateRequest = makeRequest({ options: { operationKey: OPERATION_KEY } })
) {
  return createSessionWithLedger(request, ctx, CREATE_OPTIONS);
}

type SettleOptions = {
  outboxEvent?: { properties?: unknown };
  canonicalResult?: Record<string, unknown>;
};

/** Returns the options argument of the n-th `settleOperation` call, if any. */
function settleOptions(index: number): SettleOptions | undefined {
  const call = settleOperationMock.mock.calls[index];
  if (!call) return undefined;
  return call[1] as SettleOptions | undefined;
}

describe('assertSessionOperationIdentity', () => {
  it('accepts matching first-create and sibling operation identities', () => {
    expect(() =>
      assertSessionOperationIdentity(makeLedgerRow(), {
        userId: USER_ID,
        intent: 'create_cloud',
      })
    ).not.toThrow();

    expect(() =>
      assertSessionOperationIdentity(
        makeLedgerRow({
          intent: 'create_worktree_chat',
          organization_id: 'organization-1',
          resource_key: 'worktree_420ae020-e3c4-4e67-878b-66672c3d997e',
        }),
        {
          userId: USER_ID,
          intent: 'create_worktree_chat',
          organizationId: 'organization-1',
          resourceKey: 'worktree_420ae020-e3c4-4e67-878b-66672c3d997e',
        }
      )
    ).not.toThrow();
  });

  it.each([
    ['domain', { domain: 'other' }],
    ['owner', { kilo_user_id: 'another-user' }],
    ['intent', { intent: 'create_worktree_chat' }],
    ['organization', { organization_id: 'organization-1' }],
    ['resource', { resource_key: 'worktree_420ae020-e3c4-4e67-878b-66672c3d997e' }],
  ] as const)('rejects a mismatched %s before operation handling', (_field, overrides) => {
    expect(() =>
      assertSessionOperationIdentity(makeLedgerRow(overrides), {
        userId: USER_ID,
        intent: 'create_cloud',
      })
    ).toThrow(
      expect.objectContaining({ code: 'CONFLICT', message: 'operation_key_reuse_mismatch' })
    );
  });
});

describe('explicit sandbox session creation', () => {
  const orgId = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';
  const vercel = {
    VERCEL_TOKEN: 'test-token',
    VERCEL_TEAM_ID: 'team-id',
    VERCEL_PROJECT_ID: 'project-id',
    VERCEL_SANDBOX_SNAPSHOT_ID: 'snapshot-id',
    VERCEL_SANDBOX_RUNTIME_BUILD_ID: 'build-id',
    VERCEL_SANDBOX_RUNTIME: 'node24',
    VERCEL_SANDBOX_INITIAL_TIMEOUT_MS: '300000',
    VERCEL_SANDBOX_EXTEND_DURATION_MS: '600000',
  };
  const requestForPreset = (sandboxAllocation: SandboxAllocation) =>
    makeRequest({
      runtime: { sandboxAllocation },
      options: { kilocodeOrganizationId: orgId, operationKey: OPERATION_KEY },
    });
  function requestFromStructuredAllocation(allocation: SandboxAllocation): SessionCreateRequest {
    const runtime = StartSessionInput.parse({
      message: { prompt: 'Build the feature' },
      agent: { mode: 'code', model: 'claude-3' },
      repository: { type: 'github', repo: 'acme/repo' },
      runtime: { sandboxAllocation: getSandboxAllocationRequest(allocation) },
    }).runtime;
    return { ...requestForPreset(allocation), runtime };
  }
  function selectedContext(doStub = makeDoStub()) {
    const ctx = makeContext(doStub);
    Object.assign(ctx.env, vercel, {
      SANDBOX_SELECTION_IDS: orgId,
    });
    return ctx;
  }
  function expectNoAllocation(doStub: ReturnType<typeof makeDoStub>) {
    expect(generateSessionIdMock).not.toHaveBeenCalled();
    expect(recordSandboxIdentityMock).not.toHaveBeenCalled();
    expect(createCliSessionMock).not.toHaveBeenCalled();
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
  }

  beforeEach(() => {
    vi.clearAllMocks();
    admitOperationMock.mockReset();
    authorizeBotSessionMock.mockReset();
    fetchByocVercelEnrollmentMock.mockReset();
    getPgDbMock.mockReturnValue(
      makeDb([[{ id: 'member' }], [{ email: 'test@example.com' }], [{ id: 'member' }]])
    );
    generateSessionIdMock.mockReturnValue(WORKSPACE_SESSION_ID);
    generateKiloSessionIdMock.mockReturnValue(KILO_SESSION_ID);
    admitOperationMock.mockResolvedValue({
      admission: 'admitted',
      row: makeLedgerRow({ organization_id: orgId }),
    });
    settleOperationMock.mockResolvedValue({ settled: true });
    recordOperationProgressMock.mockResolvedValue(undefined);
  });

  it.each(
    [
      { egressMode: undefined, egressAllowlist: undefined },
      { egressMode: 'unrestricted' as const, egressAllowlist: undefined },
      ...[undefined, [], ['Z.Example.COM.', 'example.com']].map(egressAllowlist => ({
        egressMode: 'allowlist' as const,
        egressAllowlist,
      })),
    ].flatMap(policy => [undefined, false, true].map(egressAudit => ({ ...policy, egressAudit })))
  )('preserves start policy %j', async ({ egressMode, egressAllowlist, egressAudit }) => {
    const doStub = makeDoStub();
    const request = requestFromStructuredAllocation('cloudflare-containers-standard-3');
    request.runtime = { ...request.runtime, egressMode, egressAllowlist, egressAudit };
    await runCreate(selectedContext(doStub), request);
    const expected =
      egressMode !== 'allowlist'
        ? undefined
        : !egressAllowlist?.length
          ? []
          : ['example.com', 'z.example.com'];
    expect(createdMetadata(doStub)?.workspace?.egressMode).toBe(egressMode);
    expect(createdMetadata(doStub)?.workspace?.egressAllowlist).toEqual(expected);
    expect(createdMetadata(doStub)?.workspace?.egressAudit).toBe(egressAudit);
    expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledWith(
      expect.objectContaining({
        sandboxSelection: expect.objectContaining({
          ...(egressMode === undefined ? {} : { egressMode }),
          ...(expected === undefined ? {} : { egressAllowlist: expected }),
          ...(egressAudit === undefined ? {} : { egressAudit }),
        }),
      })
    );
  });

  it.each(
    (['vercel-small', 'cloudflare-shared', 'isolated-standard'] as const).flatMap(
      sandboxAllocation =>
        [
          { egressMode: 'allowlist' as const },
          { egressAudit: true },
          { egressMode: 'unrestricted' as const, egressAudit: true },
        ]
          // A Vercel sandbox enforces an allowlist, but cannot audit without one.
          .filter(
            policy =>
              sandboxAllocation !== 'vercel-small' ||
              !('egressMode' in policy && policy.egressMode === 'allowlist')
          )
          .map(policy => ({ sandboxAllocation, policy }))
    )
  )(
    'rejects egress policy on resolved placement before ownership creation: %j',
    async ({ sandboxAllocation, policy }) => {
      const doStub = makeDoStub();
      const request = requestForPreset(sandboxAllocation);
      request.runtime = { sandboxAllocation, ...policy };
      const ctx = selectedContext(doStub);
      if (sandboxAllocation === 'vercel-small') {
        ctx.env.BYOC_VERCEL_IDS = orgId;
        fetchByocVercelEnrollmentMock.mockResolvedValueOnce({
          organizationId: orgId,
          credentialId: 'f47ac10b-58cc-4372-a567-0e02b2c3d480',
          setupStatus: 'ready',
        });
      }
      await expect(runCreate(ctx, request)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
      expect(createCliSessionMock).not.toHaveBeenCalled();
      expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    }
  );

  it('resolves an inherited allowlist to the native containers replacement', async () => {
    const doStub = makeDoStub();
    const ctx = selectedContext(doStub);
    const request = makeRequest({
      repository: { type: 'github', repo: 'acme/repo' },
      options: { kilocodeOrganizationId: orgId, operationKey: OPERATION_KEY },
      runtime: { egressMode: 'allowlist', egressAllowlist: [] },
    });

    await runCreate(ctx, request);

    expect(selectControlPlaneSandboxMock).toHaveBeenCalledOnce();
    expect(selectControlPlaneSandboxMock.mock.calls[0][0].sandboxAllocation).toBe(
      'cloudflare-containers-standard-3'
    );
    await expect(selectControlPlaneSandboxMock.mock.results[0].value).resolves.toMatchObject({
      provider: 'cloudflare-containers',
      sandboxKind: 'isolated',
    });
    expect(createdMetadata(doStub)?.workspace).toMatchObject({
      sandboxProvider: 'cloudflare-containers',
      sandboxAllocation: 'cloudflare-containers-standard-3',
      sandboxKind: 'isolated',
      egressMode: 'allowlist',
      egressAllowlist: [],
    });
    expect(createCliSessionMock).toHaveBeenCalledOnce();
    expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledOnce();
  });

  it('accepts a supported resolved native replacement of cloudflare-single', async () => {
    const doStub = makeDoStub();
    const request = requestForPreset('cloudflare-single');
    request.runtime = { sandboxAllocation: 'cloudflare-single', egressMode: 'allowlist' };
    await runCreate(selectedContext(doStub), request);
    expect(createdMetadata(doStub)?.workspace).toMatchObject({
      sandboxProvider: 'cloudflare-containers',
      egressMode: 'allowlist',
      egressAllowlist: [],
    });
  });

  it.each([
    new TRPCError({ code: 'BAD_REQUEST', message: 'model unavailable' }),
    new TRPCError({ code: 'FORBIDDEN', message: 'catalog access denied' }),
    new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'catalog unavailable' }),
    new Error('catalog request failed'),
  ])('filters unverifiable built-in agent models after %s', async error => {
    const doStub = makeDoStub();
    const requestOrganizationId = 'f47ac10b-58cc-4372-a567-0e02b2c3d490';
    const createdOnPlatform = 'cloud-agent-web';
    const builtinAgents = {
      plan: { model: 'blocked/model', variant: 'high', disable: true },
      debug: { model: 'allowed/model', variant: 'low' },
      ask: { model: null },
      orchestrator: { disable: true },
      compaction: { model: 'blocked/model', variant: 'high' },
    } as const;
    const request = makeRequest({
      options: {
        operationKey: OPERATION_KEY,
        kilocodeOrganizationId: requestOrganizationId,
        createdOnPlatform,
      },
      profile: { resolved: { builtinAgents } },
    });
    const ctx = modernContext(selectedContext(doStub), requestOrganizationId);
    vi.mocked(assertKiloModelAvailable).mockImplementation(async ({ submittedModel }) => {
      if (submittedModel === 'blocked/model') {
        throw error;
      }
    });

    await registerNewSession(request, ctx);

    expect(createdMetadata(doStub)?.profile?.builtinAgents).toEqual({
      plan: { disable: true },
      debug: { model: 'allowed/model', variant: 'low' },
      ask: { model: null },
      orchestrator: { disable: true },
    });
    const validationCalls = vi.mocked(assertKiloModelAvailable).mock.calls;
    expect(validationCalls.map(call => call[0].submittedModel)).toEqual([
      'claude-3',
      'blocked/model',
      'allowed/model',
    ]);
    for (const [validation] of validationCalls) {
      expect(validation).toMatchObject({
        originalToken: 'runtime-token',
        originalOrganizationId: requestOrganizationId,
        createdOnPlatform,
      });
      expect(validation.originalToken).not.toBe(ctx.authToken);
    }
    expect(request.profile?.resolved?.builtinAgents).toEqual({
      plan: { model: 'blocked/model', variant: 'high', disable: true },
      debug: { model: 'allowed/model', variant: 'low' },
      ask: { model: null },
      orchestrator: { disable: true },
      compaction: { model: 'blocked/model', variant: 'high' },
    });
  });

  it('logs the model and the catalog procedure when the catalog refuses an override', async () => {
    const doStub = makeDoStub();
    const request = makeRequest({
      options: { operationKey: OPERATION_KEY, kilocodeOrganizationId: orgId },
      profile: { resolved: { builtinAgents: { plan: { model: 'blocked/model' } } } },
    });
    const ctx = modernContext(selectedContext(doStub), orgId);
    vi.mocked(assertKiloModelAvailable).mockImplementation(async ({ submittedModel }) => {
      if (submittedModel === 'blocked/model') {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'model unavailable' });
      }
    });
    logging.entries.length = 0;

    await registerNewSession(request, ctx);

    expectDropWarning('builtin_agent_model_validation');
  });

  it('logs the model and the bot work-grant procedure when a grant refuses an override', async () => {
    const doStub = Object.assign(makeDoStub(), {
      reserveBotRuntime: vi.fn().mockResolvedValue({
        kind: 'issued',
        token: 'bot-runtime-token',
        kiloSessionId: KILO_SESSION_ID,
        initialMessageId: INITIAL_MESSAGE_ID,
      }),
    });
    const request = makeRequest({
      options: { operationKey: OPERATION_KEY },
      profile: { resolved: { builtinAgents: { plan: { model: 'blocked/model' } } } },
    });
    const ctx = modernContext(selectedContext(doStub));
    ctx.botWorkGrant = {
      binding: {
        grantId: '11111111-1111-4111-8111-111111111111',
        subject: USER_ID,
        target: 'installation:22222222-2222-4222-8222-222222222222',
        organizationId: null,
        purpose: 'github-bot',
      },
      platform: 'github',
      token: 'bot-launch-token',
      launch: {
        sessionId: 'workspace_22222222-2222-4222-8222-222222222222',
        deadline: Math.floor(Date.now() / 1000) + 600,
      },
    };
    authorizeBotSessionMock.mockImplementation(async ({ modelId }: { modelId?: string }) => {
      if (modelId === 'blocked/model') {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Bot work grant denied' });
      }
    });
    logging.entries.length = 0;

    await registerNewSession(request, ctx);

    expectDropWarning('builtin_agent_model_bot_grant');
  });

  it('seeds split registration from the session ID when there is no worktree', async () => {
    const doStub = makeDoStub();
    await registerNewSession(
      requestForPreset('cloudflare-containers-standard-3'),
      selectedContext(doStub)
    );
    const expectedBranch = `kilo/${await generateBranchSlugFromSeed(WORKSPACE_SESSION_ID)}`;
    expect(createCliSessionMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ gitBranch: expectedBranch })
    );
    expect(createdMetadata(doStub)?.workspace?.branchName).toBe(expectedBranch);
    expect(createdMetadata(doStub)?.workspace?.worktreeId).toBeUndefined();
  });

  it.each([undefined, 'unrestricted', 'allowlist'] as const)(
    'forwards %s audit policy on legacy registration-only creation',
    async egressMode => {
      const doStub = makeDoStub();
      const request = requestForPreset('cloudflare-containers-standard-3');
      request.runtime = { ...request.runtime, egressMode, egressAudit: true };
      await registerNewSession(request, selectedContext(doStub));
      expect(doStub.registerSessionFromMetadata).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            workspace: expect.objectContaining({
              ...(egressMode === undefined ? {} : { egressMode }),
              ...(egressMode === 'allowlist' ? { egressAllowlist: [] } : {}),
              egressAudit: true,
            }),
          }),
          sandboxSelection: expect.objectContaining({
            ...(egressMode === undefined ? {} : { egressMode }),
            ...(egressMode === 'allowlist' ? { egressAllowlist: [] } : {}),
            egressAudit: true,
          }),
        })
      );
    }
  );

  it('records a spawned child in the parent registry before returning', async () => {
    const doStub = makeDoStub();
    const ctx = modernContext(makeContext(doStub));
    const parentSessionId = 'workspace_12345678-1234-4234-8234-123456789abc';
    await registerNewSession(makeRequest({ parentCloudAgentSessionId: parentSessionId }), ctx);
    expect(doStub.recordChild).toHaveBeenCalledTimes(1);
    expect(doStub.recordChild).toHaveBeenCalledWith(
      expect.objectContaining({ cloudAgentSessionId: WORKSPACE_SESSION_ID })
    );
  });

  it('does not fail a registered spawn when the parent registry hint write fails', async () => {
    // Registry entries are discovery hints, not authority. A transient parent-DO
    // failure after the session already registered must not turn the create into
    // an unacknowledgeable error.
    const doStub = makeDoStub({
      recordChild: vi.fn().mockRejectedValue(new Error('Cloud Agent child registry denied')),
    });
    const ctx = modernContext(makeContext(doStub));
    const parentSessionId = 'workspace_12345678-1234-4234-8234-123456789abc';

    await expect(
      registerNewSession(makeRequest({ parentCloudAgentSessionId: parentSessionId }), ctx)
    ).resolves.toMatchObject({ cloudAgentSessionId: WORKSPACE_SESSION_ID });

    expect(doStub.registerSessionFromMetadata).toHaveBeenCalledTimes(1);
    expect(doStub.recordChild).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['authorization_invalid', 'FORBIDDEN', 'Runtime delegation refused'],
    ['authorization_revoked', 'FORBIDDEN', 'Runtime delegation refused'],
    ['authorization_unavailable', 'INTERNAL_SERVER_ERROR', 'Runtime delegation refused'],
    ['invalid_input', 'INTERNAL_SERVER_ERROR', 'Runtime delegation refused'],
  ] as const)(
    'answers a %s registration rejection with %s and rolls back the empty session',
    async (rejectionReason, code, message) => {
      const doStub = makeDoStub({
        registerSessionFromMetadata: vi.fn().mockResolvedValue({
          success: false,
          code: 'BAD_REQUEST',
          error: 'Runtime delegation refused',
          failureBoundary: 'registration',
          rejectionReason,
        }),
      });
      const ctx = modernContext(makeContext(doStub));

      await expect(registerNewSession(makeRequest(), ctx)).rejects.toMatchObject({ code, message });

      // A real split prepare sends the runtime authorization seal to the Session DO.
      expect(createdRpcInput(doStub).runtimeAuthorizationSeal).toBe('runtime-seal');
      expect(deleteCliSessionMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ kiloUserId: USER_ID, sessionId: KILO_SESSION_ID })
      );
    }
  );

  it('keeps a transient secret rejection internal after the rollback resolves', async () => {
    // deleteSessionForCloudAgent returns void and may not delete the row, so a resolved
    // call does not prove cleanup; the base internal error stays.
    const doStub = makeDoStub({
      registerSessionFromMetadata: vi.fn().mockResolvedValue({
        success: false,
        code: 'INTERNAL',
        error: 'Authentication unavailable',
        failureBoundary: 'registration',
        rejectionReason: 'authorization_unavailable',
        secretFailure: { reason: 'unavailable', retryable: true },
      }),
    });
    const ctx = modernContext(makeContext(doStub));

    await expect(registerNewSession(makeRequest(), ctx)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
    expect(createdRpcInput(doStub).runtimeAuthorizationSeal).toBe('runtime-seal');
    expect(deleteCliSessionMock).toHaveBeenCalledOnce();
  });

  it('keeps a transient secret rejection internal when the rollback RPC fails', async () => {
    const doStub = makeDoStub({
      registerSessionFromMetadata: vi.fn().mockResolvedValue({
        success: false,
        code: 'INTERNAL',
        error: 'Authentication unavailable',
        failureBoundary: 'registration',
        rejectionReason: 'authorization_unavailable',
        secretFailure: { reason: 'unavailable', retryable: true },
      }),
    });
    deleteCliSessionMock.mockRejectedValueOnce(new Error('session ingest unavailable'));
    const ctx = modernContext(makeContext(doStub));

    await expect(registerNewSession(makeRequest(), ctx)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
    expect(createdRpcInput(doStub).runtimeAuthorizationSeal).toBe('runtime-seal');
    expect(deleteCliSessionMock).toHaveBeenCalledOnce();
  });

  it('keeps a transient secret rejection internal when the caller supplied the session id', async () => {
    // The rollback fences a caller-supplied session id, so a retry could not reuse it.
    const doStub = makeDoStub({
      registerSessionFromMetadata: vi.fn().mockResolvedValue({
        success: false,
        code: 'INTERNAL',
        error: 'Authentication unavailable',
        failureBoundary: 'registration',
        rejectionReason: 'authorization_unavailable',
        secretFailure: { reason: 'unavailable', retryable: true },
      }),
    });
    const ctx = modernContext(makeContext(doStub));

    await expect(
      registerNewSession(makeRequest({ options: { kiloSessionId: KILO_SESSION_ID } }), ctx)
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    expect(createdRpcInput(doStub).runtimeAuthorizationSeal).toBe('runtime-seal');
    expect(deleteCliSessionMock).toHaveBeenCalledOnce();
  });

  it.each([
    ['unavailable', true],
    ['denied', false],
    ['not_granted', false],
    ['missing', false],
    ['empty', false],
    ['unclassified', false],
  ] as const)(
    'logs the %s secret reason and its retryability for a registration rejection',
    async (secretReason, retryable) => {
      const doStub = makeDoStub({
        registerSessionFromMetadata: vi.fn().mockResolvedValue({
          success: false,
          code: 'INTERNAL',
          error: 'Authentication unavailable',
          failureBoundary: 'registration',
          rejectionReason: 'authorization_unavailable',
          secretFailure: { reason: secretReason, retryable },
        }),
      });
      const withFields = vi.spyOn(logger, 'withFields');
      const errorLog = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
      try {
        const ctx = modernContext(makeContext(doStub));

        await expect(registerNewSession(makeRequest(), ctx)).rejects.toMatchObject({
          code: 'INTERNAL_SERVER_ERROR',
        });

        expect(createdRpcInput(doStub).runtimeAuthorizationSeal).toBe('runtime-seal');
        expect(withFields).toHaveBeenCalledWith(
          expect.objectContaining({
            rejectionReason: 'authorization_unavailable',
            secretReason,
            retryable,
          })
        );
        expect(JSON.stringify(withFields.mock.calls.map(call => call[0]))).not.toContain(
          'registration-test-secret'
        );
      } finally {
        withFields.mockRestore();
        errorLog.mockRestore();
      }
    }
  );

  it.each([
    [
      'a retryable read',
      () => readSecretMock.mockRejectedValueOnce(new SecretUnavailableError('unavailable')),
      'SERVICE_UNAVAILABLE',
      'unavailable',
      true,
    ],
    [
      'a denied read',
      () => readSecretMock.mockRejectedValueOnce(new SecretUnavailableError('denied')),
      'INTERNAL_SERVER_ERROR',
      'denied',
      false,
    ],
    [
      'a missing value',
      () => readSecretMock.mockRejectedValueOnce(new SecretUnavailableError('missing')),
      'INTERNAL_SERVER_ERROR',
      'missing',
      false,
    ],
    [
      'an empty value',
      () => readSecretMock.mockResolvedValueOnce(''),
      'INTERNAL_SERVER_ERROR',
      'empty',
      false,
    ],
    [
      'an unclassified read error',
      () => readSecretMock.mockRejectedValueOnce(new Error('NEXTAUTH_SECRET is not configured')),
      'INTERNAL_SERVER_ERROR',
      'unclassified',
      false,
    ],
  ])(
    'answers %s of the runtime authorization secret with %s and logs it',
    async (_label, arrange, code, secretReason, retryable) => {
      const withFields = vi.spyOn(logger, 'withFields');
      const errorLog = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
      try {
        arrange();
        const ctx = modernContext(makeContext(makeDoStub()));

        await expect(registerNewSession(makeRequest(), ctx)).rejects.toMatchObject({
          code,
          message: 'Authentication unavailable',
        });

        // The read is the first step that can fail, so no ownership row is staged.
        expect(createCliSessionMock).not.toHaveBeenCalled();
        expect(deleteCliSessionMock).not.toHaveBeenCalled();
        expect(withFields).toHaveBeenCalledWith(
          expect.objectContaining({
            logTag: 'session_runtime_authorization_secret_unavailable',
            secretReason,
            retryable,
          })
        );
      } finally {
        withFields.mockRestore();
        errorLog.mockRestore();
      }
    }
  );

  it('answers a retryable signing-secret read internal for grouped start', async () => {
    readSecretMock.mockRejectedValueOnce(new SecretUnavailableError('unavailable'));
    const ctx = modernContext(makeContext(makeDoStub()));

    await expect(startNewSession(makeRequest({ options: undefined }), ctx)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Authentication unavailable',
    });
  });

  it('answers a retryable signing-secret read internal for a keyed create', async () => {
    admitOperationMock.mockResolvedValueOnce({ admission: 'admitted', row: makeLedgerRow() });
    readSecretMock.mockRejectedValueOnce(new SecretUnavailableError('unavailable'));
    const ctx = modernContext(makeContext(makeDoStub()));

    await expect(runCreate(ctx)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Authentication unavailable',
    });
    expect(settleOperationMock).not.toHaveBeenCalled();
  });

  it('answers a retryable signing-secret read internal for a keyed resume', async () => {
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: makeLedgerRow({
        canonical_result: {
          cloudAgentSessionId: WORKSPACE_SESSION_ID,
          kiloSessionId: KILO_SESSION_ID,
          initialMessageId: INITIAL_MESSAGE_ID,
          sandboxId: 'ses-0123456789abcdef',
          sandboxProvider: 'cloudflare',
        },
      }),
    });
    // Ownership absent → a clone create resumes its recorded destination.
    getPgDbMock.mockReturnValue(makeDb([[], [{ email: 'test@example.com' }]]));
    createCliSessionMock.mockResolvedValueOnce({ status: 'ready' });
    readSecretMock.mockRejectedValueOnce(new SecretUnavailableError('unavailable'));
    const ctx = modernContext(makeContext(makeDoStub()));

    await expect(
      runCreate(
        ctx,
        makeRequest({
          initialTurn: undefined,
          clone: { cloneFromKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa' },
          options: { operationKey: OPERATION_KEY },
        })
      )
    ).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Authentication unavailable',
    });
  });

  it.each(['vercel-small', 'cloudflare-shared'] as const)(
    'rejects an unsupported saved %s policy allocation',
    async savedSandboxAllocation => {
      const doStub = makeDoStub();
      await expect(
        runCreate(selectedContext(doStub), {
          ...requestForPreset(savedSandboxAllocation),
          runtime: { egressMode: 'allowlist' },
          savedSandboxAllocation,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(createCliSessionMock).not.toHaveBeenCalled();
    }
  );

  it.each([
    {
      policy: { egressMode: 'allowlist' as const },
      message: 'Restricted network access is not available for Cloudflare sandboxes.',
    },
    {
      policy: { egressAudit: true },
      message: 'Egress audit is not available for Cloudflare sandboxes.',
    },
    {
      policy: { egressMode: 'unrestricted' as const, egressAudit: true },
      message: 'Egress audit is not available for Cloudflare sandboxes.',
    },
  ])(
    'rejects egress policy on a resolved legacy Cloudflare sandbox: %j',
    async ({ policy, message }) => {
      const doStub = makeDoStub();
      selectControlPlaneSandboxMock.mockResolvedValueOnce({
        ...PLACED_SANDBOX_DECISION,
        provider: 'cloudflare',
      });
      await expect(
        registerNewSession(
          {
            ...requestForPreset('cloudflare-single'),
            runtime: { sandboxAllocation: 'cloudflare-single', ...policy },
          },
          selectedContext(doStub)
        )
      ).rejects.toMatchObject({ code: 'BAD_REQUEST', message });
      expect(createCliSessionMock).not.toHaveBeenCalled();
    }
  );

  it('forwards legacy prepare mode-only input without an explicit allocation', () => {
    const request = prepareInputToSessionCreateRequest(
      PrepareSessionInput.parse({
        prompt: 'hello',
        mode: 'code',
        model: 'claude-3',
        githubRepo: 'acme/repo',
        egressMode: 'allowlist',
      })
    );
    expect(request.runtime?.egressMode).toBe('allowlist');
    expect(request.runtime?.egressAllowlist).toBeUndefined();
    expect(request.runtime?.sandboxAllocation).toBeUndefined();
  });

  it('fingerprints canonical deny policy independently of optional list presence', async () => {
    const request = requestForPreset('cloudflare-containers-standard-3');
    const fingerprint = (egressAllowlist?: string[]) =>
      sessionCreateIntentFingerprint({
        ...request,
        runtime: {
          ...request.runtime,
          egressMode: 'allowlist',
          ...(egressAllowlist === undefined ? {} : { egressAllowlist }),
        },
      });
    expect(await fingerprint(['Z.Example.COM.', 'example.com'])).toBe(
      await fingerprint(['example.com', 'z.example.com'])
    );
    expect(await fingerprint()).toBe(await fingerprint([]));
    expect(await fingerprint(['example.com'])).not.toBe(await fingerprint(['other.example.com']));
  });

  it.each([undefined, 'unrestricted', 'allowlist'] as const)(
    'keeps audit opt-out fingerprints stable for mode %s',
    async egressMode => {
      const request = {
        ...requestForPreset('cloudflare-containers-standard-3'),
        runtime: { egressMode },
      };
      const implicit = await sessionCreateIntentFingerprint(request);
      expect(
        await sessionCreateIntentFingerprint({
          ...request,
          runtime: { egressMode, egressAudit: false },
        })
      ).toBe(implicit);
      expect(
        await sessionCreateIntentFingerprint({
          ...request,
          runtime: { egressMode, egressAudit: true },
        })
      ).not.toBe(implicit);
    }
  );

  it.each([
    { egressAudit: false },
    { egressAudit: true },
    { egressMode: 'unrestricted' as const, egressAudit: false },
    { egressMode: 'unrestricted' as const, egressAudit: true },
    { egressMode: 'allowlist' as const, egressAudit: true },
  ])('forwards legacy prepare audit settings without an allocation: %j', policy => {
    const request = prepareInputToSessionCreateRequest(
      PrepareSessionInput.parse({
        prompt: 'hello',
        mode: 'code',
        model: 'claude-3',
        githubRepo: 'acme/repo',
        ...policy,
      })
    );
    expect(request.runtime?.egressAudit).toBe(policy.egressAudit);
    expect(request.runtime?.sandboxAllocation).toBeUndefined();
  });

  it('fingerprints unrestricted and omitted mode as equivalent, distinct from allowlist mode', async () => {
    for (const runtime of [
      undefined,
      { sandboxAllocation: 'cloudflare-containers-standard-3' as const },
      { egressAudit: true },
      { sandboxAllocation: 'cloudflare-containers-standard-3' as const, egressAudit: true },
    ]) {
      const request = { ...requestForPreset('cloudflare-containers-standard-3'), runtime };
      const implicit = await sessionCreateIntentFingerprint(request);
      expect(
        await sessionCreateIntentFingerprint({
          ...request,
          runtime: { ...runtime, egressMode: 'unrestricted' },
        })
      ).toBe(implicit);
      expect(
        await sessionCreateIntentFingerprint({
          ...request,
          runtime: { ...runtime, egressMode: 'allowlist' },
        })
      ).not.toBe(implicit);
    }
  });

  it.each([
    { egressAllowlist: [] },
    { egressMode: 'unrestricted', egressAllowlist: [] },
    { egressMode: 'invalid' },
    { egressMode: 'allowlist', egressAudit: 'true' },
  ])('rejects invalid internal egress policy before allocating: %j', async runtime => {
    const doStub = makeDoStub();
    const request = requestForPreset('cloudflare-containers-standard-3');
    await expect(
      runCreate(selectedContext(doStub), { ...request, runtime } as SessionCreateRequest)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'Invalid egress policy' });
    expectNoAllocation(doStub);
  });

  it.each(['cloudflare-shared', 'isolated-standard'] as const)(
    'rejects retired explicit allocation %s before allocating',
    async sandboxAllocation => {
      const doStub = makeDoStub();
      const request = requestForPreset(sandboxAllocation);
      request.runtime = { sandboxAllocation, egressMode: 'unrestricted', egressAudit: false };
      await expect(runCreate(selectedContext(doStub), request)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining('has been retired'),
      });
      expectNoAllocation(doStub);
    }
  );

  it.each([
    {},
    { egressMode: 'unrestricted' as const },
    { egressMode: 'allowlist' as const },
    { egressMode: 'allowlist' as const, egressAllowlist: [] },
    { egressMode: 'allowlist' as const, egressAllowlist: ['other.example.com'] },
    { egressMode: 'allowlist' as const, egressAllowlist: ['example.com'], egressAudit: true },
  ])('rejects a changed policy on ledger replay: %j', async policy => {
    const doStub = makeDoStub();
    const ctx = selectedContext(doStub);
    const request = {
      ...requestForPreset('cloudflare-containers-standard-3'),
      runtime: {
        sandboxAllocation: 'cloudflare-containers-standard-3' as const,
        egressMode: 'allowlist' as const,
        egressAllowlist: ['example.com'],
      },
    };
    await runCreate(ctx, request);
    const progress = Object.assign(
      {},
      ...recordOperationProgressMock.mock.calls.map(call => call[2])
    );
    getPgDbMock.mockReturnValue(makeDb([[{ id: 'member' }]]));
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_settled',
      row: makeLedgerRow({
        organization_id: orgId,
        status: 'completed',
        canonical_result: progress,
      }),
    });
    await expect(
      runCreate(ctx, {
        ...request,
        runtime: { sandboxAllocation: request.runtime.sandboxAllocation, ...policy },
      })
    ).rejects.toMatchObject({ code: 'CONFLICT', message: 'session_create_intent_conflict' });
    expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledTimes(1);
    expect(doStub.getMetadata).not.toHaveBeenCalled();
  });

  describe.each(['duplicate_settled', 'takeover', 'duplicate_reconcile_pending'] as const)(
    '%s changed network policy',
    admission => {
      it('conflicts before allocation, registration, or settlement', async () => {
        const doStub = makeDoStub();
        const ctx = selectedContext(doStub);
        const request = {
          ...requestForPreset('cloudflare-containers-standard-3'),
          runtime: {
            sandboxAllocation: 'cloudflare-containers-standard-3' as const,
            egressMode: 'allowlist' as const,
            egressAllowlist: ['api.example.com'],
          },
        };
        await runCreate(ctx, request);
        const progress = Object.assign(
          {},
          ...recordOperationProgressMock.mock.calls.map(call => call[2])
        );
        const creates = doStub.createSessionWithInitialAdmission.mock.calls.length;
        const settles = settleOperationMock.mock.calls.length;
        const progressWrites = recordOperationProgressMock.mock.calls.length;
        getPgDbMock.mockReturnValue(makeDb([[{ id: 'member' }]]));
        admitOperationMock.mockResolvedValueOnce({
          admission,
          row: makeLedgerRow({
            organization_id: orgId,
            status: admission === 'duplicate_settled' ? 'completed' : 'reconcile_pending',
            canonical_result: progress,
          }),
        });

        await expect(
          runCreate(ctx, {
            ...request,
            runtime: { ...request.runtime, egressAllowlist: ['other.example.com'] },
          })
        ).rejects.toMatchObject({
          code: 'CONFLICT',
          message: 'session_create_intent_conflict',
        });

        expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledTimes(creates);
        expect(doStub.getMetadata).not.toHaveBeenCalled();
        expect(settleOperationMock).toHaveBeenCalledTimes(settles);
        expect(recordOperationProgressMock).toHaveBeenCalledTimes(progressWrites);
      });
    }
  );

  it('conflicts a changed policy against an in-flight admitted fingerprint before effects', async () => {
    const doStub = makeDoStub();
    const ctx = selectedContext(doStub);
    const request = {
      ...requestForPreset('cloudflare-containers-standard-3'),
      runtime: {
        sandboxAllocation: 'cloudflare-containers-standard-3' as const,
        egressMode: 'allowlist' as const,
        egressAllowlist: ['api.example.com'],
      },
    };
    await runCreate(ctx, request);
    const admission = admitOperationMock.mock.calls[0][1] as {
      initialCanonicalResult: Record<string, unknown>;
    };
    const allocations = selectControlPlaneSandboxMock.mock.calls.length;
    const creates = doStub.createSessionWithInitialAdmission.mock.calls.length;
    const settles = settleOperationMock.mock.calls.length;
    const progressWrites = recordOperationProgressMock.mock.calls.length;
    getPgDbMock.mockReturnValue(makeDb([[{ id: 'member' }]]));
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_in_flight',
      row: makeLedgerRow({
        organization_id: orgId,
        status: 'admitted',
        canonical_result: admission.initialCanonicalResult,
      }),
    });

    await expect(
      runCreate(ctx, {
        ...request,
        runtime: { ...request.runtime, egressAllowlist: ['other.example.com'] },
      })
    ).rejects.toMatchObject({ code: 'CONFLICT', message: 'session_create_intent_conflict' });

    expect(selectControlPlaneSandboxMock).toHaveBeenCalledTimes(allocations);
    expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledTimes(creates);
    expect(doStub.getMetadata).not.toHaveBeenCalled();
    expect(settleOperationMock).toHaveBeenCalledTimes(settles);
    expect(recordOperationProgressMock).toHaveBeenCalledTimes(progressWrites);
  });

  it('keeps the in-flight bound for an admitted row without recorded progress', async () => {
    const doStub = makeDoStub();
    const ctx = selectedContext(doStub);
    const request = requestForPreset('cloudflare-containers-standard-3');
    request.runtime = {
      sandboxAllocation: 'cloudflare-containers-standard-3',
      egressMode: 'allowlist',
      egressAllowlist: ['api.example.com'],
    };
    await runCreate(ctx, request);
    const creates = doStub.createSessionWithInitialAdmission.mock.calls.length;
    const settles = settleOperationMock.mock.calls.length;
    getPgDbMock.mockReturnValue(makeDb([[{ id: 'member' }]]));
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_in_flight',
      row: makeLedgerRow({ organization_id: orgId, status: 'admitted' }),
    });

    await expect(
      runCreate(ctx, {
        ...request,
        runtime: { ...request.runtime, egressAllowlist: ['other.example.com'] },
      })
    ).rejects.toMatchObject({ code: 'CONFLICT', message: 'creation_in_progress' });

    expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledTimes(creates);
    expect(settleOperationMock).toHaveBeenCalledTimes(settles);
  });

  it('conflicts a restricted retry against an unrestricted Vercel creation before recovery', async () => {
    const doStub = makeDoStub();
    const ctx = selectedContext(doStub);
    ctx.env.BYOC_VERCEL_IDS = orgId;
    fetchByocVercelEnrollmentMock.mockResolvedValueOnce({
      organizationId: orgId,
      credentialId: 'f47ac10b-58cc-4372-a567-0e02b2c3d480',
      setupStatus: 'ready',
    });
    const request = requestForPreset('vercel-small');
    await runCreate(ctx, request);
    expect(createdMetadata(doStub)?.workspace).toMatchObject({
      sandboxProvider: 'vercel',
      sandboxAllocation: 'vercel-small',
    });
    expect(createdMetadata(doStub)?.workspace?.egressAllowlist).toBeUndefined();
    expect(fetchByocVercelEnrollmentMock).toHaveBeenCalledOnce();
    const admission = admitOperationMock.mock.calls[0][1] as {
      initialCanonicalResult: Record<string, unknown>;
    };
    const allocations = selectControlPlaneSandboxMock.mock.calls.length;
    const dispatches = createCliSessionMock.mock.calls.length;
    const creates = doStub.createSessionWithInitialAdmission.mock.calls.length;
    const settles = settleOperationMock.mock.calls.length;
    const progressWrites = recordOperationProgressMock.mock.calls.length;
    getPgDbMock.mockReturnValue(makeDb([[{ id: 'member' }]]));
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: makeLedgerRow({
        organization_id: orgId,
        status: 'reconcile_pending',
        canonical_result: admission.initialCanonicalResult,
      }),
    });

    await expect(
      runCreate(ctx, {
        ...request,
        runtime: {
          sandboxAllocation: 'vercel-small',
          egressMode: 'allowlist',
          egressAllowlist: ['api.example.com'],
        },
      })
    ).rejects.toMatchObject({ code: 'CONFLICT', message: 'session_create_intent_conflict' });

    expect(selectControlPlaneSandboxMock).toHaveBeenCalledTimes(allocations);
    expect(fetchByocVercelEnrollmentMock).toHaveBeenCalledOnce();
    expect(createCliSessionMock).toHaveBeenCalledTimes(dispatches);
    expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledTimes(creates);
    expect(doStub.getMetadata).not.toHaveBeenCalled();
    expect(settleOperationMock).toHaveBeenCalledTimes(settles);
    expect(recordOperationProgressMock).toHaveBeenCalledTimes(progressWrites);
  });

  it.each([
    { egressMode: 'allowlist' as const, egressAllowlist: [] },
    { egressMode: 'allowlist' as const },
  ])(
    'replays baseline-only allowlist requests with equivalent optional lists: %j',
    async policy => {
      const doStub = makeDoStub();
      const ctx = selectedContext(doStub);
      const request = {
        ...requestForPreset('cloudflare-containers-standard-3'),
        runtime: {
          sandboxAllocation: 'cloudflare-containers-standard-3' as const,
          egressMode: 'allowlist' as const,
        },
      };
      const created = await runCreate(ctx, request);
      const progress = Object.assign(
        {},
        ...recordOperationProgressMock.mock.calls.map(call => call[2])
      );
      getPgDbMock.mockReturnValue(makeDb([[{ id: 'member' }]]));
      admitOperationMock.mockResolvedValueOnce({
        admission: 'duplicate_settled',
        row: makeLedgerRow({
          organization_id: orgId,
          status: 'completed',
          canonical_result: progress,
        }),
      });
      await expect(
        runCreate(ctx, { ...request, runtime: { ...request.runtime, ...policy } })
      ).resolves.toEqual({ ...created, replayed: true });
      expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledTimes(1);
    }
  );

  it('replays the allocation-free precreate on a settled create replay', async () => {
    const doStub = makeDoStub();
    const ctx = selectedContext(doStub);
    const request = requestForPreset('cloudflare-containers-standard-3');
    const created = await runCreate(ctx, request);
    const progress = Object.assign(
      {},
      ...recordOperationProgressMock.mock.calls.map(call => call[2])
    );
    precreateHostedSessionMock.mockClear();
    getPgDbMock.mockReturnValue(
      makeDb([
        [{ id: 'member' }],
        [
          {
            sessionId: created.kiloSessionId,
            cloudAgentSessionId: created.cloudAgentSessionId,
            cloudAgentSessionScopeId: created.cloudAgentSessionId,
            organizationId: orgId,
            worktreeId: null,
            parentSessionId: null,
            title: 'Replayed chat',
            createdOnPlatform: 'cloud-agent-web',
          },
        ],
      ])
    );
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_settled',
      row: makeLedgerRow({
        organization_id: orgId,
        status: 'completed',
        canonical_result: progress,
      }),
    });

    await expect(runCreate(ctx, request)).resolves.toEqual({ ...created, replayed: true });

    // The first attempt in the Session DO is a background call; a settled replay runs it again
    // with the same allocation-free identity, so a failed first attempt is not stranded.
    expect(precreateHostedSessionMock).toHaveBeenCalledWith(
      ctx.env,
      ctx.executionCtx,
      expect.objectContaining({
        kiloSessionId: created.kiloSessionId,
        cloudAgentSessionId: created.cloudAgentSessionId,
        userId: USER_ID,
        organizationId: orgId,
        title: 'Replayed chat',
        createdOnPlatform: 'cloud-agent-web',
      })
    );
  });

  it('does not replay a precreate when the settled create has no ownership row', async () => {
    const doStub = makeDoStub();
    const ctx = selectedContext(doStub);
    const request = requestForPreset('cloudflare-containers-standard-3');
    const created = await runCreate(ctx, request);
    const progress = Object.assign(
      {},
      ...recordOperationProgressMock.mock.calls.map(call => call[2])
    );
    precreateHostedSessionMock.mockClear();
    getPgDbMock.mockReturnValue(makeDb([[{ id: 'member' }], []]));
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_settled',
      row: makeLedgerRow({
        organization_id: orgId,
        status: 'completed',
        canonical_result: progress,
      }),
    });

    await expect(runCreate(ctx, request)).resolves.toEqual({ ...created, replayed: true });
    expect(precreateHostedSessionMock).not.toHaveBeenCalled();
  });

  it.each([
    { dropped: 'policy', egressMode: 'allowlist' as const },
    ...([undefined, 'unrestricted', 'allowlist'] as const).map(egressMode => ({
      dropped: 'audit',
      egressMode,
    })),
  ])(
    'rejects a recovered registration that dropped persisted policy: %j',
    async ({ dropped, egressMode }) => {
      const doStub = makeDoStub();
      const ctx = selectedContext(doStub);
      const request = {
        ...requestForPreset('cloudflare-containers-standard-3'),
        runtime: {
          sandboxAllocation: 'cloudflare-containers-standard-3' as const,
          egressMode,
          ...(egressMode === 'allowlist' ? { egressAllowlist: [] } : {}),
          egressAudit: true,
        },
      };
      await runCreate(ctx, request);
      const progress = Object.assign(
        {},
        ...recordOperationProgressMock.mock.calls.map(call => call[2])
      );
      const stored = createdMetadata(doStub);
      if (!stored) throw new Error('Missing registered metadata');
      doStub.getMetadata.mockResolvedValueOnce({
        ...stored,
        workspace:
          dropped === 'audit'
            ? { ...stored.workspace, egressAudit: undefined }
            : {
                ...stored.workspace,
                egressMode: undefined,
                egressAllowlist: undefined,
                egressAudit: undefined,
              },
      });
      getPgDbMock.mockReturnValue(makeDb([[{ id: 'member' }], [{ sessionId: KILO_SESSION_ID }]]));
      admitOperationMock.mockResolvedValueOnce({
        admission: 'duplicate_reconcile_pending',
        row: makeLedgerRow({
          organization_id: orgId,
          status: 'reconcile_pending',
          canonical_result: progress,
        }),
      });
      await expect(runCreate(ctx, request)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'session_creation_failed',
      });
      expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledTimes(1);
      expect(doStub.getMessageResult).not.toHaveBeenCalled();
    }
  );

  it.each(
    ([undefined, 'unrestricted'] as const).flatMap(egressMode =>
      [undefined, true].map(egressAudit => ({ egressMode, egressAudit }))
    )
  )(
    'rejects changed unrestricted audit on ledger replay: %j',
    async ({ egressMode, egressAudit }) => {
      const doStub = makeDoStub();
      const ctx = selectedContext(doStub);
      const request = {
        ...requestForPreset('cloudflare-containers-standard-3'),
        runtime: {
          sandboxAllocation: 'cloudflare-containers-standard-3' as const,
          egressMode,
          egressAudit,
        },
      };
      await runCreate(ctx, request);
      const progress = Object.assign(
        {},
        ...recordOperationProgressMock.mock.calls.map(call => call[2])
      );
      getPgDbMock.mockReturnValue(makeDb([[{ id: 'member' }]]));
      admitOperationMock.mockResolvedValueOnce({
        admission: 'duplicate_settled',
        row: makeLedgerRow({
          organization_id: orgId,
          status: 'completed',
          canonical_result: progress,
        }),
      });
      await expect(
        runCreate(ctx, {
          ...request,
          runtime: { ...request.runtime, egressAudit: egressAudit !== true },
        })
      ).rejects.toMatchObject({
        code: 'CONFLICT',
        message: 'session_create_intent_conflict',
      });
      expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledTimes(1);
      expect(doStub.getMetadata).not.toHaveBeenCalled();
    }
  );

  it.each([undefined, 'unrestricted'] as const)(
    'rejects audited %s ledger replay without an intent fingerprint',
    async egressMode => {
      const doStub = makeDoStub();
      const ctx = selectedContext(doStub);
      const request = {
        ...requestForPreset('cloudflare-containers-standard-3'),
        runtime: { egressMode, egressAudit: true },
        savedSandboxAllocation: 'cloudflare-containers-standard-3' as const,
      };
      await runCreate(ctx, request);
      const progress = Object.assign(
        {},
        ...recordOperationProgressMock.mock.calls.map(call => call[2])
      );
      delete progress[SESSION_CREATE_INTENT_FINGERPRINT_KEY];
      getPgDbMock.mockReturnValue(makeDb([[{ id: 'member' }]]));
      admitOperationMock.mockResolvedValueOnce({
        admission: 'duplicate_settled',
        row: makeLedgerRow({
          organization_id: orgId,
          status: 'completed',
          canonical_result: progress,
        }),
      });
      await expect(runCreate(ctx, request)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'session_creation_failed',
      });
      expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledTimes(1);
    }
  );

  it.each(
    SELECTABLE_SANDBOX_ALLOCATIONS.filter(
      allocation => getSandboxAllocationRequest(allocation).provider.account === 'kilo'
    ).flatMap(preset => [
      { preset, format: 'legacy' },
      { preset, format: 'structured' },
    ])
  )(
    'persists $format $preset with its canonical allocation and valid metadata',
    async ({ preset, format }) => {
      const doStub = makeDoStub();
      const ctx = selectedContext(doStub);
      await runCreate(
        ctx,
        format === 'structured' ? requestFromStructuredAllocation(preset) : requestForPreset(preset)
      );
      const persistedAllocation = preset;
      const sandboxKind = 'isolated';
      expect(recordOperationProgressMock).toHaveBeenCalledWith(
        expect.anything(),
        ROW_ID,
        expect.objectContaining({
          sandboxAllocation: persistedAllocation,
          [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: expect.any(String),
        })
      );
      expect(recordOperationProgressMock).toHaveBeenCalledWith(
        expect.anything(),
        ROW_ID,
        expect.objectContaining({ sandboxKind })
      );
      const command = createdMetadata(doStub);
      const metadata = parseSessionMetadata({
        ...command,
        metadataSchemaVersion: 2,
        lifecycle: { version: 1, timestamp: 1 },
      });
      expect(metadata.workspace?.sandboxAllocation).toBe(persistedAllocation);
      expect(metadata.workspace?.sandboxProvider).toBe(
        getSandboxAllocationProvider(persistedAllocation)
      );
      expect(metadata.workspace?.credentialContainment).toEqual({
        github: true,
        gitlab: false,
        bitbucket: false,
        kilocode: true,
      });
      expect(metadata.workspace).not.toHaveProperty('resources');
      // A control-plane key is neutral and routes only by its stored kind;
      // the shared-sandbox failover override is legacy-only.
      expect(metadata.workspace?.sandboxId).toMatch(/^sbx-[0-9a-f]{48}$/);
      expect(metadata.workspace?.sandboxKind).toBe(sandboxKind);
      expect(metadata.workspace?.sandboxRoute).toBeUndefined();
    }
  );

  it.each(['vercel-small', 'vercel-large'] as const)(
    'rejects %s when the owner has no Vercel BYOC enrollment',
    async preset => {
      const doStub = makeDoStub();
      const ctx = selectedContext(doStub);
      getPgDbMock.mockReturnValue(makeDb([[{ id: 'member' }], []]));
      await expect(runCreate(ctx, requestForPreset(preset))).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining('Configure Vercel BYOC'),
      });
      expectNoAllocation(doStub);
    }
  );

  it.each(
    SELECTABLE_SANDBOX_ALLOCATIONS.filter(
      allocation => getSandboxAllocationRequest(allocation).provider.account === 'kilo'
    ).filter(allocation => !allocation.startsWith('vercel-'))
  )(
    'recovers %s on same-key takeover after membership lookup fails before progress',
    async sandboxAllocation => {
      const request = requestForPreset(sandboxAllocation);
      const row = makeLedgerRow({ organization_id: orgId });
      const doStub = makeDoStub();
      const ctx = selectedContext(doStub);
      const membershipError = new Error('Membership lookup temporarily unavailable');
      getPgDbMock.mockReturnValue(
        makeDb([[{ id: 'member' }], [{ email: 'test@example.com' }], membershipError])
      );
      admitOperationMock
        .mockResolvedValueOnce({ admission: 'admitted', row })
        .mockResolvedValueOnce({ admission: 'takeover', row });

      await expect(runCreate(ctx, request)).rejects.toBe(membershipError);
      expect(admitOperationMock).toHaveBeenCalledOnce();
      expect(recordOperationProgressMock).not.toHaveBeenCalled();
      expect(settleOperationMock).not.toHaveBeenCalled();
      expectNoAllocation(doStub);

      getPgDbMock.mockReturnValue(
        makeDb([[{ id: 'member' }], [{ email: 'test@example.com' }], [{ id: 'member' }]])
      );
      await expect(runCreate(ctx, request)).resolves.toEqual({
        cloudAgentSessionId: WORKSPACE_SESSION_ID,
        kiloSessionId: KILO_SESSION_ID,
      });
      expect(admitOperationMock).toHaveBeenCalledTimes(2);
      expect(admitOperationMock.mock.calls[1]?.[1]).toMatchObject({
        operationKey: OPERATION_KEY,
      });
      expect(generateSessionIdMock).toHaveBeenCalledOnce();
      const persistedAllocation = sandboxAllocation;
      expect(recordOperationProgressMock).toHaveBeenCalledWith(
        expect.anything(),
        ROW_ID,
        expect.objectContaining({
          sandboxAllocation: persistedAllocation,
          [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: await sessionCreateIntentFingerprint(request),
        })
      );
      expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledOnce();
      expect(createdMetadata(doStub)).toMatchObject(
        expect.objectContaining({
          workspace: expect.objectContaining({ sandboxAllocation: persistedAllocation }),
        })
      );
      expect(settleOperationMock).toHaveBeenCalledOnce();
      expect(settleOptions(0)?.outboxEvent).toMatchObject({
        properties: { outcome: 'completed', admission: 'takeover' },
      });
    }
  );

  it.each([
    { SANDBOX_SELECTION_IDS: '' },
    { SANDBOX_SELECTION_IDS: undefined },
    { SANDBOX_SELECTION_IDS: 'other-org' },
  ])('rejects new overrides before allocating or admitting the ledger: %j', async overrides => {
    const doStub = makeDoStub();
    const ctx = selectedContext(doStub);
    Object.assign(ctx.env, overrides);
    getPgDbMock.mockReturnValue(makeDb([[{ id: 'member' }], []]));
    await expect(runCreate(ctx, requestForPreset('cloudflare-single'))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(admitOperationMock).not.toHaveBeenCalled();
    expectNoAllocation(doStub);
  });

  it('requires membership on direct registration and replay', async () => {
    const doStub = makeDoStub();
    const ctx = selectedContext(doStub);
    getPgDbMock.mockReturnValue(makeDb([]));
    await expect(
      registerNewSession(requestForPreset('cloudflare-single'), ctx)
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(runCreate(ctx, requestForPreset('cloudflare-single'))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(admitOperationMock).not.toHaveBeenCalled();
    expectNoAllocation(doStub);
  });

  it.each([
    { runtime: { sandboxAllocation: 'custom' } },
    { runtime: { sandboxAllocation: 'cloudflare-single', devcontainer: true } },
    {
      runtime: { sandboxAllocation: 'cloudflare-single' },
      options: { createdOnPlatform: 'code-review' },
    },
  ])('rejects invalid or conflicting explicit intent before side effects: %j', async overrides => {
    const doStub = makeDoStub();
    await expect(
      runCreate(selectedContext(doStub), makeRequest(overrides as Partial<SessionCreateRequest>))
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(admitOperationMock).not.toHaveBeenCalled();
    expectNoAllocation(doStub);
  });

  it.each(['vercel-small', 'vercel-large'] as const)(
    'rejects unavailable %s before creation side effects',
    async preset => {
      for (const unavailable of [
        { VERCEL_TOKEN: '' },
        {
          CLOUD_AGENT_CONTAINER_BILLING_ENABLED: 'true',
          CLOUD_AGENT_CONTAINER_BILLING_ORG_IDS: orgId,
        },
      ]) {
        const doStub = makeDoStub();
        const ctx = selectedContext(doStub);
        Object.assign(ctx.env, unavailable);
        getPgDbMock.mockReturnValue(makeDb([[{ id: 'member' }], []]));
        await expect(runCreate(ctx, requestForPreset(preset))).rejects.toMatchObject({
          code: 'BAD_REQUEST',
        });
        expectNoAllocation(doStub);
        expect(admitOperationMock).not.toHaveBeenCalled();
      }
    }
  );

  it.each(
    SELECTABLE_SANDBOX_ALLOCATIONS.filter(
      allocation => getSandboxAllocationRequest(allocation).provider.account === 'kilo'
    ).filter(allocation => !allocation.startsWith('vercel-'))
  )(
    'creates the first worktree chat with %s and upstream finalization/containment semantics',
    async sandboxAllocation => {
      const doStub = makeDoStub();
      const ctx = selectedContext(doStub);
      const request = requestForPreset(sandboxAllocation);
      request.options = {
        ...request.options,
        createdOnPlatform: 'cloud-agent-web',
        clientProvenance: 'browser',
      };
      request.finalization = { autoCommit: true };
      await runCreate(ctx, request);
      const command = createdMetadata(doStub);
      const metadata = parseSessionMetadata({
        ...command,
        metadataSchemaVersion: 2,
        lifecycle: { version: 1, timestamp: 1 },
      });
      expect(metadata.workspace).toMatchObject({
        worktreeId: WORKTREE_ID,
        sandboxAllocation,
        credentialContainment: { github: true, gitlab: false, bitbucket: false, kilocode: true },
      });
      expect(metadata.finalization?.autoCommit).toBe(true);
      expect(recordOperationProgressMock).toHaveBeenCalledWith(
        expect.anything(),
        ROW_ID,
        expect.objectContaining({
          [SESSION_CREATE_WORKTREE_ENABLED_KEY]: true,
          [SESSION_CREATE_FINALIZATION_VERSION_KEY]: 2,
          sandboxAllocation,
        })
      );
      expect(createCliSessionMock.mock.calls[0]?.[1]).toMatchObject({
        cloudAgentWorktreeId: WORKTREE_ID,
        cloudAgentWorktreeLocation: {
          sandboxId: metadata.workspace?.sandboxId,
          provider: metadata.workspace?.sandboxProvider,
        },
      });
    }
  );

  it.each([1, 2] as const)(
    'preserves worktree finalization version %s while replaying after selection is disabled',
    async finalizationVersion => {
      const request = requestForPreset('vercel-large');
      request.options = {
        ...request.options,
        createdOnPlatform: 'cloud-agent-web',
        clientProvenance: 'browser',
      };
      request.finalization = { autoCommit: true };
      const canonicalRequest =
        finalizationVersion === 1 ? { ...request, finalization: { autoCommit: false } } : request;
      const row = makeLedgerRow({
        organization_id: orgId,
        status: 'completed',
        canonical_result: {
          cloudAgentSessionId: WORKSPACE_SESSION_ID,
          kiloSessionId: KILO_SESSION_ID,
          sandboxAllocation: 'vercel-large',
          [SESSION_CREATE_WORKTREE_ENABLED_KEY]: true,
          [SESSION_CREATE_FINALIZATION_VERSION_KEY]: finalizationVersion,
          [SESSION_CREATE_INTENT_FINGERPRINT_KEY]:
            await sessionCreateIntentFingerprint(canonicalRequest),
        },
      });
      const doStub = makeDoStub();
      const ctx = selectedContext(doStub);
      ctx.env.SANDBOX_SELECTION_IDS = '';
      getPgDbMock.mockReturnValue(makeDb([[{ id: 'member' }], [row]]));
      admitOperationMock.mockResolvedValue({ admission: 'duplicate_settled', row });
      await expect(runCreate(ctx, request)).resolves.toMatchObject({
        cloudAgentSessionId: WORKSPACE_SESSION_ID,
        replayed: true,
      });
      expectNoAllocation(doStub);
    }
  );

  it.each([1, 2] as const)(
    'rebuilds a recorded worktree allocation with its preset and finalization version %s',
    async finalizationVersion => {
      const request = requestForPreset('vercel-large');
      request.options = {
        ...request.options,
        createdOnPlatform: 'cloud-agent-web',
        clientProvenance: 'browser',
      };
      request.finalization = { autoCommit: true };
      const canonicalRequest =
        finalizationVersion === 1 ? { ...request, finalization: { autoCommit: false } } : request;
      const row = makeLedgerRow({
        organization_id: orgId,
        status: 'reconcile_pending',
        canonical_result: {
          cloudAgentSessionId: WORKSPACE_SESSION_ID,
          kiloSessionId: KILO_SESSION_ID,
          initialMessageId: INITIAL_MESSAGE_ID,
          sandboxId: `ses-${'a'.repeat(48)}`,
          sandboxProvider: 'vercel',
          sandboxProviderBinding: {
            kind: 'vercel',
            source: {
              kind: 'byoc',
              organizationId: orgId,
              credentialId: '22222222-2222-4222-8222-222222222222',
            },
          },
          sandboxAllocation: 'vercel-large',
          [SESSION_CREATE_WORKTREE_ENABLED_KEY]: true,
          [SESSION_CREATE_FINALIZATION_VERSION_KEY]: finalizationVersion,
          [SESSION_CREATE_INTENT_FINGERPRINT_KEY]:
            await sessionCreateIntentFingerprint(canonicalRequest),
        },
      });
      const doStub = makeDoStub();
      const ctx = selectedContext(doStub);
      ctx.env.SANDBOX_SELECTION_IDS = '';
      getPgDbMock.mockReturnValue(
        makeDb([[{ id: 'member' }], [row], [], [{ email: 'test@example.com' }]])
      );
      admitOperationMock.mockResolvedValue({ admission: 'duplicate_reconcile_pending', row });
      createCliSessionMock.mockResolvedValueOnce({ status: 'ready' });
      await expect(runCreate(ctx, request)).resolves.toMatchObject({
        cloudAgentSessionId: WORKSPACE_SESSION_ID,
        replayed: true,
      });
      expect(generateSessionIdMock).not.toHaveBeenCalled();
      expect(createdMetadata(doStub)).toMatchObject(
        expect.objectContaining({
          workspace: expect.objectContaining({
            worktreeId: WORKTREE_ID,
            sandboxAllocation: 'vercel-large',
            sandboxProvider: 'vercel',
          }),
          finalization: { autoCommit: finalizationVersion === 2 },
        })
      );
    }
  );

  it('rebuilds a recorded containers worktree allocation without a preset', async () => {
    const request = makeRequest({
      options: { kilocodeOrganizationId: orgId, operationKey: OPERATION_KEY },
    });
    request.finalization = { autoCommit: true };
    const row = makeLedgerRow({
      organization_id: orgId,
      status: 'reconcile_pending',
      canonical_result: {
        cloudAgentSessionId: WORKSPACE_SESSION_ID,
        kiloSessionId: KILO_SESSION_ID,
        initialMessageId: INITIAL_MESSAGE_ID,
        sandboxId: `ses-${'a'.repeat(48)}`,
        sandboxProvider: 'cloudflare-containers',
        [SESSION_CREATE_WORKTREE_ENABLED_KEY]: true,
        [SESSION_CREATE_FINALIZATION_VERSION_KEY]: 2,
        [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: await sessionCreateIntentFingerprint(request),
      },
    });
    const doStub = makeDoStub();
    const ctx = selectedContext(doStub);
    ctx.env.SANDBOX_SELECTION_IDS = '';
    getPgDbMock.mockReturnValue(makeDb([[], [{ email: 'test@example.com' }]]));
    admitOperationMock.mockResolvedValue({ admission: 'duplicate_reconcile_pending', row });
    createCliSessionMock.mockResolvedValueOnce({ status: 'ready' });
    await expect(runCreate(ctx, request)).resolves.toMatchObject({
      cloudAgentSessionId: WORKSPACE_SESSION_ID,
      replayed: true,
    });
    expect(createdMetadata(doStub)).toMatchObject(
      expect.objectContaining({
        workspace: expect.objectContaining({
          sandboxProvider: 'cloudflare-containers',
          worktreeId: WORKTREE_ID,
          credentialContainment: { github: true, gitlab: false, bitbucket: false, kilocode: true },
        }),
      })
    );
  });

  it.each(
    SELECTABLE_SANDBOX_ALLOCATIONS.filter(
      allocation => getSandboxAllocationRequest(allocation).provider.account === 'kilo'
    )
  )(
    'replays a structured %s request against a legacy stored fingerprint',
    async sandboxAllocation => {
      const legacyRequest = requestForPreset(sandboxAllocation);
      const request = requestFromStructuredAllocation(sandboxAllocation);
      const fingerprint = await sessionCreateIntentFingerprint(legacyRequest);
      expect(await sessionCreateIntentFingerprint(request)).toBe(fingerprint);
      const row = makeLedgerRow({
        organization_id: orgId,
        status: 'completed',
        canonical_result: {
          cloudAgentSessionId: WORKSPACE_SESSION_ID,
          kiloSessionId: KILO_SESSION_ID,
          sandboxAllocation,
          [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: fingerprint,
        },
      });
      const doStub = makeDoStub();
      const ctx = selectedContext(doStub);
      ctx.env.SANDBOX_SELECTION_IDS = '';
      Object.assign(ctx.env, { VERCEL_TOKEN: '' });
      getPgDbMock.mockReturnValue(makeDb([[{ id: 'member' }], [row]]));
      admitOperationMock.mockResolvedValue({ admission: 'duplicate_settled', row });
      await expect(runCreate(ctx, request)).resolves.toEqual({
        cloudAgentSessionId: WORKSPACE_SESSION_ID,
        kiloSessionId: KILO_SESSION_ID,
        replayed: true,
      });
      expectNoAllocation(doStub);
    }
  );

  it('returns the canonical result after both rollout flags are disabled', async () => {
    const request = requestForPreset('vercel-large');
    const row = makeLedgerRow({
      organization_id: orgId,
      status: 'completed',
      canonical_result: {
        cloudAgentSessionId: WORKSPACE_SESSION_ID,
        kiloSessionId: KILO_SESSION_ID,
        sandboxAllocation: 'vercel-large',
        [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: await sessionCreateIntentFingerprint(request),
      },
    });
    const doStub = makeDoStub();
    const ctx = selectedContext(doStub);
    ctx.env.SANDBOX_SELECTION_IDS = '';
    Object.assign(ctx.env, { VERCEL_TOKEN: '' });
    getPgDbMock.mockReturnValue(makeDb([[{ id: 'member' }], [row]]));
    admitOperationMock.mockResolvedValue({ admission: 'duplicate_settled', row });
    await expect(runCreate(ctx, request)).resolves.toEqual({
      cloudAgentSessionId: WORKSPACE_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      replayed: true,
    });
    expectNoAllocation(doStub);
  });

  it.each(['cloudflare-containers-standard-4', 'cloudflare-single', undefined] as const)(
    'rejects a same-key replay changing or removing the preset to %s',
    async sandboxAllocation => {
      const row = makeLedgerRow({
        organization_id: orgId,
        status: 'completed',
        canonical_result: {
          cloudAgentSessionId: WORKSPACE_SESSION_ID,
          kiloSessionId: KILO_SESSION_ID,
          sandboxAllocation: 'cloudflare-shared',
          [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: await sessionCreateIntentFingerprint(
            requestForPreset('cloudflare-shared')
          ),
        },
      });
      const doStub = makeDoStub();
      admitOperationMock.mockResolvedValue({ admission: 'duplicate_settled', row });
      const request = {
        ...requestForPreset('cloudflare-shared'),
        runtime: sandboxAllocation ? { sandboxAllocation } : undefined,
      };
      await expect(runCreate(selectedContext(doStub), request)).rejects.toThrow(
        'session_creation_failed'
      );
      expectNoAllocation(doStub);
    }
  );

  it('rechecks the flag after admission and before allocation side effects', async () => {
    const doStub = makeDoStub();
    const ctx = selectedContext(doStub);
    admitOperationMock.mockImplementationOnce(async () => {
      ctx.env.SANDBOX_SELECTION_IDS = '';
      return { admission: 'admitted', row: makeLedgerRow({ organization_id: orgId }) };
    });
    await expect(runCreate(ctx, requestForPreset('cloudflare-single'))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expectNoAllocation(doStub);
  });

  it('rejects personal explicit creates when only an organization is enrolled', async () => {
    const doStub = makeDoStub();
    const ctx = selectedContext(doStub);
    ctx.env.SANDBOX_SELECTION_IDS = orgId;
    getPgDbMock.mockReturnValue(makeDb([[]]));
    await expect(
      runCreate(ctx, makeRequest({ runtime: { sandboxAllocation: 'cloudflare-single' } }))
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(admitOperationMock).not.toHaveBeenCalled();
    expectNoAllocation(doStub);
  });

  it.each(['*', USER_ID] as const)(
    'authorizes personal explicit creates when SANDBOX_SELECTION_IDS is %s',
    async allowlist => {
      const doStub = makeDoStub();
      const ctx = selectedContext(doStub);
      ctx.env.SANDBOX_SELECTION_IDS = allowlist;
      generateSessionIdMock.mockReturnValue(SANDBOX_SESSION_ID);
      getPgDbMock.mockReturnValue(makeDb([[{ email: 'test@example.com' }]]));
      admitOperationMock.mockResolvedValue({
        admission: 'admitted',
        row: makeLedgerRow(),
      });
      await expect(
        runCreate(ctx, makeRequest({ runtime: { sandboxAllocation: 'cloudflare-single' } }))
      ).resolves.toMatchObject({ cloudAgentSessionId: SANDBOX_SESSION_ID });
      expect(createdMetadata(doStub)).toMatchObject(
        expect.objectContaining({
          workspace: expect.objectContaining({
            sandboxAllocation: 'cloudflare-containers-standard-3',
          }),
        })
      );
    }
  );

  it('does not let an explicit preset inherit a pre-preset canonical result', async () => {
    const doStub = makeDoStub();
    admitOperationMock.mockResolvedValue({
      admission: 'duplicate_settled',
      row: makeLedgerRow({
        organization_id: orgId,
        status: 'completed',
        canonical_result: {
          cloudAgentSessionId: WORKSPACE_SESSION_ID,
          kiloSessionId: KILO_SESSION_ID,
        },
      }),
    });
    await expect(
      runCreate(selectedContext(doStub), requestForPreset('cloudflare-single'))
    ).rejects.toThrow('session_creation_failed');
    expectNoAllocation(doStub);
  });

  it('rebuilds a clone using its persisted preset after both rollouts change', async () => {
    const request = {
      ...requestForPreset('vercel-large'),
      initialTurn: undefined,
      clone: { cloneFromKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa' },
    };
    const row = makeLedgerRow({
      organization_id: orgId,
      canonical_result: {
        cloudAgentSessionId: WORKSPACE_SESSION_ID,
        kiloSessionId: KILO_SESSION_ID,
        sandboxId: `ses-${'a'.repeat(48)}`,
        sandboxProvider: 'vercel',
        sandboxProviderBinding: {
          kind: 'vercel',
          source: {
            kind: 'byoc',
            organizationId: orgId,
            credentialId: '22222222-2222-4222-8222-222222222222',
          },
        },
        sandboxAllocation: 'vercel-large',
        [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: await sessionCreateIntentFingerprint(request),
      },
    });
    const doStub = makeDoStub();
    const ctx = selectedContext(doStub);
    ctx.env.SANDBOX_SELECTION_IDS = '';
    getPgDbMock.mockReturnValue(
      makeDb([[{ id: 'member' }], [row], [], [{ email: 'test@example.com' }]])
    );
    admitOperationMock.mockResolvedValue({ admission: 'takeover', row });
    createCliSessionMock.mockResolvedValueOnce({ status: 'ready' });
    await expect(runCreate(ctx, request)).resolves.toMatchObject({
      cloudAgentSessionId: WORKSPACE_SESSION_ID,
      replayed: true,
    });
    expect(generateSessionIdMock).not.toHaveBeenCalled();
    expect(createdMetadata(doStub)).toMatchObject(
      expect.objectContaining({
        workspace: expect.objectContaining({
          sandboxAllocation: 'vercel-large',
          sandboxProvider: 'vercel',
        }),
      })
    );
  });

  it('rejects corrupted clone preset allocation before resuming ownership side effects', async () => {
    const request = {
      ...requestForPreset('vercel-large'),
      initialTurn: undefined,
      clone: { cloneFromKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa' },
    };
    const row = makeLedgerRow({
      organization_id: orgId,
      canonical_result: {
        cloudAgentSessionId: WORKSPACE_SESSION_ID,
        kiloSessionId: KILO_SESSION_ID,
        sandboxId: `ses-${'a'.repeat(48)}`,
        sandboxProvider: 'cloudflare',
        sandboxAllocation: 'vercel-large',
        [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: await sessionCreateIntentFingerprint(request),
      },
    });
    const doStub = makeDoStub();
    getPgDbMock.mockReturnValue(makeDb([[{ id: 'member' }], []]));
    admitOperationMock.mockResolvedValue({ admission: 'takeover', row });
    await expect(runCreate(selectedContext(doStub), request)).rejects.toThrow(
      'Configure Vercel BYOC'
    );
    expectNoAllocation(doStub);
  });

  it.each([
    ['empty result', {}],
    ['partial session IDs', { cloudAgentSessionId: WORKSPACE_SESSION_ID }],
    [
      'recorded session IDs without intent',
      { cloudAgentSessionId: WORKSPACE_SESSION_ID, kiloSessionId: KILO_SESSION_ID },
    ],
    ['preset without fingerprint', { sandboxAllocation: 'cloudflare-single' }],
    [
      'preset with empty fingerprint',
      { sandboxAllocation: 'cloudflare-single', [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: '' },
    ],
  ] as const)(
    'rejects incomplete recorded intent on takeover: %s',
    async (_name, canonicalResult) => {
      const doStub = makeDoStub();
      const row = makeLedgerRow({ organization_id: orgId, canonical_result: canonicalResult });
      admitOperationMock.mockResolvedValueOnce({ admission: 'takeover', row });

      await expect(
        runCreate(selectedContext(doStub), requestForPreset('cloudflare-single'))
      ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'session_creation_failed' });
      expect(recordOperationProgressMock).not.toHaveBeenCalled();
      expect(settleOperationMock).not.toHaveBeenCalled();
      expectNoAllocation(doStub);
    }
  );

  it.each([undefined, 'vercel-large'] as const)(
    'rejects recorded preset %s before session IDs are recorded, even with a matching fingerprint',
    async sandboxAllocation => {
      const request = requestForPreset('cloudflare-single');
      const row = makeLedgerRow({
        organization_id: orgId,
        canonical_result: {
          ...(sandboxAllocation ? { sandboxAllocation } : {}),
          [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: await sessionCreateIntentFingerprint(request),
        },
      });
      const doStub = makeDoStub();
      admitOperationMock.mockResolvedValueOnce({ admission: 'takeover', row });

      await expect(runCreate(selectedContext(doStub), request)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'session_creation_failed',
      });
      expect(recordOperationProgressMock).not.toHaveBeenCalled();
      expect(settleOperationMock).not.toHaveBeenCalled();
      expectNoAllocation(doStub);
    }
  );

  it('rejects a conflicting fingerprint before session IDs are recorded', async () => {
    const request = requestForPreset('cloudflare-single');
    const row = makeLedgerRow({
      organization_id: orgId,
      canonical_result: {
        sandboxAllocation: 'cloudflare-single',
        [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: await sessionCreateIntentFingerprint(request),
      },
    });
    const doStub = makeDoStub();
    admitOperationMock.mockResolvedValueOnce({ admission: 'takeover', row });

    await expect(
      runCreate(selectedContext(doStub), {
        ...request,
        initialTurn: { type: 'prompt', prompt: 'A different prompt' },
      })
    ).rejects.toMatchObject({ code: 'CONFLICT', message: 'session_create_intent_conflict' });
    expect(recordOperationProgressMock).not.toHaveBeenCalled();
    expect(settleOperationMock).not.toHaveBeenCalled();
    expectNoAllocation(doStub);
  });

  it.each([{ SANDBOX_SELECTION_IDS: '' }, { SANDBOX_SELECTION_IDS: 'other-org' }])(
    'rejects a no-progress takeover after allocation is disabled: %j',
    async overrides => {
      const row = makeLedgerRow({ organization_id: orgId });
      const doStub = makeDoStub();
      const ctx = selectedContext(doStub);
      Object.assign(ctx.env, overrides);
      getPgDbMock.mockReturnValue(
        makeDb([[{ id: 'member' }], [row], [{ email: 'test@example.com' }], [{ id: 'member' }]])
      );
      admitOperationMock.mockResolvedValueOnce({ admission: 'takeover', row });

      await expect(runCreate(ctx, requestForPreset('cloudflare-single'))).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(recordOperationProgressMock).not.toHaveBeenCalled();
      expectNoAllocation(doStub);
    }
  );

  it('rechecks membership before a no-progress takeover allocates a new session', async () => {
    const row = makeLedgerRow({ organization_id: orgId });
    const doStub = makeDoStub();
    getPgDbMock.mockReturnValue(makeDb([[{ id: 'member' }], [{ email: 'test@example.com' }], []]));
    admitOperationMock.mockResolvedValueOnce({ admission: 'takeover', row });

    await expect(
      runCreate(selectedContext(doStub), requestForPreset('cloudflare-single'))
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(recordOperationProgressMock).not.toHaveBeenCalled();
    expectNoAllocation(doStub);
  });

  it('rechecks authorization before a takeover can allocate a new session', async () => {
    const request = requestForPreset('cloudflare-single');
    const row = makeLedgerRow({
      organization_id: orgId,
      canonical_result: {
        sandboxAllocation: 'cloudflare-single',
        [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: await sessionCreateIntentFingerprint(request),
      },
    });
    const doStub = makeDoStub();
    const ctx = selectedContext(doStub);
    ctx.env.SANDBOX_SELECTION_IDS = '';
    getPgDbMock.mockReturnValue(
      makeDb([[{ id: 'member' }], [row], [{ email: 'test@example.com' }], [{ id: 'member' }]])
    );
    admitOperationMock.mockResolvedValue({ admission: 'takeover', row });
    await expect(runCreate(ctx, request)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expectNoAllocation(doStub);
  });

  it('rejects a fresh explicit Vercel allocation for a GitLab repository before admission', async () => {
    const doStub = makeDoStub();
    const ctx = selectedContext(doStub);
    // Membership recheck passes; the ledger lookup finds no existing row.
    getPgDbMock.mockReturnValue(makeDb([[{ id: 'member' }], []]));
    const request = makeRequest({
      repository: { type: 'gitlab', url: 'https://gitlab.com/acme/repo.git' },
      runtime: { sandboxAllocation: 'vercel-small' },
      options: { kilocodeOrganizationId: orgId, operationKey: OPERATION_KEY },
    });

    await expect(runCreate(ctx, request)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('Configure Vercel BYOC'),
    });
    expect(admitOperationMock).not.toHaveBeenCalled();
    expect(recordOperationProgressMock).not.toHaveBeenCalled();
    expectNoAllocation(doStub);
  });

  describe('environment with several repositories', () => {
    const member = (repoFullName: string) => ({
      identity: { platform: 'github' as const, repoFullName },
      repoFullName,
      leaf: repoFullName.split('/')[1] ?? repoFullName,
    });
    const v2Environment = {
      environmentId: '123e4567-e89b-12d3-a456-426614174099',
      owner: { type: 'organization' as const, id: orgId },
      configurationRevision: 1,
      repositories: [member('acme/repo'), member('acme/api')],
    };
    const v1Environment = {
      environmentId: v2Environment.environmentId,
      owner: v2Environment.owner,
      configurationRevision: 1,
      repository: { platform: 'github' as const, repoFullName: 'acme/repo' },
    };
    const environmentRequest = (
      environment: SessionCreateRequest['environment'],
      sandboxAllocation?: SandboxAllocation,
      environmentSandboxAllocation?: SandboxAllocation
    ) =>
      makeRequest({
        ...(environment ? { environment } : {}),
        ...(environmentSandboxAllocation ? { environmentSandboxAllocation } : {}),
        ...(sandboxAllocation ? { runtime: { sandboxAllocation } } : {}),
        options: { kilocodeOrganizationId: orgId, operationKey: OPERATION_KEY },
      });

    it.each([['the retired shared sandbox', 'cloudflare-shared', 'has been retired']] as const)(
      'fails a ledger create on %s before admission',
      async (_name, allocation, reason) => {
        const doStub = makeDoStub();
        const ctx = selectedContext(doStub);
        ctx.env.BYOC_VERCEL_IDS = orgId;
        getPgDbMock.mockReturnValue(makeDb([[{ id: 'member' }], []]));

        await expect(
          runCreate(ctx, environmentRequest(v2Environment, allocation))
        ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringContaining(reason) });
        expect(admitOperationMock).not.toHaveBeenCalled();
        expectNoAllocation(doStub);
      }
    );

    it.each([true, false])(
      "starts a V2 environment on the environment's saved Vercel allocation (resolve before admission: %s)",
      async resolveSavedAllocationBeforeAdmission => {
        const doStub = makeDoStub();
        const ctx = selectedContext(doStub);
        ctx.env.BYOC_VERCEL_IDS = orgId;
        fetchByocVercelEnrollmentMock.mockResolvedValue({
          organizationId: orgId,
          credentialId: 'f47ac10b-58cc-4372-a567-0e02b2c3d480',
          setupStatus: 'ready',
        });

        await expect(
          createSessionWithLedger(
            environmentRequest(v2Environment, undefined, 'vercel-small'),
            ctx,
            {
              ...CREATE_OPTIONS,
              resolveSavedAllocationBeforeAdmission,
            }
          )
        ).resolves.toMatchObject({ cloudAgentSessionId: WORKSPACE_SESSION_ID });
        expect(createdMetadata(doStub)?.workspace).toMatchObject({
          sandboxAllocation: 'vercel-small',
          sandboxProvider: 'vercel',
          sandboxKind: 'isolated',
        });
        expect(createdMetadata(doStub)?.environment).toMatchObject(v2Environment);
      }
    );

    it('starts a V2 environment', async () => {
      const doStub = makeDoStub();
      const ctx = selectedContext(doStub);
      getPgDbMock.mockReturnValue(makeDb([[{ id: 'member' }], []]));

      await expect(runCreate(ctx, environmentRequest(v2Environment))).resolves.toMatchObject({
        cloudAgentSessionId: WORKSPACE_SESSION_ID,
      });
    });

    it.each([['cloudflare-shared', 'has been retired']] as const)(
      'fails a split registration on %s before it allocates',
      async (allocation, reason) => {
        const doStub = makeDoStub();
        const ctx = selectedContext(doStub);
        ctx.env.BYOC_VERCEL_IDS = orgId;

        await expect(
          registerNewSession(environmentRequest(v2Environment, allocation), ctx)
        ).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message: expect.stringContaining(reason),
        });
        expect(recordSandboxIdentityMock).not.toHaveBeenCalled();
        expect(createCliSessionMock).not.toHaveBeenCalled();
        expect(doStub.registerSessionFromMetadata).not.toHaveBeenCalled();
      }
    );

    it('starts on an isolated sandbox', async () => {
      const doStub = makeDoStub();

      await expect(
        runCreate(
          selectedContext(doStub),
          environmentRequest(v2Environment, 'cloudflare-containers-standard-3')
        )
      ).resolves.toMatchObject({ cloudAgentSessionId: WORKSPACE_SESSION_ID });
      expect(createdMetadata(doStub)?.workspace).toMatchObject({
        sandboxAllocation: 'cloudflare-containers-standard-3',
        sandboxProvider: 'cloudflare-containers',
        sandboxKind: 'isolated',
      });
      expect(createdMetadata(doStub)?.environment).toMatchObject(v2Environment);
    });

    it.each([true, false])(
      'skips a retired saved environment allocation (resolve before admission: %s)',
      async resolveSavedAllocationBeforeAdmission => {
        const doStub = makeDoStub();

        await expect(
          createSessionWithLedger(
            environmentRequest(v2Environment, undefined, 'cloudflare-shared'),
            selectedContext(doStub),
            { ...CREATE_OPTIONS, resolveSavedAllocationBeforeAdmission }
          )
        ).resolves.toMatchObject({ cloudAgentSessionId: WORKSPACE_SESSION_ID });
        expect(createdMetadata(doStub)?.workspace).toMatchObject({
          sandboxAllocation: 'cloudflare-containers-standard-3',
          sandboxProvider: 'cloudflare-containers',
          sandboxKind: 'isolated',
        });
        expect(createdMetadata(doStub)?.environment).toMatchObject(v2Environment);
        expect(settleOptions(0)?.outboxEvent).toMatchObject({
          properties: { outcome: 'completed' },
        });
      }
    );

    it.each(['cloudflare-single', 'cloudflare-shared', 'isolated-standard'] as const)(
      'skips an incompatible owner default %s and starts a V2 environment on an isolated sandbox',
      async contextAllocation => {
        getSandboxAllocationCandidatesMock.mockResolvedValue({
          contextAllocation,
        });
        const doStub = makeDoStub();

        await expect(
          runCreate(selectedContext(doStub), environmentRequest(v2Environment))
        ).resolves.toMatchObject({ cloudAgentSessionId: WORKSPACE_SESSION_ID });
        expect(createdMetadata(doStub)?.workspace).toMatchObject({
          sandboxAllocation: 'cloudflare-containers-standard-3',
          sandboxProvider: 'cloudflare-containers',
          sandboxKind: 'isolated',
        });
        expect(createdMetadata(doStub)?.environment).toMatchObject(v2Environment);
        expect(settleOptions(0)?.outboxEvent).toMatchObject({
          properties: { outcome: 'completed' },
        });
      }
    );

    describe('with an egress request', () => {
      const allowlist = { egressMode: 'allowlist' as const, egressAllowlist: ['example.com'] };
      // A Vercel sandbox enforces an allowlist, but cannot audit without one.
      const auditOnly = { egressAudit: true };
      function vercelContext(doStub: ReturnType<typeof makeDoStub>) {
        const ctx = selectedContext(doStub);
        ctx.env.BYOC_VERCEL_IDS = orgId;
        fetchByocVercelEnrollmentMock.mockResolvedValue({
          organizationId: orgId,
          credentialId: 'f47ac10b-58cc-4372-a567-0e02b2c3d482',
          setupStatus: 'ready',
        });
        return ctx;
      }

      it.each([true, false])(
        'skips a Vercel owner default and starts a V2 environment on Containers (resolve before admission: %s)',
        async resolveSavedAllocationBeforeAdmission => {
          getSandboxAllocationCandidatesMock.mockResolvedValue({
            contextAllocation: 'vercel-small',
          });
          const doStub = makeDoStub();
          const request = environmentRequest(v2Environment);
          request.runtime = auditOnly;

          await expect(
            createSessionWithLedger(request, vercelContext(doStub), {
              ...CREATE_OPTIONS,
              resolveSavedAllocationBeforeAdmission,
            })
          ).resolves.toMatchObject({ cloudAgentSessionId: WORKSPACE_SESSION_ID });
          expect(createdMetadata(doStub)?.workspace).toMatchObject({
            sandboxAllocation: 'cloudflare-containers-standard-3',
            sandboxProvider: 'cloudflare-containers',
            sandboxKind: 'isolated',
            egressAudit: true,
          });
          expect(createdMetadata(doStub)?.environment).toMatchObject(v2Environment);
        }
      );

      it.each([true, false])(
        "fails a V2 environment on the environment's own Vercel allocation (resolve before admission: %s)",
        async resolveSavedAllocationBeforeAdmission => {
          getSandboxAllocationCandidatesMock.mockResolvedValue({
            contextAllocation: 'cloudflare-containers-standard-4',
          });
          const doStub = makeDoStub();
          const request = environmentRequest(v2Environment, undefined, 'vercel-small');
          request.runtime = auditOnly;

          await expect(
            createSessionWithLedger(request, vercelContext(doStub), {
              ...CREATE_OPTIONS,
              resolveSavedAllocationBeforeAdmission,
            })
          ).rejects.toMatchObject({
            code: 'BAD_REQUEST',
            message: 'Egress audit needs an allowlist on Vercel sandboxes.',
          });
          expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
        }
      );

      it('keeps a Vercel owner default for an allowlist', async () => {
        getSandboxAllocationCandidatesMock.mockResolvedValue({
          contextAllocation: 'vercel-small',
        });
        const doStub = makeDoStub();
        const request = environmentRequest(v2Environment);
        request.runtime = allowlist;

        await expect(
          createSessionWithLedger(request, vercelContext(doStub), CREATE_OPTIONS)
        ).resolves.toMatchObject({ cloudAgentSessionId: WORKSPACE_SESSION_ID });
        expect(createdMetadata(doStub)?.workspace).toMatchObject({
          sandboxAllocation: 'vercel-small',
          sandboxProvider: 'vercel',
          egressMode: 'allowlist',
          egressAllowlist: ['example.com'],
        });
      });
    });

    it('rejects network secrets for an unpinned V1 environment with a Vercel owner default', async () => {
      const doStub = makeDoStub();
      const ctx = selectedContext(doStub);
      ctx.env.BYOC_VERCEL_IDS = orgId;
      fetchByocVercelEnrollmentMock.mockResolvedValue({ setupStatus: 'ready' });
      getSandboxAllocationCandidatesMock.mockResolvedValueOnce({
        contextAllocation: 'vercel-small',
      });
      getPgDbMock.mockReturnValue(makeDb([[{ id: 'member' }], []]));

      await expect(
        createSessionWithLedger(
          {
            ...environmentRequest(v1Environment),
            profile: {
              resolved: {
                networkSecrets: {
                  SERVICE_TOKEN: {
                    allowedHosts: ['api.example.com'],
                    locations: ['header'],
                    envelope: {
                      encryptedData: 'abc',
                      encryptedDEK: 'def',
                      algorithm: 'rsa-aes-256-gcm',
                      version: 1,
                    },
                  },
                },
              },
            },
          },
          ctx,
          { ...CREATE_OPTIONS, resolveSavedAllocationBeforeAdmission: true }
        )
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'Network secrets require a Cloudflare or AWS EC2 sandbox',
      });
      expect(settleOptions(0)?.outboxEvent).toMatchObject({ properties: { outcome: 'failed' } });
      expect(createCliSessionMock).not.toHaveBeenCalled();
      expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    });

    it('skips a retired shared owner default for a V1 environment', async () => {
      getSandboxAllocationCandidatesMock.mockResolvedValue({
        contextAllocation: 'cloudflare-shared',
      });
      const doStub = makeDoStub();

      await expect(
        runCreate(selectedContext(doStub), environmentRequest(v1Environment))
      ).resolves.toMatchObject({ cloudAgentSessionId: WORKSPACE_SESSION_ID });
      expect(createdMetadata(doStub)?.workspace).toMatchObject({
        sandboxAllocation: 'cloudflare-containers-standard-3',
        sandboxProvider: 'cloudflare-containers',
        sandboxKind: 'isolated',
      });
    });

    it('rejects the retired explicit shared sandbox even for a V1 environment', async () => {
      const doStub = makeDoStub();

      await expect(
        runCreate(selectedContext(doStub), environmentRequest(v1Environment, 'cloudflare-shared'))
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining('has been retired'),
      });
      expect(admitOperationMock).not.toHaveBeenCalled();
      expectNoAllocation(doStub);
    });
  });

  describe('explicit Vercel allocation and the runtime base', () => {
    function vercelCreate(createdOnPlatform?: string) {
      return makeRequest({
        repository: { type: 'github', repo: 'acme/repo' },
        runtime: { sandboxAllocation: 'vercel-small' },
        options: {
          kilocodeOrganizationId: orgId,
          operationKey: OPERATION_KEY,
          ...(createdOnPlatform ? { createdOnPlatform } : {}),
        },
      });
    }
    function enrolledContext(doStub: ReturnType<typeof makeDoStub>, runtimeDigest?: string | null) {
      const ctx = selectedContext(doStub);
      ctx.env.BYOC_VERCEL_IDS = orgId;
      fetchByocVercelEnrollmentMock.mockResolvedValueOnce({
        organizationId: orgId,
        credentialId: 'f47ac10b-58cc-4372-a567-0e02b2c3d481',
        setupStatus: 'ready',
        ...(runtimeDigest === undefined ? {} : { runtimeDigest }),
      });
      return ctx;
    }

    it.each([
      ['an older base digest', 'downloaded-base-v1:older'],
      ['no stored digest', null],
      ['an older web response', undefined],
    ] as const)(
      'fails a security-remediation create on %s with the upgrade reason',
      async (_name, runtimeDigest) => {
        const doStub = makeDoStub();
        const ctx = enrolledContext(doStub, runtimeDigest);

        await expect(runCreate(ctx, vercelCreate('security-remediation'))).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message: VERCEL_RUNTIME_UPGRADE_REASON,
        });
        expect(fetchByocVercelEnrollmentMock).toHaveBeenCalledOnce();
        // The row was admitted, so it settles failed and does not leave the create hanging.
        expect(admitOperationMock).toHaveBeenCalledOnce();
        expect(settleOperationMock).toHaveBeenCalledOnce();
        expect(settleOptions(0)?.outboxEvent).toMatchObject({
          properties: { outcome: 'failed' },
        });
        expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
        expect(doStub.registerSessionFromMetadata).not.toHaveBeenCalled();
        expect(createCliSessionMock).not.toHaveBeenCalled();
      }
    );

    it('starts a security-remediation create on the current base', async () => {
      const doStub = makeDoStub();
      const ctx = enrolledContext(doStub, await vercelRuntimeBaseDigest());

      await runCreate(ctx, vercelCreate('security-remediation'));

      expect(createdMetadata(doStub)?.workspace).toMatchObject({
        sandboxProvider: 'vercel',
        sandboxAllocation: 'vercel-small',
      });
    });

    it('starts a normal create on an older base', async () => {
      const doStub = makeDoStub();
      const ctx = enrolledContext(doStub, 'downloaded-base-v1:older');

      await runCreate(ctx, vercelCreate());

      expect(createdMetadata(doStub)?.workspace).toMatchObject({
        sandboxProvider: 'vercel',
        sandboxAllocation: 'vercel-small',
      });
    });
  });

  it('replays a settled create of a now-unavailable Vercel GitLab allocation', async () => {
    // The early availability check lets a matching historical retry through, and a
    // settled create replays without allocating or reading settings again.
    const request = makeRequest({
      repository: { type: 'gitlab', url: 'https://gitlab.com/acme/repo.git' },
      runtime: { sandboxAllocation: 'vercel-small' },
      options: { kilocodeOrganizationId: orgId, operationKey: OPERATION_KEY },
    });
    const row = makeLedgerRow({
      organization_id: orgId,
      status: 'completed',
      canonical_result: {
        cloudAgentSessionId: WORKSPACE_SESSION_ID,
        kiloSessionId: KILO_SESSION_ID,
        sandboxAllocation: 'vercel-small',
        [SESSION_CREATE_WORKTREE_ENABLED_KEY]: true,
        [SESSION_CREATE_FINALIZATION_VERSION_KEY]: 2,
        [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: await sessionCreateIntentFingerprint(request),
      },
    });
    const doStub = makeDoStub();
    const ctx = selectedContext(doStub);
    getPgDbMock.mockReturnValue(makeDb([[{ id: 'member' }], [row]]));
    admitOperationMock.mockResolvedValue({ admission: 'duplicate_settled', row });

    await expect(runCreate(ctx, request)).resolves.toMatchObject({
      cloudAgentSessionId: WORKSPACE_SESSION_ID,
      replayed: true,
    });
    expect(getSandboxAllocationCandidatesMock).not.toHaveBeenCalled();
    expectNoAllocation(doStub);
  });

  it('rejects a retry that changes an omitted allocation to an explicit unavailable one', async () => {
    const original = makeRequest({
      repository: { type: 'gitlab', url: 'https://gitlab.com/acme/repo.git' },
      options: { kilocodeOrganizationId: orgId, operationKey: OPERATION_KEY },
    });
    const row = makeLedgerRow({
      organization_id: orgId,
      canonical_result: {
        [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: await sessionCreateIntentFingerprint(original),
      },
    });
    const retry = {
      ...original,
      runtime: { sandboxAllocation: 'vercel-small' as const },
    };
    const doStub = makeDoStub();
    const ctx = selectedContext(doStub);
    getPgDbMock.mockReturnValue(makeDb([[{ id: 'member' }], [row]]));
    admitOperationMock.mockResolvedValue({ admission: 'takeover', row });

    await expect(runCreate(ctx, retry)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'session_creation_failed',
    });
    expect(admitOperationMock).not.toHaveBeenCalled();
    expectNoAllocation(doStub);
  });

  it('pins a settings-resolved choice without re-reading settings', async () => {
    // The saved default now resolves to a different value; a recorded choice
    // from the original omitted-input request must be restored untouched.
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      contextAllocation: 'cloudflare-shared',
    });
    const request = makeRequest({
      repository: { type: 'github', repo: 'acme/repo' },
      options: { kilocodeOrganizationId: orgId, operationKey: OPERATION_KEY },
    });
    const row = makeLedgerRow({
      organization_id: orgId,
      canonical_result: {
        sandboxAllocation: 'cloudflare-single',
        [SESSION_CREATE_SAVED_ALLOCATION_KEY]: 'cloudflare-single',
        [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: await sessionCreateIntentFingerprint(request),
      },
    });
    const doStub = makeDoStub();
    const ctx = selectedContext(doStub);
    getPgDbMock.mockReturnValue(
      makeDb([[{ id: 'member' }], [row], [{ email: 'test@example.com' }], [{ id: 'member' }]])
    );
    admitOperationMock.mockResolvedValue({ admission: 'takeover', row });

    await expect(runCreate(ctx, request)).resolves.toMatchObject({
      cloudAgentSessionId: WORKSPACE_SESSION_ID,
    });
    expect(getSandboxAllocationCandidatesMock).not.toHaveBeenCalled();
    const metadata = createdMetadata(doStub);
    // The pinned small sandbox runs on the native containers size.
    expect(metadata?.workspace?.sandboxAllocation).toBe('cloudflare-containers-standard-3');
    expect(metadata?.workspace?.sandboxId).toMatch(/^sbx-[0-9a-f]{48}$/);
  });

  it('rejects a pinned saved choice once the owner can no longer select a sandbox', async () => {
    const request = makeRequest({
      repository: { type: 'github', repo: 'acme/repo' },
      options: { kilocodeOrganizationId: orgId, operationKey: OPERATION_KEY },
    });
    const row = makeLedgerRow({
      organization_id: orgId,
      canonical_result: {
        sandboxAllocation: 'cloudflare-single',
        [SESSION_CREATE_SAVED_ALLOCATION_KEY]: 'cloudflare-single',
        [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: await sessionCreateIntentFingerprint(request),
      },
    });
    const doStub = makeDoStub();
    const ctx = selectedContext(doStub);
    ctx.env.SANDBOX_SELECTION_IDS = '';
    getPgDbMock.mockReturnValue(
      makeDb([[{ id: 'member' }], [row], [{ email: 'test@example.com' }], [{ id: 'member' }]])
    );
    admitOperationMock.mockResolvedValue({ admission: 'takeover', row });

    await expect(runCreate(ctx, request)).resolves.toMatchObject({
      cloudAgentSessionId: WORKSPACE_SESSION_ID,
    });
    expect(getSandboxAllocationCandidatesMock).not.toHaveBeenCalled();
    expect(createdMetadata(doStub)?.workspace?.sandboxAllocation).toBe(
      'cloudflare-containers-standard-3'
    );
  });

  it('does not read settings for a legacy fingerprint row without a choice', async () => {
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      contextAllocation: 'cloudflare-shared',
    });
    const request = makeRequest({
      repository: { type: 'github', repo: 'acme/repo' },
      options: { kilocodeOrganizationId: orgId, operationKey: OPERATION_KEY },
    });
    const row = makeLedgerRow({
      organization_id: orgId,
      canonical_result: {
        [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: await sessionCreateIntentFingerprint(request),
      },
    });
    const doStub = makeDoStub();
    const ctx = selectedContext(doStub);
    getPgDbMock.mockReturnValue(
      makeDb([[{ id: 'member' }], [row], [{ email: 'test@example.com' }], [{ id: 'member' }]])
    );
    admitOperationMock.mockResolvedValue({ admission: 'takeover', row });

    await expect(runCreate(ctx, request)).resolves.toMatchObject({
      cloudAgentSessionId: WORKSPACE_SESSION_ID,
    });
    expect(getSandboxAllocationCandidatesMock).not.toHaveBeenCalled();
    expect(createdMetadata(doStub)?.workspace?.sandboxAllocation).toBe(
      'cloudflare-containers-standard-3'
    );
  });

  it('admits a fresh create whose request pins a selectable allocation', async () => {
    const request = requestForPreset('cloudflare-single');
    const doStub = makeDoStub();
    admitOperationMock.mockImplementationOnce(
      async (_db: unknown, admitted: { initialCanonicalResult: Record<string, unknown> }) => ({
        admission: 'admitted' as const,
        row: makeLedgerRow({
          organization_id: orgId,
          canonical_result: admitted.initialCanonicalResult,
        }),
      })
    );

    await expect(runCreate(selectedContext(doStub), request)).resolves.toMatchObject({
      cloudAgentSessionId: WORKSPACE_SESSION_ID,
    });
    expect(admitOperationMock.mock.calls[0]?.[1]).toMatchObject({
      initialCanonicalResult: expect.objectContaining({ sandboxAllocation: 'cloudflare-single' }),
    });
    expect(createdMetadata(doStub)?.workspace?.sandboxAllocation).toBe(
      'cloudflare-containers-standard-3'
    );
  });

  it('records no environment in the ledger and registers the reference with branches', async () => {
    const request = requestForPreset('cloudflare-single');
    const repositoryOf = (repoFullName: string) => ({
      identity: { platform: 'github' as const, repoFullName },
      repoFullName,
      leaf: repoFullName.split('/')[1],
    });
    request.environment = {
      environmentId: '11111111-1111-4111-8111-111111111111',
      owner: { type: 'organization', id: orgId },
      configurationRevision: 2,
      repositories: [repositoryOf('acme/repo'), repositoryOf('acme/api')],
    };
    request.requestedEnvironment = {
      id: '11111111-1111-4111-8111-111111111111',
      repositories: [{ repoFullName: 'acme/api', branch: 'feature/api' }],
    };
    const doStub = makeDoStub();
    admitOperationMock.mockImplementationOnce(
      async (_db: unknown, admitted: { initialCanonicalResult: Record<string, unknown> }) => ({
        admission: 'admitted' as const,
        row: makeLedgerRow({
          organization_id: orgId,
          canonical_result: admitted.initialCanonicalResult,
        }),
      })
    );

    await runCreate(selectedContext(doStub), request);

    const admitted = admitOperationMock.mock.calls[0]?.[1] as {
      initialCanonicalResult: Record<string, unknown>;
    };
    expect(admitted.initialCanonicalResult).not.toHaveProperty('environment');
    const metadata = createdMetadata(doStub);
    expect(
      metadata?.environment?.repositories?.map(entry => [entry.repoFullName, entry.branch])
    ).toEqual([
      ['acme/repo', metadata?.workspace?.generatedBranchName],
      ['acme/api', 'feature/api'],
    ]);
  });

  it.each([
    { allocation: 'cloudflare-single' as const, pinned: true },
    { allocation: 'cloudflare-containers-standard-3' as const, pinned: true },
  ])('pins a requested $allocation at admission', async ({ allocation, pinned }) => {
    const request = requestForPreset(allocation);
    const doStub = makeDoStub();
    admitOperationMock.mockImplementationOnce(
      async (_db: unknown, admitted: { initialCanonicalResult: Record<string, unknown> }) => ({
        admission: 'admitted' as const,
        row: makeLedgerRow({
          organization_id: orgId,
          canonical_result: admitted.initialCanonicalResult,
        }),
      })
    );

    await expect(runCreate(selectedContext(doStub), request)).resolves.toMatchObject({
      cloudAgentSessionId: WORKSPACE_SESSION_ID,
    });
    const canonical = admitOperationMock.mock.calls[0]?.[1] as {
      initialCanonicalResult: Record<string, unknown>;
    };
    if (pinned) {
      expect(canonical.initialCanonicalResult).toMatchObject({ sandboxAllocation: allocation });
    } else {
      expect(canonical.initialCanonicalResult).not.toHaveProperty('sandboxAllocation');
    }
  });

  it('resolves the saved allocation for a fresh prepare create', async () => {
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      contextAllocation: 'cloudflare-shared',
    });
    const request = makeRequest({
      repository: { type: 'github', repo: 'acme/repo' },
      options: { kilocodeOrganizationId: orgId, operationKey: OPERATION_KEY },
    });
    const doStub = makeDoStub();
    admitOperationMock.mockImplementationOnce(
      async (_db: unknown, admitted: { initialCanonicalResult: Record<string, unknown> }) => ({
        admission: 'admitted' as const,
        row: makeLedgerRow({
          organization_id: orgId,
          canonical_result: admitted.initialCanonicalResult,
        }),
      })
    );

    await expect(runCreate(selectedContext(doStub), request)).resolves.toMatchObject({
      cloudAgentSessionId: WORKSPACE_SESSION_ID,
    });
    expect(getSandboxAllocationCandidatesMock).toHaveBeenCalledOnce();
    expect(createdMetadata(doStub)?.workspace?.sandboxAllocation).toBe(
      'cloudflare-containers-standard-3'
    );
    expect(recordOperationProgressMock).toHaveBeenCalledWith(
      expect.anything(),
      ROW_ID,
      expect.objectContaining({ sandboxAllocation: 'cloudflare-containers-standard-3' })
    );
    expect(recordOperationProgressMock.mock.calls[0]?.[2]).not.toHaveProperty(
      SESSION_CREATE_SAVED_ALLOCATION_KEY
    );
  });

  it('settles a fresh create when saved-size billing lookup fails after admission', async () => {
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      contextAllocation: 'cloudflare-containers-standard-4',
    });
    const doStub = makeDoStub();
    const ctx = selectedContext(doStub);
    ctx.env.SANDBOX_SELECTION_IDS = '';
    ctx.env.CONTAINER_USAGE_METER.getBillingMode = vi
      .fn()
      .mockRejectedValue(new Error('unavailable'));
    const request = makeRequest({
      repository: { type: 'github', repo: 'acme/repo' },
      options: { kilocodeOrganizationId: orgId, operationKey: OPERATION_KEY },
    });

    await expect(runCreate(ctx, request)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Could not check compute billing eligibility. Try again shortly.',
    });
    expect(admitOperationMock).toHaveBeenCalledOnce();
    expect(settleOperationMock).toHaveBeenCalledOnce();
    expect(settleOptions(0)).toMatchObject({
      rowId: ROW_ID,
      status: 'failed',
      outboxEvent: { properties: { outcome: 'failed', failure_stage: 'sandbox' } },
    });
    expectNoAllocation(doStub);
  });

  it('settles the delivered initial message so a replay reports the same delivery', async () => {
    const request = requestForPreset('cloudflare-single');
    const doStub = makeDoStub({
      createSessionWithInitialAdmission: vi.fn().mockResolvedValue({
        success: true,
        outcome: 'queued',
        messageId: INITIAL_MESSAGE_ID,
        compatibilityDelivery: 'sent',
      } satisfies SessionMessageAdmissionResult),
    });

    await createSessionWithLedger(request, selectedContext(doStub), {
      ...CREATE_OPTIONS,
      includeInitialMessage: true,
    });

    expect(settleOptions(0)?.canonicalResult).toMatchObject({
      initialMessageId: INITIAL_MESSAGE_ID,
      delivery: 'sent',
    });
  });

  it('ignores saved settings for a code review and uses a neutral sandbox key', async () => {
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      contextAllocation: 'cloudflare-single',
    });
    const doStub = makeDoStub();
    const ctx = selectedContext(doStub);
    const request = makeRequest({
      repository: { type: 'github', repo: 'acme/repo' },
      options: { kilocodeOrganizationId: orgId, operationKey: OPERATION_KEY },
    });

    const result = await createSessionWithLedger(request, ctx, {
      ...CREATE_OPTIONS,
      billingOrigin: 'code-review',
    });

    expect(result).toMatchObject({ cloudAgentSessionId: WORKSPACE_SESSION_ID });
    expect(getSandboxAllocationCandidatesMock).not.toHaveBeenCalled();
    const metadata = createdMetadata(doStub);
    expect(metadata?.workspace?.sandboxAllocation).toBeUndefined();
    expect(metadata?.workspace?.sandboxId).toMatch(/^sbx-[0-9a-f]{48}$/);
  });
});

describe('sessionCreateIntentFingerprint', () => {
  it('distinguishes the stack parent, base branch, and resolved base commit', async () => {
    const repository = {
      type: 'github' as const,
      repo: 'acme/repo',
      baseBranch: 'feature/parent',
      baseSha: 'a'.repeat(40),
    };
    const base = makeRequest({ parentWorktreeId: 'worktree_parent', repository });
    const fingerprint = await sessionCreateIntentFingerprint(base);
    const alternatives: SessionCreateRequest[] = [
      { ...base, parentWorktreeId: 'worktree_other' },
      { ...base, repository: { ...repository, baseBranch: 'feature/other' } },
      { ...base, repository: { ...repository, baseSha: 'b'.repeat(40) } },
    ];
    for (const changed of alternatives) {
      expect(await sessionCreateIntentFingerprint(changed)).not.toBe(fingerprint);
    }
  });
  it('changes when resolved runtime instructions change', async () => {
    const base = makeRequest({
      profile: { resolved: { runtimeInstructions: [{ name: 'repo-rules', content: 'v1' }] } },
    });
    const changed = makeRequest({
      profile: { resolved: { runtimeInstructions: [{ name: 'repo-rules', content: 'v2' }] } },
    });

    expect(await sessionCreateIntentFingerprint(base)).not.toBe(
      await sessionCreateIntentFingerprint(changed)
    );
  });
});

describe('createSessionWithLedger admission ladder', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    admitOperationMock.mockReset();
    fetchByocVercelEnrollmentMock.mockReset();
    fetchByocVercelEnrollmentForUserMock.mockReset();
    const actualPlacement =
      await vi.importActual<typeof SandboxPlacementModule>('../sandbox-placement.js');
    selectControlPlaneSandboxMock.mockReset();
    selectControlPlaneSandboxMock.mockImplementation(actualPlacement.selectControlPlaneSandbox);
    getPgDbMock.mockReturnValue(makeDb([[{ email: 'test@example.com' }]]));
    generateSessionIdMock.mockReturnValue(SANDBOX_SESSION_ID);
    generateKiloSessionIdMock.mockReturnValue(KILO_SESSION_ID);
    admitOperationMock.mockResolvedValue({
      admission: 'admitted',
      row: makeLedgerRow({}),
    });
    settleOperationMock.mockResolvedValue({ settled: true });
    markReconcilePendingMock.mockResolvedValue({});
    recordOperationProgressMock.mockResolvedValue(undefined);
  });

  it('admits with the operation identity and settles completed with canonical IDs', async () => {
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    const result = await runCreate(ctx);

    expect(admitOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        userId: USER_ID,
        domain: 'session',
        intent: 'create_cloud',
        operationKey: OPERATION_KEY,
        taxonomy: 'safe-retry',
        leaseSeconds: 120,
        initialCanonicalResult: expect.objectContaining({
          [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: expect.any(String),
        }),
      })
    );
    expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledTimes(1);
    expect(createdMetadata(doStub)).toMatchObject(
      expect.objectContaining({
        identity: expect.objectContaining({
          sessionId: SANDBOX_SESSION_ID,
          userId: USER_ID,
        }),
        workspace: expect.objectContaining({ sandboxId: expect.any(String) }),
        initialMessage: expect.objectContaining({
          id: INITIAL_MESSAGE_ID,
          prompt: 'Build the feature',
        }),
      })
    );
    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        rowId: ROW_ID,
        status: 'completed',
        outcomeCode: 'ok',
        canonicalResult: expect.objectContaining({
          cloudAgentSessionId: SANDBOX_SESSION_ID,
          kiloSessionId: KILO_SESSION_ID,
        }),
      })
    );
    expect(settleOptions(0)?.outboxEvent).toMatchObject({
      eventName: 'session_create_settled',
      distinctId: 'test@example.com',
      properties: {
        outcome: 'completed',
        admission: 'new',
        in_organization: false,
      },
    });
    expect(result).toEqual({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
    });
  });

  describe('workspace containment', () => {
    it.each([
      {
        repository: { type: 'github', repo: 'acme/repo' },
        expected: { github: true, gitlab: false, bitbucket: false, kilocode: true },
      },
      {
        repository: { type: 'gitlab', url: 'https://gitlab.com/acme/repo.git' },
        expected: { github: false, gitlab: true, bitbucket: false, kilocode: true },
      },
      {
        repository: {
          type: 'bitbucket',
          url: 'https://bitbucket.org/acme/repo.git',
          workspaceUuid: '123e4567-e89b-12d3-a456-426614174000',
          repositoryUuid: '123e4567-e89b-12d3-a456-426614174001',
        },
        expected: { github: false, gitlab: false, bitbucket: true, kilocode: true },
      },
      {
        repository: { type: 'git', url: 'https://example.com/acme/repo.git' },
        expected: { github: false, gitlab: false, bitbucket: false, kilocode: true },
      },
    ] as const)(
      'derives $repository.type containment from the allocated workspace ID',
      async ({ repository, expected }) => {
        generateSessionIdMock.mockReturnValue(WORKSPACE_SESSION_ID);
        const doStub = makeDoStub();
        const ctx = makeContext(doStub);
        await runCreate(ctx, makeRequest({ repository }));

        expect(createdMetadata(doStub)).toMatchObject(
          expect.objectContaining({
            identity: expect.objectContaining({ sessionId: WORKSPACE_SESSION_ID }),
            workspace: expect.objectContaining({
              credentialContainment: expected,
            }),
          })
        );
      }
    );
  });

  it('routes and persists a larger containers allocation for an enrolled organization', async () => {
    const orgId = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';
    generateSessionIdMock.mockReturnValue(WORKSPACE_SESSION_ID);
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);
    ctx.env.SANDBOX_SELECTION_IDS = orgId;
    getPgDbMock.mockReturnValue(
      makeDb([[{ id: 'member' }], [{ id: 'member' }], [{ email: 'test@example.com' }]])
    );
    admitOperationMock.mockResolvedValueOnce({
      admission: 'admitted',
      row: makeLedgerRow({ organization_id: orgId }),
    });

    await runCreate(
      ctx,
      makeRequest({
        runtime: { sandboxAllocation: 'cloudflare-containers-standard-4' },
        options: {
          operationKey: OPERATION_KEY,
          createdOnPlatform: 'cli',
          kilocodeOrganizationId: orgId,
        },
      })
    );

    expect(selectControlPlaneSandboxMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: WORKSPACE_SESSION_ID,
        orgId,
        sandboxAllocation: 'cloudflare-containers-standard-4',
        requestedAllocation: 'cloudflare-containers-standard-4',
      })
    );
    expect(createdMetadata(doStub)).toMatchObject(
      expect.objectContaining({
        identity: expect.objectContaining({ orgId, createdOnPlatform: 'cli' }),
        workspace: expect.objectContaining({
          sandboxId: expect.any(String),
          sandboxAllocation: 'cloudflare-containers-standard-4',
          sandboxKind: 'isolated',
          sandboxProvider: 'cloudflare-containers',
        }),
      })
    );
  });

  it('replays a settled organization containers allocation', async () => {
    const orgId = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';
    const input = makeRequest({
      runtime: { sandboxAllocation: 'cloudflare-containers-standard-4' },
      options: {
        operationKey: OPERATION_KEY,
        createdOnPlatform: 'cli',
        kilocodeOrganizationId: orgId,
      },
    });
    const row = makeLedgerRow({
      organization_id: orgId,
      status: 'completed',
      outcome_code: 'ok',
      canonical_result: {
        cloudAgentSessionId: SANDBOX_SESSION_ID,
        kiloSessionId: KILO_SESSION_ID,
        initialMessageId: INITIAL_MESSAGE_ID,
        sandboxAllocation: 'cloudflare-containers-standard-4',
        [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: await sessionCreateIntentFingerprint(input),
      },
    });
    const doStub = makeDoStub();
    getPgDbMock.mockReturnValue(makeDb([[{ id: 'member' }], [row]]));
    admitOperationMock.mockResolvedValueOnce({ admission: 'duplicate_settled', row });
    await expect(runCreate(makeContext(doStub), input)).resolves.toMatchObject({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      replayed: true,
    });
    expect(createCliSessionMock).not.toHaveBeenCalled();
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
  });

  it.each([
    'admitted',
    'duplicate_settled',
    'duplicate_in_flight',
    'duplicate_reconcile_in_progress',
    'takeover',
    'duplicate_reconcile_pending',
  ] as const)(
    'rejects a sibling-intent collision before handling %s admission',
    async admission => {
      admitOperationMock.mockResolvedValueOnce({
        admission,
        row: makeLedgerRow({ intent: 'create_worktree_chat', resource_key: WORKTREE_ID }),
      });
      const doStub = makeDoStub();

      await expect(runCreate(makeContext(doStub))).rejects.toMatchObject({
        code: 'CONFLICT',
        message: 'operation_key_reuse_mismatch',
      });

      expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
      expect(doStub.getMetadata).not.toHaveBeenCalled();
      expect(doStub.getMessageResult).not.toHaveBeenCalled();
      expect(createCliSessionMock).not.toHaveBeenCalled();
      expect(recordOperationProgressMock).not.toHaveBeenCalled();
      expect(settleOperationMock).not.toHaveBeenCalled();
    }
  );

  it('refuses an admission stored in another organization scope without any effect', async () => {
    admitOperationMock.mockResolvedValueOnce({ admission: 'organization_mismatch' });
    const doStub = makeDoStub();

    await expect(runCreate(makeContext(doStub))).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'operation_key_reuse_mismatch',
    });

    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(doStub.getMetadata).not.toHaveBeenCalled();
    expect(doStub.getMessageResult).not.toHaveBeenCalled();
    expect(createCliSessionMock).not.toHaveBeenCalled();
    expect(recordOperationProgressMock).not.toHaveBeenCalled();
    expect(settleOperationMock).not.toHaveBeenCalled();
  });

  it.each([
    { autoCommit: true, condenseOnComplete: true },
    { autoCommit: false, condenseOnComplete: true },
    { condenseOnComplete: true },
    {},
    undefined,
  ])(
    'derives the first browser worktree while preserving requested finalization %j',
    async finalization => {
      const doStub = makeDoStub();
      const ctx = makeContext(doStub);
      generateSessionIdMock.mockReturnValue(WORKSPACE_SESSION_ID);
      selectControlPlaneSandboxMock.mockResolvedValueOnce(PLACED_SANDBOX_DECISION);
      const request = makeRequest({
        repository: { type: 'github', repo: 'acme/repo', branch: 'main' },
        finalization,
        options: {
          operationKey: OPERATION_KEY,
          createdOnPlatform: 'cloud-agent-web',
          clientProvenance: 'browser',
        },
      });

      const result = await runCreate(ctx, request);
      expect(result.worktreeId).toBe(WORKTREE_ID);

      expect(createCliSessionMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          sessionId: KILO_SESSION_ID,
          cloudAgentSessionId: WORKSPACE_SESSION_ID,
          kiloUserId: USER_ID,
          createdOnPlatform: 'cloud-agent-web',
          gitUrl: 'https://github.com/acme/repo',
          gitBranch: 'main',
          cloudAgentWorktreeId: WORKTREE_ID,
          cloudAgentWorktreeLocation: {
            sandboxId: PLACED_SANDBOX_ID,
            provider: 'cloudflare-containers',
          },
        })
      );
      expect(createdMetadata(doStub)).toMatchObject(
        expect.objectContaining({
          repository: expect.objectContaining({ upstreamBranch: 'main' }),
          finalization,
          workspace: expect.objectContaining({
            worktreeId: WORKTREE_ID,
            branchName: 'main',
            workspacePath: `/workspace/${USER_ID}/worktrees/${WORKTREE_ID}`,
            sandboxId: PLACED_SANDBOX_ID,
            sandboxKind: PLACED_SANDBOX_DECISION.sandboxKind,
            sandboxProvider: 'cloudflare-containers',
            sandboxAllocation: 'cloudflare-containers-standard-3',
          }),
        })
      );
      expect(recordOperationProgressMock).toHaveBeenNthCalledWith(
        1,
        expect.any(Object),
        ROW_ID,
        expect.objectContaining({
          cloudAgentSessionId: WORKSPACE_SESSION_ID,
          [SESSION_CREATE_WORKTREE_ENABLED_KEY]: true,
          [SESSION_CREATE_FINALIZATION_VERSION_KEY]: 2,
          createIntentFingerprint: await sessionCreateIntentFingerprint(request),
        })
      );
      expect(result).toEqual({
        cloudAgentSessionId: WORKSPACE_SESSION_ID,
        kiloSessionId: KILO_SESSION_ID,
        worktreeId: WORKTREE_ID,
      });
    }
  );

  it('rejects malformed persisted worktree decisions without allocating', async () => {
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: makeLedgerRow({
        status: 'reconcile_pending',
        canonical_result: {
          cloudAgentSessionId: WORKSPACE_SESSION_ID,
          kiloSessionId: KILO_SESSION_ID,
          [SESSION_CREATE_WORKTREE_ENABLED_KEY]: 'true',
        },
      }),
    });
    const doStub = makeDoStub();

    await expect(runCreate(makeContext(doStub))).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'creation_in_progress',
    });

    expect(generateSessionIdMock).not.toHaveBeenCalled();
    expect(createCliSessionMock).not.toHaveBeenCalled();
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
  });

  it.each([
    { worktreeEnabled: undefined, autoCommit: true },
    { worktreeEnabled: undefined, autoCommit: undefined },
    { worktreeEnabled: true, autoCommit: true },
    { worktreeEnabled: true, autoCommit: undefined },
    { worktreeEnabled: false, autoCommit: true },
  ])(
    'replays legacy worktreeEnabled=$worktreeEnabled autoCommit=$autoCommit',
    async ({ worktreeEnabled, autoCommit }) => {
      const request = makeRequest({
        finalization: { autoCommit },
        options: {
          operationKey: OPERATION_KEY,
          createdOnPlatform: 'cloud-agent-web',
          clientProvenance: 'browser',
        },
      });
      const effectiveRequest =
        worktreeEnabled === false ? request : { ...request, finalization: { autoCommit: false } };
      admitOperationMock.mockResolvedValue({
        admission: 'duplicate_settled',
        row: makeLedgerRow({
          status: 'completed',
          canonical_result: {
            cloudAgentSessionId: WORKSPACE_SESSION_ID,
            kiloSessionId: KILO_SESSION_ID,
            ...(worktreeEnabled !== undefined
              ? { [SESSION_CREATE_WORKTREE_ENABLED_KEY]: worktreeEnabled }
              : {}),
            [SESSION_CREATE_INTENT_FINGERPRINT_KEY]:
              await sessionCreateIntentFingerprint(effectiveRequest),
          },
        }),
      });
      const doStub = makeDoStub();
      const ctx = makeContext(doStub);

      await expect(runCreate(ctx, request)).resolves.toEqual({
        cloudAgentSessionId: WORKSPACE_SESSION_ID,
        kiloSessionId: KILO_SESSION_ID,
        replayed: true,
        ...(worktreeEnabled === true ? { worktreeId: WORKTREE_ID } : {}),
      });
      expect(recordOperationProgressMock).not.toHaveBeenCalled();
      expect(settleOperationMock).not.toHaveBeenCalled();
      expect(createCliSessionMock).not.toHaveBeenCalled();
      expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    }
  );

  it('keeps organization worktrees scoped to arbitrary OAuth owner IDs', async () => {
    const organizationId = '33c8c114-791f-463c-9f7f-fe74b284cfcf';
    const userId = 'oauth/google:1234';
    admitOperationMock.mockResolvedValueOnce({
      admission: 'admitted',
      row: makeLedgerRow({ kilo_user_id: userId, organization_id: organizationId }),
    });
    const doStub = makeDoStub();
    const ctx = { ...makeContext(doStub), userId };
    generateSessionIdMock.mockReturnValue(WORKSPACE_SESSION_ID);

    await runCreate(
      ctx,
      makeRequest({
        finalization: { autoCommit: true },
        options: {
          operationKey: OPERATION_KEY,
          kilocodeOrganizationId: organizationId,
          createdOnPlatform: 'cloud-agent-web',
          clientProvenance: 'browser',
        },
      })
    );

    expect(createdMetadata(doStub)).toMatchObject(
      expect.objectContaining({
        identity: expect.objectContaining({ userId, orgId: organizationId }),
        workspace: expect.objectContaining({
          worktreeId: WORKTREE_ID,
          workspacePath: `/workspace/${organizationId}/oauth-google-1234/worktrees/${WORKTREE_ID}`,
        }),
        finalization: { autoCommit: true },
      })
    );
  });

  it.each([
    ['missing platform', undefined, undefined],
    ['code-review origin', undefined, 'code-review'],
  ] as const)(
    'routes %s creates to workspace_ sessions',
    async (_label, clientProvenance, createdOnPlatform) => {
      const doStub = makeDoStub();
      const ctx = makeContext(doStub);

      await runCreate(
        ctx,
        makeRequest({
          options: { operationKey: OPERATION_KEY, createdOnPlatform, clientProvenance },
        })
      );

      expect(generateSessionIdMock).toHaveBeenCalledWith();
      expect(createdMetadata(doStub)).toMatchObject(
        expect.objectContaining({
          identity: expect.objectContaining({ sessionId: SANDBOX_SESSION_ID }),
        })
      );
    }
  );

  it.each([
    ['scheduled origin', 'scheduled'],
    ['integration origin', 'slack'],
    ['webhook origin', 'webhook'],
  ] as const)('routes %s creates to workspace_ sessions', async (_label, createdOnPlatform) => {
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);
    generateSessionIdMock.mockReturnValue(WORKSPACE_SESSION_ID);

    await runCreate(
      ctx,
      makeRequest({
        options: { operationKey: OPERATION_KEY, createdOnPlatform, clientProvenance: 'browser' },
      })
    );

    expect(generateSessionIdMock).toHaveBeenCalledWith();
    expect(createdMetadata(doStub)).toMatchObject(
      expect.objectContaining({
        identity: expect.objectContaining({ sessionId: WORKSPACE_SESSION_ID }),
      })
    );
  });

  it.each([
    ['missing provenance', undefined, 'cloud-agent-web'],
    ['mobile provenance', 'mobile', 'cloud-agent-web'],
    ['automation origin', 'browser', 'scheduled'],
    ['integration origin', 'browser', 'slack'],
  ] as const)(
    'leaves %s control-plane sessions ungrouped with their requested auto-commit',
    async (_label, clientProvenance, createdOnPlatform) => {
      const doStub = makeDoStub();
      const ctx = makeContext(doStub);
      generateSessionIdMock.mockReturnValue(WORKSPACE_SESSION_ID);

      await runCreate(
        ctx,
        makeRequest({
          finalization: { autoCommit: true },
          options: { operationKey: OPERATION_KEY, createdOnPlatform, clientProvenance },
        })
      );

      expect(createdMetadata(doStub)).toMatchObject(
        expect.objectContaining({
          finalization: { autoCommit: true },
          workspace: expect.not.objectContaining({
            worktreeId: expect.anything(),
            workspacePath: expect.anything(),
          }),
        })
      );
    }
  );

  it.each([['bot identity', undefined, 'bot_123']] as const)(
    'leaves %s browser sessions ungrouped with their requested auto-commit',
    async (_label, runtime, botId) => {
      const doStub = makeDoStub();
      const ctx = { ...modernContext(makeContext(doStub)), botId };
      generateSessionIdMock.mockReturnValue(WORKSPACE_SESSION_ID);

      await runCreate(
        ctx,
        makeRequest({
          runtime,
          finalization: { autoCommit: true },
          options: {
            operationKey: OPERATION_KEY,
            createdOnPlatform: 'cloud-agent-web',
            clientProvenance: 'browser',
          },
        })
      );

      expect(createdMetadata(doStub)).toMatchObject(
        expect.objectContaining({
          finalization: { autoCommit: true },
          allowSubagentSessions: false,
          workspace: expect.not.objectContaining({ worktreeId: expect.anything() }),
        })
      );
    }
  );

  it('does not group browser requests without a stable request operation key', async () => {
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);
    generateSessionIdMock.mockReturnValue(WORKSPACE_SESSION_ID);

    await runCreate(
      ctx,
      makeRequest({
        finalization: { autoCommit: true },
        options: { createdOnPlatform: 'cloud-agent-web', clientProvenance: 'browser' },
      })
    );

    expect(createdMetadata(doStub)).toMatchObject(
      expect.objectContaining({ finalization: { autoCommit: true } })
    );
  });

  it('groups browser requests with an operation key', async () => {
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    await runCreate(
      ctx,
      makeRequest({
        finalization: { autoCommit: true },
        options: {
          operationKey: OPERATION_KEY,
          createdOnPlatform: 'cloud-agent-web',
          clientProvenance: 'browser',
        },
      })
    );

    expect(createdMetadata(doStub)).toMatchObject(
      expect.objectContaining({
        finalization: { autoCommit: true },
        workspace: expect.objectContaining({
          worktreeId: `worktree_${SANDBOX_SESSION_ID.slice('workspace_'.length)}`,
        }),
      })
    );
  });

  it.each([
    [
      'ready',
      (organizationId: string) =>
        fetchByocVercelEnrollmentMock.mockResolvedValue({
          organizationId,
          credentialId: 'f47ac10b-58cc-4372-a567-0e02b2c3d4aa',
          setupStatus: 'ready',
        }),
    ],
    [
      'missing',
      (_organizationId: string) =>
        fetchByocVercelEnrollmentMock.mockRejectedValue(
          new ByocCredentialMissingError('f47ac10b-58cc-4372-a567-0e02b2c3d4ab')
        ),
    ],
    [
      'failing',
      (_organizationId: string) =>
        fetchByocVercelEnrollmentMock.mockRejectedValue(
          new Error('credential service unavailable')
        ),
    ],
  ] as const)(
    'never reads %s BYOC credentials for the Cloudflare default',
    async (_state, configureCredentials) => {
      const organizationId = 'f47ac10b-58cc-4372-a567-0e02b2c3d4ac';
      const doStub = makeDoStub();
      const ctx = makeContext(doStub);
      Object.assign(ctx.env, {
        BYOC_VERCEL_IDS: organizationId,
        SANDBOX_SELECTION_IDS: organizationId,
      });
      getPgDbMock.mockReturnValue(
        makeDb([[{ id: 'member' }], [{ id: 'member' }], [{ email: 'test@example.com' }]])
      );
      admitOperationMock.mockResolvedValue({
        admission: 'admitted',
        row: makeLedgerRow({ organization_id: organizationId }),
      });
      configureCredentials(organizationId);

      await runCreate(
        ctx,
        makeRequest({
          options: { operationKey: OPERATION_KEY, kilocodeOrganizationId: organizationId },
        })
      );

      expect(fetchByocVercelEnrollmentMock).not.toHaveBeenCalled();
      expect(fetchByocVercelEnrollmentForUserMock).not.toHaveBeenCalled();
      expect(createdMetadata(doStub)).toMatchObject(
        expect.objectContaining({
          workspace: expect.objectContaining({
            sandboxProvider: 'cloudflare-containers',
            sandboxAllocation: 'cloudflare-containers-standard-3',
          }),
        })
      );
    }
  );

  it.each([
    [
      'ready',
      (organizationId: string) =>
        fetchByocVercelEnrollmentMock.mockResolvedValue({
          organizationId,
          credentialId: 'f47ac10b-58cc-4372-a567-0e02b2c3d4ad',
          setupStatus: 'ready',
        }),
    ],
    [
      'missing',
      (_organizationId: string) =>
        fetchByocVercelEnrollmentMock.mockRejectedValue(
          new ByocCredentialMissingError('f47ac10b-58cc-4372-a567-0e02b2c3d4ae')
        ),
    ],
    [
      'failing',
      (_organizationId: string) =>
        fetchByocVercelEnrollmentMock.mockRejectedValue(
          new Error('credential service unavailable')
        ),
    ],
  ] as const)(
    'never reads %s BYOC credentials for an explicit Cloudflare choice',
    async (_state, configureCredentials) => {
      const organizationId = 'f47ac10b-58cc-4372-a567-0e02b2c3d4af';
      const doStub = makeDoStub();
      const ctx = makeContext(doStub);
      Object.assign(ctx.env, {
        BYOC_VERCEL_IDS: organizationId,
        SANDBOX_SELECTION_IDS: organizationId,
      });
      getPgDbMock.mockReturnValue(
        makeDb([[{ id: 'member' }], [{ id: 'member' }], [{ email: 'test@example.com' }]])
      );
      admitOperationMock.mockResolvedValue({
        admission: 'admitted',
        row: makeLedgerRow({ organization_id: organizationId }),
      });
      configureCredentials(organizationId);

      await runCreate(
        ctx,
        makeRequest({
          runtime: { sandboxAllocation: 'cloudflare-single' },
          options: { operationKey: OPERATION_KEY, kilocodeOrganizationId: organizationId },
        })
      );

      expect(fetchByocVercelEnrollmentMock).not.toHaveBeenCalled();
      expect(fetchByocVercelEnrollmentForUserMock).not.toHaveBeenCalled();
      expect(createdMetadata(doStub)).toMatchObject(
        expect.objectContaining({
          workspace: expect.objectContaining({
            sandboxProvider: 'cloudflare-containers',
            sandboxAllocation: 'cloudflare-containers-standard-3',
          }),
        })
      );
    }
  );

  it.each([
    ['cloudflare-single', 'cloudflare-containers-standard-3', 'cloudflare-containers'],
    [
      'cloudflare-containers-standard-4',
      'cloudflare-containers-standard-4',
      'cloudflare-containers',
    ],
  ] as const)(
    'keeps an enrolled organization on the explicit Cloudflare allocation %s',
    async (sandboxAllocation, persistedAllocation, sandboxProvider) => {
      const organizationId = 'f47ac10b-58cc-4372-a567-0e02b2c3d480';
      const doStub = makeDoStub();
      const ctx = makeContext(doStub);
      Object.assign(ctx.env, {
        BYOC_VERCEL_IDS: organizationId,
        SANDBOX_SELECTION_IDS: organizationId,
        CONTROL_PLANE_IDS: '',
      });
      getPgDbMock.mockReturnValue(
        makeDb([[{ id: 'member' }], [{ id: 'member' }], [{ email: 'test@example.com' }]])
      );
      admitOperationMock.mockResolvedValue({
        admission: 'admitted',
        row: makeLedgerRow({ organization_id: organizationId }),
      });
      fetchByocVercelEnrollmentMock.mockRejectedValue(
        new Error('Vercel credentials must not be consulted for an explicit Cloudflare choice')
      );

      await runCreate(
        ctx,
        makeRequest({
          runtime: { sandboxAllocation },
          options: {
            operationKey: OPERATION_KEY,
            kilocodeOrganizationId: organizationId,
          },
        })
      );

      expect(fetchByocVercelEnrollmentMock).not.toHaveBeenCalled();
      expect(fetchByocVercelEnrollmentForUserMock).not.toHaveBeenCalled();
      expect(recordOperationProgressMock).toHaveBeenCalledWith(
        expect.anything(),
        ROW_ID,
        expect.objectContaining({
          sandboxProvider,
          sandboxProviderBinding: { kind: sandboxProvider },
        })
      );
      expect(createdMetadata(doStub)).toMatchObject(
        expect.objectContaining({
          workspace: expect.objectContaining({
            sandboxAllocation: persistedAllocation,
            sandboxProvider,
          }),
        })
      );
      expect(createCliSessionMock).toHaveBeenCalledOnce();
      expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledOnce();
    }
  );

  it.each([
    { type: 'gitlab', url: 'https://gitlab.com/acme/repo.git' },
    {
      type: 'bitbucket',
      url: 'https://bitbucket.org/acme/repo.git',
      workspaceUuid: 'f47ac10b-58cc-4372-a567-0e02b2c3d479',
      repositoryUuid: '6ba7b810-9dad-41d1-80b4-00c04fd430c8',
    },
    { type: 'git', url: 'https://example.com/acme/repo.git' },
  ] as const)('keeps an enrolled default on Cloudflare for $type', async repository => {
    const organizationId = 'f47ac10b-58cc-4372-a567-0e02b2c3d481';
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);
    Object.assign(ctx.env, {
      BYOC_VERCEL_IDS: organizationId,
      SANDBOX_SELECTION_IDS: organizationId,
    });
    getPgDbMock.mockReturnValue(
      makeDb([[{ id: 'member' }], [{ id: 'member' }], [{ email: 'test@example.com' }]])
    );
    admitOperationMock.mockResolvedValue({
      admission: 'admitted',
      row: makeLedgerRow({ organization_id: organizationId }),
    });
    fetchByocVercelEnrollmentMock.mockRejectedValue(
      new Error('Vercel credentials must not be consulted for the Cloudflare default')
    );

    await runCreate(
      ctx,
      makeRequest({
        repository,
        options: { operationKey: OPERATION_KEY, kilocodeOrganizationId: organizationId },
      })
    );

    expect(fetchByocVercelEnrollmentMock).not.toHaveBeenCalled();
    expect(fetchByocVercelEnrollmentForUserMock).not.toHaveBeenCalled();
    expect(createdMetadata(doStub)).toMatchObject(
      expect.objectContaining({
        workspace: expect.objectContaining({
          sandboxProvider: 'cloudflare-containers',
          sandboxAllocation: 'cloudflare-containers-standard-3',
        }),
      })
    );
    expect(createCliSessionMock).toHaveBeenCalledOnce();
  });

  it('keeps an enrolled default on Cloudflare for a security-remediation origin', async () => {
    const organizationId = 'f47ac10b-58cc-4372-a567-0e02b2c3d482';
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);
    Object.assign(ctx.env, {
      BYOC_VERCEL_IDS: organizationId,
      SANDBOX_SELECTION_IDS: organizationId,
    });
    getPgDbMock.mockReturnValue(
      makeDb([[{ id: 'member' }], [{ id: 'member' }], [{ email: 'test@example.com' }]])
    );
    admitOperationMock.mockResolvedValue({
      admission: 'admitted',
      row: makeLedgerRow({ organization_id: organizationId }),
    });
    fetchByocVercelEnrollmentMock.mockRejectedValue(
      new Error('Vercel credentials must not be consulted for the Cloudflare default')
    );

    await runCreate(
      ctx,
      makeRequest({
        options: {
          operationKey: OPERATION_KEY,
          kilocodeOrganizationId: organizationId,
          createdOnPlatform: 'security-remediation',
        },
      })
    );

    expect(fetchByocVercelEnrollmentMock).not.toHaveBeenCalled();
    expect(createdMetadata(doStub)).toMatchObject(
      expect.objectContaining({
        workspace: expect.objectContaining({ sandboxProvider: 'cloudflare-containers' }),
      })
    );
  });

  it('allocates an explicitly selected Vercel session on the control plane before recording session identity', async () => {
    const organizationId = 'f47ac10b-58cc-4372-a567-0e02b2c3d480';
    admitOperationMock.mockResolvedValueOnce({
      admission: 'admitted',
      row: makeLedgerRow({ organization_id: organizationId }),
    });
    const credentialId = 'f47ac10b-58cc-4372-a567-0e02b2c3d481';
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);
    const getControlSession = vi.spyOn(ctx.env.SANDBOX_SESSION, 'get');
    Object.assign(ctx.env, {
      BYOC_VERCEL_IDS: organizationId,
      SANDBOX_SELECTION_IDS: organizationId,
      CONTROL_PLANE_IDS: '',
    });
    getPgDbMock.mockReturnValue(
      makeDb([[{ id: 'member' }], [{ id: 'member' }], [{ email: 'test@example.com' }]])
    );
    generateSessionIdMock.mockReturnValueOnce(CONTROL_CLOUD_AGENT_SESSION_ID);
    selectControlPlaneSandboxMock.mockResolvedValueOnce({
      ...PLACED_SANDBOX_DECISION,
      provider: 'vercel',
    });
    fetchByocVercelEnrollmentMock.mockResolvedValue({
      organizationId,
      credentialId,
      setupStatus: 'ready',
    });

    const result = await runCreate(
      ctx,
      makeRequest({
        runtime: { sandboxAllocation: 'vercel-small' },
        options: { operationKey: OPERATION_KEY, kilocodeOrganizationId: organizationId },
      })
    );

    expect(generateSessionIdMock).toHaveBeenCalledWith();
    expect(recordOperationProgressMock).toHaveBeenNthCalledWith(1, expect.any(Object), ROW_ID, {
      cloudAgentSessionId: CONTROL_CLOUD_AGENT_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      generatedBranch: `kilo/${await generateBranchSlugFromSeed(CONTROL_CLOUD_AGENT_SESSION_ID)}`,
      initialMessageId: INITIAL_MESSAGE_ID,
      [SESSION_CREATE_WORKTREE_ENABLED_KEY]: false,
      [SESSION_CREATE_FINALIZATION_VERSION_KEY]: 2,
      createIntentFingerprint: expect.any(String),
      sandboxAllocation: 'vercel-small',
    });
    expect(createSessionReportMock).toHaveBeenCalledWith(
      {
        cloudAgentSessionId: CONTROL_CLOUD_AGENT_SESSION_ID,
        kiloSessionId: KILO_SESSION_ID,
        initialMessageId: INITIAL_MESSAGE_ID,
      },
      ctx.env
    );
    expect(fetchByocVercelEnrollmentMock).toHaveBeenCalledWith(
      ctx.env,
      organizationId,
      ctx.executionCtx
    );
    expect(selectControlPlaneSandboxMock).toHaveBeenCalledWith({
      env: ctx.env,
      sessionId: CONTROL_CLOUD_AGENT_SESSION_ID,
      userId: USER_ID,
      orgId: organizationId,
      botId: undefined,
      codeReview: false,
      sandboxAllocation: 'vercel-small',
      requestedAllocation: 'vercel-small',
    });
    expect(recordOperationProgressMock).toHaveBeenNthCalledWith(2, expect.any(Object), ROW_ID, {
      sandboxId: PLACED_SANDBOX_ID,
      sandboxProvider: 'vercel',
      sandboxKind: 'isolated',
      sandboxProviderBinding: {
        kind: 'vercel',
        source: { kind: 'byoc', organizationId, credentialId },
      },
    });
    expect(recordSandboxIdentityMock).toHaveBeenCalledWith(
      {
        cloudAgentSessionId: CONTROL_CLOUD_AGENT_SESSION_ID,
        sandboxId: PLACED_SANDBOX_ID,
      },
      ctx.env
    );
    expect(createCliSessionMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        sessionId: KILO_SESSION_ID,
        cloudAgentSessionId: CONTROL_CLOUD_AGENT_SESSION_ID,
        kiloUserId: USER_ID,
        organizationId,
        createdOnPlatform: 'cloud-agent',
        gitUrl: 'https://github.com/acme/repo',
      })
    );
    expect(getControlSession).toHaveBeenCalledOnce();
    expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          identity: expect.objectContaining({ sessionId: CONTROL_CLOUD_AGENT_SESSION_ID }),
          workspace: expect.objectContaining({
            sandboxId: PLACED_SANDBOX_ID,
            sandboxProvider: 'vercel',
            sandboxProviderBinding: {
              kind: 'vercel',
              source: { kind: 'byoc', organizationId, credentialId },
            },
          }),
        }),
      })
    );
    expect(result).toEqual({
      cloudAgentSessionId: CONTROL_CLOUD_AGENT_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
    });
  });

  it('allocates an explicit personal Vercel choice only with ready BYOC credentials', async () => {
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);
    Object.assign(ctx.env, { BYOC_VERCEL_IDS: '*', SANDBOX_SELECTION_IDS: USER_ID });
    const credentialId = 'f47ac10b-58cc-4372-a567-0e02b2c3d484';
    fetchByocVercelEnrollmentForUserMock.mockResolvedValue({
      userId: USER_ID,
      credentialId,
      setupStatus: 'ready',
    });
    selectControlPlaneSandboxMock.mockResolvedValueOnce({
      ...PLACED_SANDBOX_DECISION,
      provider: 'vercel',
    });

    await runCreate(
      ctx,
      makeRequest({
        runtime: { sandboxAllocation: 'vercel-small' },
        options: { operationKey: OPERATION_KEY },
      })
    );

    expect(fetchByocVercelEnrollmentForUserMock).toHaveBeenCalledWith(
      ctx.env,
      USER_ID,
      ctx.executionCtx
    );
    expect(fetchByocVercelEnrollmentMock).not.toHaveBeenCalled();
    expect(recordOperationProgressMock).toHaveBeenCalledWith(
      expect.anything(),
      ROW_ID,
      expect.objectContaining({ sandboxAllocation: 'vercel-small' })
    );
    expect(createdMetadata(doStub)).toMatchObject(
      expect.objectContaining({
        workspace: expect.objectContaining({
          sandboxProvider: 'vercel',
          sandboxProviderBinding: {
            kind: 'vercel',
            source: { kind: 'byoc', userId: USER_ID, credentialId },
          },
        }),
      })
    );
  });

  it.each(['pending', 'failed'] as const)(
    'rejects an explicit Vercel choice when BYOC setup is %s',
    async setupStatus => {
      const organizationId = 'f47ac10b-58cc-4372-a567-0e02b2c3d485';
      const doStub = makeDoStub();
      const ctx = makeContext(doStub);
      Object.assign(ctx.env, {
        BYOC_VERCEL_IDS: organizationId,
        SANDBOX_SELECTION_IDS: organizationId,
      });
      getPgDbMock.mockReturnValue(
        makeDb([[{ id: 'member' }], [{ email: 'test@example.com' }], [{ id: 'member' }]])
      );
      admitOperationMock.mockResolvedValue({
        admission: 'admitted',
        row: makeLedgerRow({ organization_id: organizationId }),
      });
      fetchByocVercelEnrollmentMock.mockResolvedValue({
        organizationId,
        credentialId: 'f47ac10b-58cc-4372-a567-0e02b2c3d486',
        setupStatus,
      });
      selectControlPlaneSandboxMock.mockResolvedValueOnce({
        ...PLACED_SANDBOX_DECISION,
        provider: 'vercel',
      });

      await expect(
        runCreate(
          ctx,
          makeRequest({
            runtime: { sandboxAllocation: 'vercel-small' },
            options: { operationKey: OPERATION_KEY, kilocodeOrganizationId: organizationId },
          })
        )
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringMatching(/vercel/i),
      });
      expect(fetchByocVercelEnrollmentMock).toHaveBeenCalled();
      expect(createCliSessionMock).not.toHaveBeenCalled();
      expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    }
  );

  it('rejects an explicit Vercel choice when BYOC credentials are missing', async () => {
    const organizationId = 'f47ac10b-58cc-4372-a567-0e02b2c3d487';
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);
    Object.assign(ctx.env, {
      BYOC_VERCEL_IDS: organizationId,
      SANDBOX_SELECTION_IDS: organizationId,
    });
    getPgDbMock.mockReturnValue(
      makeDb([[{ id: 'member' }], [{ email: 'test@example.com' }], [{ id: 'member' }]])
    );
    admitOperationMock.mockResolvedValue({
      admission: 'admitted',
      row: makeLedgerRow({ organization_id: organizationId }),
    });
    fetchByocVercelEnrollmentMock.mockRejectedValue(
      new ByocCredentialMissingError('f47ac10b-58cc-4372-a567-0e02b2c3d488')
    );
    selectControlPlaneSandboxMock.mockResolvedValueOnce({
      ...PLACED_SANDBOX_DECISION,
      provider: 'vercel',
    });

    await expect(
      runCreate(
        ctx,
        makeRequest({
          runtime: { sandboxAllocation: 'vercel-small' },
          options: { operationKey: OPERATION_KEY, kilocodeOrganizationId: organizationId },
        })
      )
    ).rejects.toThrow();
    expect(fetchByocVercelEnrollmentMock).toHaveBeenCalled();
    expect(createCliSessionMock).not.toHaveBeenCalled();
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
  });

  it('fails closed when the selected Vercel credential lookup fails', async () => {
    const organizationId = 'f47ac10b-58cc-4372-a567-0e02b2c3d489';
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);
    Object.assign(ctx.env, {
      BYOC_VERCEL_IDS: organizationId,
      SANDBOX_SELECTION_IDS: organizationId,
    });
    getPgDbMock.mockReturnValue(
      makeDb([[{ id: 'member' }], [{ email: 'test@example.com' }], [{ id: 'member' }]])
    );
    admitOperationMock.mockResolvedValue({
      admission: 'admitted',
      row: makeLedgerRow({ organization_id: organizationId }),
    });
    fetchByocVercelEnrollmentMock.mockRejectedValue(new Error('credential service unavailable'));
    selectControlPlaneSandboxMock.mockResolvedValueOnce({
      ...PLACED_SANDBOX_DECISION,
      provider: 'vercel',
    });

    await expect(
      runCreate(
        ctx,
        makeRequest({
          runtime: { sandboxAllocation: 'vercel-small' },
          options: { operationKey: OPERATION_KEY, kilocodeOrganizationId: organizationId },
        })
      )
    ).rejects.toThrow();
    expect(createCliSessionMock).not.toHaveBeenCalled();
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
  });

  it('keeps BYOC-enrolled Code Reviewer sessions on their existing Cloudflare plane', async () => {
    const organizationId = 'f47ac10b-58cc-4372-a567-0e02b2c3d482';
    admitOperationMock.mockResolvedValueOnce({
      admission: 'admitted',
      row: makeLedgerRow({ organization_id: organizationId }),
    });
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);
    const getControlSession = vi.spyOn(ctx.env.SANDBOX_SESSION, 'get');
    Object.assign(ctx.env, {
      BYOC_VERCEL_IDS: organizationId,
      CONTROL_PLANE_IDS: '',
    });
    selectControlPlaneSandboxMock.mockResolvedValueOnce({
      ...PLACED_SANDBOX_DECISION,
      sandboxKind: 'code-review',
      provider: 'cloudflare',
    });
    const request = makeRequest({
      options: {
        operationKey: OPERATION_KEY,
        kilocodeOrganizationId: organizationId,
        createdOnPlatform: 'code-review',
      },
    });

    const result = await createSessionWithLedger(request, ctx, {
      ...CREATE_OPTIONS,
      billingOrigin: 'code-review',
    });

    expect(generateSessionIdMock).toHaveBeenCalledWith();
    expect(fetchByocVercelEnrollmentMock).not.toHaveBeenCalled();
    expect(recordOperationProgressMock).toHaveBeenNthCalledWith(
      1,
      expect.any(Object),
      ROW_ID,
      expect.objectContaining({ cloudAgentSessionId: SANDBOX_SESSION_ID })
    );
    expect(recordOperationProgressMock).toHaveBeenNthCalledWith(2, expect.any(Object), ROW_ID, {
      sandboxId: PLACED_SANDBOX_ID,
      sandboxProvider: 'cloudflare',
      sandboxKind: 'code-review',
      sandboxProviderBinding: { kind: 'cloudflare' },
    });
    expect(getControlSession).toHaveBeenCalledOnce();
    expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          identity: expect.objectContaining({
            sessionId: SANDBOX_SESSION_ID,
            billingOrigin: 'code-review',
          }),
          workspace: expect.objectContaining({
            sandboxId: PLACED_SANDBOX_ID,
            sandboxProvider: 'cloudflare',
            sandboxProviderBinding: { kind: 'cloudflare' },
          }),
        }),
      })
    );
    expect(result).toEqual({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
    });
  });

  it('keeps an enrolled untrusted code-review label on the Cloudflare default', async () => {
    const organizationId = 'f47ac10b-58cc-4372-a567-0e02b2c3d483';
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);
    Object.assign(ctx.env, {
      BYOC_VERCEL_IDS: organizationId,
      SANDBOX_SELECTION_IDS: organizationId,
    });
    admitOperationMock.mockResolvedValue({
      admission: 'admitted',
      row: makeLedgerRow({ organization_id: organizationId }),
    });
    fetchByocVercelEnrollmentMock.mockRejectedValue(
      new Error('Vercel credentials must not be consulted for the Cloudflare default')
    );

    await createSessionWithLedger(
      makeRequest({
        options: {
          operationKey: OPERATION_KEY,
          kilocodeOrganizationId: organizationId,
          createdOnPlatform: 'code-review',
        },
      }),
      ctx,
      { ...CREATE_OPTIONS, billingOrigin: 'cloud-agent' }
    );

    expect(fetchByocVercelEnrollmentMock).not.toHaveBeenCalled();
    expect(createdMetadata(doStub)).toMatchObject(
      expect.objectContaining({
        workspace: expect.objectContaining({ sandboxProvider: 'cloudflare-containers' }),
      })
    );
  });

  it('keeps a personal wildcard-enrolled session on the Cloudflare default', async () => {
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);
    Object.assign(ctx.env, { BYOC_VERCEL_IDS: '*', SANDBOX_SELECTION_IDS: USER_ID });
    fetchByocVercelEnrollmentForUserMock.mockRejectedValue(
      new Error('Vercel credentials must not be consulted for the Cloudflare default')
    );

    await runCreate(ctx);

    expect(fetchByocVercelEnrollmentMock).not.toHaveBeenCalled();
    expect(fetchByocVercelEnrollmentForUserMock).not.toHaveBeenCalled();
    expect(createdMetadata(doStub)).toMatchObject(
      expect.objectContaining({
        workspace: expect.objectContaining({
          sandboxProvider: 'cloudflare-containers',
          sandboxAllocation: 'cloudflare-containers-standard-3',
        }),
      })
    );
  });

  it('keeps an enrolled personal session on an explicit Cloudflare allocation', async () => {
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);
    Object.assign(ctx.env, { BYOC_VERCEL_IDS: USER_ID, SANDBOX_SELECTION_IDS: USER_ID });
    fetchByocVercelEnrollmentForUserMock.mockRejectedValue(
      new Error('Vercel credentials must not be consulted for an explicit Cloudflare choice')
    );

    await runCreate(
      ctx,
      makeRequest({
        runtime: { sandboxAllocation: 'cloudflare-containers-standard-3' },
        options: { operationKey: OPERATION_KEY },
      })
    );

    expect(fetchByocVercelEnrollmentMock).not.toHaveBeenCalled();
    expect(fetchByocVercelEnrollmentForUserMock).not.toHaveBeenCalled();
    expect(createdMetadata(doStub)).toMatchObject(
      expect.objectContaining({
        workspace: expect.objectContaining({
          sandboxProvider: 'cloudflare-containers',
          sandboxAllocation: 'cloudflare-containers-standard-3',
          sandboxKind: 'isolated',
        }),
      })
    );
  });

  it('passes a normalized GitHub repository URL to the session-ingest create call', async () => {
    admitOperationMock.mockResolvedValueOnce({
      admission: 'admitted',
      row: makeLedgerRow({ resource_key: null }),
    });
    const ctx = makeContext(makeDoStub());

    await runCreate(
      ctx,
      makeRequest({
        options: { operationKey: OPERATION_KEY },
        repository: { type: 'github', repo: 'acme/widgets.git' },
      })
    );

    expect(createCliSessionMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        sessionId: KILO_SESSION_ID,
        cloudAgentSessionId: SANDBOX_SESSION_ID,
        kiloUserId: USER_ID,
        createdOnPlatform: 'cloud-agent',
        gitUrl: 'https://github.com/acme/widgets',
      })
    );
  });

  it('passes a normalized GitLab repository URL to the session-ingest create call', async () => {
    const ctx = makeContext(makeDoStub());

    await runCreate(
      ctx,
      makeRequest({
        options: { operationKey: OPERATION_KEY },
        repository: { type: 'gitlab', url: 'https://gitlab.com/acme/widgets.git' },
      })
    );

    expect(createCliSessionMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        sessionId: KILO_SESSION_ID,
        cloudAgentSessionId: SANDBOX_SESSION_ID,
        kiloUserId: USER_ID,
        createdOnPlatform: 'cloud-agent',
        gitUrl: 'https://gitlab.com/acme/widgets',
      })
    );
  });

  it('passes a normalized Bitbucket repository URL to the session-ingest create call', async () => {
    const ctx = makeContext(makeDoStub());

    await runCreate(
      ctx,
      makeRequest({
        options: { operationKey: OPERATION_KEY },
        repository: {
          type: 'bitbucket',
          url: 'https://bitbucket.org/acme/widgets.git',
          workspaceUuid: 'f47ac10b-58cc-4372-a567-0e02b2c3d479',
          repositoryUuid: '6ba7b810-9dad-41d1-80b4-00c04fd430c8',
        },
      })
    );

    expect(createCliSessionMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        sessionId: KILO_SESSION_ID,
        cloudAgentSessionId: SANDBOX_SESSION_ID,
        kiloUserId: USER_ID,
        createdOnPlatform: 'cloud-agent',
        gitUrl: 'https://bitbucket.org/acme/widgets',
      })
    );
  });

  it('settles failed with the report stage when the progress write fails', async () => {
    recordOperationProgressMock.mockRejectedValueOnce(new Error('progress write failed'));
    const ctx = makeContext(makeDoStub());

    await expect(runCreate(ctx)).rejects.toThrow('progress write failed');

    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        rowId: ROW_ID,
        status: 'failed',
        outcomeCode: 'report',
      })
    );
    expect(settleOptions(0)?.outboxEvent).toMatchObject({
      properties: { outcome: 'failed', admission: 'new', failure_stage: 'report' },
    });
  });

  it('settles failed with the sandbox stage when sandbox selection fails', async () => {
    selectControlPlaneSandboxMock.mockRejectedValueOnce(new Error('routing failed'));
    const ctx = makeContext(makeDoStub());

    await expect(runCreate(ctx)).rejects.toThrow('routing failed');

    expect(recordSessionFailureMock).toHaveBeenCalledWith(
      expect.objectContaining({
        failure: { stage: 'sandbox_identity', code: 'sandbox_id_derivation_failed' },
      }),
      expect.any(Object)
    );
    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        rowId: ROW_ID,
        status: 'failed',
        outcomeCode: 'sandbox',
      })
    );
    expect(settleOptions(0)?.outboxEvent).toMatchObject({
      properties: { outcome: 'failed', admission: 'new', failure_stage: 'sandbox' },
    });
  });

  it('rethrows the primary sandbox error when the telemetry failure record fails', async () => {
    selectControlPlaneSandboxMock.mockRejectedValueOnce(new Error('routing failed'));
    recordSessionFailureMock.mockRejectedValueOnce(new Error('telemetry down'));
    const ctx = makeContext(makeDoStub());

    await expect(runCreate(ctx)).rejects.toThrow('routing failed');

    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ rowId: ROW_ID, status: 'failed', outcomeCode: 'sandbox' })
    );
  });

  it('settles failed with the allocation stage when the session report write fails', async () => {
    createSessionReportMock.mockRejectedValueOnce(new Error('report store unavailable'));
    const ctx = makeContext(makeDoStub());

    await expect(runCreate(ctx)).rejects.toThrow('report store unavailable');

    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ rowId: ROW_ID, status: 'failed', outcomeCode: 'report' })
    );
  });

  it('settles failed with the sandbox stage when the sandbox identity write fails', async () => {
    recordSandboxIdentityMock.mockRejectedValueOnce(new Error('identity write failed'));
    const ctx = makeContext(makeDoStub());

    await expect(runCreate(ctx)).rejects.toThrow('identity write failed');

    expect(createCliSessionMock).not.toHaveBeenCalled();
    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ rowId: ROW_ID, status: 'failed', outcomeCode: 'sandbox' })
    );
  });

  it('settles failed with the ownership_row stage when the ownership write fails', async () => {
    createCliSessionMock.mockRejectedValueOnce(new Error('session ingest unavailable'));
    const ctx = makeContext(makeDoStub());

    await expect(runCreate(ctx)).rejects.toThrow('session ingest unavailable');

    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        rowId: ROW_ID,
        status: 'failed',
        outcomeCode: 'ownership_row',
      })
    );
    expect(settleOptions(0)?.outboxEvent).toMatchObject({
      properties: { outcome: 'failed', admission: 'new', failure_stage: 'ownership_row' },
    });
  });

  it('settles failed with the registration stage when the DO explicitly rejects', async () => {
    const doStub = makeDoStub({
      createSessionWithInitialAdmission: vi.fn().mockResolvedValue({
        success: false,
        code: 'BAD_REQUEST',
        error: 'registration rejected',
        failureBoundary: 'registration',
      } satisfies SessionMessageAdmissionResult),
    });
    const ctx = makeContext(doStub);

    await expect(runCreate(ctx)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'registration rejected',
    });

    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        rowId: ROW_ID,
        status: 'failed',
        outcomeCode: 'do_registration_rejected',
      })
    );
    expect(deleteCliSessionMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        sessionId: KILO_SESSION_ID,
        kiloUserId: USER_ID,
      })
    );
    expect(recordSessionFailureMock).toHaveBeenCalledWith(
      expect.objectContaining({
        failure: { stage: 'registration', code: 'do_registration_rejected' },
      }),
      expect.any(Object)
    );
  });

  it('settles failed with the initial_admission stage when admission is rejected', async () => {
    const doStub = makeDoStub({
      createSessionWithInitialAdmission: vi.fn().mockResolvedValue({
        success: false,
        code: 'BAD_REQUEST',
        error: 'intent rejected',
        failureBoundary: 'admission',
      } satisfies SessionMessageAdmissionResult),
    });
    const ctx = makeContext(doStub);

    await expect(runCreate(ctx)).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        rowId: ROW_ID,
        status: 'failed',
        outcomeCode: 'invalid_initial_intent',
      })
    );
    expect(settleOptions(0)?.outboxEvent).toMatchObject({
      properties: { outcome: 'failed', admission: 'new', failure_stage: 'initial_admission' },
    });
  });

  it('replays grouped admission on the same object and settles once with the original message ID', async () => {
    const firstStub = makeDoStub({
      createSessionWithInitialAdmission: vi
        .fn()
        .mockRejectedValue(new Error('internal error; reference = example-reference')),
    });
    const replayStub = makeDoStub();
    const ctx = makeContext(firstStub);
    vi.mocked(ctx.env.SANDBOX_SESSION.get)
      .mockReturnValueOnce(firstStub as unknown as ReturnType<Env['SANDBOX_SESSION']['get']>)
      .mockReturnValueOnce(replayStub as unknown as ReturnType<Env['SANDBOX_SESSION']['get']>);

    await expect(
      createSessionWithLedger(makeRequest(), ctx, {
        ...CREATE_OPTIONS,
        includeInitialMessage: true,
      })
    ).resolves.toMatchObject({ messageId: INITIAL_MESSAGE_ID, delivery: 'queued' });

    expect(ctx.env.SANDBOX_SESSION.get).toHaveBeenCalledTimes(2);
    expect(ctx.env.SANDBOX_SESSION.idFromName).toHaveBeenCalledTimes(2);
    expect(vi.mocked(ctx.env.SANDBOX_SESSION.idFromName).mock.calls[0]).toEqual(
      vi.mocked(ctx.env.SANDBOX_SESSION.idFromName).mock.calls[1]
    );
    expect(firstStub.createSessionWithInitialAdmission).toHaveBeenCalledOnce();
    expect(replayStub.createSessionWithInitialAdmission.mock.calls).toEqual(
      firstStub.createSessionWithInitialAdmission.mock.calls
    );
    expect(createCliSessionMock).toHaveBeenCalledOnce();
    expect(deleteCliSessionMock).not.toHaveBeenCalled();
    expect(markReconcilePendingMock).not.toHaveBeenCalled();
    expect(settleOperationMock).toHaveBeenCalledExactlyOnceWith(
      expect.any(Object),
      expect.objectContaining({
        status: 'completed',
        outcomeCode: 'ok',
        canonicalResult: expect.objectContaining({
          initialMessageId: INITIAL_MESSAGE_ID,
          delivery: 'queued',
        }),
      })
    );
  });

  it.each([
    new Error('rpc timed out'),
    Object.assign(new Error('internal error'), { retryable: true }),
    new Error('internal error; reference = '),
    new Error('Durable Object reset because its code was updated unexpectedly'),
    Object.assign(new Error('internal error; reference = example-reference'), { remote: true }),
    Object.assign(new Error('internal error; reference = example-reference'), { overloaded: true }),
    Object.assign(new Error('Durable Object is overloaded'), { retryable: true }),
    Object.assign(
      new Error(
        'Durable Object storage operation exceeded timeout which caused object to be reset.'
      ),
      { retryable: true, durableObjectReset: true }
    ),
    Object.assign(new Error('Durable Object exceeded its CPU time limit and was reset.'), {
      retryable: true,
      durableObjectReset: true,
    }),
    Object.assign(new Error("Durable Object's isolate exceeded its memory limit and was reset."), {
      retryable: true,
      durableObjectReset: true,
    }),
  ])('keeps ownership and marks the ledger reconcile-pending without replaying %s', async error => {
    const doStub = makeDoStub({
      createSessionWithInitialAdmission: vi.fn().mockRejectedValue(error),
    });
    const ctx = makeContext(doStub);

    await expect(runCreate(ctx)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Initial session admission could not be confirmed',
      cause: expect.objectContaining({ retryable: false }),
    });

    expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledOnce();
    expect(deleteCliSessionMock).not.toHaveBeenCalled();
    expect(markReconcilePendingMock).toHaveBeenCalledWith(expect.any(Object), {
      rowId: ROW_ID,
    });
    expect(settleOperationMock).not.toHaveBeenCalled();
    expect(recordSessionFailureMock).toHaveBeenCalledWith(
      expect.objectContaining({
        failure: { stage: 'transport', code: 'do_rpc_outcome_unknown' },
      }),
      expect.any(Object)
    );
  });

  it.each(['persistent error', 'explicit replay rejection'])(
    'does not settle after a %s',
    async failure => {
      const reset = new Error('Durable Object reset because its code was updated.');
      const doStub = makeDoStub();
      const admit = doStub.createSessionWithInitialAdmission.mockRejectedValueOnce(reset);
      if (failure === 'persistent error') admit.mockRejectedValueOnce(reset);
      else
        admit.mockResolvedValueOnce({
          success: false,
          code: 'BAD_REQUEST',
          error: 'registration rejected',
        });

      await expect(runCreate(makeContext(doStub))).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Initial session admission could not be confirmed',
        cause: expect.objectContaining({ retryable: false }),
      });
      expect(admit).toHaveBeenCalledTimes(2);
      expect(deleteCliSessionMock).not.toHaveBeenCalled();
      expect(settleOperationMock).not.toHaveBeenCalled();
      expect(markReconcilePendingMock).toHaveBeenCalledExactlyOnceWith(expect.any(Object), {
        rowId: ROW_ID,
      });
    }
  );

  it('retains unkeyed ownership and does not advertise a client retry after cancellation', async () => {
    const controller = new AbortController();
    const doStub = makeDoStub({
      createSessionWithInitialAdmission: vi.fn().mockImplementationOnce(() => {
        controller.abort();
        throw new Error('Durable Object reset because its code was updated.');
      }),
    });
    const ctx = { ...makeContext(doStub), signal: controller.signal };
    const error: unknown = await startNewSession(makeRequest({ options: undefined }), ctx).catch(
      (cause: unknown) => cause
    );

    expect(error).toBeInstanceOf(TRPCError);
    if (!(error instanceof TRPCError)) throw new Error('Expected a tRPC error');
    expect(error.code).toBe('SERVICE_UNAVAILABLE');
    expect(
      projectTrpcErrorData({ code: error.code, httpStatus: 503 }, error.message, error.cause)
    ).toMatchObject({
      retryable: false,
      clientError: { code: 'SERVICE_UNAVAILABLE', retryable: false },
    });
    expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledOnce();
    expect(createCliSessionMock).toHaveBeenCalledOnce();
    expect(deleteCliSessionMock).not.toHaveBeenCalled();
    expect(admitOperationMock).not.toHaveBeenCalled();
  });

  it.each([0, 5, 20])(
    'bounds the pending replay with %i ms of timer dispatch delay',
    async delayMs => {
      vi.useFakeTimers();
      const schedule = globalThis.setTimeout;
      const timer = vi
        .spyOn(globalThis, 'setTimeout')
        .mockImplementation((callback, delay, ...args) =>
          schedule(callback, delay !== undefined && delay >= 400 ? delay + delayMs : delay, ...args)
        );
      try {
        const firstAttempt = Promise.withResolvers<void>();
        const doStub = makeDoStub();
        const admit = doStub.createSessionWithInitialAdmission
          .mockImplementationOnce(() => {
            firstAttempt.resolve();
            throw new Error('Durable Object reset because its code was updated.');
          })
          .mockImplementationOnce(() => new Promise(() => {}));
        const result = runCreate(makeContext(doStub));
        const outcome = result.catch((error: unknown) => error);
        await firstAttempt.promise;
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(24);
        expect(admit).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(76);
        expect(admit).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(350);
        expect(markReconcilePendingMock).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(50);
        expect(markReconcilePendingMock).toHaveBeenCalledExactlyOnceWith(expect.any(Object), {
          rowId: ROW_ID,
        });
        await expect(outcome).resolves.toMatchObject({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Initial session admission could not be confirmed',
          cause: expect.objectContaining({ retryable: false }),
        });
        expect(deleteCliSessionMock).not.toHaveBeenCalled();
        expect(settleOperationMock).not.toHaveBeenCalled();
      } finally {
        timer.mockRestore();
        vi.useRealTimers();
      }
    }
  );

  it('surfaces a typed retryable internal error when the completed settle fails after a successful DO registration', async () => {
    // The DO registered the session and admitted the initial turn, but the
    // terminal ledger settle failed. The create must NOT return success while
    // the row stays non-terminal: it surfaces a typed retryable internal error
    // and the recorded canonical IDs let the next same-key retry reconcile.
    settleOperationMock.mockRejectedValueOnce(new Error('ledger db unavailable'));
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    await expect(runCreate(ctx)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'session_creation_settle_failed',
      cause: expect.objectContaining({
        error: 'SESSION_CREATE_SETTLE_FAILED',
        retryable: true,
      }),
    });

    // The create effect ran; the failure is the terminal settle, not the DO.
    expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledTimes(1);
    // Canonical IDs were recorded before the DO call, so the next same-key
    // retry reconciles them instead of allocating a second session. The create
    // intent fingerprint travels with the same write so a changed same-key
    // intent is rejected before any replay or reconciliation.
    expect(admitOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        initialCanonicalResult: expect.objectContaining({
          [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: expect.any(String),
        }),
      })
    );
    expect(recordOperationProgressMock).toHaveBeenCalledWith(
      expect.any(Object),
      ROW_ID,
      expect.objectContaining({
        cloudAgentSessionId: SANDBOX_SESSION_ID,
        kiloSessionId: KILO_SESSION_ID,
        initialMessageId: INITIAL_MESSAGE_ID,
        [SESSION_CREATE_WORKTREE_ENABLED_KEY]: false,
        [SESSION_CREATE_FINALIZATION_VERSION_KEY]: 2,
        createIntentFingerprint: expect.any(String),
        sandboxAllocation: expect.any(String),
      })
    );
  });

  it('replays the settled create for a duplicate_settled admission', async () => {
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_settled',
      row: makeLedgerRow({
        status: 'completed',
        canonical_result: {
          cloudAgentSessionId: SANDBOX_SESSION_ID,
          kiloSessionId: KILO_SESSION_ID,
        },
      }),
    });
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    const result = await runCreate(ctx);

    expect(result).toEqual({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      replayed: true,
    });
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(settleOperationMock).not.toHaveBeenCalled();
  });

  it('rewrites the parent child registry hint on a completed replay', async () => {
    const parentSessionId = 'workspace_parent';
    const request = makeRequest({
      parentCloudAgentSessionId: parentSessionId,
      options: { operationKey: OPERATION_KEY },
    });
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_settled',
      row: makeLedgerRow({
        status: 'completed',
        canonical_result: {
          cloudAgentSessionId: WORKSPACE_SESSION_ID,
          kiloSessionId: KILO_SESSION_ID,
          initialMessageId: INITIAL_MESSAGE_ID,
          [SESSION_CREATE_WORKTREE_ENABLED_KEY]: true,
        },
      }),
    });
    const doStub = makeDoStub();

    await expect(runCreate(makeContext(doStub), request)).resolves.toEqual({
      cloudAgentSessionId: WORKSPACE_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      worktreeId: WORKTREE_ID,
      replayed: true,
    });
    expect(doStub.recordChild).toHaveBeenCalledWith({
      cloudAgentSessionId: WORKSPACE_SESSION_ID,
      initialMessageId: INITIAL_MESSAGE_ID,
      worktreeId: WORKTREE_ID,
    });
  });

  it('replays a completed spawn when the parent registry hint write fails', async () => {
    const request = makeRequest({
      parentCloudAgentSessionId: 'workspace_parent',
      options: { operationKey: OPERATION_KEY },
    });
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_settled',
      row: makeLedgerRow({
        status: 'completed',
        canonical_result: {
          cloudAgentSessionId: SANDBOX_SESSION_ID,
          kiloSessionId: KILO_SESSION_ID,
          initialMessageId: INITIAL_MESSAGE_ID,
        },
      }),
    });
    const doStub = makeDoStub({
      recordChild: vi.fn().mockRejectedValue(new Error('parent DO unavailable')),
    });

    await expect(runCreate(makeContext(doStub), request)).resolves.toEqual({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      replayed: true,
    });
    expect(settleOperationMock).not.toHaveBeenCalled();
  });

  it('rejects a settled row without canonical IDs as a non-retryable failure', async () => {
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_settled',
      row: makeLedgerRow({
        status: 'completed',
      }),
    });
    const ctx = makeContext(makeDoStub());

    await expect(runCreate(ctx)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'session_creation_failed',
    });

    expect(settleOperationMock).not.toHaveBeenCalled();
  });

  it('never replays a successful result from a failed terminal row with progress IDs', async () => {
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_settled',
      row: makeLedgerRow({
        status: 'failed',
        outcome_code: 'report',
        canonical_result: {
          cloudAgentSessionId: SANDBOX_SESSION_ID,
          kiloSessionId: KILO_SESSION_ID,
          initialMessageId: INITIAL_MESSAGE_ID,
        },
      }),
    });
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    await expect(runCreate(ctx)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'session_creation_failed',
    });

    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(settleOperationMock).not.toHaveBeenCalled();
  });

  it('returns CONFLICT creation_in_progress for a duplicate_in_flight admission', async () => {
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_in_flight',
      row: makeLedgerRow({}),
    });
    const ctx = makeContext(makeDoStub());

    await expect(runCreate(ctx)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'creation_in_progress',
    });

    expect(settleOperationMock).not.toHaveBeenCalled();
  });

  it('returns CONFLICT creation_in_progress when another retry holds the reconciliation lease', async () => {
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_in_progress',
      row: makeLedgerRow({ status: 'reconcile_pending' }),
    });
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    await expect(runCreate(ctx)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'creation_in_progress',
    });

    // The in-progress retry must not run the effect, reconcile, or settle.
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(doStub.getMetadata).not.toHaveBeenCalled();
    expect(doStub.getMessageResult).not.toHaveBeenCalled();
    expect(settleOperationMock).not.toHaveBeenCalled();
    expect(markReconcilePendingMock).not.toHaveBeenCalled();
  });

  it('registers an authenticated scoped child as a worktree workspace with spawn authority', async () => {
    const doStub = makeDoStub();
    const ctx = modernContext(scopedChildContext(makeContext(doStub)));
    const expectedWorktreeId = `worktree_${SANDBOX_SESSION_ID.slice('workspace_'.length)}`;

    await expect(runCreate(ctx, scopedChildRequest())).resolves.toEqual({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      worktreeId: expectedWorktreeId,
    });

    expect(recordOperationProgressMock).toHaveBeenCalledWith(
      expect.anything(),
      ROW_ID,
      expect.objectContaining({ [SESSION_CREATE_WORKTREE_ENABLED_KEY]: true })
    );
    expect(createCliSessionMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        cloudAgentSessionId: SANDBOX_SESSION_ID,
        createdOnPlatform: 'cloud-agent-web',
        cloudAgentWorktreeId: expectedWorktreeId,
        cloudAgentWorktreeLocation: expect.objectContaining({ sandboxId: expect.any(String) }),
      })
    );
    const metadata = createdMetadata(doStub);
    expect(metadata).toMatchObject({
      parentCloudAgentSessionId: PARENT_SESSION_ID,
      allowSubagentSessions: true,
      identity: expect.objectContaining({ createdOnPlatform: 'cloud-agent-web' }),
      workspace: expect.objectContaining({
        worktreeId: expectedWorktreeId,
        workspacePath: expect.stringContaining(expectedWorktreeId),
      }),
    });
    expect(doStub.recordChild).toHaveBeenCalledWith(
      expect.objectContaining({
        cloudAgentSessionId: SANDBOX_SESSION_ID,
        worktreeId: expectedWorktreeId,
      })
    );
  });

  it('replays an authenticated scoped child with its recorded worktree', async () => {
    const input = scopedChildRequest();
    const expectedWorktreeId = `worktree_${SANDBOX_SESSION_ID.slice('workspace_'.length)}`;
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_settled',
      row: makeLedgerRow({
        status: 'completed',
        canonical_result: {
          cloudAgentSessionId: SANDBOX_SESSION_ID,
          kiloSessionId: KILO_SESSION_ID,
          initialMessageId: INITIAL_MESSAGE_ID,
          sandboxId: 'ses-0123456789abcdef',
          sandboxProvider: 'cloudflare',
          [SESSION_CREATE_WORKTREE_ENABLED_KEY]: true,
          [SESSION_CREATE_FINALIZATION_VERSION_KEY]: 2,
          [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: await sessionCreateIntentFingerprint(input),
        },
      }),
    });
    const doStub = makeDoStub();
    const ctx = modernContext(scopedChildContext(makeContext(doStub)));

    await expect(runCreate(ctx, input)).resolves.toEqual({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      worktreeId: `worktree_${SANDBOX_SESSION_ID.slice('workspace_'.length)}`,
      replayed: true,
    });

    expect(createCliSessionMock).not.toHaveBeenCalled();
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(doStub.recordChild).toHaveBeenCalledWith(
      expect.objectContaining({
        cloudAgentSessionId: SANDBOX_SESSION_ID,
        worktreeId: expectedWorktreeId,
      })
    );
  });

  it.each([
    {
      name: 'no implicit configuration',
      legacyProfile: { resolved: {} },
      profile: { resolved: {} },
    },
    {
      name: 'implicit environment and profile configuration',
      legacyProfile: { resolved: {} },
      profile: {
        resolvedProfileId: 'default-profile',
        resolved: {
          setupCommands: ['pnpm install'],
          mcpServers: { docs: { type: 'remote', url: 'https://mcp.example.com/docs' } },
          runtimeInstructions: [{ name: 'repo-rules', content: 'Follow repository conventions' }],
          kiloCommands: [{ name: 'verify', template: 'Run the tests' }],
        },
      },
    },
    {
      name: 'inline overrides and implicit configuration',
      legacyProfile: {
        overrides: { setupCommands: ['pnpm build'] },
        resolved: { setupCommands: ['pnpm build'] },
      },
      profile: {
        overrides: { setupCommands: ['pnpm build'] },
        resolved: {
          setupCommands: ['pnpm install', 'pnpm build'],
          runtimeInstructions: [{ name: 'repo-rules', content: 'Follow repository conventions' }],
        },
      },
    },
    {
      name: 'an explicit profile and implicit environment',
      legacyProfile: {
        id: 'explicit-profile',
        resolved: { setupCommands: ['pnpm build'] },
      },
      profile: {
        id: 'explicit-profile',
        resolved: { setupCommands: ['pnpm install', 'pnpm build'] },
      },
    },
  ] satisfies {
    name: string;
    legacyProfile: SessionCreateRequest['profile'];
    profile: SessionCreateRequest['profile'];
  }[])(
    'replays a legacy scoped child fingerprint with $name without converting worktree state',
    async ({ legacyProfile, profile }) => {
      const input: SessionCreateRequest = { ...scopedChildRequest(), profile };
      const legacyFingerprint = await sessionCreateIntentFingerprint({
        ...input,
        profile: legacyProfile,
        options: { ...input.options, createdOnPlatform: 'cloud-agent' },
      });
      vi.mocked(mergeProfileConfiguration).mockResolvedValue({
        setupCommands: ['pnpm build'],
      });
      admitOperationMock.mockResolvedValueOnce({
        admission: 'duplicate_settled',
        row: makeLedgerRow({
          status: 'completed',
          canonical_result: {
            cloudAgentSessionId: SANDBOX_SESSION_ID,
            kiloSessionId: KILO_SESSION_ID,
            initialMessageId: INITIAL_MESSAGE_ID,
            sandboxId: 'ses-0123456789abcdef',
            sandboxProvider: 'cloudflare',
            [SESSION_CREATE_WORKTREE_ENABLED_KEY]: false,
            [SESSION_CREATE_FINALIZATION_VERSION_KEY]: 2,
            [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: legacyFingerprint,
          },
        }),
      });
      const doStub = makeDoStub();
      const ctx = modernContext(scopedChildContext(makeContext(doStub)));

      await expect(runCreate(ctx, input)).resolves.toEqual({
        cloudAgentSessionId: SANDBOX_SESSION_ID,
        kiloSessionId: KILO_SESSION_ID,
        replayed: true,
      });

      expect(createCliSessionMock).not.toHaveBeenCalled();
      expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
      const childCall = doStub.recordChild.mock.calls.at(-1)?.[0];
      expect(childCall).not.toHaveProperty('worktreeId');
      if (input.profile?.id) {
        expect(mergeProfileConfiguration).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ profileId: input.profile.id, environment: undefined })
        );
      } else {
        expect(mergeProfileConfiguration).not.toHaveBeenCalled();
      }
    }
  );

  it.each([
    {
      name: 'the prompt',
      change: { initialTurn: { type: 'prompt', prompt: 'Changed prompt' } },
    },
    {
      name: 'inline setup commands',
      change: { profile: { overrides: { setupCommands: ['pnpm build'] } } },
    },
    {
      name: 'the explicit profile id',
      change: { profile: { id: 'different-profile' } },
    },
  ] satisfies { name: string; change: Partial<SessionCreateRequest> }[])(
    'rejects a legacy scoped child fingerprint when $name changed',
    async ({ change }) => {
      vi.mocked(mergeProfileConfiguration).mockResolvedValue({});
      const input = scopedChildRequest();
      const legacyFingerprint = await sessionCreateIntentFingerprint({
        ...input,
        profile: { resolved: {} },
        options: { ...input.options, createdOnPlatform: 'cloud-agent' },
      });
      admitOperationMock.mockResolvedValueOnce({
        admission: 'duplicate_settled',
        row: makeLedgerRow({
          status: 'completed',
          canonical_result: {
            cloudAgentSessionId: SANDBOX_SESSION_ID,
            kiloSessionId: KILO_SESSION_ID,
            initialMessageId: INITIAL_MESSAGE_ID,
            sandboxId: 'ses-0123456789abcdef',
            sandboxProvider: 'cloudflare',
            [SESSION_CREATE_WORKTREE_ENABLED_KEY]: false,
            [SESSION_CREATE_FINALIZATION_VERSION_KEY]: 2,
            [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: legacyFingerprint,
          },
        }),
      });
      const doStub = makeDoStub();
      const ctx = modernContext(scopedChildContext(makeContext(doStub)));

      await expect(
        runCreate(ctx, {
          ...input,
          ...change,
        })
      ).rejects.toMatchObject({
        code: 'CONFLICT',
        message: 'session_create_intent_conflict',
      });

      expect(createCliSessionMock).not.toHaveBeenCalled();
      expect(doStub.recordChild).not.toHaveBeenCalled();
    }
  );
});

describe('createSessionWithLedger takeover reconciliation ladder', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchByocVercelEnrollmentMock.mockReset();
    generateSessionIdMock.mockReturnValue(SANDBOX_SESSION_ID);
    generateKiloSessionIdMock.mockReturnValue(KILO_SESSION_ID);
    settleOperationMock.mockResolvedValue({ settled: true });
    markReconcilePendingMock.mockResolvedValue({});
    recordOperationProgressMock.mockResolvedValue(undefined);
  });

  const canonicalIds = {
    cloudAgentSessionId: SANDBOX_SESSION_ID,
    kiloSessionId: KILO_SESSION_ID,
    initialMessageId: INITIAL_MESSAGE_ID,
  };

  it('(a) runs a fresh create under the row when no progress IDs were recorded', async () => {
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: makeLedgerRow({ canonical_result: null }),
    });
    getPgDbMock.mockReturnValue(makeDb([[{ email: 'test@example.com' }]]));
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    const result = await runCreate(ctx);

    expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledTimes(1);
    expect(settleOptions(0)?.outboxEvent).toMatchObject({
      properties: { outcome: 'completed', admission: 'takeover' },
    });
    expect(result).toEqual({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
    });
  });

  it('creates under a client-proposed session id and fingerprints it', async () => {
    const proposed = 'ses_0123456789abABCDEFGHIJKLMN';
    const request = makeRequest({
      options: { operationKey: OPERATION_KEY, kiloSessionId: proposed },
    });
    admitOperationMock.mockResolvedValueOnce({
      admission: 'admitted',
      row: makeLedgerRow({ canonical_result: null }),
    });
    getPgDbMock.mockReturnValue(makeDb([[{ email: 'test@example.com' }]]));

    const result = await runCreate(makeContext(makeDoStub()), request);

    expect(result).toEqual({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
      kiloSessionId: proposed,
    });
    expect(generateKiloSessionIdMock).not.toHaveBeenCalled();
    const unproposed = makeRequest({ options: { operationKey: OPERATION_KEY } });
    expect(await sessionCreateIntentFingerprint(request)).not.toBe(
      await sessionCreateIntentFingerprint(unproposed)
    );
  });

  it('(b) runs a fresh create when the ownership row is absent despite recorded IDs', async () => {
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: makeLedgerRow({ canonical_result: canonicalIds }),
    });
    // First query: ownership lookup returns no row. Second: user email.
    getPgDbMock.mockReturnValue(makeDb([[], [{ email: 'test@example.com' }]]));
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    const result = await runCreate(ctx);

    expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledTimes(1);
    expect(deleteCliSessionMock).not.toHaveBeenCalled();
    expect(settleOptions(0)?.outboxEvent).toMatchObject({ properties: { admission: 'takeover' } });
    expect(result.cloudAgentSessionId).toBe(SANDBOX_SESSION_ID);
  });

  it('(c) regression: two absent metadata reads never delete the ownership row or allocate fresh IDs', async () => {
    // Two absent metadata reads do NOT fence a later DO registration: the
    // original create RPC may still be in flight and commit registration plus
    // the initial admission after these reads. Deleting the ownership row and
    // allocating fresh IDs would then double-admit the initial turn, so the
    // ladder must preserve the row and surface `creation_in_progress` instead.
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: makeLedgerRow({ canonical_result: canonicalIds }),
    });
    // Only the ownership lookup runs; the conservative path writes nothing.
    getPgDbMock.mockReturnValue(makeDb([[{ sessionId: KILO_SESSION_ID }]]));
    const doStub = makeDoStub({
      getMetadata: vi.fn().mockResolvedValue(null),
    });
    const ctx = makeContext(doStub);

    await expect(runCreate(ctx)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'creation_in_progress',
    });

    // Both reads ran, then the ladder stopped: no delete, no fresh create, no settle.
    expect(doStub.getMetadata).toHaveBeenCalledTimes(2);
    expect(deleteCliSessionMock).not.toHaveBeenCalled();
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(settleOperationMock).not.toHaveBeenCalled();
  });

  it('(c) reconciles and replays when the authoritative second read proves registration, without deleting the ownership row', async () => {
    // The first metadata read was absent, but the authoritative second read
    // (performed BEFORE any stale-row cleanup) proves the DO DID register. The
    // ladder must reconcile initial admission and settle/replay WITHOUT
    // deleting the ownership row: deleting a registered row would orphan a
    // live session and a fresh create would double-admit the initial turn.
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: makeLedgerRow({ canonical_result: canonicalIds }),
    });
    // First: ownership present. Second: user email for the settle.
    getPgDbMock.mockReturnValue(
      makeDb([[{ sessionId: KILO_SESSION_ID }], [{ email: 'test@example.com' }]])
    );
    const doStub = makeDoStub({
      getMetadata: vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          identity: { sessionId: SANDBOX_SESSION_ID },
        } as SessionMetadata),
    });
    const ctx = makeContext(doStub);

    const result = await runCreate(ctx);

    expect(deleteCliSessionMock).not.toHaveBeenCalled();
    expect(doStub.getMetadata).toHaveBeenCalledTimes(2);
    expect(doStub.getMessageResult).toHaveBeenCalledWith(INITIAL_MESSAGE_ID);
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        rowId: ROW_ID,
        status: 'completed',
        outcomeCode: 'ok',
      })
    );
    expect(settleOptions(0)?.outboxEvent).toMatchObject({
      properties: { outcome: 'completed', admission: 'takeover' },
    });
    expect(result).toEqual({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      replayed: true,
    });
  });

  it('(c) stays in-progress without deleting when the second read proves registration but the recorded message is not admitted', async () => {
    // The second read proves the DO registered, so the ownership row is NOT
    // deleted; reconcile initial admission conservatively and stay in-progress
    // when the recorded initial message is not admitted yet.
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: makeLedgerRow({ canonical_result: canonicalIds }),
    });
    getPgDbMock.mockReturnValue(makeDb([[{ sessionId: KILO_SESSION_ID }]]));
    const doStub = makeDoStub({
      getMetadata: vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          identity: { sessionId: SANDBOX_SESSION_ID },
        } as SessionMetadata),
      getMessageResult: vi.fn().mockResolvedValue({
        type: 'message-not-found',
      } satisfies MessageResultRPCResponse),
    });
    const ctx = makeContext(doStub);

    await expect(runCreate(ctx)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'creation_in_progress',
    });

    expect(deleteCliSessionMock).not.toHaveBeenCalled();
    expect(doStub.getMetadata).toHaveBeenCalledTimes(2);
    expect(doStub.getMessageResult).toHaveBeenCalledWith(INITIAL_MESSAGE_ID);
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(settleOperationMock).not.toHaveBeenCalled();
  });

  it('(c-keep) stays in-progress and preserves the ownership row when both metadata reads are absent', async () => {
    // Both metadata reads are absent, so admission cannot prove a live session
    // and a later DO registration is still possible. The ladder must NOT even
    // attempt the empty-only ownership delete: it stays in-progress and leaves
    // the ownership row and the ledger row untouched.
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: makeLedgerRow({ canonical_result: canonicalIds }),
    });
    // Only the ownership lookup runs; the conservative path writes nothing.
    getPgDbMock.mockReturnValue(makeDb([[{ sessionId: KILO_SESSION_ID }]]));
    const doStub = makeDoStub({
      getMetadata: vi.fn().mockResolvedValue(null),
      // Contract check: without metadata the DO cannot report admission.
      getMessageResult: vi.fn().mockResolvedValue({
        type: 'session-not-found',
      } satisfies MessageResultRPCResponse),
    });
    const ctx = makeContext(doStub);

    await expect(runCreate(ctx)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'creation_in_progress',
    });

    expect(doStub.getMetadata).toHaveBeenCalledTimes(2);
    // The empty-only delete is no longer attempted from absent reads alone.
    expect(deleteCliSessionMock).not.toHaveBeenCalled();
    expect(doStub.getMessageResult).not.toHaveBeenCalled();
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(settleOperationMock).not.toHaveBeenCalled();
  });

  it('(c-keep) keeps conflicting while the row is younger than the abandonment age', async () => {
    // Just under the threshold: the create RPC can still be in flight, so the
    // row stays non-terminal and the client keeps its operation key.
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: makeLedgerRow({
        canonical_result: canonicalIds,
        admitted_at: new Date(
          Date.now() - (SESSION_CREATE_ABANDON_AFTER_SECONDS - 60) * 1000
        ).toISOString(),
      }),
    });
    getPgDbMock.mockReturnValue(makeDb([[{ sessionId: KILO_SESSION_ID }]]));
    const doStub = makeDoStub({ getMetadata: vi.fn().mockResolvedValue(null) });
    const ctx = makeContext(doStub);

    await expect(runCreate(ctx)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'creation_in_progress',
    });

    expect(doStub.getMetadata).toHaveBeenCalledTimes(2);
    expect(settleOperationMock).not.toHaveBeenCalled();
    expect(deleteCliSessionMock).not.toHaveBeenCalled();
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
  });

  it('(c-abandon) settles failed and returns the terminal error once the row outlives the abandonment age', async () => {
    // Past the threshold the original create RPC cannot still be in flight, so
    // the row is definitively lost. It settles `failed` with the abandonment
    // outcome code and the client receives the typed non-retryable failure, so
    // it rotates its operation key instead of conflicting forever.
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: makeLedgerRow({
        canonical_result: canonicalIds,
        admitted_at: new Date(
          Date.now() - (SESSION_CREATE_ABANDON_AFTER_SECONDS + 60) * 1000
        ).toISOString(),
      }),
    });
    // First: ownership present. Second: user email for the settle.
    getPgDbMock.mockReturnValue(
      makeDb([[{ sessionId: KILO_SESSION_ID }], [{ email: 'test@example.com' }]])
    );
    const doStub = makeDoStub({ getMetadata: vi.fn().mockResolvedValue(null) });
    const ctx = makeContext(doStub);

    await expect(runCreate(ctx)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'session_creation_failed',
    });

    expect(doStub.getMetadata).toHaveBeenCalledTimes(2);
    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        rowId: ROW_ID,
        status: 'failed',
        outcomeCode: SESSION_CREATE_ABANDONED_OUTCOME_CODE,
      })
    );
    expect(settleOptions(0)?.outboxEvent).toMatchObject({
      properties: { outcome: 'failed', admission: 'takeover', failure_stage: 'registration' },
    });
    // Double-execution protection stays intact: no ownership delete, no fresh create.
    expect(deleteCliSessionMock).not.toHaveBeenCalled();
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
  });

  describe('UTS runtime create', () => {
    const BEARER = 'uts-prepare-bearer';

    async function utsRow(ageSeconds: number) {
      return makeLedgerRow({
        canonical_result: {
          ...canonicalIds,
          sandboxId: 'ses-0123456789abcdef',
          sandboxProvider: 'cloudflare',
          [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: await sessionCreateIntentFingerprint(
            makeRequest({ options: { operationKey: OPERATION_KEY } }),
            true
          ),
        },
        admitted_at: new Date(Date.now() - ageSeconds * 1000).toISOString(),
      });
    }

    it('resumes the recorded allocation in the same DO while the row is younger than the abandonment age', async () => {
      admitOperationMock.mockResolvedValueOnce({
        admission: 'takeover',
        row: await utsRow(SESSION_CREATE_ABANDON_AFTER_SECONDS - 60),
      });
      getPgDbMock.mockReturnValue(makeDb([[{ sessionId: KILO_SESSION_ID }]]));
      const doStub = makeDoStub({
        getMetadata: vi.fn().mockResolvedValue(null),
        // The DO refuses to exchange again after an ambiguous outcome.
        createSessionWithInitialAdmission: vi
          .fn()
          .mockRejectedValue(new Error('Runtime delegation exchange outcome unavailable')),
      });
      const ctx = { ...makeContext(doStub), utsPrepareBearer: BEARER };

      // A thrown DO outcome is unconfirmed: the admission helper answers its 503 contract.
      await expect(runCreate(ctx)).rejects.toThrow(
        'Initial session admission could not be confirmed'
      );

      expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledOnce();
      expect(doStub.createSessionWithInitialAdmission.mock.calls[0]?.[1]).toBe(BEARER);
      expect(createdRpcInput(doStub).metadata?.identity).toMatchObject({
        sessionId: SANDBOX_SESSION_ID,
      });
      expect(settleOperationMock).not.toHaveBeenCalled();
    });

    it('settles failed past the abandonment age without reaching the DO reservation again', async () => {
      admitOperationMock.mockResolvedValueOnce({
        admission: 'takeover',
        row: await utsRow(SESSION_CREATE_ABANDON_AFTER_SECONDS + 60),
      });
      getPgDbMock.mockReturnValue(
        makeDb([[{ sessionId: KILO_SESSION_ID }], [{ email: 'test@example.com' }]])
      );
      const doStub = makeDoStub({ getMetadata: vi.fn().mockResolvedValue(null) });
      const ctx = { ...makeContext(doStub), utsPrepareBearer: BEARER };

      await expect(runCreate(ctx)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'session_creation_failed',
      });

      expect(doStub.getMetadata).toHaveBeenCalledTimes(2);
      expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
      expect(doStub.registerSessionFromMetadata).not.toHaveBeenCalled();
      expect(settleOperationMock).toHaveBeenCalledWith(
        expect.any(Object),
        expect.objectContaining({
          rowId: ROW_ID,
          status: 'failed',
          outcomeCode: SESSION_CREATE_ABANDONED_OUTCOME_CODE,
        })
      );
      expect(deleteCliSessionMock).not.toHaveBeenCalled();
    });
  });

  it('(d) settles and replays when metadata exists and the initial message is admitted', async () => {
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: makeLedgerRow({ canonical_result: canonicalIds }),
    });
    getPgDbMock.mockReturnValue(
      makeDb([[{ sessionId: KILO_SESSION_ID }], [{ email: 'test@example.com' }]])
    );
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    const result = await runCreate(ctx);

    expect(doStub.getMetadata).toHaveBeenCalledTimes(1);
    expect(doStub.getMessageResult).toHaveBeenCalledWith(INITIAL_MESSAGE_ID);
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ rowId: ROW_ID, status: 'completed', outcomeCode: 'ok' })
    );
    expect(settleOptions(0)?.outboxEvent).toMatchObject({
      properties: { outcome: 'completed', admission: 'takeover', in_organization: false },
    });
    expect(result).toEqual({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      replayed: true,
    });
  });

  it('(d) rewrites the parent child registry hint when reconciling a completed spawn', async () => {
    const request = makeRequest({
      parentCloudAgentSessionId: 'workspace_parent',
      options: { operationKey: OPERATION_KEY },
    });
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: makeLedgerRow({ canonical_result: canonicalIds }),
    });
    getPgDbMock.mockReturnValue(
      makeDb([[{ sessionId: KILO_SESSION_ID }], [{ email: 'test@example.com' }]])
    );
    const doStub = makeDoStub();

    await expect(runCreate(makeContext(doStub), request)).resolves.toEqual({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      replayed: true,
    });
    expect(doStub.recordChild).toHaveBeenCalledWith({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
      initialMessageId: INITIAL_MESSAGE_ID,
    });
  });

  it('(d) replays a reconciled spawn when the parent registry hint write fails', async () => {
    const request = makeRequest({
      parentCloudAgentSessionId: 'workspace_parent',
      options: { operationKey: OPERATION_KEY },
    });
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: makeLedgerRow({ canonical_result: canonicalIds }),
    });
    getPgDbMock.mockReturnValue(
      makeDb([[{ sessionId: KILO_SESSION_ID }], [{ email: 'test@example.com' }]])
    );
    const doStub = makeDoStub({
      recordChild: vi.fn().mockRejectedValue(new Error('parent DO unavailable')),
    });

    await expect(runCreate(makeContext(doStub), request)).resolves.toEqual({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      replayed: true,
    });
    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ rowId: ROW_ID, status: 'completed', outcomeCode: 'ok' })
    );
  });

  it('(d) settles failed and surfaces session_creation_failed when the found initial message status is failed', async () => {
    // The initial message was admitted but ended in a terminal failure. The
    // ladder must settle the row as a terminal failure and surface the typed
    // non-retryable error; a completed replay would report success against a
    // dead session and a later fresh create would double-admit the turn.
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: makeLedgerRow({ canonical_result: canonicalIds }),
    });
    // First: ownership present. Second: user email for the failure settle.
    getPgDbMock.mockReturnValue(
      makeDb([[{ sessionId: KILO_SESSION_ID }], [{ email: 'test@example.com' }]])
    );
    const doStub = makeDoStub({
      getMessageResult: vi.fn().mockResolvedValue({
        type: 'found',
        result: {
          messageId: INITIAL_MESSAGE_ID,
          status: 'failed',
          createdAt: 1,
          cloudAgentSessionId: SANDBOX_SESSION_ID,
        },
      } satisfies MessageResultRPCResponse),
    });
    const ctx = makeContext(doStub);

    await expect(runCreate(ctx)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'session_creation_failed',
    });

    expect(doStub.getMessageResult).toHaveBeenCalledWith(INITIAL_MESSAGE_ID);
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        rowId: ROW_ID,
        status: 'failed',
        outcomeCode: 'initial_admission_rejected',
      })
    );
    expect(settleOptions(0)?.outboxEvent).toMatchObject({
      eventName: 'session_create_settled',
      distinctId: 'test@example.com',
      properties: {
        outcome: 'failed',
        admission: 'takeover',
        failure_stage: 'initial_admission',
      },
    });
  });

  it('(d) settles failed and surfaces session_creation_failed when the found initial message status is interrupted', async () => {
    // An interrupted initial message is the same terminal-failure contract:
    // never settle the create as completed and never replay success.
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: makeLedgerRow({ canonical_result: canonicalIds }),
    });
    // First: ownership present. Second: user email for the failure settle.
    getPgDbMock.mockReturnValue(
      makeDb([[{ sessionId: KILO_SESSION_ID }], [{ email: 'test@example.com' }]])
    );
    const doStub = makeDoStub({
      getMessageResult: vi.fn().mockResolvedValue({
        type: 'found',
        result: {
          messageId: INITIAL_MESSAGE_ID,
          status: 'interrupted',
          createdAt: 1,
          cloudAgentSessionId: SANDBOX_SESSION_ID,
        },
      } satisfies MessageResultRPCResponse),
    });
    const ctx = makeContext(doStub);

    await expect(runCreate(ctx)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'session_creation_failed',
    });

    expect(doStub.getMessageResult).toHaveBeenCalledWith(INITIAL_MESSAGE_ID);
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        rowId: ROW_ID,
        status: 'failed',
        outcomeCode: 'initial_admission_rejected',
      })
    );
    expect(settleOptions(0)?.outboxEvent).toMatchObject({
      eventName: 'session_create_settled',
      distinctId: 'test@example.com',
      properties: {
        outcome: 'failed',
        admission: 'takeover',
        failure_stage: 'initial_admission',
      },
    });
  });

  it('(d) surfaces a typed retryable internal error instead of session_creation_failed when the terminal failure settle fails', async () => {
    // The initial message ended in a terminal failure, but the ledger DB is
    // down so the failed settle cannot be made durable. The ladder must NOT
    // swallow the failed settle and report the non-retryable
    // `session_creation_failed`: the row would stay non-terminal while the
    // client clears the key. It surfaces the typed retryable internal error
    // and the same-key retry reconciles the same failed message again.
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: makeLedgerRow({ canonical_result: canonicalIds }),
    });
    // First: ownership present. Second: user email for the failure settle.
    getPgDbMock.mockReturnValue(
      makeDb([[{ sessionId: KILO_SESSION_ID }], [{ email: 'test@example.com' }]])
    );
    const doStub = makeDoStub({
      getMessageResult: vi.fn().mockResolvedValue({
        type: 'found',
        result: {
          messageId: INITIAL_MESSAGE_ID,
          status: 'failed',
          createdAt: 1,
          cloudAgentSessionId: SANDBOX_SESSION_ID,
        },
      } satisfies MessageResultRPCResponse),
    });
    const ctx = makeContext(doStub);
    settleOperationMock.mockRejectedValueOnce(new Error('ledger db unavailable'));

    await expect(runCreate(ctx)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'session_creation_settle_failed',
      cause: expect.objectContaining({
        error: 'SESSION_CREATE_SETTLE_FAILED',
        retryable: true,
      }),
    });

    // The failed terminal settle was attempted and its rejection surfaced as
    // the retryable error: the operation row is never falsely terminalized and
    // no fresh create or completed replay ran.
    expect(doStub.getMessageResult).toHaveBeenCalledWith(INITIAL_MESSAGE_ID);
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        rowId: ROW_ID,
        status: 'failed',
        outcomeCode: 'initial_admission_rejected',
      })
    );
  });

  it('surfaces a typed retryable internal error instead of replaying when the reconcile settle fails', async () => {
    // The authoritative reconcile proved the session live and the initial
    // message admitted, but the terminal ledger settle failed. The retry must
    // NOT replay success while the row stays non-terminal: it surfaces the
    // typed retryable internal error, and the row keeps its canonical IDs for
    // the next reconcile.
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: makeLedgerRow({ canonical_result: canonicalIds }),
    });
    getPgDbMock.mockReturnValue(
      makeDb([[{ sessionId: KILO_SESSION_ID }], [{ email: 'test@example.com' }]])
    );
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);
    settleOperationMock.mockRejectedValueOnce(new Error('ledger db unavailable'));

    await expect(runCreate(ctx)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'session_creation_settle_failed',
      cause: expect.objectContaining({
        error: 'SESSION_CREATE_SETTLE_FAILED',
        retryable: true,
      }),
    });

    // The reconcile read the DO state and attempted the completed settle, but
    // the create effect was never re-run.
    expect(doStub.getMetadata).toHaveBeenCalledTimes(1);
    expect(doStub.getMessageResult).toHaveBeenCalledWith(INITIAL_MESSAGE_ID);
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ rowId: ROW_ID, status: 'completed', outcomeCode: 'ok' })
    );
  });

  it('returns CONFLICT when the recorded initial message is not admitted', async () => {
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: makeLedgerRow({ canonical_result: canonicalIds }),
    });
    getPgDbMock.mockReturnValue(makeDb([[{ sessionId: KILO_SESSION_ID }]]));
    const doStub = makeDoStub({
      getMessageResult: vi.fn().mockResolvedValue({
        type: 'message-not-found',
      } satisfies MessageResultRPCResponse),
    });
    const ctx = makeContext(doStub);

    await expect(runCreate(ctx)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'creation_in_progress',
    });

    expect(settleOperationMock).not.toHaveBeenCalled();
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
  });

  it('returns CONFLICT when a recorded initialMessageId is missing from the canonical result', async () => {
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: makeLedgerRow({
        canonical_result: {
          cloudAgentSessionId: SANDBOX_SESSION_ID,
          kiloSessionId: KILO_SESSION_ID,
        },
      }),
    });
    getPgDbMock.mockReturnValue(makeDb([[{ sessionId: KILO_SESSION_ID }]]));
    const ctx = makeContext(makeDoStub());

    await expect(runCreate(ctx)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'creation_in_progress',
    });

    expect(settleOperationMock).not.toHaveBeenCalled();
  });

  it('reconciles a duplicate_reconcile_pending row through the same ladder', async () => {
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: makeLedgerRow({ canonical_result: canonicalIds }),
    });
    getPgDbMock.mockReturnValue(
      makeDb([[{ sessionId: KILO_SESSION_ID }], [{ email: 'test@example.com' }]])
    );
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    const result = await runCreate(ctx);

    expect(doStub.getMessageResult).toHaveBeenCalledWith(INITIAL_MESSAGE_ID);
    expect(result).toEqual({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      replayed: true,
    });
  });

  it('settles a stored agent_* canonical ID failed before takeover DO or ingest writes', async () => {
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: makeLedgerRow({
        status: 'reconcile_pending',
        canonical_result: {
          cloudAgentSessionId: 'agent_12345678-1234-4234-8234-123456789abc',
          kiloSessionId: KILO_SESSION_ID,
        },
      }),
    });
    // Only the user email lookup for the settle; no ownership lookup.
    getPgDbMock.mockReturnValue(makeDb([[{ email: 'test@example.com' }]]));
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    await expect(runCreate(ctx)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'session_creation_failed',
    });

    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        rowId: ROW_ID,
        status: 'failed',
        outcomeCode: SESSION_CREATE_ABANDONED_OUTCOME_CODE,
      })
    );
    expect(doStub.getMetadata).not.toHaveBeenCalled();
    expect(doStub.getMessageResult).not.toHaveBeenCalled();
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(doStub.registerSessionFromMetadata).not.toHaveBeenCalled();
    expect(createCliSessionMock).not.toHaveBeenCalled();
    expect(deleteCliSessionMock).not.toHaveBeenCalled();
    expect(recordOperationProgressMock).not.toHaveBeenCalled();
  });

  it('regression: concurrent reconcile retries run the effect once and report creation_in_progress to the rest', async () => {
    // The first admission atomically claims the reconciliation lease and may
    // reconcile; every concurrent admission sees the live lease and must not.
    admitOperationMock
      .mockResolvedValueOnce({
        admission: 'duplicate_reconcile_pending',
        row: makeLedgerRow({ canonical_result: canonicalIds }),
      })
      .mockResolvedValue({
        admission: 'duplicate_reconcile_in_progress',
        row: makeLedgerRow({ status: 'reconcile_pending' }),
      });
    // Claim winner: ownership lookup, then the distinct-id lookup for the settle.
    getPgDbMock.mockReturnValue(
      makeDb([[{ sessionId: KILO_SESSION_ID }], [{ email: 'test@example.com' }]])
    );
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    const outcomes = await Promise.allSettled([runCreate(ctx), runCreate(ctx)]);

    expect(outcomes).toEqual(
      expect.arrayContaining([
        {
          status: 'fulfilled',
          value: {
            cloudAgentSessionId: SANDBOX_SESSION_ID,
            kiloSessionId: KILO_SESSION_ID,
            replayed: true,
          },
        },
        {
          status: 'rejected',
          reason: expect.objectContaining({ code: 'CONFLICT', message: 'creation_in_progress' }),
        },
      ])
    );
    // Exactly one retry reconciled: the ladder read the DO state once.
    expect(doStub.getMessageResult).toHaveBeenCalledTimes(1);
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(settleOperationMock).toHaveBeenCalledTimes(1);
  });

  it('regression: fresh allocation under reconcile_pending persists IDs so the next retry reconciles instead of allocating a third session', async () => {
    // The row is already reconcile-pending from an earlier unknown-transport
    // outcome whose recorded IDs are stale (the ownership row is gone). The
    // ladder must allocate fresh IDs and record them even though the row is
    // `reconcile_pending`, not `admitted`.
    admitOperationMock
      .mockResolvedValueOnce({
        admission: 'duplicate_reconcile_pending',
        row: makeLedgerRow({
          status: 'reconcile_pending',
          canonical_result: {
            cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000000',
            kiloSessionId: 'ses_stale_a',
            initialMessageId: 'msg_stale_a',
          },
        }),
      })
      .mockResolvedValueOnce({
        admission: 'duplicate_reconcile_pending',
        row: makeLedgerRow({
          status: 'reconcile_pending',
          canonical_result: canonicalIds,
        }),
      });

    // Attempt 1: stale-A ownership lookup is absent (fresh create), then the
    // distinct-id lookup for the fresh create. Attempt 2: fresh-B ownership
    // lookup is present, then the distinct-id lookup for the settle.
    getPgDbMock.mockReturnValue(
      makeDb([
        [],
        [{ email: 'test@example.com' }],
        [{ sessionId: KILO_SESSION_ID }],
        [{ email: 'test@example.com' }],
      ])
    );

    // Unknown transport on the fresh allocation's DO call; any hypothetical
    // third allocation would hit the default stub and fail the call-count
    // assertions below.
    const doStub = makeDoStub({
      createSessionWithInitialAdmission: vi.fn().mockRejectedValueOnce(new Error('rpc timed out')),
    });
    const ctx = makeContext(doStub);

    // First retry: fresh allocation, then unknown transport.
    await expect(runCreate(ctx)).rejects.toThrow(
      'Initial session admission could not be confirmed'
    );

    // The fresh allocation recorded its new IDs on the reconcile_pending row
    // and the unknown transport kept the row reconcile-pending.
    expect(recordOperationProgressMock).toHaveBeenCalledWith(
      expect.any(Object),
      ROW_ID,
      expect.objectContaining({
        cloudAgentSessionId: SANDBOX_SESSION_ID,
        kiloSessionId: KILO_SESSION_ID,
        initialMessageId: INITIAL_MESSAGE_ID,
        [SESSION_CREATE_WORKTREE_ENABLED_KEY]: false,
        [SESSION_CREATE_FINALIZATION_VERSION_KEY]: 1,
        createIntentFingerprint: expect.any(String),
        sandboxAllocation: expect.any(String),
      })
    );
    expect(markReconcilePendingMock).toHaveBeenCalledWith(expect.any(Object), {
      rowId: ROW_ID,
    });

    // Second retry: reconciles the freshly recorded IDs; no third allocation.
    const result = await runCreate(ctx);

    expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledTimes(1);
    expect(doStub.getMessageResult).toHaveBeenCalledWith(INITIAL_MESSAGE_ID);
    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        rowId: ROW_ID,
        status: 'completed',
        outcomeCode: 'ok',
        canonicalResult: {
          cloudAgentSessionId: SANDBOX_SESSION_ID,
          kiloSessionId: KILO_SESSION_ID,
        },
      })
    );
    expect(result).toEqual({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      replayed: true,
    });
  });
});

describe('createSessionWithLedger worktree and ownership reconciliation', () => {
  const sandboxId = 'ses-0123456789abcdef';

  beforeEach(() => {
    vi.clearAllMocks();
    admitOperationMock.mockReset();
    fetchByocVercelEnrollmentMock.mockReset();
    getPgDbMock.mockReturnValue(makeDb([[{ email: 'test@example.com' }]]));
    generateSessionIdMock.mockReturnValue(WORKSPACE_SESSION_ID);
    generateKiloSessionIdMock.mockReturnValue(KILO_SESSION_ID);
    selectControlPlaneSandboxMock.mockResolvedValue(PLACED_SANDBOX_DECISION);
    admitOperationMock.mockResolvedValue({ admission: 'admitted', row: makeLedgerRow() });
    settleOperationMock.mockResolvedValue({ settled: true });
    markReconcilePendingMock.mockResolvedValue({});
    recordOperationProgressMock.mockResolvedValue(undefined);
    // A resumed ingest create requires a ready acknowledgement, so the default
    // mock answers with one for paths that reach the ingest.
    createCliSessionMock.mockReset().mockResolvedValue({ status: 'ready' });
    recordSessionFailureMock.mockResolvedValue(undefined);
  });

  function request(overrides: Partial<SessionCreateRequest> = {}): SessionCreateRequest {
    return makeRequest({
      finalization: { autoCommit: true, condenseOnComplete: true },
      options: {
        operationKey: OPERATION_KEY,
        createdOnPlatform: 'cloud-agent-web',
        clientProvenance: 'browser',
      },
      ...overrides,
    });
  }

  function context(doStub: ReturnType<typeof makeDoStub>): SessionRegistrationContext {
    const ctx = makeContext(doStub);
    return ctx;
  }

  function ownershipRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      sessionId: KILO_SESSION_ID,
      cloudAgentSessionId: WORKSPACE_SESSION_ID,
      cloudAgentSessionScopeId: WORKSPACE_SESSION_ID,
      organizationId: null,
      worktreeId: WORKTREE_ID,
      ...overrides,
    };
  }

  async function canonicalProgress(
    input: SessionCreateRequest,
    overrides: Record<string, unknown> = {}
  ): Promise<Record<string, unknown>> {
    const effective = {
      ...input,
      finalization: { ...input.finalization, autoCommit: false },
    };
    return {
      cloudAgentSessionId: WORKSPACE_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      initialMessageId: INITIAL_MESSAGE_ID,
      sandboxId,
      sandboxProvider: 'cloudflare',
      [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: await sessionCreateIntentFingerprint(effective),
      ...overrides,
    };
  }

  it.each(
    [false, true].flatMap(clone =>
      [false, true].flatMap(ownershipExists =>
        [undefined, 'release/1'].map(branch => ({ clone, ownershipExists, branch }))
      )
    )
  )(
    'preserves the registered branch on retry (clone=$clone, ownership=$ownershipExists, upstream=$branch)',
    async ({ clone, ownershipExists, branch }) => {
      const input = request({
        repository: { type: 'github', repo: 'acme/repo', branch },
        ...(clone
          ? {
              initialTurn: undefined,
              clone: { cloneFromKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa' },
              options: {
                operationKey: OPERATION_KEY,
                createdOnPlatform: 'cloud-agent-web',
                clientProvenance: 'agent-manager',
                workspaceContinuation: true,
              },
            }
          : {}),
      });
      const stub = makeDoStub({ getMetadata: vi.fn().mockResolvedValue(null) });
      const ctx = context(stub);
      const register = clone
        ? stub.registerSessionFromMetadata
        : stub.createSessionWithInitialAdmission;
      register.mockRejectedValueOnce(new Error('registration response lost'));
      createCliSessionMock.mockResolvedValue({ status: 'ready' });

      await expect(runCreate(ctx, input)).rejects.toThrow(
        clone ? 'registration response lost' : 'Initial session admission could not be confirmed'
      );
      const progress = Object.assign(
        {},
        ...recordOperationProgressMock.mock.calls.map(call => call[2])
      );
      const generatedBranch = `kilo/${await generateBranchSlugFromSeed(WORKTREE_ID)}`;
      expect(progress.generatedBranch).toBe(generatedBranch);
      const expectedBranch = branch ?? generatedBranch;
      expect(createdMetadata(stub)?.workspace?.branchName).toBe(expectedBranch);
      expect(createCliSessionMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ gitBranch: expectedBranch })
      );

      admitOperationMock.mockResolvedValueOnce({
        admission: 'duplicate_reconcile_pending',
        row: makeLedgerRow({ status: 'reconcile_pending', canonical_result: progress }),
      });
      getPgDbMock.mockReturnValue(
        makeDb([ownershipExists ? [ownershipRow()] : [], [{ email: 'test@example.com' }]])
      );
      await expect(runCreate(ctx, input)).resolves.toMatchObject({ replayed: true });

      expect(register.mock.calls.map(([arg]) => arg.metadata.workspace.branchName)).toEqual([
        expectedBranch,
        expectedBranch,
      ]);
      expect(createCliSessionMock).toHaveBeenCalledTimes(ownershipExists ? 1 : 2);
      for (const [, ownership] of createCliSessionMock.mock.calls) {
        expect(ownership.gitBranch).toBe(expectedBranch);
      }
      expect(generateSessionIdMock).toHaveBeenCalledOnce();
      expect(deleteCliSessionMock).not.toHaveBeenCalled();
    }
  );

  it.each(
    [false, true].flatMap(clone =>
      [false, true].flatMap(ownershipExists =>
        ['takeover', 'duplicate_reconcile_pending'].map(admission => ({
          clone,
          ownershipExists,
          admission,
        }))
      )
    )
  )(
    'restores the recorded branch across generator changes (clone=$clone, ownership=$ownershipExists, admission=$admission)',
    async ({ clone, ownershipExists, admission }) => {
      const input = request({
        ...(clone
          ? {
              initialTurn: undefined,
              clone: { cloneFromKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa' },
              options: {
                operationKey: OPERATION_KEY,
                createdOnPlatform: 'cloud-agent-web',
                clientProvenance: 'agent-manager',
                workspaceContinuation: true,
              },
            }
          : {}),
      });
      const generatedBranch = 'kilo/from-original-deployment';
      expect(generatedBranch).not.toBe(`kilo/${await generateBranchSlugFromSeed(WORKTREE_ID)}`);
      const progress = await canonicalProgress(input, {
        generatedBranch,
        [SESSION_CREATE_WORKTREE_ENABLED_KEY]: true,
      });
      admitOperationMock.mockResolvedValueOnce({
        admission,
        row: makeLedgerRow({ status: 'reconcile_pending', canonical_result: progress }),
      });
      getPgDbMock.mockReturnValue(
        makeDb([ownershipExists ? [ownershipRow()] : [], [{ email: 'test@example.com' }]])
      );
      createCliSessionMock.mockResolvedValue({ status: 'ready' });
      const stub = makeDoStub({ getMetadata: vi.fn().mockResolvedValue(null) });

      await expect(runCreate(context(stub), input)).resolves.toMatchObject({ replayed: true });

      expect(createdMetadata(stub)?.workspace).toMatchObject({
        branchName: generatedBranch,
      });
      expect(createCliSessionMock).toHaveBeenCalledTimes(ownershipExists ? 0 : 1);
      if (!ownershipExists) {
        expect(createCliSessionMock).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ gitBranch: generatedBranch })
        );
      }
      expect(generateSessionIdMock).not.toHaveBeenCalled();
    }
  );

  it.each([false, true])(
    'restores modern authorization after a lost ownership response (registered=%s)',
    async registered => {
      const input = request();
      const stub = makeDoStub({
        getMetadata: vi
          .fn()
          .mockResolvedValue(registered ? { identity: { sessionId: WORKSPACE_SESSION_ID } } : null),
      });
      const ctx = modernContext(context(stub));
      createCliSessionMock.mockRejectedValueOnce(new Error('ownership response lost after commit'));
      await expect(runCreate(ctx, input)).rejects.toThrow('ownership response lost after commit');
      const progress = Object.assign(
        {},
        ...recordOperationProgressMock.mock.calls.map(call => call[2])
      );
      admitOperationMock.mockResolvedValueOnce({
        admission: 'duplicate_reconcile_pending',
        row: makeLedgerRow({ status: 'reconcile_pending', canonical_result: progress }),
      });
      getPgDbMock.mockReturnValue(makeDb([[ownershipRow()], [{ email: 'test@example.com' }]]));
      vi.mocked(createRuntimeAuthorization).mockClear();
      vi.mocked(assertKiloModelAvailable).mockClear();
      await expect(runCreate(ctx, input)).resolves.toMatchObject({
        cloudAgentSessionId: WORKSPACE_SESSION_ID,
        kiloSessionId: KILO_SESSION_ID,
        replayed: true,
      });
      if (registered) {
        expect(createRuntimeAuthorization).not.toHaveBeenCalled();
        expect(stub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
      } else {
        expect(createRuntimeAuthorization).toHaveBeenCalledWith(
          expect.objectContaining({
            token: ctx.authToken,
            resourceId: WORKSPACE_SESSION_ID,
            resourceKind: 'cloud-agent-next',
          })
        );
        const rpcInput = createdRpcInput(stub);
        expect(rpcInput.metadata?.auth).toMatchObject({
          kilocodeToken: 'runtime-token',
          kiloSessionId: KILO_SESSION_ID,
        });
        expect(rpcInput.runtimeAuthorizationSeal).toBe('runtime-seal');
        expect(rpcInput.message).toMatchObject({ messageId: INITIAL_MESSAGE_ID });
        expect(assertKiloModelAvailable).toHaveBeenCalledWith(
          expect.objectContaining({ originalToken: 'runtime-token' })
        );
      }
      expect(createCliSessionMock).toHaveBeenCalledTimes(1);
      expect(generateSessionIdMock).toHaveBeenCalledTimes(1);
      expect(deleteCliSessionMock).not.toHaveBeenCalled();
    }
  );

  it('filters unavailable built-in agent models when resuming an allocation', async () => {
    const organizationId = 'f47ac10b-58cc-4372-a567-0e02b2c3d491';
    const createdOnPlatform = 'cloud-agent-web';
    const builtinAgents = {
      plan: { model: 'blocked/model', variant: 'high', disable: true },
      debug: { model: 'allowed/model', variant: 'low' },
      ask: { model: null },
    };
    const input = request({
      options: { ...request().options, kilocodeOrganizationId: organizationId },
      profile: { resolved: { builtinAgents } },
    });
    const stub = makeDoStub({ getMetadata: vi.fn().mockResolvedValue(null) });
    const ctx = modernContext(context(stub), organizationId);
    vi.mocked(assertKiloModelAvailable).mockImplementation(async ({ submittedModel }) => {
      if (submittedModel === 'blocked/model') {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'model blocked for organization' });
      }
    });
    const progress = await canonicalProgress(input);
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: makeLedgerRow({
        organization_id: organizationId,
        status: 'reconcile_pending',
        canonical_result: progress,
      }),
    });
    getPgDbMock.mockReturnValue(
      makeDb([[ownershipRow({ organizationId })], [{ email: 'test@example.com' }]])
    );

    await expect(runCreate(ctx, input)).resolves.toMatchObject({
      cloudAgentSessionId: WORKSPACE_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      replayed: true,
    });

    expect(createdMetadata(stub)?.profile?.builtinAgents).toEqual({
      plan: { disable: true },
      debug: { model: 'allowed/model', variant: 'low' },
      ask: { model: null },
    });
    expect(assertKiloModelAvailable).toHaveBeenCalledWith(
      expect.objectContaining({
        submittedModel: 'blocked/model',
        originalToken: 'runtime-token',
        originalOrganizationId: organizationId,
        createdOnPlatform,
      })
    );
    expect(assertKiloModelAvailable).toHaveBeenCalledWith(
      expect.objectContaining({
        submittedModel: 'allowed/model',
        originalToken: 'runtime-token',
        originalOrganizationId: organizationId,
        createdOnPlatform,
      })
    );
    expect(input.profile?.resolved?.builtinAgents).toEqual(builtinAgents);
  });

  it.each(['admission', 'model'] as const)(
    'fails closed on resumed modern %s rejection',
    async failure => {
      const input = request();
      const stub = makeDoStub({ getMetadata: vi.fn().mockResolvedValue(null) });
      const ctx = modernContext(context(stub));
      const progress = await canonicalProgress(input);
      admitOperationMock.mockResolvedValueOnce({
        admission: 'duplicate_reconcile_pending',
        row: makeLedgerRow({ status: 'reconcile_pending', canonical_result: progress }),
      });
      getPgDbMock.mockReturnValue(makeDb([[ownershipRow()], [{ email: 'test@example.com' }]]));
      if (failure === 'admission') {
        vi.mocked(createRuntimeAuthorization).mockRejectedValueOnce(
          new Error('Invalid runtime admission')
        );
      } else {
        vi.mocked(assertKiloModelAvailable).mockRejectedValueOnce(new Error('Model unavailable'));
      }
      await expect(runCreate(ctx, input)).rejects.toThrow(
        failure === 'admission' ? 'Invalid runtime admission' : 'Model unavailable'
      );
      expect(stub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
      expect(createCliSessionMock).not.toHaveBeenCalled();
      expect(deleteCliSessionMock).not.toHaveBeenCalled();
      expect(settleOperationMock).not.toHaveBeenCalled();
    }
  );

  it('maps a refused runtime delegation to a FORBIDDEN authorization denial', async () => {
    const input = request();
    const stub = makeDoStub({ getMetadata: vi.fn().mockResolvedValue(null) });
    const ctx = modernContext(context(stub));
    const progress = await canonicalProgress(input);
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: makeLedgerRow({ status: 'reconcile_pending', canonical_result: progress }),
    });
    getPgDbMock.mockReturnValue(makeDb([[ownershipRow()], [{ email: 'test@example.com' }]]));
    vi.mocked(createRuntimeAuthorization).mockRejectedValueOnce(
      new RuntimeAuthorizationRevokedError()
    );
    const rejection = await runCreate(ctx, input).catch((error: unknown) => error);
    expect(rejection).toBeInstanceOf(TRPCError);
    expect(rejection).toMatchObject({
      code: 'FORBIDDEN',
      message: 'Runtime authorization denied',
    });
    expect(stub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
  });

  it('reconciles the original BYOC worktree binding after enrollment changes without reallocating', async () => {
    const organizationId = 'f47ac10b-58cc-4372-a567-0e02b2c3d488';
    const credentialId = 'f47ac10b-58cc-4372-a567-0e02b2c3d489';
    const input = request({
      runtime: { sandboxAllocation: 'vercel-large' },
      options: { ...request().options, kilocodeOrganizationId: organizationId },
    });
    const doStub = makeDoStub({ getMetadata: vi.fn().mockResolvedValue(null) });
    const ctx = context(doStub);
    ctx.env.BYOC_VERCEL_IDS = organizationId;
    ctx.env.SANDBOX_SELECTION_IDS = organizationId;
    getPgDbMock.mockReturnValue(
      makeDb([[{ id: 'member' }], [{ email: 'test@example.com' }], [{ id: 'member' }]])
    );
    admitOperationMock.mockResolvedValueOnce({
      admission: 'admitted',
      row: makeLedgerRow({ organization_id: organizationId }),
    });
    selectControlPlaneSandboxMock.mockResolvedValueOnce({
      ...PLACED_SANDBOX_DECISION,
      provider: 'vercel',
    });
    fetchByocVercelEnrollmentMock.mockResolvedValue({
      organizationId,
      credentialId,
      setupStatus: 'ready',
    });
    createCliSessionMock.mockRejectedValueOnce(new Error('ownership response lost after commit'));

    await expect(runCreate(ctx, input)).rejects.toThrow('ownership response lost after commit');
    const storedProgress: Record<string, unknown> = Object.assign(
      {},
      ...recordOperationProgressMock.mock.calls.map(call => call[2])
    );
    const sandboxProviderBinding = {
      kind: 'vercel',
      source: { kind: 'byoc', organizationId, credentialId },
    };
    expect(storedProgress).toMatchObject({
      [SESSION_CREATE_WORKTREE_ENABLED_KEY]: true,
      sandboxId: PLACED_SANDBOX_ID,
      sandboxProvider: 'vercel',
      sandboxProviderBinding,
      sandboxAllocation: 'vercel-large',
    });
    const enrollmentLookups = fetchByocVercelEnrollmentMock.mock.calls.length;
    expect(enrollmentLookups).toBeGreaterThan(0);
    expect(fetchByocVercelEnrollmentForUserMock).not.toHaveBeenCalled();
    ctx.env.BYOC_VERCEL_IDS = '';
    const reconcileRow = makeLedgerRow({
      organization_id: organizationId,
      status: 'reconcile_pending',
      canonical_result: storedProgress,
    });
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: reconcileRow,
    });
    getPgDbMock.mockReturnValue(
      makeDb([
        [{ id: 'member' }],
        [reconcileRow],
        [ownershipRow({ organizationId })],
        [{ email: 'test@example.com' }],
      ])
    );

    await expect(runCreate(ctx, input)).resolves.toEqual({
      cloudAgentSessionId: WORKSPACE_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      worktreeId: WORKTREE_ID,
      replayed: true,
    });

    expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          workspace: expect.objectContaining({
            sandboxId: PLACED_SANDBOX_ID,
            sandboxProvider: 'vercel',
            sandboxProviderBinding,
            worktreeId: WORKTREE_ID,
            workspacePath: `/workspace/${organizationId}/${USER_ID}/worktrees/${WORKTREE_ID}`,
          }),
          finalization: input.finalization,
        }),
      })
    );
    expect(fetchByocVercelEnrollmentMock).toHaveBeenCalledTimes(enrollmentLookups);
    expect(selectControlPlaneSandboxMock).toHaveBeenCalledOnce();
    expect(generateSessionIdMock).toHaveBeenCalledOnce();
    expect(createCliSessionMock).toHaveBeenCalledOnce();
    expect(deleteCliSessionMock).not.toHaveBeenCalled();
  });

  it.each([true, false, undefined])(
    'recovers committed ownership with autoCommit=%s without changing the initial turn',
    async autoCommit => {
      const input = request({ finalization: { autoCommit, condenseOnComplete: true } });
      const doStub = makeDoStub({ getMetadata: vi.fn().mockResolvedValue(null) });
      const ctx = context(doStub);
      let ownershipCommitted = false;
      createCliSessionMock.mockImplementationOnce(async () => {
        ownershipCommitted = true;
        throw new Error('ownership response lost after commit');
      });

      await expect(runCreate(ctx, input)).rejects.toThrow('ownership response lost after commit');

      expect(ownershipCommitted).toBe(true);
      expect(markReconcilePendingMock).toHaveBeenCalledWith(expect.any(Object), { rowId: ROW_ID });
      expect(settleOperationMock).not.toHaveBeenCalled();
      expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
      expect(deleteCliSessionMock).not.toHaveBeenCalled();

      const storedProgress = Object.assign(
        {},
        ...recordOperationProgressMock.mock.calls.map(call => call[2])
      );
      admitOperationMock.mockResolvedValueOnce({
        admission: 'duplicate_reconcile_pending',
        row: makeLedgerRow({ status: 'reconcile_pending', canonical_result: storedProgress }),
      });
      getPgDbMock.mockReturnValue(makeDb([[ownershipRow()], [{ email: 'test@example.com' }]]));
      const initialTurn = input.initialTurn;
      if (!initialTurn || initialTurn.type !== 'prompt') throw new Error('Expected a prompt');

      const result = await runCreate(ctx, {
        ...input,
        initialTurn: { ...initialTurn, id: 'msg_retry_original_identity' },
      });

      expect(result).toEqual({
        cloudAgentSessionId: WORKSPACE_SESSION_ID,
        kiloSessionId: KILO_SESSION_ID,
        worktreeId: WORKTREE_ID,
        replayed: true,
      });
      expect(createCliSessionMock).toHaveBeenCalledTimes(1);
      expect(generateSessionIdMock).toHaveBeenCalledTimes(1);
      expect(generateKiloSessionIdMock).toHaveBeenCalledTimes(1);
      // The replay rebuilds the recorded placed key; it never decides a second one.
      expect(selectControlPlaneSandboxMock).toHaveBeenCalledTimes(1);
      expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledTimes(1);
      const rpcInput = createdRpcInput(doStub);
      expect(rpcInput.metadata).toMatchObject({
        identity: expect.objectContaining({ sessionId: WORKSPACE_SESSION_ID, userId: USER_ID }),
        auth: expect.objectContaining({ kiloSessionId: KILO_SESSION_ID }),
        finalization: { autoCommit, condenseOnComplete: true },
        workspace: expect.objectContaining({
          sandboxId: PLACED_SANDBOX_ID,
          sandboxKind: PLACED_SANDBOX_DECISION.sandboxKind,
          sandboxProvider: 'cloudflare-containers',
          sandboxAllocation: 'cloudflare-containers-standard-3',
          worktreeId: WORKTREE_ID,
          workspacePath: `/workspace/${USER_ID}/worktrees/${WORKTREE_ID}`,
        }),
      });
      expect(rpcInput.message).toMatchObject({
        messageId: INITIAL_MESSAGE_ID,
        turn: expect.objectContaining({ prompt: 'Build the feature' }),
      });
      expect(settleOperationMock).toHaveBeenCalledTimes(1);
      expect(settleOperationMock).toHaveBeenCalledWith(
        expect.any(Object),
        expect.objectContaining({
          rowId: ROW_ID,
          status: 'completed',
          canonicalResult: expect.objectContaining({
            cloudAgentSessionId: WORKSPACE_SESSION_ID,
            kiloSessionId: KILO_SESSION_ID,
          }),
        })
      );
      expect(deleteCliSessionMock).not.toHaveBeenCalled();
    }
  );

  describe.each(['duplicate_settled', 'takeover', 'duplicate_reconcile_pending'] as const)(
    '%s finalization identity',
    admission => {
      it.each([
        { autoCommit: false, changedAutoCommit: true },
        { autoCommit: true, changedAutoCommit: false },
        { autoCommit: undefined, changedAutoCommit: false },
      ])(
        'rejects changing new autoCommit=$autoCommit to $changedAutoCommit',
        async ({ autoCommit, changedAutoCommit }) => {
          const input = request({ finalization: { autoCommit } });
          const doStub = makeDoStub();
          const ctx = context(doStub);
          await runCreate(ctx, input);
          const storedProgress: Record<string, unknown> = Object.assign(
            {},
            ...recordOperationProgressMock.mock.calls.map(call => call[2])
          );
          vi.clearAllMocks();
          fetchByocVercelEnrollmentMock.mockReset();
          const db = makeDb([[ownershipRow()]]);
          const select = vi.spyOn(db, 'select');
          getPgDbMock.mockReturnValue(db);
          admitOperationMock.mockResolvedValueOnce({
            admission,
            row: makeLedgerRow({
              status: admission === 'duplicate_settled' ? 'completed' : 'reconcile_pending',
              canonical_result: storedProgress,
            }),
          });

          await expect(
            runCreate(ctx, { ...input, finalization: { autoCommit: changedAutoCommit } })
          ).rejects.toMatchObject({
            code: 'CONFLICT',
            message: 'session_create_intent_conflict',
          });

          expect(select).not.toHaveBeenCalled();
          expect(doStub.getMetadata).not.toHaveBeenCalled();
          expect(doStub.getMessageResult).not.toHaveBeenCalled();
          expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
          expect(createCliSessionMock).not.toHaveBeenCalled();
          expect(recordOperationProgressMock).not.toHaveBeenCalled();
          expect(settleOperationMock).not.toHaveBeenCalled();
        }
      );
    }
  );

  it('uses requested finalization when taking over before any allocation was recorded', async () => {
    const input = request();
    const doStub = makeDoStub();
    admitOperationMock.mockResolvedValueOnce({ admission: 'takeover', row: makeLedgerRow() });

    await runCreate(context(doStub), input);

    expect(recordOperationProgressMock).toHaveBeenNthCalledWith(
      1,
      expect.any(Object),
      ROW_ID,
      expect.objectContaining({
        [SESSION_CREATE_FINALIZATION_VERSION_KEY]: 2,
        [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: await sessionCreateIntentFingerprint(input),
      })
    );
    expect(createdMetadata(doStub)).toMatchObject(
      expect.objectContaining({
        finalization: input.finalization,
        workspace: expect.objectContaining({ worktreeId: WORKTREE_ID }),
      })
    );
  });

  it.each([null, 0, 3, '2', false])(
    'rejects malformed persisted finalization version %j before effects',
    async finalizationVersion => {
      const input = request();
      const doStub = makeDoStub();
      const db = makeDb([[ownershipRow()]]);
      const select = vi.spyOn(db, 'select');
      getPgDbMock.mockReturnValue(db);
      admitOperationMock.mockResolvedValueOnce({
        admission: 'duplicate_reconcile_pending',
        row: makeLedgerRow({
          status: 'reconcile_pending',
          canonical_result: await canonicalProgress(input, {
            [SESSION_CREATE_FINALIZATION_VERSION_KEY]: finalizationVersion,
          }),
        }),
      });

      await expect(runCreate(context(doStub), input)).rejects.toMatchObject({
        code: 'CONFLICT',
        message: 'creation_in_progress',
      });

      expect(select).not.toHaveBeenCalled();
      expect(doStub.getMetadata).not.toHaveBeenCalled();
      expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
      expect(createCliSessionMock).not.toHaveBeenCalled();
      expect(recordOperationProgressMock).not.toHaveBeenCalled();
      expect(settleOperationMock).not.toHaveBeenCalled();
    }
  );

  it('reconciles legacy persisted metadata without enabling auto-commit', async () => {
    const input = request();
    const metadata = {
      identity: { sessionId: WORKSPACE_SESSION_ID },
      finalization: { autoCommit: false, condenseOnComplete: true },
    };
    const doStub = makeDoStub({ getMetadata: vi.fn().mockResolvedValue(metadata) });
    const ctx = context(doStub);
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: makeLedgerRow({
        status: 'reconcile_pending',
        canonical_result: await canonicalProgress(input, {
          [SESSION_CREATE_WORKTREE_ENABLED_KEY]: true,
        }),
      }),
    });
    getPgDbMock.mockReturnValue(makeDb([[ownershipRow()], [{ email: 'test@example.com' }]]));

    await expect(runCreate(ctx, input)).resolves.toEqual({
      cloudAgentSessionId: WORKSPACE_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      worktreeId: WORKTREE_ID,
      replayed: true,
    });

    expect(metadata.finalization.autoCommit).toBe(false);
    expect(doStub.getMessageResult).toHaveBeenCalledExactlyOnceWith(INITIAL_MESSAGE_ID);
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(recordOperationProgressMock).not.toHaveBeenCalled();
    expect(createCliSessionMock).not.toHaveBeenCalled();
  });

  it('rejects bot retries of a recorded browser worktree creation', async () => {
    const input = request();
    const doStub = makeDoStub({ getMetadata: vi.fn().mockResolvedValue(null) });
    const ctx = { ...context(doStub), botId: 'reviewer' };
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: makeLedgerRow({
        status: 'reconcile_pending',
        canonical_result: await canonicalProgress(input, {
          [SESSION_CREATE_WORKTREE_ENABLED_KEY]: true,
        }),
      }),
    });
    getPgDbMock.mockReturnValue(makeDb([[ownershipRow()], [{ email: 'test@example.com' }]]));

    await expect(runCreate(ctx, input)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'session_creation_failed',
    });

    expect(doStub.getMetadata).not.toHaveBeenCalled();
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(createCliSessionMock).not.toHaveBeenCalled();
    expect(generateSessionIdMock).not.toHaveBeenCalled();
  });

  it.each([
    { worktreeEnabled: undefined, ownershipExists: false, autoCommit: true },
    { worktreeEnabled: undefined, ownershipExists: true, autoCommit: undefined },
    { worktreeEnabled: true, ownershipExists: false, autoCommit: undefined },
    { worktreeEnabled: true, ownershipExists: true, autoCommit: true },
  ])(
    'resumes legacy worktreeEnabled=$worktreeEnabled ownershipExists=$ownershipExists autoCommit=$autoCommit without metadata',
    async ({ worktreeEnabled, ownershipExists, autoCommit }) => {
      const input = request({ finalization: { autoCommit, condenseOnComplete: true } });
      const doStub = makeDoStub({ getMetadata: vi.fn().mockResolvedValue(null) });
      const ctx = context(doStub);
      const storedProgress = await canonicalProgress(input, {
        ...(worktreeEnabled !== undefined
          ? { [SESSION_CREATE_WORKTREE_ENABLED_KEY]: worktreeEnabled }
          : {}),
      });
      admitOperationMock.mockResolvedValueOnce({
        admission: 'duplicate_reconcile_pending',
        row: makeLedgerRow({
          status: 'reconcile_pending',
          canonical_result: storedProgress,
        }),
      });
      getPgDbMock.mockReturnValue(
        makeDb([ownershipExists ? [ownershipRow()] : [], [{ email: 'test@example.com' }]])
      );

      await expect(
        runCreate(ctx, {
          ...input,
          initialTurn: {
            type: 'prompt',
            prompt: 'Build the feature',
            id: 'msg_retry_original_identity',
          },
        })
      ).resolves.toEqual({
        cloudAgentSessionId: WORKSPACE_SESSION_ID,
        kiloSessionId: KILO_SESSION_ID,
        worktreeId: WORKTREE_ID,
        replayed: true,
      });

      expect(createCliSessionMock).toHaveBeenCalledTimes(ownershipExists ? 0 : 1);
      if (!ownershipExists) {
        expect(createCliSessionMock).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            sessionId: KILO_SESSION_ID,
            cloudAgentSessionId: WORKSPACE_SESSION_ID,
            kiloUserId: USER_ID,
            createdOnPlatform: 'cloud-agent-web',
            gitUrl: 'https://github.com/acme/repo',
            cloudAgentWorktreeId: WORKTREE_ID,
            cloudAgentWorktreeLocation: { sandboxId, provider: 'cloudflare' },
          })
        );
      }
      const rpcInput = createdRpcInput(doStub);
      expect(rpcInput.metadata).toMatchObject({
        finalization: { autoCommit: false, condenseOnComplete: true },
        workspace: expect.objectContaining({ worktreeId: WORKTREE_ID }),
      });
      expect(rpcInput.message).toMatchObject({
        messageId: INITIAL_MESSAGE_ID,
        turn: { type: 'prompt', prompt: 'Build the feature' },
      });
      expect(generateSessionIdMock).not.toHaveBeenCalled();
      expect(generateKiloSessionIdMock).not.toHaveBeenCalled();
      expect(recordOperationProgressMock).not.toHaveBeenCalled();
      expect(deleteCliSessionMock).not.toHaveBeenCalled();
      expect(storedProgress[SESSION_CREATE_FINALIZATION_VERSION_KEY]).toBeUndefined();
    }
  );

  it('resumes an ownership-absent continuation clone with the worktree placement', async () => {
    const input = request({
      initialTurn: undefined,
      clone: { cloneFromKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa' },
      ownershipTitle: 'Local session',
      options: {
        operationKey: OPERATION_KEY,
        createdOnPlatform: 'agent-manager',
        clientProvenance: 'agent-manager',
        workspaceContinuation: true,
      },
    });
    const doStub = makeDoStub({ getMetadata: vi.fn().mockResolvedValue(null) });
    const ctx = context(doStub);
    const storedProgress = await canonicalProgress(input, {
      [SESSION_CREATE_WORKTREE_ENABLED_KEY]: true,
    });
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: makeLedgerRow({ status: 'reconcile_pending', canonical_result: storedProgress }),
    });
    // No ownership row: the clone create resumes the stored destination IDs.
    getPgDbMock.mockReturnValue(makeDb([[], [{ email: 'test@example.com' }]]));
    createCliSessionMock.mockResolvedValueOnce({ status: 'ready' });

    await expect(runCreate(ctx, input)).resolves.toEqual({
      cloudAgentSessionId: WORKSPACE_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      worktreeId: WORKTREE_ID,
      replayed: true,
    });
    // The clone resume now sends the worktree id and location it previously
    // omitted, plus the copied source title.
    expect(createCliSessionMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        cloneFromKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
        cloudAgentWorktreeId: WORKTREE_ID,
        cloudAgentWorktreeLocation: { sandboxId, provider: 'cloudflare' },
        title: 'Local session',
      })
    );
    expect(createdMetadata(doStub)).toMatchObject({ continuation: true });
  });

  it('repeats the idempotent clone seed before a resumed registration', async () => {
    const input = request({
      initialTurn: undefined,
      clone: { cloneFromKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa' },
      ownershipTitle: 'Local session',
      options: {
        operationKey: OPERATION_KEY,
        createdOnPlatform: 'agent-manager',
        clientProvenance: 'agent-manager',
        workspaceContinuation: true,
      },
    });
    const doStub = makeDoStub({ getMetadata: vi.fn().mockResolvedValue(null) });
    const ctx = context(doStub);
    const storedProgress = await canonicalProgress(input, {
      [SESSION_CREATE_WORKTREE_ENABLED_KEY]: true,
    });
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: makeLedgerRow({ status: 'reconcile_pending', canonical_result: storedProgress }),
    });
    // Ownership present but no DO metadata: resume through the register path.
    getPgDbMock.mockReturnValue(makeDb([[ownershipRow()], [{ email: 'test@example.com' }]]));

    await expect(runCreate(ctx, input)).resolves.toEqual({
      cloudAgentSessionId: WORKSPACE_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      worktreeId: WORKTREE_ID,
      replayed: true,
    });
    // A clone-only continuation never recreates ownership and never admits an initial turn, but
    // it repeats the idempotent seed before registration so a lost copy is restored.
    expect(createCliSessionMock).not.toHaveBeenCalled();
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(doStub.seedClonedHistory).toHaveBeenCalledWith(
      expect.objectContaining({
        destinationKiloSessionId: KILO_SESSION_ID,
        sourceKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
        directory: expect.any(String),
      })
    );
    expect(doStub.seedClonedHistory.mock.invocationCallOrder[0]).toBeLessThan(
      doStub.registerSessionFromMetadata.mock.invocationCallOrder[0] ?? Infinity
    );
    expect(createdMetadata(doStub)).toMatchObject({
      continuation: true,
      clone: { cloneFromKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa' },
    });
  });

  it('keeps a registered clone destination when a lost reply retry cannot read the source', async () => {
    const input = request({
      initialTurn: undefined,
      clone: { cloneFromKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa' },
      options: {
        operationKey: OPERATION_KEY,
        createdOnPlatform: 'agent-manager',
        clientProvenance: 'agent-manager',
        workspaceContinuation: true,
      },
    });
    // The registration committed; only its reply was lost. The source is now unreadable.
    const doStub = makeDoStub({
      getMetadata: vi.fn().mockResolvedValue({ identity: { sessionId: SANDBOX_SESSION_ID } }),
    });
    const ctx = context(doStub);
    const storedProgress = await canonicalProgress(input, {
      [SESSION_CREATE_WORKTREE_ENABLED_KEY]: true,
    });
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: makeLedgerRow({ status: 'reconcile_pending', canonical_result: storedProgress }),
    });
    // No legacy ownership row: the retry takes the clone resume path.
    getPgDbMock.mockReturnValue(makeDb([[], [{ email: 'test@example.com' }]]));
    resolveCloneSourceMock.mockResolvedValueOnce(null);

    await expect(runCreate(ctx, input)).resolves.toEqual({
      cloudAgentSessionId: WORKSPACE_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      worktreeId: WORKTREE_ID,
      replayed: true,
    });
    expect(resolveCloneSourceMock).not.toHaveBeenCalled();
    expect(doStub.seedClonedHistory).not.toHaveBeenCalled();
    // The committed workspace membership is preserved.
    expect(deleteCliSessionMock).not.toHaveBeenCalled();
    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ status: 'completed', outcomeCode: 'ok' })
    );
  });

  it('does not read the source when the destination seed already completed', async () => {
    const input = request({
      initialTurn: undefined,
      clone: { cloneFromKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa' },
      options: {
        operationKey: OPERATION_KEY,
        createdOnPlatform: 'agent-manager',
        clientProvenance: 'agent-manager',
        workspaceContinuation: true,
      },
    });
    // The seed completed; the registration did not. The source is no longer readable.
    const doStub = makeDoStub({
      getMetadata: vi.fn().mockResolvedValue(null),
      hasCompletedCloneSeed: vi.fn().mockResolvedValue(true),
    });
    const ctx = context(doStub);
    const storedProgress = await canonicalProgress(input, {
      [SESSION_CREATE_WORKTREE_ENABLED_KEY]: true,
    });
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: makeLedgerRow({ status: 'reconcile_pending', canonical_result: storedProgress }),
    });
    getPgDbMock.mockReturnValue(makeDb([[], [{ email: 'test@example.com' }]]));
    resolveCloneSourceMock.mockResolvedValueOnce(null);

    await expect(runCreate(ctx, input)).resolves.toEqual({
      cloudAgentSessionId: WORKSPACE_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      worktreeId: WORKTREE_ID,
      replayed: true,
    });
    expect(doStub.hasCompletedCloneSeed).toHaveBeenCalledWith(KILO_SESSION_ID);
    expect(resolveCloneSourceMock).not.toHaveBeenCalled();
    expect(doStub.seedClonedHistory).not.toHaveBeenCalled();
    expect(deleteCliSessionMock).not.toHaveBeenCalled();
  });

  it('keeps a resolver outage retryable and recovers the same key with the recorded destination', async () => {
    const input = request({
      initialTurn: undefined,
      clone: { cloneFromKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa' },
      options: {
        operationKey: OPERATION_KEY,
        createdOnPlatform: 'agent-manager',
        clientProvenance: 'agent-manager',
        workspaceContinuation: true,
      },
    });
    resolveCloneSourceMock.mockRejectedValueOnce(
      new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Session access is temporarily unavailable',
      })
    );
    const doStub = makeDoStub({ getMetadata: vi.fn().mockResolvedValue(null) });
    const ctx = context(doStub);

    await expect(runCreate(ctx, input)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Session access is temporarily unavailable',
    });
    // The row stays retryable instead of settling failed, and the unregistered ownership is
    // rolled back.
    expect(markReconcilePendingMock).toHaveBeenCalled();
    expect(settleOperationMock).not.toHaveBeenCalled();
    expect(deleteCliSessionMock).toHaveBeenCalledTimes(1);

    // The same key resumes the recorded destination after the resolver recovers.
    const storedProgress = await canonicalProgress(input, {
      [SESSION_CREATE_WORKTREE_ENABLED_KEY]: true,
    });
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: makeLedgerRow({ status: 'reconcile_pending', canonical_result: storedProgress }),
    });
    getPgDbMock.mockReturnValue(makeDb([[], [{ email: 'test@example.com' }]]));
    const retryStub = makeDoStub({ getMetadata: vi.fn().mockResolvedValue(null) });
    const retryCtx = context(retryStub);

    await expect(runCreate(retryCtx, input)).resolves.toEqual({
      cloudAgentSessionId: WORKSPACE_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      worktreeId: WORKTREE_ID,
      replayed: true,
    });
    expect(resolveCloneSourceMock).toHaveBeenCalledTimes(2);
    expect(retryStub.seedClonedHistory).toHaveBeenCalledWith(
      expect.objectContaining({ destinationKiloSessionId: KILO_SESSION_ID })
    );
    expect(deleteCliSessionMock).toHaveBeenCalledTimes(1);
  });

  it('keeps a resolver outage on a resumed clone retryable', async () => {
    const input = request({
      initialTurn: undefined,
      clone: { cloneFromKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa' },
      options: {
        operationKey: OPERATION_KEY,
        createdOnPlatform: 'agent-manager',
        clientProvenance: 'agent-manager',
        workspaceContinuation: true,
      },
    });
    const storedProgress = await canonicalProgress(input, {
      [SESSION_CREATE_WORKTREE_ENABLED_KEY]: true,
    });
    resolveCloneSourceMock.mockRejectedValueOnce(
      new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Session access is temporarily unavailable',
      })
    );
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: makeLedgerRow({ status: 'reconcile_pending', canonical_result: storedProgress }),
    });
    getPgDbMock.mockReturnValue(makeDb([[], [{ email: 'test@example.com' }]]));
    const doStub = makeDoStub({ getMetadata: vi.fn().mockResolvedValue(null) });
    const ctx = context(doStub);

    await expect(runCreate(ctx, input)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(markReconcilePendingMock).toHaveBeenCalled();
    expect(settleOperationMock).not.toHaveBeenCalled();
    expect(deleteCliSessionMock).toHaveBeenCalledTimes(1);

    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: makeLedgerRow({ status: 'reconcile_pending', canonical_result: storedProgress }),
    });
    getPgDbMock.mockReturnValue(makeDb([[], [{ email: 'test@example.com' }]]));
    const retryStub = makeDoStub({ getMetadata: vi.fn().mockResolvedValue(null) });

    await expect(runCreate(context(retryStub), input)).resolves.toEqual({
      cloudAgentSessionId: WORKSPACE_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      worktreeId: WORKTREE_ID,
      replayed: true,
    });
    expect(resolveCloneSourceMock).toHaveBeenCalledTimes(2);
    expect(retryStub.seedClonedHistory).toHaveBeenCalled();
  });

  it('recovers a returned clone outage on the same key with the recorded destination', async () => {
    const input = request({
      initialTurn: undefined,
      clone: { cloneFromKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa' },
      options: {
        operationKey: OPERATION_KEY,
        createdOnPlatform: 'agent-manager',
        clientProvenance: 'agent-manager',
        workspaceContinuation: true,
      },
    });
    const doStub = makeDoStub({
      seedClonedHistory: vi
        .fn()
        .mockResolvedValue({ success: false, error: 'session_clone_unavailable' }),
    });
    const ctx = context(doStub);

    await expect(runCreate(ctx, input)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'session_clone_unavailable',
    });
    expect(markReconcilePendingMock).toHaveBeenCalled();
    expect(settleOperationMock).not.toHaveBeenCalled();
    expect(deleteCliSessionMock).toHaveBeenCalledTimes(1);

    const storedProgress = await canonicalProgress(input, {
      [SESSION_CREATE_WORKTREE_ENABLED_KEY]: true,
    });
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: makeLedgerRow({ status: 'reconcile_pending', canonical_result: storedProgress }),
    });
    getPgDbMock.mockReturnValue(makeDb([[], [{ email: 'test@example.com' }]]));
    const retryStub = makeDoStub({ getMetadata: vi.fn().mockResolvedValue(null) });

    await expect(runCreate(context(retryStub), input)).resolves.toEqual({
      cloudAgentSessionId: WORKSPACE_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      worktreeId: WORKTREE_ID,
      replayed: true,
    });
    expect(retryStub.seedClonedHistory).toHaveBeenCalled();
  });

  it('refuses a native clone source whose organization access was revoked', async () => {
    const input = request({
      initialTurn: undefined,
      clone: { cloneFromKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa' },
      options: {
        operationKey: OPERATION_KEY,
        createdOnPlatform: 'agent-manager',
        clientProvenance: 'agent-manager',
        workspaceContinuation: true,
      },
    });
    const doStub = makeDoStub({ getMetadata: vi.fn().mockResolvedValue(null) });
    const ctx = context(doStub);
    const storedProgress = await canonicalProgress(input, {
      [SESSION_CREATE_WORKTREE_ENABLED_KEY]: true,
    });
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: makeLedgerRow({ status: 'reconcile_pending', canonical_result: storedProgress }),
    });
    getPgDbMock.mockReturnValue(makeDb([[ownershipRow()], [{ email: 'test@example.com' }]]));
    // A source the user still owns but can no longer read is refused before the DO read.
    resolveCloneSourceMock.mockResolvedValueOnce(null);

    await expect(runCreate(ctx, input)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'source_access_denied',
    });
    expect(doStub.getSessionHistorySource).not.toHaveBeenCalled();
    expect(doStub.seedClonedHistory).not.toHaveBeenCalled();
    expect(deleteCliSessionMock).toHaveBeenCalled();
    // A definitive denial is terminal, not a retryable transport failure.
    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ status: 'failed' })
    );
    expect(markReconcilePendingMock).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'isolated Vercel sandbox',
      storedSandboxId: 'ses-fedcba9876543210',
      provider: 'vercel' as const,
    },
    {
      label: 'placed Cloudflare Containers sandbox',
      storedSandboxId: PLACED_SANDBOX_ID,
      provider: 'cloudflare-containers' as const,
      sandboxKind: 'isolated' as const,
    },
  ])(
    'restores the recorded $label without recomputing routing',
    async ({ storedSandboxId, provider, sandboxKind }) => {
      const input = request();
      const doStub = makeDoStub({ getMetadata: vi.fn().mockResolvedValue(null) });
      const ctx = context(doStub);
      const legacyGet = vi.fn(() => doStub);
      const controlGet = vi.fn(() => doStub);
      ctx.env.SANDBOX_SESSION = {
        idFromName: vi.fn((name: string) => ({ toString: () => name })),
        get: legacyGet,
      } as unknown as Env['SANDBOX_SESSION'];
      ctx.env.SANDBOX_SESSION = {
        idFromName: vi.fn((name: string) => ({ toString: () => name })),
        get: controlGet,
      } as unknown as Env['SANDBOX_SESSION'];
      admitOperationMock.mockResolvedValueOnce({
        admission: 'duplicate_reconcile_pending',
        row: makeLedgerRow({
          status: 'reconcile_pending',
          canonical_result: await canonicalProgress(input, {
            sandboxId: storedSandboxId,
            sandboxProvider: provider,
            ...(provider === 'vercel'
              ? {
                  sandboxProviderBinding: {
                    kind: 'vercel',
                    source: {
                      kind: 'byoc',
                      userId: USER_ID,
                      credentialId: '22222222-2222-4222-8222-222222222222',
                    },
                  },
                }
              : {}),
            ...(sandboxKind ? { sandboxKind } : {}),
          }),
        }),
      });
      getPgDbMock.mockReturnValue(makeDb([[ownershipRow()], [{ email: 'test@example.com' }]]));

      await expect(runCreate(ctx, input)).resolves.toEqual({
        cloudAgentSessionId: WORKSPACE_SESSION_ID,
        kiloSessionId: KILO_SESSION_ID,
        worktreeId: WORKTREE_ID,
        replayed: true,
      });

      expect(createdMetadata(doStub)).toMatchObject(
        expect.objectContaining({
          workspace: expect.objectContaining({
            sandboxId: storedSandboxId,
            sandboxProvider: provider,
            worktreeId: WORKTREE_ID,
          }),
        })
      );
      expect(createdMetadata(doStub)?.workspace?.sandboxKind).toBe(sandboxKind);
      expect(controlGet).toHaveBeenCalled();
      expect(legacyGet).not.toHaveBeenCalled();
      expect(selectControlPlaneSandboxMock).not.toHaveBeenCalled();
      expect(generateSessionIdMock).not.toHaveBeenCalled();
      expect(createCliSessionMock).not.toHaveBeenCalled();
    }
  );

  it('rejects a recorded create on a retired shared sandbox', async () => {
    const input = request();
    const doStub = makeDoStub({ getMetadata: vi.fn().mockResolvedValue(null) });
    const ctx = context(doStub);
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: makeLedgerRow({
        status: 'reconcile_pending',
        canonical_result: await canonicalProgress(input, {
          sandboxId: PLACED_SANDBOX_ID,
          sandboxProvider: 'cloudflare',
          sandboxKind: 'shared',
        }),
      }),
    });
    getPgDbMock.mockReturnValue(makeDb([[ownershipRow()], [{ email: 'test@example.com' }]]));

    await expect(runCreate(ctx, input)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('has been retired'),
    });
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
  });

  it.each([
    ['without its kind', {}],
    ['with a malformed kind', { sandboxKind: 'devcontainer' }],
  ])('never rebuilds a recorded placed key %s', async (_label, kindProgress) => {
    const input = request();
    const doStub = makeDoStub({ getMetadata: vi.fn().mockResolvedValue(null) });
    const ctx = context(doStub);
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: makeLedgerRow({
        status: 'reconcile_pending',
        canonical_result: await canonicalProgress(input, {
          sandboxId: PLACED_SANDBOX_ID,
          ...kindProgress,
        }),
      }),
    });
    getPgDbMock.mockReturnValue(makeDb([[ownershipRow()], [{ email: 'test@example.com' }]]));

    await expect(runCreate(ctx, input)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'creation_in_progress',
    });
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(selectControlPlaneSandboxMock).not.toHaveBeenCalled();
  });

  it.each([
    ['workspace', { cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000000' }],
    ['ingest scope', { cloudAgentSessionScopeId: null }],
    ['organization', { organizationId: 'another-organization' }],
    ['worktree', { worktreeId: 'worktree_00000000-0000-4000-8000-000000000000' }],
  ] as const)('rejects committed ownership with a mismatched %s', async (_label, overrides) => {
    const input = request();
    const doStub = makeDoStub({ getMetadata: vi.fn().mockResolvedValue(null) });
    const ctx = context(doStub);
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: makeLedgerRow({
        status: 'reconcile_pending',
        canonical_result: await canonicalProgress(input),
      }),
    });
    getPgDbMock.mockReturnValue(makeDb([[ownershipRow(overrides)]]));

    await expect(runCreate(ctx, input)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'operation_key_reuse_mismatch',
    });

    expect(doStub.getMetadata).not.toHaveBeenCalled();
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(createCliSessionMock).not.toHaveBeenCalled();
    expect(settleOperationMock).not.toHaveBeenCalled();
  });

  it('rejects a changed first-chat intent before recovering committed ownership', async () => {
    const input = request();
    const doStub = makeDoStub({ getMetadata: vi.fn().mockResolvedValue(null) });
    const ctx = context(doStub);
    createCliSessionMock.mockRejectedValueOnce(new Error('ownership response lost after commit'));

    await expect(runCreate(ctx, input)).rejects.toThrow('ownership response lost after commit');

    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: makeLedgerRow({
        status: 'reconcile_pending',
        canonical_result: await canonicalProgress(input),
      }),
    });
    getPgDbMock.mockReturnValue(makeDb([[ownershipRow()]]));

    await expect(
      runCreate(ctx, {
        ...input,
        initialTurn: { type: 'prompt', prompt: 'Create a different session' },
      })
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'session_create_intent_conflict',
    });

    expect(createCliSessionMock).toHaveBeenCalledTimes(1);
    expect(doStub.getMetadata).not.toHaveBeenCalled();
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(settleOperationMock).not.toHaveBeenCalled();
    expect(deleteCliSessionMock).not.toHaveBeenCalled();
  });
});

describe('createSessionWithLedger changed-intent rejection', () => {
  it.each([undefined, 'workflow', 'agent'] as const)(
    'preserves the pre-purpose ledger fingerprint without allowing purpose elevation (%s)',
    async githubAccessPurpose => {
      const request = originalRequest();
      request.repository = { type: 'github', repo: 'acme/repo', githubAccessPurpose };
      const legacyFingerprint = createHash('sha256')
        .update(
          '{"agent":{"mode":"code","model":"claude-3"},"initialTurn":{"prompt":"Build the feature","type":"prompt"},"options":{"kilocodeOrganizationId":"org-abc"},"repository":{"repo":"acme/repo","type":"github"}}'
        )
        .digest('hex');
      admitOperationMock.mockResolvedValueOnce({
        admission: 'duplicate_settled',
        row: makeLedgerRow({
          status: 'completed',
          organization_id: 'org-abc',
          canonical_result: {
            cloudAgentSessionId: SANDBOX_SESSION_ID,
            kiloSessionId: KILO_SESSION_ID,
            initialMessageId: INITIAL_MESSAGE_ID,
            [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: legacyFingerprint,
          },
        }),
      });
      const stub = makeDoStub();
      if (githubAccessPurpose === 'agent') {
        await expect(runCreate(makeContext(stub), request)).rejects.toMatchObject({
          code: 'CONFLICT',
          message: 'session_create_intent_conflict',
        });
      } else {
        expect(await sessionCreateIntentFingerprint(request)).toBe(legacyFingerprint);
        await expect(runCreate(makeContext(stub), request)).resolves.toMatchObject({
          replayed: true,
        });
      }
      expect(stub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    }
  );

  beforeEach(() => {
    vi.clearAllMocks();
    fetchByocVercelEnrollmentMock.mockReset();
    getPgDbMock.mockReturnValue(makeDb([[{ email: 'test@example.com' }]]));
    generateSessionIdMock.mockReturnValue(SANDBOX_SESSION_ID);
    generateKiloSessionIdMock.mockReturnValue(KILO_SESSION_ID);
    admitOperationMock.mockResolvedValue({
      admission: 'admitted',
      row: makeLedgerRow({ organization_id: ORIGINAL_OPTIONS.kilocodeOrganizationId }),
    });
    settleOperationMock.mockResolvedValue({ settled: true });
    markReconcilePendingMock.mockResolvedValue({});
    recordOperationProgressMock.mockResolvedValue(undefined);
  });

  const ORIGINAL_OPTIONS = {
    operationKey: OPERATION_KEY,
    kilocodeOrganizationId: 'org-abc',
  };

  function originalRequest(): SessionCreateRequest {
    return makeRequest({
      initialTurn: { type: 'prompt', prompt: 'Build the feature' },
      options: ORIGINAL_OPTIONS,
    });
  }

  /** Completed ledger row whose canonical result holds the request's intent fingerprint. */
  async function completedRowFor(request: SessionCreateRequest): Promise<OperationLedgerRow> {
    return makeLedgerRow({
      status: 'completed',
      organization_id: request.options?.kilocodeOrganizationId ?? null,
      canonical_result: {
        cloudAgentSessionId: SANDBOX_SESSION_ID,
        kiloSessionId: KILO_SESSION_ID,
        initialMessageId: INITIAL_MESSAGE_ID,
        [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: await sessionCreateIntentFingerprint(request),
      },
    });
  }

  it('replays a matching hosted checkout manifest and rejects changes without registering again', async () => {
    const integrationId = '22222222-2222-4222-8222-222222222222';
    const request: SessionCreateRequest = {
      ...originalRequest(),
      repository: { type: 'github', repo: 'acme/repo', githubIntegrationId: integrationId },
      hostedGitHubRepositories: {
        integrationId,
        primary: { id: 123, fullName: 'acme/repo' },
        additional: [{ id: 456, fullName: 'acme/other' }],
      },
    };
    const row = await completedRowFor(request);
    admitOperationMock.mockResolvedValue({ admission: 'duplicate_settled', row });
    const stub = makeDoStub();
    await expect(runCreate(makeContext(stub), request)).resolves.toMatchObject({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      replayed: true,
    });
    expect(stub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    const { hostedGitHubRepositories, ...withoutSelection } = request;
    await expectRejectedWithoutEffects(withoutSelection);
    await expectRejectedWithoutEffects({
      ...request,
      hostedGitHubRepositories: {
        ...hostedGitHubRepositories,
        primary: { id: 123, fullName: 'acme/repo' },
        integrationId,
        additional: [{ id: 789, fullName: 'acme/different' }],
      },
    });
  });

  /** Asserts the request is rejected with the typed error and no effect runs. */
  async function expectRejectedWithoutEffects(
    request: SessionCreateRequest,
    identityConflict = false,
    expectedRejection?: { code: string; message: string }
  ) {
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);
    ctx.env.SANDBOX_SELECTION_IDS = ORIGINAL_OPTIONS.kilocodeOrganizationId;
    getPgDbMock.mockReturnValue(makeDb([[{ id: 'member' }]]));

    await expect(runCreate(ctx, request)).rejects.toMatchObject(
      expectedRejection ??
        (identityConflict
          ? { code: 'CONFLICT', message: 'operation_key_reuse_mismatch' }
          : { code: 'CONFLICT', message: 'session_create_intent_conflict' })
    );

    // Rejected before replay, reconciliation, or any external effect.
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(doStub.getMetadata).not.toHaveBeenCalled();
    expect(doStub.getMessageResult).not.toHaveBeenCalled();
    expect(settleOperationMock).not.toHaveBeenCalled();
    expect(recordOperationProgressMock).not.toHaveBeenCalled();
  }

  it('records the create intent fingerprint with the first admitted create progress', async () => {
    const request = originalRequest();
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    const result = await runCreate(ctx, request);

    expect(recordOperationProgressMock).toHaveBeenCalledWith(
      expect.any(Object),
      ROW_ID,
      expect.objectContaining({
        cloudAgentSessionId: SANDBOX_SESSION_ID,
        kiloSessionId: KILO_SESSION_ID,
        initialMessageId: INITIAL_MESSAGE_ID,
        [SESSION_CREATE_WORKTREE_ENABLED_KEY]: false,
        [SESSION_CREATE_FINALIZATION_VERSION_KEY]: 2,
        createIntentFingerprint: await sessionCreateIntentFingerprint(request),
        sandboxAllocation: expect.any(String),
      })
    );
    expect(result).toEqual({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
    });
  });

  it('replays a settled row when the retry intent matches the stored fingerprint', async () => {
    const request = originalRequest();
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_settled',
      row: await completedRowFor(request),
    });
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    const result = await runCreate(ctx, request);

    expect(result).toEqual({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      replayed: true,
    });
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(settleOperationMock).not.toHaveBeenCalled();
  });

  it('preserves absent and mobile create fingerprints while distinguishing browser provenance', async () => {
    const withoutProvenance = makeRequest({
      options: { operationKey: OPERATION_KEY, createdOnPlatform: 'cloud-agent-web' },
    });
    const mobile = {
      ...withoutProvenance,
      options: { ...withoutProvenance.options, clientProvenance: 'mobile' as const },
    };
    const browser = {
      ...withoutProvenance,
      options: { ...withoutProvenance.options, clientProvenance: 'browser' as const },
    };

    expect(await sessionCreateIntentFingerprint(mobile)).toBe(
      await sessionCreateIntentFingerprint(withoutProvenance)
    );
    expect(await sessionCreateIntentFingerprint(browser)).not.toBe(
      await sessionCreateIntentFingerprint(withoutProvenance)
    );
  });

  it('does not bind the fingerprint to an allocation resolved after admission', async () => {
    const request = {
      ...originalRequest(),
      options: { ...ORIGINAL_OPTIONS, createdOnPlatform: 'cloud-agent-web' },
    };
    expect(
      await sessionCreateIntentFingerprint({
        ...request,
        savedSandboxAllocation: 'cloudflare-shared',
      })
    ).toBe(await sessionCreateIntentFingerprint(request));
  });

  it('binds interactive origin and authenticated lineage to creation intent', async () => {
    const request = originalRequest();
    const original = await sessionCreateIntentFingerprint(request);
    expect(
      await sessionCreateIntentFingerprint({
        ...request,
        options: { ...ORIGINAL_OPTIONS, createdOnPlatform: 'cloud-agent-web' },
      })
    ).not.toBe(original);
    expect(
      await sessionCreateIntentFingerprint({
        ...request,
        parentCloudAgentSessionId: 'workspace_parent',
      })
    ).not.toBe(original);
  });

  /**
   * One case per create input covered by the intent fingerprint. Each case
   * changes exactly one input on the retry; every one must reject before any
   * replay, reconciliation, or external effect.
   */
  const changedIntentCases: Array<{
    name: string;
    admission?: 'duplicate_settled' | 'takeover' | 'duplicate_reconcile_pending';
    original?: SessionCreateRequest;
    identityConflict?: boolean;
    rejection?: { code: string; message: string };
    retry: SessionCreateRequest;
  }> = [
    {
      name: 'interactive origin',
      retry: makeRequest({
        options: { ...ORIGINAL_OPTIONS, createdOnPlatform: 'cloud-agent-web' },
      }),
    },
    {
      name: 'authenticated parent lineage',
      retry: makeRequest({
        parentCloudAgentSessionId: 'workspace_parent',
        options: ORIGINAL_OPTIONS,
      }),
    },
    {
      name: 'the prompt',
      retry: makeRequest({
        initialTurn: { type: 'prompt', prompt: 'Build something else entirely' },
        options: ORIGINAL_OPTIONS,
      }),
    },
    {
      name: 'the repository',
      retry: makeRequest({
        repository: { type: 'github', repo: 'acme/other-repo' },
        options: ORIGINAL_OPTIONS,
      }),
    },
    {
      name: 'the GitHub integration',
      original: makeRequest({
        repository: {
          type: 'github',
          repo: 'acme/repo',
          githubIntegrationId: '123e4567-e89b-12d3-a456-426614174022',
        },
        options: ORIGINAL_OPTIONS,
      }),
      retry: makeRequest({
        repository: {
          type: 'github',
          repo: 'acme/repo',
          githubIntegrationId: '123e4567-e89b-12d3-a456-426614174099',
        },
        options: ORIGINAL_OPTIONS,
      }),
    },
    {
      name: 'the model',
      retry: makeRequest({ agent: { mode: 'code', model: 'gpt-4' }, options: ORIGINAL_OPTIONS }),
    },
    {
      name: 'the GitHub access purpose',
      original: makeRequest({
        repository: {
          type: 'github',
          repo: 'acme/repo',
          githubIntegrationId: '123e4567-e89b-12d3-a456-426614174022',
          githubAccessPurpose: 'workflow',
        },
        options: ORIGINAL_OPTIONS,
      }),
      retry: makeRequest({
        repository: {
          type: 'github',
          repo: 'acme/repo',
          githubIntegrationId: '123e4567-e89b-12d3-a456-426614174022',
          githubAccessPurpose: 'agent',
        },
        options: ORIGINAL_OPTIONS,
      }),
    },
    {
      name: 'the organization',
      identityConflict: true,
      retry: makeRequest({
        options: { operationKey: OPERATION_KEY, kilocodeOrganizationId: 'org-xyz' },
      }),
    },
    {
      name: 'the agent mode',
      retry: makeRequest({
        agent: { mode: 'architect', model: 'claude-3' },
        options: ORIGINAL_OPTIONS,
      }),
    },
    {
      name: 'the finalization policy',
      retry: makeRequest({ finalization: { autoCommit: true }, options: ORIGINAL_OPTIONS }),
    },
    {
      name: 'the sandbox allocation',
      rejection: { code: 'BAD_REQUEST', message: 'session_creation_failed' } as const,
      retry: makeRequest({
        runtime: { sandboxAllocation: 'cloudflare-containers-standard-4' },
        options: ORIGINAL_OPTIONS,
      }),
    },
    {
      name: 'the appended system prompt',
      retry: makeRequest({
        profile: { overrides: { appendSystemPrompt: 'Follow these extra rules' } },
        options: ORIGINAL_OPTIONS,
      }),
    },
    {
      name: 'resolved profile setup commands',
      retry: makeRequest({
        profile: { resolved: { setupCommands: ['pnpm install'] } },
        options: ORIGINAL_OPTIONS,
      }),
    },
    {
      name: 'a resolved runtime agent',
      retry: makeRequest({
        profile: {
          resolved: {
            runtimeAgents: [
              {
                slug: 'reviewer',
                name: 'Reviewer',
                config: { prompt: 'Review the diff', mode: 'subagent' },
              },
            ],
          },
        },
        options: ORIGINAL_OPTIONS,
      }),
    },
    {
      // MCP `environment`/`headers` are credential-only and excluded, but the
      // server selection itself is create behavior.
      name: 'an MCP server url',
      original: makeRequest({
        profile: {
          resolved: {
            mcpServers: {
              github: { type: 'remote', url: 'https://mcp.example.com/github', enabled: true },
            },
          },
        },
        options: ORIGINAL_OPTIONS,
      }),
      retry: makeRequest({
        profile: {
          resolved: {
            mcpServers: {
              github: { type: 'remote', url: 'https://mcp.example.com/github-v2', enabled: true },
            },
          },
        },
        options: ORIGINAL_OPTIONS,
      }),
    },
    {
      // The remote MCP `timeout` is materialized into KILO_CONFIG_CONTENT.mcp,
      // so a timeout-only change is a changed create intent.
      name: 'an MCP server timeout',
      original: makeRequest({
        profile: {
          resolved: {
            mcpServers: {
              github: { type: 'remote', url: 'https://mcp.example.com/github', timeout: 30_000 },
            },
          },
        },
        options: ORIGINAL_OPTIONS,
      }),
      retry: makeRequest({
        profile: {
          resolved: {
            mcpServers: {
              github: { type: 'remote', url: 'https://mcp.example.com/github', timeout: 60_000 },
            },
          },
        },
        options: ORIGINAL_OPTIONS,
      }),
    },
    {
      name: 'finalization on a takeover reconcile',
      admission: 'takeover',
      retry: makeRequest({
        finalization: { condenseOnComplete: true },
        options: ORIGINAL_OPTIONS,
      }),
    },
    {
      name: 'the prompt on a takeover reconcile',
      admission: 'takeover',
      retry: makeRequest({
        initialTurn: { type: 'prompt', prompt: 'A different prompt' },
        options: ORIGINAL_OPTIONS,
      }),
    },
    {
      name: 'the repository on a reconcile-pending retry',
      admission: 'duplicate_reconcile_pending',
      retry: makeRequest({
        repository: { type: 'github', repo: 'acme/changed-repo' },
        options: ORIGINAL_OPTIONS,
      }),
    },
    {
      // The clone source is immutable create input: a same-key retry that
      // points at a different source must never inherit the prior clone.
      name: 'the clone source',
      original: makeRequest({
        clone: { cloneFromKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa' },
        options: ORIGINAL_OPTIONS,
      }),
      retry: makeRequest({
        clone: { cloneFromKiloSessionId: 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb' },
        options: ORIGINAL_OPTIONS,
      }),
    },
    {
      // A fork cut is part of the clone intent: another cut is a conflict.
      name: 'the clone cut',
      original: makeRequest({
        clone: {
          cloneFromKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
          cloneUpToMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
        },
        options: ORIGINAL_OPTIONS,
      }),
      retry: makeRequest({
        clone: {
          cloneFromKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
          cloneUpToMessageId: 'msg_018f1e2d3c4cAbCdEfGhIjKlMn',
        },
        options: ORIGINAL_OPTIONS,
      }),
    },
    {
      name: 'a full clone into a cut clone',
      original: makeRequest({
        clone: { cloneFromKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa' },
        options: ORIGINAL_OPTIONS,
      }),
      retry: makeRequest({
        clone: {
          cloneFromKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
          cloneUpToMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
        },
        options: ORIGINAL_OPTIONS,
      }),
    },
  ];

  it.each(changedIntentCases)(
    'rejects a same-key retry that changes $name',
    async ({ admission = 'duplicate_settled', original, identityConflict, rejection, retry }) => {
      const originalIntent = original ?? originalRequest();
      const status =
        admission === 'duplicate_settled'
          ? 'completed'
          : admission === 'duplicate_reconcile_pending'
            ? 'reconcile_pending'
            : 'admitted';
      admitOperationMock.mockResolvedValueOnce({
        admission,
        row: makeLedgerRow({
          status,
          organization_id: originalIntent.options?.kilocodeOrganizationId ?? null,
          canonical_result: {
            cloudAgentSessionId: SANDBOX_SESSION_ID,
            kiloSessionId: KILO_SESSION_ID,
            initialMessageId: INITIAL_MESSAGE_ID,
            [SESSION_CREATE_INTENT_FINGERPRINT_KEY]:
              await sessionCreateIntentFingerprint(originalIntent),
          },
        }),
      });
      await expectRejectedWithoutEffects(retry, identityConflict, rejection);
    }
  );

  it('replays when only credential-only profile material changed between retries', async () => {
    // Rotated envVars, encrypted secrets, and MCP environment/header secrets
    // are credential-only fields excluded from the intent fingerprint: the
    // same-key retry must replay the prior session instead of rejecting.
    const original = makeRequest({
      profile: {
        id: 'prof-1',
        resolved: {
          envVars: { ORIGINAL_TOKEN: 'old-value' },
          encryptedSecrets: {
            API_KEY: {
              encryptedData: 'abc',
              encryptedDEK: 'def',
              algorithm: 'rsa-aes-256-gcm',
              version: 1,
            },
          },
          mcpServers: {
            github: {
              type: 'remote',
              url: 'https://mcp.example.com/github',
              headers: { Authorization: 'Bearer old-secret' },
            },
          },
        },
      },
      options: ORIGINAL_OPTIONS,
    });
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_settled',
      row: await completedRowFor(original),
    });
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    const result = await runCreate(
      ctx,
      makeRequest({
        profile: {
          id: 'prof-1',
          resolved: {
            envVars: { ROTATED_TOKEN: 'new-value' },
            encryptedSecrets: {
              API_KEY: {
                encryptedData: 'zzz',
                encryptedDEK: 'yyy',
                algorithm: 'rsa-aes-256-gcm',
                version: 1,
              },
            },
            mcpServers: {
              github: {
                type: 'remote',
                url: 'https://mcp.example.com/github',
                headers: { Authorization: 'Bearer new-secret' },
              },
            },
          },
        },
        options: ORIGINAL_OPTIONS,
      })
    );

    expect(result).toEqual({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      replayed: true,
    });
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(settleOperationMock).not.toHaveBeenCalled();
  });

  it('keeps the legacy replay behavior for rows recorded without an intent fingerprint', async () => {
    // Rows admitted before the fingerprint contract carry no comparison data:
    // the same-key retry keeps the current replay behavior.
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_settled',
      row: makeLedgerRow({
        status: 'completed',
        organization_id: ORIGINAL_OPTIONS.kilocodeOrganizationId,
        canonical_result: {
          cloudAgentSessionId: SANDBOX_SESSION_ID,
          kiloSessionId: KILO_SESSION_ID,
        },
      }),
    });
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    const result = await runCreate(ctx, makeRequest({ options: ORIGINAL_OPTIONS }));

    expect(result).toEqual({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      replayed: true,
    });
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
  });
});

describe('createSessionWithLedger clone allocation outcomes', () => {
  const SOURCE_KILO_SESSION_ID = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';

  beforeEach(async () => {
    vi.clearAllMocks();
    fetchByocVercelEnrollmentMock.mockReset();
    const actualPlacement =
      await vi.importActual<typeof SandboxPlacementModule>('../sandbox-placement.js');
    selectControlPlaneSandboxMock.mockReset();
    selectControlPlaneSandboxMock.mockImplementation(actualPlacement.selectControlPlaneSandbox);
    getPgDbMock.mockReturnValue(makeDb([[{ email: 'test@example.com' }]]));
    generateSessionIdMock.mockReturnValue(SANDBOX_SESSION_ID);
    generateKiloSessionIdMock.mockReturnValue(KILO_SESSION_ID);
    admitOperationMock.mockResolvedValue({
      admission: 'admitted',
      row: makeLedgerRow({}),
    });
    settleOperationMock.mockResolvedValue({ settled: true });
    markReconcilePendingMock.mockResolvedValue({});
    recordOperationProgressMock.mockResolvedValue(undefined);
    createCliSessionMock.mockResolvedValue(undefined);
  });

  function cloneRequest(): SessionCreateRequest {
    return makeRequest({
      initialTurn: undefined,
      clone: { cloneFromKiloSessionId: SOURCE_KILO_SESSION_ID },
      options: { operationKey: OPERATION_KEY },
    });
  }

  function cloneWebRequest(): SessionCreateRequest {
    return makeRequest({
      initialTurn: undefined,
      clone: { cloneFromKiloSessionId: SOURCE_KILO_SESSION_ID },
      options: {
        operationKey: OPERATION_KEY,
        createdOnPlatform: 'cloud-agent-web',
        clientProvenance: 'browser',
        workspaceContinuation: true,
      },
    });
  }

  it('forwards the clone source into the ingest call and continues on ready', async () => {
    createCliSessionMock.mockResolvedValue({
      status: 'ready',
      clone: { sessionId: KILO_SESSION_ID, copiedItemCount: 3 },
    });
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    const result = await runCreate(ctx, cloneRequest());

    expect(createCliSessionMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        sessionId: KILO_SESSION_ID,
        cloudAgentSessionId: SANDBOX_SESSION_ID,
        kiloUserId: USER_ID,
        createdOnPlatform: 'cloud-agent',
        gitUrl: 'https://github.com/acme/repo',
        cloneFromKiloSessionId: SOURCE_KILO_SESSION_ID,
      })
    );
    expect(doStub.registerSessionFromMetadata.mock.calls.length).toBe(1);
    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ rowId: ROW_ID, status: 'completed', outcomeCode: 'ok' })
    );
    expect(result).toEqual({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
    });
  });

  it('forwards the clone cut into the ingest call and the stored metadata', async () => {
    const cut = 'msg_018f1e2d3c4bAbCdEfGhIjKlMn';
    createCliSessionMock.mockResolvedValue({
      status: 'ready',
      clone: { sessionId: KILO_SESSION_ID, copiedItemCount: 2 },
    });
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    await runCreate(
      ctx,
      makeRequest({
        initialTurn: undefined,
        clone: { cloneFromKiloSessionId: SOURCE_KILO_SESSION_ID, cloneUpToMessageId: cut },
        options: { operationKey: OPERATION_KEY },
      })
    );

    expect(createCliSessionMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        sessionId: KILO_SESSION_ID,
        cloudAgentSessionId: SANDBOX_SESSION_ID,
        kiloUserId: USER_ID,
        createdOnPlatform: 'cloud-agent',
        gitUrl: 'https://github.com/acme/repo',
        cloneFromKiloSessionId: SOURCE_KILO_SESSION_ID,
        cloneUpToMessageId: cut,
      })
    );
    expect(createdMetadata(doStub)?.clone).toMatchObject({
      cloneFromKiloSessionId: SOURCE_KILO_SESSION_ID,
      cloneUpToMessageId: cut,
    });
  });

  it('refuses a clone source outside the destination tenant before reading it', async () => {
    const organizationId = 'org-clone-tenant';
    admitOperationMock.mockResolvedValueOnce({
      admission: 'admitted',
      row: makeLedgerRow({ organization_id: organizationId }),
    });
    resolveCloneSourceMock.mockResolvedValueOnce(null);
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    await expect(
      runCreate(
        ctx,
        makeRequest({
          initialTurn: undefined,
          clone: { cloneFromKiloSessionId: SOURCE_KILO_SESSION_ID },
          options: { operationKey: OPERATION_KEY, kilocodeOrganizationId: organizationId },
        })
      )
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'source_access_denied' });
    expect(resolveCloneSourceMock).toHaveBeenCalledWith(
      expect.anything(),
      undefined,
      expect.objectContaining({
        kiloUserId: USER_ID,
        kiloSessionId: SOURCE_KILO_SESSION_ID,
        organizationId,
      })
    );
    expect(doStub.seedClonedHistory).not.toHaveBeenCalled();
    expect(deleteCliSessionMock).toHaveBeenCalled();
    // A definitive denial is terminal, not a retryable transport failure.
    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ status: 'failed' })
    );
    expect(markReconcilePendingMock).not.toHaveBeenCalled();
  });

  it('keeps a clone seed transport failure retryable', async () => {
    const doStub = makeDoStub({
      seedClonedHistory: vi.fn().mockRejectedValue(new Error('Network connection lost')),
    });
    const ctx = makeContext(doStub);

    await expect(runCreate(ctx, cloneRequest())).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'session_clone_unavailable',
    });
    expect(markReconcilePendingMock).toHaveBeenCalled();
    expect(settleOperationMock).not.toHaveBeenCalled();
    expect(deleteCliSessionMock).toHaveBeenCalled();
  });

  it('treats a failed source-format probe as retryable, not legacy history', async () => {
    const sourceCloudAgentSessionId = `workspace_${crypto.randomUUID()}`;
    resolveCloneSourceMock.mockResolvedValueOnce({
      kiloSessionId: SOURCE_KILO_SESSION_ID,
      organizationId: null,
      cloudAgentSessionId: sourceCloudAgentSessionId,
    });
    const doStub = makeDoStub({
      getSessionHistorySource: vi.fn().mockRejectedValue(new Error('source DO unavailable')),
    });
    const ctx = makeContext(doStub);

    await expect(runCreate(ctx, cloneRequest())).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'session_clone_unavailable',
    });
    expect(doStub.seedClonedHistory).not.toHaveBeenCalled();
    expect(markReconcilePendingMock).toHaveBeenCalled();
    expect(settleOperationMock).not.toHaveBeenCalled();
  });

  it('keeps a seed-marker probe failure retryable', async () => {
    const doStub = makeDoStub({
      hasCompletedCloneSeed: vi.fn().mockRejectedValue(new Error('destination DO unavailable')),
    });
    const ctx = makeContext(doStub);

    await expect(runCreate(ctx, cloneRequest())).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'session_clone_unavailable',
    });
    expect(resolveCloneSourceMock).not.toHaveBeenCalled();
    expect(doStub.seedClonedHistory).not.toHaveBeenCalled();
    expect(markReconcilePendingMock).toHaveBeenCalled();
    expect(settleOperationMock).not.toHaveBeenCalled();
  });

  it('keeps an invalid clone source terminal', async () => {
    const doStub = makeDoStub({
      seedClonedHistory: vi
        .fn()
        .mockResolvedValue({ success: false, error: 'session_clone_invalid_source' }),
    });
    const ctx = makeContext(doStub);

    await expect(runCreate(ctx, cloneRequest())).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'session_clone_invalid_source',
    });
    expect(markReconcilePendingMock).not.toHaveBeenCalled();
    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 'failed' })
    );
  });

  it('clones a standalone hosted chat resolved from its Session Sync summary', async () => {
    const sourceCloudAgentSessionId = `workspace_${crypto.randomUUID()}`;
    // No cli_sessions_v2 row and no workspace manifest: the user-scoped Session Sync summary
    // is the source's authority.
    resolveCloneSourceMock.mockResolvedValueOnce({
      kiloSessionId: SOURCE_KILO_SESSION_ID,
      organizationId: null,
      cloudAgentSessionId: sourceCloudAgentSessionId,
    });
    const doStub = makeDoStub({
      getSessionHistorySource: vi.fn().mockResolvedValue('v2'),
    });
    const ctx = makeContext(doStub);

    await expect(runCreate(ctx, cloneRequest())).resolves.toEqual({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
    });
    expect(doStub.getSessionHistorySource).toHaveBeenCalledWith(SOURCE_KILO_SESSION_ID);
    expect(doStub.seedClonedHistory).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceKiloSessionId: SOURCE_KILO_SESSION_ID,
        sourceCloudAgentSessionId,
        destinationKiloSessionId: KILO_SESSION_ID,
      })
    );
  });

  it('registers a clone-only workspace session on the sandbox-session namespace', async () => {
    generateSessionIdMock.mockReturnValue(WORKSPACE_SESSION_ID);
    createCliSessionMock.mockResolvedValue({
      status: 'ready',
      clone: { sessionId: KILO_SESSION_ID, copiedItemCount: 1 },
    });
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);
    const sandboxSessionIdFromName = vi.spyOn(ctx.env.SANDBOX_SESSION, 'idFromName');
    const sandboxSessionGet = vi.spyOn(ctx.env.SANDBOX_SESSION, 'get');

    await expect(runCreate(ctx, cloneWebRequest())).resolves.toEqual({
      cloudAgentSessionId: WORKSPACE_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      worktreeId: WORKTREE_ID,
    });
    expect(generateSessionIdMock).toHaveBeenCalledWith();

    expect(sandboxSessionIdFromName).toHaveBeenCalledWith(`${USER_ID}:${WORKSPACE_SESSION_ID}`);
    // The clone seed addresses the destination once before the registration does.
    expect(sandboxSessionGet).toHaveBeenCalledTimes(2);
    expect(doStub.registerSessionFromMetadata.mock.calls.length).toBe(1);
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    // A browser continuation clones a read-only session, so the wrapper must
    // restore the cloned files; only a hosted continuation skips restoration.
    expect(createdMetadata(doStub)?.continuation).toBeUndefined();
    expect(createdMetadata(doStub)?.clone).toEqual({
      cloneFromKiloSessionId: SOURCE_KILO_SESSION_ID,
    });
    expect(recordOperationProgressMock.mock.calls[0]?.[2]).not.toHaveProperty('reportingCreatedAt');
    expect(createdMetadata(doStub)).toMatchObject(
      expect.objectContaining({
        workspace: expect.objectContaining({
          credentialContainment: { github: true, gitlab: false, bitbucket: false, kilocode: true },
        }),
      })
    );
  });

  it.each(['webhook', 'scheduled'])(
    'creates a %s workspace session with a larger containers allocation',
    async createdOnPlatform => {
      const orgId = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';
      generateSessionIdMock.mockReturnValue(WORKSPACE_SESSION_ID);
      const actual =
        await vi.importActual<typeof SandboxPlacementModule>('../sandbox-placement.js');
      selectControlPlaneSandboxMock.mockImplementationOnce(actual.selectControlPlaneSandbox);
      const doStub = makeDoStub();
      const ctx = makeContext(doStub);
      ctx.env.SANDBOX_SELECTION_IDS = orgId;
      getPgDbMock.mockReturnValue(
        makeDb([[{ id: 'member' }], [{ id: 'member' }], [{ email: 'test@example.com' }]])
      );
      admitOperationMock.mockResolvedValue({
        admission: 'admitted',
        row: makeLedgerRow({ organization_id: orgId }),
      });

      await runCreate(
        ctx,
        makeRequest({
          runtime: { sandboxAllocation: 'cloudflare-containers-standard-4' },
          options: {
            operationKey: OPERATION_KEY,
            createdOnPlatform,
            kilocodeOrganizationId: orgId,
          },
        })
      );

      const metadata = parseSessionMetadata({
        ...createdMetadata(doStub),
        metadataSchemaVersion: 2,
        lifecycle: { version: 1, timestamp: 1 },
      });
      expect(metadata.workspace).toMatchObject({
        sandboxId: expect.stringMatching(/^sbx-[0-9a-f]{48}$/),
        sandboxKind: 'isolated',
        sandboxProvider: 'cloudflare-containers',
        sandboxAllocation: 'cloudflare-containers-standard-4',
      });
      expect(recordOperationProgressMock).toHaveBeenCalledWith(
        expect.anything(),
        ROW_ID,
        expect.objectContaining({ sandboxKind: 'isolated' })
      );
    }
  );

  it('allows a larger containers allocation for non-interactive sessions', async () => {
    const orgId = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);
    ctx.env.SANDBOX_SELECTION_IDS = orgId;
    getPgDbMock.mockReturnValue(
      makeDb([[{ id: 'member' }], [{ id: 'member' }], [{ email: 'test@example.com' }]])
    );
    admitOperationMock.mockResolvedValue({
      admission: 'admitted',
      row: makeLedgerRow({ organization_id: orgId }),
    });
    generateSessionIdMock.mockReturnValue(WORKSPACE_SESSION_ID);

    await runCreate(
      ctx,
      makeRequest({
        runtime: { sandboxAllocation: 'cloudflare-containers-standard-4' },
        options: {
          operationKey: OPERATION_KEY,
          createdOnPlatform: 'cli',
          kilocodeOrganizationId: orgId,
        },
      })
    );

    expect(generateSessionIdMock).toHaveBeenCalledWith();
    expect(createdMetadata(doStub)).toMatchObject(
      expect.objectContaining({
        identity: expect.objectContaining({ sessionId: WORKSPACE_SESSION_ID, orgId }),
        workspace: expect.objectContaining({
          sandboxAllocation: 'cloudflare-containers-standard-4',
          sandboxKind: 'isolated',
          sandboxProvider: 'cloudflare-containers',
        }),
      })
    );
  });

  it('routes an enrolled Code Reviewer owner to the control plane via the trusted billing origin', async () => {
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);
    generateSessionIdMock.mockReturnValue(WORKSPACE_SESSION_ID);

    await createSessionWithLedger(
      makeRequest({
        options: { operationKey: OPERATION_KEY, createdOnPlatform: 'code-review' },
      }),
      ctx,
      { ...CREATE_OPTIONS, billingOrigin: 'code-review' }
    );

    expect(generateSessionIdMock).toHaveBeenCalledWith();
    expect(createdMetadata(doStub)).toMatchObject(
      expect.objectContaining({
        identity: expect.objectContaining({ createdOnPlatform: 'code-review' }),
      })
    );
  });

  it('routes a Code Reviewer session to the control plane without code-review enrollment', async () => {
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);
    generateSessionIdMock.mockReturnValue(WORKSPACE_SESSION_ID);

    await createSessionWithLedger(
      makeRequest({
        options: { operationKey: OPERATION_KEY, createdOnPlatform: 'code-review' },
      }),
      ctx,
      { ...CREATE_OPTIONS, billingOrigin: 'code-review' }
    );

    expect(generateSessionIdMock).toHaveBeenCalledWith();
  });

  it.each([
    {
      name: 'code review',
      runtime: { sandboxAllocation: 'cloudflare-containers-standard-3' } as const,
      billingOrigin: 'code-review',
    },
  ])('rejects an allocation with $name routing before external effects', async input => {
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    await expect(
      createSessionWithLedger(
        makeRequest({
          runtime: input.runtime,
          options: { operationKey: OPERATION_KEY },
        }),
        ctx,
        { ...CREATE_OPTIONS, billingOrigin: input.billingOrigin }
      )
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Sandbox allocations cannot be combined with specialized sandbox routing',
    });

    expect(admitOperationMock).not.toHaveBeenCalled();
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
  });

  it('registers explicitly selected Vercel clone-only sessions in the control-plane Durable Object', async () => {
    const organizationId = 'f47ac10b-58cc-4372-a567-0e02b2c3d486';
    admitOperationMock.mockResolvedValueOnce({
      admission: 'admitted',
      row: makeLedgerRow({ organization_id: organizationId }),
    });
    const credentialId = 'f47ac10b-58cc-4372-a567-0e02b2c3d487';
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);
    const getControlSession = vi.spyOn(ctx.env.SANDBOX_SESSION, 'get');
    Object.assign(ctx.env, {
      BYOC_VERCEL_IDS: organizationId,
      SANDBOX_SELECTION_IDS: organizationId,
      CONTROL_PLANE_IDS: '',
    });
    getPgDbMock.mockReturnValue(
      makeDb([[{ id: 'member' }], [{ email: 'test@example.com' }], [{ id: 'member' }]])
    );
    generateSessionIdMock.mockReturnValueOnce(CONTROL_CLOUD_AGENT_SESSION_ID);
    selectControlPlaneSandboxMock.mockResolvedValueOnce({
      ...PLACED_SANDBOX_DECISION,
      provider: 'vercel',
    });
    fetchByocVercelEnrollmentMock.mockResolvedValue({
      organizationId,
      credentialId,
      setupStatus: 'ready',
    });
    createCliSessionMock.mockResolvedValue({
      status: 'ready',
      clone: { sessionId: KILO_SESSION_ID, copiedItemCount: 1 },
    });
    const request = makeRequest({
      initialTurn: undefined,
      clone: { cloneFromKiloSessionId: SOURCE_KILO_SESSION_ID },
      runtime: { sandboxAllocation: 'vercel-small' },
      options: { operationKey: OPERATION_KEY, kilocodeOrganizationId: organizationId },
    });

    const result = await runCreate(ctx, request);

    expect(generateSessionIdMock).toHaveBeenCalledWith();
    expect(recordOperationProgressMock).toHaveBeenNthCalledWith(1, expect.any(Object), ROW_ID, {
      cloudAgentSessionId: CONTROL_CLOUD_AGENT_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      [SESSION_CREATE_WORKTREE_ENABLED_KEY]: false,
      [SESSION_CREATE_FINALIZATION_VERSION_KEY]: 2,
      createIntentFingerprint: await sessionCreateIntentFingerprint(request),
      generatedBranch: `kilo/${await generateBranchSlugFromSeed(CONTROL_CLOUD_AGENT_SESSION_ID)}`,
      sandboxAllocation: 'vercel-small',
    });
    // The clone seed addresses the destination once before the registration does.
    expect(getControlSession).toHaveBeenCalledTimes(2);
    expect(doStub.registerSessionFromMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          identity: expect.objectContaining({ sessionId: CONTROL_CLOUD_AGENT_SESSION_ID }),
          workspace: expect.objectContaining({
            sandboxId: PLACED_SANDBOX_ID,
            sandboxProvider: 'vercel',
            sandboxProviderBinding: {
              kind: 'vercel',
              source: { kind: 'byoc', organizationId, credentialId },
            },
          }),
        }),
      })
    );
    expect(result).toEqual({
      cloudAgentSessionId: CONTROL_CLOUD_AGENT_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
    });
  });

  it('keeps an enrolled clone-only create on the Cloudflare default without a BYOC lookup', async () => {
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);
    Object.assign(ctx.env, { BYOC_VERCEL_IDS: '*', SANDBOX_SELECTION_IDS: USER_ID });
    fetchByocVercelEnrollmentForUserMock.mockRejectedValue(
      new Error('Vercel credentials must not be consulted for the Cloudflare default')
    );
    createCliSessionMock.mockResolvedValue({
      status: 'ready',
      clone: { sessionId: KILO_SESSION_ID, copiedItemCount: 1 },
    });

    await runCreate(ctx, cloneRequest());

    expect(fetchByocVercelEnrollmentMock).not.toHaveBeenCalled();
    expect(fetchByocVercelEnrollmentForUserMock).not.toHaveBeenCalled();
    expect(createdMetadata(doStub)).toMatchObject(
      expect.objectContaining({
        workspace: expect.objectContaining({
          sandboxProvider: 'cloudflare-containers',
          sandboxAllocation: 'cloudflare-containers-standard-3',
        }),
      })
    );
    expect(doStub.registerSessionFromMetadata).toHaveBeenCalledOnce();
  });

  it('rejects an explicit Vercel clone before ingest when BYOC setup is not ready', async () => {
    const organizationId = 'f47ac10b-58cc-4372-a567-0e02b2c3d490';
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);
    Object.assign(ctx.env, {
      BYOC_VERCEL_IDS: organizationId,
      SANDBOX_SELECTION_IDS: organizationId,
    });
    getPgDbMock.mockReturnValue(
      makeDb([[{ id: 'member' }], [{ email: 'test@example.com' }], [{ id: 'member' }]])
    );
    admitOperationMock.mockResolvedValue({
      admission: 'admitted',
      row: makeLedgerRow({ organization_id: organizationId }),
    });
    fetchByocVercelEnrollmentMock.mockResolvedValue({
      organizationId,
      credentialId: 'f47ac10b-58cc-4372-a567-0e02b2c3d491',
      setupStatus: 'pending',
    });
    selectControlPlaneSandboxMock.mockResolvedValue({
      ...PLACED_SANDBOX_DECISION,
      provider: 'vercel',
    });

    await expect(
      runCreate(ctx, {
        ...cloneRequest(),
        runtime: { sandboxAllocation: 'vercel-small' },
        options: { operationKey: OPERATION_KEY, kilocodeOrganizationId: organizationId },
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/vercel/i) });
    expect(createCliSessionMock).not.toHaveBeenCalled();
    expect(doStub.registerSessionFromMetadata).not.toHaveBeenCalled();
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
  });

  it('surfaces CONFLICT when the ownership write refuses the destination', async () => {
    createCliSessionMock.mockResolvedValue({ status: 'rejected', code: 'destination_conflict' });
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    await expect(runCreate(ctx, cloneRequest())).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'destination_conflict',
    });

    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        rowId: ROW_ID,
        status: 'failed',
        outcomeCode: 'destination_conflict',
      })
    );
    expect(markReconcilePendingMock).not.toHaveBeenCalled();
    expect(deleteCliSessionMock).not.toHaveBeenCalled();
  });

  it('routes a thrown clone ingest outcome through reconcile-pending and rethrows the raw error', async () => {
    createCliSessionMock.mockRejectedValue(new Error('session ingest unavailable'));
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    await expect(runCreate(ctx, cloneRequest())).rejects.toThrow('session ingest unavailable');

    expect(markReconcilePendingMock).toHaveBeenCalledWith(expect.any(Object), { rowId: ROW_ID });
    expect(settleOperationMock).not.toHaveBeenCalled();
  });

  it('keeps onlyIfEmpty rollback and no clone forwarding for a non-clone create', async () => {
    const doStub = makeDoStub({
      createSessionWithInitialAdmission: vi.fn().mockResolvedValue({
        success: false,
        code: 'BAD_REQUEST',
        error: 'registration rejected',
        failureBoundary: 'registration',
      } satisfies SessionMessageAdmissionResult),
    });
    const ctx = makeContext(doStub);

    await expect(runCreate(ctx)).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(createCliSessionMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        sessionId: KILO_SESSION_ID,
        cloudAgentSessionId: SANDBOX_SESSION_ID,
        kiloUserId: USER_ID,
        createdOnPlatform: 'cloud-agent',
        gitUrl: 'https://github.com/acme/repo',
      })
    );
    expect(deleteCliSessionMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        sessionId: KILO_SESSION_ID,
        kiloUserId: USER_ID,
      })
    );
  });

  it('rolls back the hosted ownership when the DO rejects registration', async () => {
    createCliSessionMock.mockResolvedValue({
      status: 'ready',
      clone: { sessionId: KILO_SESSION_ID, copiedItemCount: 1 },
    });
    const doStub = makeDoStub({
      registerSessionFromMetadata: vi.fn().mockResolvedValue({
        success: false,
        error: 'registration rejected',
      }),
    });
    const ctx = makeContext(doStub);

    await expect(runCreate(ctx, cloneRequest())).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'registration rejected',
    });

    expect(deleteCliSessionMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        sessionId: KILO_SESSION_ID,
        kiloUserId: USER_ID,
      })
    );
  });

  it('records sandbox allocation fields in ledger progress before the ingest call', async () => {
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    await runCreate(ctx);

    expect(recordOperationProgressMock).toHaveBeenCalledTimes(2);
    expect(recordOperationProgressMock).toHaveBeenNthCalledWith(2, expect.any(Object), ROW_ID, {
      sandboxId: expect.stringMatching(/^sbx-/),
      sandboxProvider: PLACED_SANDBOX_DECISION.provider,
      sandboxProviderBinding: { kind: PLACED_SANDBOX_DECISION.provider },
      sandboxKind: PLACED_SANDBOX_DECISION.sandboxKind,
    });
  });

  it('uses server time rather than supplied clone fields for registration-only allocations', async () => {
    const reportingCreatedAt = '2026-08-01T10:00:00.000Z';
    vi.useFakeTimers();
    vi.setSystemTime(reportingCreatedAt);
    createCliSessionMock.mockResolvedValueOnce({
      status: 'ready',
      clone: { sessionId: KILO_SESSION_ID, copiedItemCount: 1 },
    });
    const doStub = makeDoStub();
    const request = {
      ...cloneRequest(),
      clone: {
        cloneFromKiloSessionId: SOURCE_KILO_SESSION_ID,
        reportingCreatedAt: '2099-01-01T00:00:00.000Z',
      },
    };

    await registerNewSession(request, makeContext(doStub));

    expect(createdMetadata(doStub)).toMatchObject(
      expect.objectContaining({
        clone: { cloneFromKiloSessionId: SOURCE_KILO_SESSION_ID, reportingCreatedAt },
      })
    );
    expect(recordOperationProgressMock).not.toHaveBeenCalled();
  });

  it('does not mark clones that already have an initial turn', async () => {
    createCliSessionMock.mockResolvedValueOnce({
      status: 'ready',
      clone: { sessionId: KILO_SESSION_ID, copiedItemCount: 1 },
    });
    const doStub = makeDoStub();

    await runCreate(makeContext(doStub), {
      ...cloneRequest(),
      initialTurn: { type: 'prompt', prompt: 'continue the clone' },
    });

    expect(recordOperationProgressMock.mock.calls[0]?.[2]).not.toHaveProperty('reportingCreatedAt');
    expect(createdMetadata(doStub)?.clone).toEqual({
      cloneFromKiloSessionId: SOURCE_KILO_SESSION_ID,
    });
  });

  it('records clone-only progress without a reporting age', async () => {
    createCliSessionMock.mockResolvedValueOnce({
      status: 'ready',
      clone: { sessionId: KILO_SESSION_ID, copiedItemCount: 1 },
    });
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    await runCreate(ctx, cloneRequest());

    expect(recordOperationProgressMock).toHaveBeenNthCalledWith(
      1,
      expect.any(Object),
      ROW_ID,
      expect.objectContaining({
        cloudAgentSessionId: SANDBOX_SESSION_ID,
        kiloSessionId: KILO_SESSION_ID,
        [SESSION_CREATE_WORKTREE_ENABLED_KEY]: false,
        [SESSION_CREATE_FINALIZATION_VERSION_KEY]: 2,
        createIntentFingerprint: await sessionCreateIntentFingerprint(cloneRequest()),
      })
    );
    expect(recordOperationProgressMock.mock.calls[0]?.[2]).not.toHaveProperty('reportingCreatedAt');
    expect(createdMetadata(doStub)?.clone).toEqual({
      cloneFromKiloSessionId: SOURCE_KILO_SESSION_ID,
    });
    // A clone-only create has no synthetic initial turn, so no initialMessageId
    // is recorded and the fingerprint differs from a prompt create.
    expect(recordOperationProgressMock.mock.calls[0]?.[2]).not.toHaveProperty('initialMessageId');
    expect(await sessionCreateIntentFingerprint(cloneRequest())).not.toBe(
      await sessionCreateIntentFingerprint(
        makeRequest({ options: { operationKey: OPERATION_KEY } })
      )
    );
  });
});

describe('createSessionWithLedger clone reconciliation', () => {
  const SOURCE_KILO_SESSION_ID = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
  const STORED_MESSAGE_ID = 'msg_0123456789abStoredOriginal';

  beforeEach(async () => {
    vi.clearAllMocks();
    fetchByocVercelEnrollmentMock.mockReset();
    const actualPlacement =
      await vi.importActual<typeof SandboxPlacementModule>('../sandbox-placement.js');
    selectControlPlaneSandboxMock.mockImplementation(actualPlacement.selectControlPlaneSandbox);
    generateSessionIdMock.mockReturnValue(SANDBOX_SESSION_ID);
    generateKiloSessionIdMock.mockReturnValue(KILO_SESSION_ID);
    settleOperationMock.mockResolvedValue({ settled: true });
    markReconcilePendingMock.mockResolvedValue({});
    recordOperationProgressMock.mockResolvedValue(undefined);
    createCliSessionMock.mockResolvedValue(undefined);
  });

  function cloneRequest(overrides: Partial<SessionCreateRequest> = {}): SessionCreateRequest {
    return makeRequest({
      initialTurn: undefined,
      clone: { cloneFromKiloSessionId: SOURCE_KILO_SESSION_ID },
      options: { operationKey: OPERATION_KEY },
      ...overrides,
    });
  }

  /** Reconcile-pending clone row whose progress holds the stored destination IDs. */
  async function cloneRow(
    overrides: Record<string, unknown> = {},
    request: SessionCreateRequest = cloneRequest()
  ): Promise<OperationLedgerRow> {
    return makeLedgerRow({
      canonical_result: {
        cloudAgentSessionId: SANDBOX_SESSION_ID,
        kiloSessionId: KILO_SESSION_ID,
        sandboxId: 'ses-0123456789abcdef',
        sandboxProvider: 'cloudflare',
        [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: await sessionCreateIntentFingerprint(request),
        ...overrides,
      },
    });
  }

  it.each([undefined, 'org-registration-test'])(
    'restores modern authorization for the canonical resumed clone (organization=%s)',
    async organizationId => {
      const input = cloneRequest({
        options: { operationKey: OPERATION_KEY, kilocodeOrganizationId: organizationId },
      });
      admitOperationMock.mockResolvedValueOnce({
        admission: 'takeover',
        row: { ...(await cloneRow({}, input)), organization_id: organizationId ?? null },
      });
      createCliSessionMock.mockResolvedValueOnce({
        status: 'ready',
        clone: { sessionId: KILO_SESSION_ID, copiedItemCount: 3 },
      });
      getPgDbMock.mockReturnValue(makeDb([[], [{ email: 'test@example.com' }]]));
      const stub = makeDoStub();
      const ctx = modernContext(makeContext(stub), organizationId);
      await runCreate(ctx, input);
      expect(createRuntimeAuthorization).toHaveBeenCalledWith({
        token: ctx.authToken,
        secret: 'registration-test-secret',
        connectionString: ctx.env.HYPERDRIVE.connectionString,
        resourceKind: 'cloud-agent-next',
        resourceId: SANDBOX_SESSION_ID,
        environment: 'development',
        audienceMode: 'per-destination',
        onAdmissionRejected: expect.any(Function),
        ...(organizationId ? { organizationId } : {}),
        onBindingRejected: expect.any(Function),
      });
      expect(stub.registerSessionFromMetadata).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            identity: expect.objectContaining({ userId: USER_ID, orgId: organizationId }),
            auth: expect.objectContaining({ kilocodeToken: 'runtime-token' }),
          }),
          runtimeAuthorizationSeal: 'runtime-seal',
        })
      );
      expect(assertKiloModelAvailable).not.toHaveBeenCalled();
      expect(generateSessionIdMock).not.toHaveBeenCalled();
    }
  );

  it('registers per-destination runtime tokens when the rollout selects them', async () => {
    const input = cloneRequest({
      options: { operationKey: OPERATION_KEY, kilocodeOrganizationId: 'org-registration-test' },
    });
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: { ...(await cloneRow({}, input)), organization_id: 'org-registration-test' },
    });
    createCliSessionMock.mockResolvedValueOnce({
      status: 'ready',
      clone: { sessionId: KILO_SESSION_ID, copiedItemCount: 3 },
    });
    getPgDbMock.mockReturnValue(makeDb([[], [{ email: 'test@example.com' }]]));
    const stub = makeDoStub();
    const ctx = modernContext(makeContext(stub), 'org-registration-test');
    const tokens = {
      'kilo-api': 'api-runtime-token',
      'kilo-gateway': 'gateway-runtime-token',
      'session-ingest': 'ingest-runtime-token',
    };
    vi.mocked(createRuntimeAuthorization).mockResolvedValueOnce({
      tokens,
      authorization: { id: 'authorization-test' },
      expiresAt: '2099-01-01T00:00:00Z',
    } as Awaited<ReturnType<typeof createRuntimeAuthorization>>);
    await runCreate(ctx, input);
    expect(createRuntimeAuthorization).toHaveBeenCalledWith(
      expect.objectContaining({ audienceMode: 'per-destination' })
    );
    expect(stub.registerSessionFromMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          auth: {
            kiloSessionId: KILO_SESSION_ID,
            kilocodeToken: 'api-runtime-token',
            runtimeTokens: tokens,
          },
        }),
      })
    );
  });

  it('resumes stored clone IDs without inventing a reporting age', async () => {
    const request = cloneRequest();
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: await cloneRow({ reportingCreatedAt: '2026-08-01T10:00:00.000Z' }),
    });
    createCliSessionMock.mockResolvedValue({
      status: 'ready',
      clone: { sessionId: KILO_SESSION_ID, copiedItemCount: 3 },
    });
    // First query: ownership absent. Second: distinct-id email.
    getPgDbMock.mockReturnValue(makeDb([[], [{ email: 'test@example.com' }]]));
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    const result = await runCreate(ctx, request);

    expect(createCliSessionMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        sessionId: KILO_SESSION_ID,
        cloudAgentSessionId: SANDBOX_SESSION_ID,
        kiloUserId: USER_ID,
        createdOnPlatform: 'cloud-agent',
        gitUrl: 'https://github.com/acme/repo',
        cloneFromKiloSessionId: SOURCE_KILO_SESSION_ID,
      })
    );
    expect(doStub.registerSessionFromMetadata.mock.calls.length).toBe(1);
    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        rowId: ROW_ID,
        status: 'completed',
        outcomeCode: 'ok',
        canonicalResult: {
          cloudAgentSessionId: SANDBOX_SESSION_ID,
          kiloSessionId: KILO_SESSION_ID,
        },
      })
    );
    expect(result).toEqual({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      replayed: true,
    });
    expect(createdMetadata(doStub)?.clone).toEqual({
      cloneFromKiloSessionId: SOURCE_KILO_SESSION_ID,
    });
    expect(createdMetadata(doStub)?.clone).not.toHaveProperty('reportingCreatedAt');
    expect(recordOperationProgressMock).not.toHaveBeenCalled();
  });

  it.each([
    {
      sessionId: WORKSPACE_SESSION_ID,
      sandboxProvider: 'vercel',
      expected: { github: true, gitlab: false, bitbucket: false, kilocode: true },
    },
    {
      sessionId: WORKSPACE_SESSION_ID,
      sandboxProvider: 'cloudflare',
      expected: { github: true, gitlab: false, bitbucket: false, kilocode: true },
    },
    {
      sessionId: SANDBOX_SESSION_ID,
      sandboxProvider: 'cloudflare',
      expected: { github: true, gitlab: false, bitbucket: false, kilocode: true },
    },
  ])(
    'resumes $sandboxProvider clone containment from the stored $sessionId, not the current plane',
    async ({ sessionId, sandboxProvider, expected }) => {
      const request = cloneRequest();
      admitOperationMock.mockResolvedValueOnce({
        admission: 'takeover',
        row: await cloneRow({
          cloudAgentSessionId: sessionId,
          sandboxProvider,
          ...(sandboxProvider === 'vercel'
            ? {
                sandboxProviderBinding: {
                  kind: 'vercel',
                  source: {
                    kind: 'byoc',
                    userId: USER_ID,
                    credentialId: '22222222-2222-4222-8222-222222222222',
                  },
                },
              }
            : {}),
        }),
      });
      createCliSessionMock.mockResolvedValue({
        status: 'ready',
        clone: { sessionId: KILO_SESSION_ID, copiedItemCount: 1 },
      });
      getPgDbMock.mockReturnValue(makeDb([[], [{ email: 'test@example.com' }]]));
      const doStub = makeDoStub();
      const ctx = makeContext(doStub);

      await expect(runCreate(ctx, request)).resolves.toEqual({
        cloudAgentSessionId: sessionId,
        kiloSessionId: KILO_SESSION_ID,
        replayed: true,
      });

      expect(createdMetadata(doStub)).toMatchObject(
        expect.objectContaining({
          identity: expect.objectContaining({ sessionId }),
          workspace: expect.objectContaining({ sandboxProvider, credentialContainment: expected }),
        })
      );
      expect(generateSessionIdMock).not.toHaveBeenCalled();
    }
  );

  it('rejects an unsupported persisted sandbox provider when resuming a clone', async () => {
    const request = cloneRequest();
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: await cloneRow({ sandboxProvider: 'unsupported' }),
    });
    createCliSessionMock.mockResolvedValue({
      status: 'ready',
      clone: { sessionId: KILO_SESSION_ID, copiedItemCount: 1 },
    });
    getPgDbMock.mockReturnValue(makeDb([[], [{ email: 'test@example.com' }]]));
    const doStub = makeDoStub();

    await expect(runCreate(makeContext(doStub), request)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'creation_in_progress',
    });
  });

  it('settles a clone-only create completed when ownership and metadata are both present', async () => {
    // A fully-succeeded clone-only create records no initialMessageId, so the
    // initial-turn confirmation would conflict forever. Ownership row present +
    // DO metadata present must settle `completed` with the takeover outbox
    // event instead of `creation_in_progress`.
    const request = cloneRequest();
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: await cloneRow(),
    });
    // First query: ownership present. Second: distinct-id email.
    getPgDbMock.mockReturnValue(
      makeDb([[{ sessionId: KILO_SESSION_ID }], [{ email: 'test@example.com' }]])
    );
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    const result = await runCreate(ctx, request);

    expect(doStub.getMetadata).toHaveBeenCalledTimes(1);
    expect(doStub.getMessageResult).not.toHaveBeenCalled();
    expect(createCliSessionMock).not.toHaveBeenCalled();
    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        rowId: ROW_ID,
        status: 'completed',
        outcomeCode: 'ok',
        canonicalResult: {
          cloudAgentSessionId: SANDBOX_SESSION_ID,
          kiloSessionId: KILO_SESSION_ID,
        },
      })
    );
    expect(settleOptions(0)?.outboxEvent).toMatchObject({
      properties: { outcome: 'completed', admission: 'takeover', in_organization: false },
    });
    expect(result).toEqual({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      replayed: true,
    });
  });

  it('reconciles the parent registry hint when a clone-only create settles completed', async () => {
    const parentSessionId = 'workspace_parent';
    const request = cloneRequest({ parentCloudAgentSessionId: parentSessionId });
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: await cloneRow({}, request),
    });
    getPgDbMock.mockReturnValue(
      makeDb([[{ sessionId: KILO_SESSION_ID }], [{ email: 'test@example.com' }]])
    );
    const doStub = makeDoStub();

    await expect(runCreate(makeContext(doStub), request)).resolves.toEqual({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      replayed: true,
    });
    expect(doStub.recordChild).toHaveBeenCalledWith({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
    });
  });

  it('keeps a clone unknown outcome reconcile-pending and resumes the stored IDs on a same-key retry', async () => {
    const request = cloneRequest();
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    // Attempt 1: fresh clone create whose ingest transport outcome is unknown.
    admitOperationMock.mockResolvedValueOnce({
      admission: 'admitted',
      row: makeLedgerRow({}),
    });
    createCliSessionMock.mockRejectedValueOnce(new Error('session ingest unavailable'));
    getPgDbMock.mockReturnValue(makeDb([[{ email: 'test@example.com' }]]));

    await expect(runCreate(ctx, request)).rejects.toThrow('session ingest unavailable');
    expect(markReconcilePendingMock).toHaveBeenCalledWith(expect.any(Object), { rowId: ROW_ID });
    expect(settleOperationMock).not.toHaveBeenCalled();

    const checkpoint = Object.assign(
      {},
      ...recordOperationProgressMock.mock.calls.map(call => call[2])
    );
    expect(checkpoint).not.toHaveProperty('reportingCreatedAt');
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: await cloneRow(checkpoint),
    });
    createCliSessionMock.mockResolvedValue({
      status: 'ready',
      clone: { sessionId: KILO_SESSION_ID, copiedItemCount: 3 },
    });
    getPgDbMock.mockReturnValue(makeDb([[], [{ email: 'test@example.com' }]]));

    const result = await runCreate(ctx, request);

    expect(createCliSessionMock).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        sessionId: KILO_SESSION_ID,
        cloudAgentSessionId: SANDBOX_SESSION_ID,
        kiloUserId: USER_ID,
        createdOnPlatform: 'cloud-agent',
        gitUrl: 'https://github.com/acme/repo',
        gitBranch: `kilo/${await generateBranchSlugFromSeed(SANDBOX_SESSION_ID)}`,
        cloneFromKiloSessionId: SOURCE_KILO_SESSION_ID,
      })
    );
    expect(doStub.registerSessionFromMetadata.mock.calls.length).toBe(1);
    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        rowId: ROW_ID,
        status: 'completed',
        outcomeCode: 'ok',
      })
    );
    expect(result).toEqual({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      replayed: true,
    });
    expect(createdMetadata(doStub)?.clone).toEqual({
      cloneFromKiloSessionId: SOURCE_KILO_SESSION_ID,
    });
    expect(createdMetadata(doStub)?.workspace?.branchName).toBe(
      `kilo/${await generateBranchSlugFromSeed(SANDBOX_SESSION_ID)}`
    );
    expect(createCliSessionMock.mock.calls.map(([, input]) => input.gitBranch)).toEqual([
      createdMetadata(doStub)?.workspace?.branchName,
      createdMetadata(doStub)?.workspace?.branchName,
    ]);
  });

  it('tombstones a rejected clone so the next same-key retry allocates fresh IDs', async () => {
    const request = cloneRequest();
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    // Attempt 1: explicit clone rejection. The best-effort settle fails, so the
    // row stays non-terminal and the tombstone is what protects the retry.
    admitOperationMock.mockResolvedValueOnce({
      admission: 'admitted',
      row: makeLedgerRow({}),
    });
    createCliSessionMock.mockResolvedValueOnce({
      status: 'rejected',
      code: 'destination_conflict',
    });
    settleOperationMock.mockRejectedValueOnce(new Error('ledger db unavailable'));
    getPgDbMock.mockReturnValue(makeDb([[{ email: 'test@example.com' }]]));

    await expect(runCreate(ctx, request)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'destination_conflict',
    });

    expect(recordOperationProgressMock).toHaveBeenCalledWith(expect.any(Object), ROW_ID, {
      [SESSION_CREATE_TOMBSTONED_IDS_KEY]: {
        cloudAgentSessionId: SANDBOX_SESSION_ID,
        kiloSessionId: KILO_SESSION_ID,
      },
    });

    // Attempt 2: same-key retry sees the tombstone and allocates fresh IDs.
    const FRESH_CLOUD_ID = 'workspace_fresh_11111111-1111-1111-1111-111111111111';
    const FRESH_KILO_ID = 'ses_fresh_222222222222222222222222';
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: await cloneRow({
        [SESSION_CREATE_TOMBSTONED_IDS_KEY]: {
          cloudAgentSessionId: SANDBOX_SESSION_ID,
          kiloSessionId: KILO_SESSION_ID,
        },
      }),
    });
    generateSessionIdMock.mockReturnValueOnce(FRESH_CLOUD_ID);
    generateKiloSessionIdMock.mockReturnValueOnce(FRESH_KILO_ID);
    createCliSessionMock.mockResolvedValue({
      status: 'ready',
      clone: { sessionId: FRESH_KILO_ID, copiedItemCount: 1 },
    });
    getPgDbMock.mockReturnValue(makeDb([[], [{ email: 'test@example.com' }]]));

    const result = await runCreate(ctx, request);

    expect(createCliSessionMock).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        sessionId: FRESH_KILO_ID,
        cloudAgentSessionId: FRESH_CLOUD_ID,
        kiloUserId: USER_ID,
        createdOnPlatform: 'cloud-agent',
        gitUrl: 'https://github.com/acme/repo',
        cloneFromKiloSessionId: SOURCE_KILO_SESSION_ID,
      })
    );
    expect(doStub.registerSessionFromMetadata.mock.calls.length).toBe(1);
    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        rowId: ROW_ID,
        status: 'completed',
        outcomeCode: 'ok',
        canonicalResult: {
          cloudAgentSessionId: FRESH_CLOUD_ID,
          kiloSessionId: FRESH_KILO_ID,
        },
      })
    );
    expect(result).toEqual({
      cloudAgentSessionId: FRESH_CLOUD_ID,
      kiloSessionId: FRESH_KILO_ID,
    });
  });

  it('tombstones a rejected clone resume so the next same-key retry allocates fresh IDs', async () => {
    const request = cloneRequest();
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    // Attempt 1: same-key retry reconciles the stored IDs via the clone resume,
    // and the resume ingest rejects the clone. The tombstone is what protects
    // the retry even though the settle is best-effort.
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: await cloneRow(),
    });
    createCliSessionMock.mockResolvedValueOnce({
      status: 'rejected',
      code: 'destination_conflict',
    });
    getPgDbMock.mockReturnValue(makeDb([[], [{ email: 'test@example.com' }]]));

    await expect(runCreate(ctx, request)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'destination_conflict',
    });

    expect(createCliSessionMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        sessionId: KILO_SESSION_ID,
        cloudAgentSessionId: SANDBOX_SESSION_ID,
        kiloUserId: USER_ID,
        createdOnPlatform: 'cloud-agent',
        gitUrl: 'https://github.com/acme/repo',
        cloneFromKiloSessionId: SOURCE_KILO_SESSION_ID,
      })
    );
    expect(recordOperationProgressMock).toHaveBeenCalledWith(expect.any(Object), ROW_ID, {
      [SESSION_CREATE_TOMBSTONED_IDS_KEY]: {
        cloudAgentSessionId: SANDBOX_SESSION_ID,
        kiloSessionId: KILO_SESSION_ID,
      },
    });

    // Attempt 2: same-key retry sees the tombstone and allocates fresh IDs.
    const FRESH_CLOUD_ID = 'workspace_fresh_11111111-1111-1111-1111-111111111111';
    const FRESH_KILO_ID = 'ses_fresh_222222222222222222222222';
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: await cloneRow({
        [SESSION_CREATE_TOMBSTONED_IDS_KEY]: {
          cloudAgentSessionId: SANDBOX_SESSION_ID,
          kiloSessionId: KILO_SESSION_ID,
        },
      }),
    });
    generateSessionIdMock.mockReturnValueOnce(FRESH_CLOUD_ID);
    generateKiloSessionIdMock.mockReturnValueOnce(FRESH_KILO_ID);
    createCliSessionMock.mockResolvedValue({
      status: 'ready',
      clone: { sessionId: FRESH_KILO_ID, copiedItemCount: 1 },
    });
    getPgDbMock.mockReturnValue(makeDb([[], [{ email: 'test@example.com' }]]));

    const result = await runCreate(ctx, request);

    expect(createCliSessionMock).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        sessionId: FRESH_KILO_ID,
        cloudAgentSessionId: FRESH_CLOUD_ID,
        kiloUserId: USER_ID,
        createdOnPlatform: 'cloud-agent',
        gitUrl: 'https://github.com/acme/repo',
        cloneFromKiloSessionId: SOURCE_KILO_SESSION_ID,
      })
    );
    expect(doStub.registerSessionFromMetadata.mock.calls.length).toBe(1);
    expect(result).toEqual({
      cloudAgentSessionId: FRESH_CLOUD_ID,
      kiloSessionId: FRESH_KILO_ID,
    });
  });

  it('rebuilds the allocation with the stored initialMessageId, not the retry new id', async () => {
    const request = cloneRequest({
      initialTurn: { type: 'prompt', prompt: 'Build the feature', id: 'msg_retry_new' },
    });
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: await cloneRow({ initialMessageId: STORED_MESSAGE_ID }, request),
    });
    createCliSessionMock.mockResolvedValue({
      status: 'ready',
      clone: { sessionId: KILO_SESSION_ID, copiedItemCount: 1 },
    });
    getPgDbMock.mockReturnValue(makeDb([[], [{ email: 'test@example.com' }]]));
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    const result = await runCreate(ctx, request);

    const rpcInput = createdRpcInput(doStub);
    expect(rpcInput.metadata?.initialMessage).toMatchObject({
      id: STORED_MESSAGE_ID,
      prompt: 'Build the feature',
    });
    expect(rpcInput.message).toMatchObject({
      messageId: STORED_MESSAGE_ID,
      turn: expect.objectContaining({ type: 'prompt', prompt: 'Build the feature' }),
    });
    expect(result).toEqual({
      cloudAgentSessionId: SANDBOX_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      replayed: true,
    });
  });
});

describe('createSessionWithLedger non-clone rejection', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    fetchByocVercelEnrollmentMock.mockReset();
    const actualPlacement =
      await vi.importActual<typeof SandboxPlacementModule>('../sandbox-placement.js');
    selectControlPlaneSandboxMock.mockImplementation(actualPlacement.selectControlPlaneSandbox);
    generateSessionIdMock.mockReturnValue(SANDBOX_SESSION_ID);
    generateKiloSessionIdMock.mockReturnValue(KILO_SESSION_ID);
    settleOperationMock.mockResolvedValue({ settled: true });
    markReconcilePendingMock.mockResolvedValue({});
    recordOperationProgressMock.mockResolvedValue(undefined);
    createCliSessionMock.mockResolvedValue(undefined);
  });

  it('tombstones a refused non-clone create so the next same-key retry allocates fresh IDs', async () => {
    const request = makeRequest({ options: { operationKey: OPERATION_KEY } });
    const doStub = makeDoStub();
    const ctx = makeContext(doStub);

    // Attempt 1: the ingest plane refuses the destination outright. The
    // best-effort settle fails, so the row stays non-terminal and the
    // tombstone is what protects the retry.
    admitOperationMock.mockResolvedValueOnce({
      admission: 'admitted',
      row: makeLedgerRow({}),
    });
    createCliSessionMock.mockResolvedValueOnce({
      status: 'rejected',
      code: 'session_retired',
    });
    settleOperationMock.mockRejectedValueOnce(new Error('ledger db unavailable'));
    getPgDbMock.mockReturnValue(makeDb([[{ email: 'test@example.com' }]]));

    await expect(runCreate(ctx, request)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'session_retired',
    });

    expect(recordOperationProgressMock).toHaveBeenCalledWith(expect.any(Object), ROW_ID, {
      [SESSION_CREATE_TOMBSTONED_IDS_KEY]: {
        cloudAgentSessionId: SANDBOX_SESSION_ID,
        kiloSessionId: KILO_SESSION_ID,
      },
    });
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();

    // Attempt 2: the same-key retry sees the tombstone and allocates fresh IDs.
    const FRESH_CLOUD_ID = 'workspace_fresh_11111111-1111-1111-1111-111111111111';
    const FRESH_KILO_ID = 'ses_fresh_222222222222222222222222';
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: makeLedgerRow({
        canonical_result: {
          cloudAgentSessionId: SANDBOX_SESSION_ID,
          kiloSessionId: KILO_SESSION_ID,
          [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: await sessionCreateIntentFingerprint(request),
          [SESSION_CREATE_TOMBSTONED_IDS_KEY]: {
            cloudAgentSessionId: SANDBOX_SESSION_ID,
            kiloSessionId: KILO_SESSION_ID,
          },
        },
      }),
    });
    generateSessionIdMock.mockReturnValueOnce(FRESH_CLOUD_ID);
    generateKiloSessionIdMock.mockReturnValueOnce(FRESH_KILO_ID);
    createCliSessionMock.mockResolvedValue({
      status: 'ready',
      clone: { sessionId: FRESH_KILO_ID, copiedItemCount: 0 },
    });
    getPgDbMock.mockReturnValue(makeDb([[], [{ email: 'test@example.com' }]]));

    const result = await runCreate(ctx, request);

    expect(createCliSessionMock).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        sessionId: FRESH_KILO_ID,
        cloudAgentSessionId: FRESH_CLOUD_ID,
        kiloUserId: USER_ID,
      })
    );
    expect(result).toEqual({
      cloudAgentSessionId: FRESH_CLOUD_ID,
      kiloSessionId: FRESH_KILO_ID,
    });
  });
});

describe('prepareInputToSessionCreateRequest clone mapping', () => {
  const SOURCE_SESSION_ID = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';

  it('maps cloneFromKiloSessionId into the grouped clone object and omits the initial turn', () => {
    const request = prepareInputToSessionCreateRequest({
      mode: 'code',
      model: 'claude-3',
      githubRepo: 'acme/repo',
      shallow: false,
      devcontainer: false,
      autoInitiate: true,
      operationKey: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      cloneFromKiloSessionId: SOURCE_SESSION_ID,
    });

    expect(request.clone).toEqual({ cloneFromKiloSessionId: SOURCE_SESSION_ID });
    expect(request.initialTurn).toBeUndefined();
  });

  it('maps the clone cut into the grouped clone object', () => {
    const request = prepareInputToSessionCreateRequest({
      mode: 'code',
      model: 'claude-3',
      githubRepo: 'acme/repo',
      shallow: false,
      devcontainer: false,
      autoInitiate: true,
      operationKey: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      cloneFromKiloSessionId: SOURCE_SESSION_ID,
      cloneUpToMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
    });

    expect(request.clone).toEqual({
      cloneFromKiloSessionId: SOURCE_SESSION_ID,
      cloneUpToMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
    });
  });

  it('omits clone when cloneFromKiloSessionId is absent', () => {
    const request = prepareInputToSessionCreateRequest({
      prompt: 'Continue',
      mode: 'code',
      model: 'claude-3',
      githubRepo: 'acme/repo',
      shallow: false,
      devcontainer: false,
    });

    expect(request.clone).toBeUndefined();
  });

  it.each([...SELECTABLE_SANDBOX_ALLOCATIONS, 'isolated-standard', undefined] as const)(
    'maps %s into grouped runtime without introducing provider resources',
    sandboxAllocation => {
      const request = prepareInputToSessionCreateRequest({
        prompt: 'Continue',
        mode: 'code',
        model: 'claude-3',
        githubRepo: 'acme/repo',
        shallow: false,
        devcontainer: false,
        sandboxAllocation,
      });
      expect(request.runtime).toEqual(sandboxAllocation ? { sandboxAllocation } : undefined);
    }
  );

  it('maps isolated Standard allocation into grouped runtime intent', () => {
    const request = prepareInputToSessionCreateRequest({
      prompt: 'Continue',
      mode: 'code',
      model: 'claude-3',
      githubRepo: 'acme/repo',
      shallow: false,
      devcontainer: false,
      sandboxAllocation: 'isolated-standard',
    });

    expect(request.runtime).toEqual({ sandboxAllocation: 'isolated-standard' });
  });

  it('maps allowUserAuthorization into the GitHub repository', () => {
    const request = prepareInputToSessionCreateRequest({
      prompt: 'Continue',
      mode: 'code',
      model: 'claude-3',
      githubRepo: 'acme/repo',
      allowUserAuthorization: true,
      shallow: false,
      devcontainer: false,
    });

    expect(request.repository).toMatchObject({
      type: 'github',
      repo: 'acme/repo',
      allowUserAuthorization: true,
    });
  });
});

describe('prepareInputToSessionCreateRequest environment selection', () => {
  const ENVIRONMENT_ID = '11111111-1111-4111-8111-111111111111';
  const parse = (extra: Record<string, unknown>) =>
    PrepareSessionInput.parse({
      prompt: 'hello',
      mode: 'code',
      model: 'claude-3',
      githubRepo: 'acme/repo',
      ...extra,
    });

  it('carries the selected environment, its additional branches and the choice marker', () => {
    const requestedEnvironment = {
      id: ENVIRONMENT_ID,
      repositories: [{ repoFullName: 'acme/api', branch: 'feature/api' }],
    };

    const request = prepareInputToSessionCreateRequest(
      parse({ requestedEnvironment, requireEnvironmentChoice: true })
    );

    expect(request.requestedEnvironment).toEqual(requestedEnvironment);
    expect(request.requireEnvironmentChoice).toBe(true);
  });

  it('carries the environment setup run and the verification target', () => {
    const environmentSetupRunId = '22222222-2222-4222-8222-222222222222';
    const verificationOf = { runId: '33333333-3333-4333-8333-333333333333' };

    const request = prepareInputToSessionCreateRequest(
      parse({ environmentSetupRunId, verificationOf })
    );

    expect(request.environmentSetupRunId).toBe(environmentSetupRunId);
    expect(request.verificationOf).toEqual(verificationOf);
  });

  it('adds neither field when the client sent neither', () => {
    const request = prepareInputToSessionCreateRequest(parse({}));

    expect(request).not.toHaveProperty('requestedEnvironment');
    expect(request).not.toHaveProperty('requireEnvironmentChoice');
    expect(request).not.toHaveProperty('environmentSetupRunId');
    expect(request).not.toHaveProperty('verificationOf');
  });

  it.each([
    { name: 'a non-UUID id', value: { id: 'not-a-uuid' } },
    {
      name: 'an unsafe branch',
      value: { id: ENVIRONMENT_ID, repositories: [{ repoFullName: 'a/b', branch: '-x' }] },
    },
    { name: 'an unknown key', value: { id: ENVIRONMENT_ID, extra: true } },
  ])('rejects $name in the selection', ({ value }) => {
    expect(() => parse({ requestedEnvironment: value })).toThrow();
  });

  it('rejects a marker that is not true', () => {
    expect(() => parse({ requireEnvironmentChoice: false })).toThrow();
  });

  it('does not accept the old requestedEnvironmentId field', () => {
    expect(
      prepareInputToSessionCreateRequest(parse({ requestedEnvironmentId: ENVIRONMENT_ID }))
    ).not.toHaveProperty('requestedEnvironment');
  });
});

describe('code-review compute allocation', () => {
  const ORG_ID = '00000000-0000-4000-8000-000000000102';

  function codeReviewRequest() {
    return makeRequest({
      runtime: { sandboxAllocation: 'cloudflare-containers-standard-3' },
      options: {
        operationKey: OPERATION_KEY,
        createdOnPlatform: 'code-review',
        kilocodeOrganizationId: ORG_ID,
      },
    });
  }

  function trustedContext(doStub: ReturnType<typeof makeDoStub>): SessionRegistrationContext {
    return {
      ...makeContext(doStub),
      internalServiceWorkload: CODE_REVIEW_WORKLOAD,
    };
  }

  it('registers a code review on an allocation the organization is offered', async () => {
    generateSessionIdMock.mockReturnValue(WORKSPACE_SESSION_ID);
    const doStub = makeDoStub();
    const ctx = trustedContext(doStub);
    Object.assign(ctx.env, { BYOC_VERCEL_IDS: ORG_ID });
    fetchByocVercelEnrollmentMock.mockResolvedValue({
      organizationId: ORG_ID,
      credentialId: 'f47ac10b-58cc-4372-a567-0e02b2c3d4a1',
      setupStatus: 'ready',
      runtimeDigest: await vercelRuntimeBaseDigest(),
    });
    getPgDbMock.mockReturnValue(
      makeDb([[{ id: 'member' }], [], [{ email: 'test@example.com' }], [{ id: 'member' }]])
    );
    admitOperationMock.mockResolvedValue({
      admission: 'admitted',
      row: makeLedgerRow({ organization_id: ORG_ID }),
    });

    await createSessionWithLedger(
      makeRequest({
        runtime: { sandboxAllocation: 'vercel-small' },
        options: {
          operationKey: OPERATION_KEY,
          createdOnPlatform: 'code-review',
          kilocodeOrganizationId: ORG_ID,
        },
      }),
      ctx,
      { ...CREATE_OPTIONS, billingOrigin: 'code-review' }
    );

    expect(createdMetadata(doStub)?.workspace).toMatchObject({
      sandboxAllocation: 'vercel-small',
      sandboxKind: 'isolated',
      sandboxProvider: 'vercel',
    });
    expect(createdMetadata(doStub)?.identity).toMatchObject({
      createdOnPlatform: 'code-review',
      billingOrigin: 'code-review',
    });
  });

  it('runs a code review on the default when the saved allocation is a Kilo-hosted container size', async () => {
    generateSessionIdMock.mockReturnValue(WORKSPACE_SESSION_ID);
    const doStub = makeDoStub();
    const ctx = trustedContext(doStub);
    Object.assign(ctx.env, { SANDBOX_SELECTION_IDS: ORG_ID });
    getPgDbMock.mockReturnValue(
      makeDb([[{ id: 'member' }], [], [{ email: 'test@example.com' }], [{ id: 'member' }]])
    );
    admitOperationMock.mockResolvedValue({
      admission: 'admitted',
      row: makeLedgerRow({ organization_id: ORG_ID }),
    });

    await createSessionWithLedger(codeReviewRequest(), ctx, {
      ...CREATE_OPTIONS,
      billingOrigin: 'code-review',
    });

    expect(logging.entries).toContainEqual({
      level: 'warn',
      message: 'Code review compute allocation is unavailable; using the default',
      fields: expect.objectContaining({
        orgId: ORG_ID,
        sandboxAllocation: 'cloudflare-containers-standard-3',
      }),
    });
    expect(createdMetadata(doStub)?.workspace).toMatchObject({
      sandboxKind: 'code-review',
      sandboxProvider: 'cloudflare-containers',
    });
    expect(createdMetadata(doStub)?.workspace?.sandboxAllocation).toBeUndefined();
  });

  it.each(['cloudflare-containers-standard-3', 'cloudflare-containers-standard-4'] as const)(
    'runs a trusted code review on the default when billing fails for %s',
    async allocation => {
      generateSessionIdMock.mockReturnValue(WORKSPACE_SESSION_ID);
      const doStub = makeDoStub();
      const ctx = trustedContext(doStub);
      const getBillingMode = vi.fn().mockRejectedValue(new Error('unavailable'));
      Object.assign(ctx.env, {
        SANDBOX_SELECTION_IDS: '',
        BYOC_VERCEL_IDS: '',
        BYOC_AWS_IDS: '',
        CONTAINER_USAGE_METER: {
          getBillingMode,
        },
      });
      getPgDbMock.mockReturnValue(
        makeDb([[{ id: 'member' }], [], [{ email: 'test@example.com' }], [{ id: 'member' }]])
      );
      admitOperationMock.mockResolvedValue({
        admission: 'admitted',
        row: makeLedgerRow({ organization_id: ORG_ID }),
      });

      await expect(
        createSessionWithLedger(
          makeRequest({
            runtime: { sandboxAllocation: allocation },
            options: {
              operationKey: OPERATION_KEY,
              createdOnPlatform: 'code-review',
              kilocodeOrganizationId: ORG_ID,
            },
          }),
          ctx,
          { ...CREATE_OPTIONS, billingOrigin: 'code-review' }
        )
      ).resolves.toMatchObject({ cloudAgentSessionId: WORKSPACE_SESSION_ID });

      expect(getBillingMode).not.toHaveBeenCalled();
      expect(logging.entries).toContainEqual({
        level: 'warn',
        message: 'Code review compute allocation is unavailable; using the default',
        fields: expect.objectContaining({
          orgId: ORG_ID,
          sandboxAllocation: allocation,
          reason: 'Sandbox allocation is unavailable',
        }),
      });
      expect(createdMetadata(doStub)?.workspace).toMatchObject({
        sandboxKind: 'code-review',
        sandboxProvider: 'cloudflare-containers',
      });
      expect(createdMetadata(doStub)?.workspace?.sandboxAllocation).toBeUndefined();
    }
  );

  it('runs a code review on the default when the saved allocation is unavailable', async () => {
    generateSessionIdMock.mockReturnValue(WORKSPACE_SESSION_ID);
    const doStub = makeDoStub();
    const ctx = trustedContext(doStub);
    getPgDbMock.mockReturnValue(
      makeDb([[{ id: 'member' }], [], [{ email: 'test@example.com' }], [{ id: 'member' }]])
    );
    admitOperationMock.mockResolvedValue({
      admission: 'admitted',
      row: makeLedgerRow({ organization_id: ORG_ID }),
    });

    await createSessionWithLedger(codeReviewRequest(), ctx, {
      ...CREATE_OPTIONS,
      billingOrigin: 'code-review',
    });

    expect(logging.entries).toContainEqual({
      level: 'warn',
      message: 'Code review compute allocation is unavailable; using the default',
      fields: expect.objectContaining({
        orgId: ORG_ID,
        sandboxAllocation: 'cloudflare-containers-standard-3',
      }),
    });
    expect(createdMetadata(doStub)?.workspace).toMatchObject({
      sandboxKind: 'code-review',
      sandboxProvider: 'cloudflare-containers',
    });
    expect(createdMetadata(doStub)?.workspace?.sandboxAllocation).toBeUndefined();
  });

  it('runs a code review on the default when only the bot user personal allowlist grants selection', async () => {
    generateSessionIdMock.mockReturnValue(WORKSPACE_SESSION_ID);
    const doStub = makeDoStub();
    const ctx = trustedContext(doStub);
    // The allowlist names the bot user, not the organization the review belongs to.
    Object.assign(ctx.env, { SANDBOX_SELECTION_IDS: USER_ID });
    getPgDbMock.mockReturnValue(
      makeDb([[{ id: 'member' }], [], [{ email: 'test@example.com' }], [{ id: 'member' }]])
    );
    admitOperationMock.mockResolvedValue({
      admission: 'admitted',
      row: makeLedgerRow({ organization_id: ORG_ID }),
    });

    await expect(
      createSessionWithLedger(codeReviewRequest(), ctx, {
        ...CREATE_OPTIONS,
        billingOrigin: 'code-review',
      })
    ).resolves.toMatchObject({ cloudAgentSessionId: WORKSPACE_SESSION_ID });

    expect(logging.entries).toContainEqual({
      level: 'warn',
      message: 'Code review compute allocation is unavailable; using the default',
      fields: expect.objectContaining({
        orgId: ORG_ID,
        sandboxAllocation: 'cloudflare-containers-standard-3',
      }),
    });
    expect(createdMetadata(doStub)?.workspace).toMatchObject({
      sandboxKind: 'code-review',
      sandboxProvider: 'cloudflare-containers',
    });
    expect(createdMetadata(doStub)?.workspace?.sandboxAllocation).toBeUndefined();
  });

  it('runs a code review on the default for a paid personal owner with no organization', async () => {
    generateSessionIdMock.mockReturnValue(WORKSPACE_SESSION_ID);
    const doStub = makeDoStub();
    const ctx = trustedContext(doStub);
    Object.assign(ctx.env, {
      CONTAINER_USAGE_METER: { getBillingMode: vi.fn().mockResolvedValue('paid') },
    });
    getPgDbMock.mockReturnValue(
      makeDb([[{ id: 'member' }], [], [{ email: 'test@example.com' }], [{ id: 'member' }]])
    );
    admitOperationMock.mockResolvedValue({
      admission: 'admitted',
      row: makeLedgerRow({ organization_id: null }),
    });

    await expect(
      createSessionWithLedger(
        makeRequest({
          runtime: { sandboxAllocation: 'cloudflare-containers-standard-3' },
          options: { operationKey: OPERATION_KEY, createdOnPlatform: 'code-review' },
        }),
        ctx,
        { ...CREATE_OPTIONS, billingOrigin: 'code-review' }
      )
    ).resolves.toMatchObject({ cloudAgentSessionId: WORKSPACE_SESSION_ID });

    expect(logging.entries).toContainEqual({
      level: 'warn',
      message: 'Code review compute allocation is unavailable; using the default',
      fields: expect.objectContaining({
        orgId: '(personal)',
        sandboxAllocation: 'cloudflare-containers-standard-3',
      }),
    });
    expect(createdMetadata(doStub)?.workspace).toMatchObject({
      sandboxKind: 'code-review',
      sandboxProvider: 'cloudflare-containers',
    });
    expect(createdMetadata(doStub)?.workspace?.sandboxAllocation).toBeUndefined();
  });

  it('drops a retired saved allocation from a trusted review instead of failing it', async () => {
    generateSessionIdMock.mockReturnValue(WORKSPACE_SESSION_ID);
    const doStub = makeDoStub();
    const ctx = trustedContext(doStub);
    getPgDbMock.mockReturnValue(
      makeDb([[{ id: 'member' }], [], [{ email: 'test@example.com' }], [{ id: 'member' }]])
    );
    admitOperationMock.mockResolvedValue({
      admission: 'admitted',
      row: makeLedgerRow({ organization_id: ORG_ID }),
    });

    await expect(
      createSessionWithLedger(
        makeRequest({
          runtime: { sandboxAllocation: 'cloudflare-shared' },
          options: {
            operationKey: OPERATION_KEY,
            createdOnPlatform: 'code-review',
            kilocodeOrganizationId: ORG_ID,
          },
        }),
        ctx,
        { ...CREATE_OPTIONS, billingOrigin: 'code-review' }
      )
    ).resolves.toMatchObject({ cloudAgentSessionId: WORKSPACE_SESSION_ID });

    expect(logging.entries).toContainEqual({
      level: 'warn',
      message: 'Code review compute allocation is unavailable; using the default',
      fields: expect.objectContaining({
        orgId: ORG_ID,
        sandboxAllocation: 'cloudflare-shared',
      }),
    });
    expect(createdMetadata(doStub)?.workspace).toMatchObject({
      sandboxKind: 'code-review',
      sandboxProvider: 'cloudflare-containers',
    });
    expect(createdMetadata(doStub)?.workspace?.sandboxAllocation).toBeUndefined();
  });

  it('runs a code review on the default when its Vercel runtime is stale', async () => {
    generateSessionIdMock.mockReturnValue(WORKSPACE_SESSION_ID);
    const doStub = makeDoStub();
    const ctx = trustedContext(doStub);
    Object.assign(ctx.env, { BYOC_VERCEL_IDS: ORG_ID });
    fetchByocVercelEnrollmentMock.mockResolvedValue({
      organizationId: ORG_ID,
      credentialId: 'f47ac10b-58cc-4372-a567-0e02b2c3d4af',
      setupStatus: 'ready',
      runtimeDigest: 'downloaded-base-v1:older',
    });
    getPgDbMock.mockReturnValue(
      makeDb([[{ id: 'member' }], [], [{ email: 'test@example.com' }], [{ id: 'member' }]])
    );
    admitOperationMock.mockResolvedValue({
      admission: 'admitted',
      row: makeLedgerRow({ organization_id: ORG_ID }),
    });

    await expect(
      createSessionWithLedger(
        makeRequest({
          runtime: { sandboxAllocation: 'vercel-small' },
          options: {
            operationKey: OPERATION_KEY,
            createdOnPlatform: 'code-review',
            kilocodeOrganizationId: ORG_ID,
          },
        }),
        ctx,
        { ...CREATE_OPTIONS, billingOrigin: 'code-review' }
      )
    ).resolves.toMatchObject({ cloudAgentSessionId: WORKSPACE_SESSION_ID });

    expect(logging.entries).toContainEqual({
      level: 'warn',
      message: 'Code review compute allocation is unavailable; using the default',
      fields: expect.objectContaining({
        orgId: ORG_ID,
        sandboxAllocation: 'vercel-small',
        reason: VERCEL_RUNTIME_UPGRADE_REASON,
      }),
    });
    expect(createdMetadata(doStub)?.workspace).toMatchObject({
      sandboxKind: 'code-review',
      sandboxProvider: 'cloudflare-containers',
    });
    expect(createdMetadata(doStub)?.workspace?.sandboxAllocation).toBeUndefined();
  });

  it('keeps a same-key retry on the recorded default when the first attempt dropped the allocation', async () => {
    const doStub = makeDoStub();
    const ctx = trustedContext(doStub);
    const request = codeReviewRequest();
    const row = makeLedgerRow({
      organization_id: ORG_ID,
      canonical_result: {
        [SESSION_CREATE_INTENT_FINGERPRINT_KEY]: await sessionCreateIntentFingerprint({
          ...request,
          runtime: undefined,
        }),
        [SESSION_CREATE_DROPPED_ALLOCATION_KEY]: 'cloudflare-containers-standard-3',
      },
    });
    getPgDbMock.mockReturnValue(makeDb([[{ id: 'member' }], [row]]));
    admitOperationMock.mockResolvedValue({ admission: 'duplicate_in_flight', row });

    await expect(
      createSessionWithLedger(request, ctx, { ...CREATE_OPTIONS, billingOrigin: 'code-review' })
    ).rejects.toMatchObject({ code: 'CONFLICT', message: 'creation_in_progress' });
  });
});
