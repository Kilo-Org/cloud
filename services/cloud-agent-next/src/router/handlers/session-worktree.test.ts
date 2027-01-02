import { TRPCError } from '@trpc/server';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import type { WorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2, type OperationLedgerRow } from '@kilocode/db/schema';
import {
  WORKTREE_CHAT_CREATION_FAILED_MESSAGE,
  WORKTREE_CHAT_REGISTRATION_FAILED_MESSAGE,
  WORKTREE_SOURCE_NOT_ELIGIBLE_MESSAGE,
} from '@kilocode/session-ingest-contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SELECTABLE_SANDBOX_ALLOCATIONS,
  getSandboxAllocationProvider,
  type SandboxAllocation,
} from '@kilocode/worker-utils/sandbox-allocation';

import { t } from '../auth.js';
import { parseSessionMetadata, type SessionMetadata } from '../../persistence/session-metadata.js';
import { shouldCaptureCloudAgentException } from '../../sentry.js';
import type * as ModelValidation from '../../model-validation.js';
import type * as SessionPlane from '../../session-identity.js';
import type { TRPCContext } from '../../types.js';
import type { WorktreeChatAdmission } from '../../worktree-chat-admission.js';
import { sha256Hex } from '@kilocode/worker-utils/sha256';
import { getWorktreeWorkspacePath } from '../../workspace.js';
import {
  CreateWorktreeChatInput,
  continuedSiblingIntentFingerprint,
  createContinuedWorkspaceSibling,
  createSessionWorktreeHandlers,
  createWorkspaceCallbackSession,
  loadWorkspaceSource,
  runSiblingCreate,
  type SiblingCreateRun,
  type WorktreeSource,
} from './session-worktree.js';
import { createMessageId } from '../../session/message-id.js';

describe('loadWorkspaceSource organization membership', () => {
  const LETTERED_ORGANIZATION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  function sourceContext(): TRPCContext {
    return {
      userId: USER_ID,
      request: { headers: new Headers() } as Request,
      env: {},
    } as unknown as TRPCContext;
  }

  it('reuses a case-insensitively matching verified organization id', async () => {
    const db = makeDb([[]]);

    await expect(
      loadWorkspaceSource(db, sourceContext(), WORKTREE_ID, LETTERED_ORGANIZATION_ID, {
        verifiedOrganizationId: LETTERED_ORGANIZATION_ID.toUpperCase(),
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(assertOrganizationMembershipMock).not.toHaveBeenCalled();
  });

  it('still checks membership when the verified organization id differs', async () => {
    const db = makeDb([[]]);

    await expect(
      loadWorkspaceSource(db, sourceContext(), WORKTREE_ID, LETTERED_ORGANIZATION_ID, {
        verifiedOrganizationId: OTHER_ORGANIZATION_ID,
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(assertOrganizationMembershipMock).toHaveBeenCalledTimes(1);
    expect(assertOrganizationMembershipMock).toHaveBeenCalledWith(
      db,
      USER_ID,
      LETTERED_ORGANIZATION_ID
    );
  });
});

describe('worktree chat refusal contract', () => {
  it('pins the stable wire marker values', () => {
    expect(WORKTREE_SOURCE_NOT_ELIGIBLE_MESSAGE).toBe('worktree_source_not_eligible');
    expect(WORKTREE_CHAT_CREATION_FAILED_MESSAGE).toBe('worktree_chat_creation_failed');
    expect(WORKTREE_CHAT_REGISTRATION_FAILED_MESSAGE).toBe('worktree_chat_registration_failed');
  });
});

const assertCloudAgentManagementRequestMock = vi.hoisted(() =>
  vi.fn().mockResolvedValue(undefined)
);
vi.mock('../../cloud-agent-child-management.js', () => ({
  assertCloudAgentManagementRequest: assertCloudAgentManagementRequestMock,
  listCloudAgentChildSessions: vi.fn(),
}));

const {
  admitOperationMock,
  markReconcilePendingMock,
  recordOperationProgressMock,
  settleOperationMock,
  getPgDbMock,
  assertOrganizationMembershipMock,
  generateSessionIdMock,
  generateKiloSessionIdMock,
  createSessionForCloudAgentMock,
  deleteSessionForCloudAgentMock,
  createRuntimeAuthorizationMock,
  sealRuntimeAuthorizationMock,
  verifyKiloTokenForPolicyMock,
  logControlDiagnosticMock,
  assertKiloModelAvailableMock,
} = vi.hoisted(() => ({
  admitOperationMock: vi.fn(),
  markReconcilePendingMock: vi.fn(),
  recordOperationProgressMock: vi.fn(),
  settleOperationMock: vi.fn(),
  getPgDbMock: vi.fn(),
  assertOrganizationMembershipMock: vi.fn(),
  generateSessionIdMock: vi.fn(),
  generateKiloSessionIdMock: vi.fn(),
  createSessionForCloudAgentMock: vi.fn(),
  deleteSessionForCloudAgentMock: vi.fn(),
  createRuntimeAuthorizationMock: vi.fn(),
  sealRuntimeAuthorizationMock: vi.fn(),
  verifyKiloTokenForPolicyMock: vi.fn(),
  logControlDiagnosticMock: vi.fn(),
  assertKiloModelAvailableMock: vi.fn(),
}));

vi.mock('../../model-validation.js', async importOriginal => {
  const actual = await importOriginal<typeof ModelValidation>();
  return { ...actual, assertKiloModelAvailable: assertKiloModelAvailableMock };
});

vi.mock('@kilocode/db/operation-ledger', () => ({
  admitOperation: admitOperationMock,
  markReconcilePending: markReconcilePendingMock,
  recordOperationProgress: recordOperationProgressMock,
  settleOperation: settleOperationMock,
}));

vi.mock('../../db/pg.js', () => ({ getPgDb: getPgDbMock }));

vi.mock('../../sandbox-control/diagnostics.js', () => ({
  logControlDiagnostic: logControlDiagnosticMock,
}));

vi.mock('./organization-membership.js', () => ({
  assertOrganizationMembership: assertOrganizationMembershipMock,
}));

vi.mock('../../session-identity.js', async importOriginal => {
  const original = await importOriginal<typeof SessionPlane>();
  return {
    ...original,
    generateSessionId: () => generateSessionIdMock(),
  };
});

vi.mock('../../utils/kilo-session-id.js', () => ({
  generateKiloSessionId: () => generateKiloSessionIdMock(),
}));

vi.mock('@kilocode/worker-utils/runtime-authorization', () => ({
  createRuntimeAuthorization: createRuntimeAuthorizationMock,
  sealRuntimeAuthorization: sealRuntimeAuthorizationMock,
}));

vi.mock('@kilocode/worker-utils/kilo-token-policy', () => ({
  verifyKiloTokenForPolicy: verifyKiloTokenForPolicyMock,
}));

const USER_ID = 'oauth/google:1234';
const ORGANIZATION_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222';
const SOURCE_WORKSPACE_ID = 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DESTINATION_WORKSPACE_ID = 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ALTERNATE_SOURCE_WORKSPACE_ID = 'workspace_dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SOURCE_KILO_SESSION_ID = 'ses_12345678901234567890123456';
const DESTINATION_KILO_SESSION_ID = 'ses_abcdefghijklmnopqrstuvwxyz';
const ALTERNATE_SOURCE_KILO_SESSION_ID = 'ses_ZYXWVUTSRQPONMLKJIHGFEDCBA';
const WORKTREE_ID = 'worktree_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_WORKTREE_ID = 'worktree_dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const OPERATION_KEY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const LEDGER_ROW_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const SOURCE_SANDBOX_ID = 'ses-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const INTERNAL_SECRET = 'test-internal-secret';
const CURRENT_AUTH_TOKEN = 'current-customer-token';
const BYOC_PROVIDER_BINDING = {
  kind: 'aws-ec2',
  source: {
    kind: 'byoc',
    organizationId: ORGANIZATION_ID,
    credentialId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
  },
} as const;

const router = t.router(createSessionWorktreeHandlers());

type OwnershipFixture = {
  kiloSessionId: string;
  cloudAgentSessionId: string;
  userId: string;
  organizationId: string | null;
  worktreeId: string | null;
  createdOnPlatform: string;
  parentSessionId: string | null;
  cloudAgentSessionScopeId: string | null;
  gitUrl: string | null;
  gitBranch?: string | null;
  profileId?: string | null;
};

function sourceMetadata(options?: {
  organizationId?: string;
  userId?: string;
  cloudAgentSessionId?: string;
  kiloSessionId?: string;
}): SessionMetadata {
  const userId = options?.userId ?? USER_ID;
  const organizationId = options?.organizationId;
  return {
    metadataSchemaVersion: 2,
    identity: {
      sessionId: options?.cloudAgentSessionId ?? SOURCE_WORKSPACE_ID,
      userId,
      ...(organizationId ? { orgId: organizationId } : {}),
      createdOnPlatform: 'cloud-agent-web',
      billingOrigin: 'cloud-agent-web',
    },
    auth: {
      kiloSessionId: options?.kiloSessionId ?? SOURCE_KILO_SESSION_ID,
      kilocodeToken: 'previous-customer-token',
    },
    repository: {
      type: 'github',
      repo: 'Acme/Repo',
      upstreamBranch: 'feature/shared',
      token: 'previous-repository-token',
      githubInstallationId: '12345',
    },
    agent: { mode: 'code', model: 'test-model', appendSystemPrompt: 'Stay focused' },
    profile: { envVars: { PROFILE_SETTING: 'preserved' }, setupCommands: ['pnpm install'] },
    finalization: { autoCommit: true, condenseOnComplete: true },
    workspace: {
      sandboxId: SOURCE_SANDBOX_ID,
      sandboxProvider: 'cloudflare-containers',
      worktreeId: WORKTREE_ID,
      workspacePath: getWorktreeWorkspacePath(organizationId, userId, WORKTREE_ID),
      branchName: 'feature/shared',
      shallow: true,
      credentialContainment: { github: true, gitlab: false, kilocode: true },
    },
    lifecycle: { version: 1, timestamp: 1 },
  };
}

function sourceMetadataWithPreset(sandboxAllocation: SandboxAllocation): SessionMetadata {
  const metadata = sourceMetadata({ organizationId: ORGANIZATION_ID });
  const sandboxId =
    sandboxAllocation === 'cloudflare-shared'
      ? 'org-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
      : 'ses-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const sandboxProvider = getSandboxAllocationProvider(sandboxAllocation);
  return {
    ...metadata,
    workspace: {
      ...metadata.workspace,
      sandboxId,
      sandboxProvider,
      ...(sandboxProvider === 'aws-ec2' ? { sandboxProviderBinding: BYOC_PROVIDER_BINDING } : {}),
      sandboxAllocation,
      sandboxRoute:
        sandboxAllocation === 'cloudflare-shared'
          ? { kind: 'shared', routeKey: sandboxId }
          : undefined,
      credentialContainment: { github: false, gitlab: false, bitbucket: false, kilocode: false },
    },
  };
}

function ownershipRow(overrides: Partial<OwnershipFixture> = {}): OwnershipFixture {
  return {
    kiloSessionId: SOURCE_KILO_SESSION_ID,
    cloudAgentSessionId: SOURCE_WORKSPACE_ID,
    userId: USER_ID,
    organizationId: null,
    worktreeId: WORKTREE_ID,
    createdOnPlatform: 'cloud-agent-web',
    parentSessionId: null,
    cloudAgentSessionScopeId: SOURCE_WORKSPACE_ID,
    gitUrl: 'https://github.com/acme/repo',
    ...overrides,
  };
}

function destinationOwnershipRow(overrides: Partial<OwnershipFixture> = {}): OwnershipFixture {
  return ownershipRow({
    kiloSessionId: DESTINATION_KILO_SESSION_ID,
    cloudAgentSessionId: DESTINATION_WORKSPACE_ID,
    cloudAgentSessionScopeId: DESTINATION_WORKSPACE_ID,
    ...overrides,
  });
}

function destinationMetadata(source: SessionMetadata): SessionMetadata {
  const workspace = { ...source.workspace };
  delete workspace.providerRuntime;
  const repository = source.repository ? { ...source.repository } : undefined;
  if (repository && 'token' in repository) delete repository.token;

  return {
    ...source,
    identity: { ...source.identity, sessionId: DESTINATION_WORKSPACE_ID },
    auth: { kiloSessionId: DESTINATION_KILO_SESSION_ID, kilocodeToken: CURRENT_AUTH_TOKEN },
    ...(repository ? { repository } : {}),
    workspace,
  };
}

function ledgerRow(overrides: Partial<OperationLedgerRow> = {}): OperationLedgerRow {
  return {
    id: LEDGER_ROW_ID,
    operation_key: OPERATION_KEY,
    domain: 'session',
    intent: 'create_worktree_chat',
    kilo_user_id: USER_ID,
    organization_id: null,
    resource_key: WORKTREE_ID,
    provider_ref: null,
    taxonomy: 'safe-retry',
    status: 'admitted',
    outcome_code: null,
    canonical_result: null,
    admitted_at: new Date().toISOString(),
    settled_at: null,
    lease_expires_at: new Date(Date.now() + 120_000).toISOString(),
    expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    ...overrides,
  };
}

function makeDb(results: unknown[][]): WorkerDb {
  const next = vi.fn(async () => results.shift() ?? []);
  return {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({ limit: next, orderBy: next })),
      })),
    })),
  } as unknown as WorkerDb;
}

function fixture(options?: {
  organizationId?: string;
  userId?: string;
  metadata?: SessionMetadata;
  ownershipResults?: unknown[][];
  internalSecret?: string;
  botId?: string;
  authToken?: string;
  omitAuthToken?: boolean;
  omitNextAuthSecret?: boolean;
  worktreeChatAdmission?: WorktreeChatAdmission;
  legacyTokenOrganizationId?: string;
  cloudAgentAuthority?: TRPCContext['cloudAgentAuthority'];
}) {
  const userId = options?.userId ?? USER_ID;
  const metadata =
    options?.metadata ?? sourceMetadata({ userId, organizationId: options?.organizationId });
  const source = ownershipRow({
    userId,
    organizationId: options?.organizationId ?? null,
    cloudAgentSessionId: metadata.identity.sessionId,
    cloudAgentSessionScopeId: metadata.identity.sessionId,
    kiloSessionId: metadata.auth.kiloSessionId ?? SOURCE_KILO_SESSION_ID,
    profileId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  });
  const db = makeDb(options?.ownershipResults ?? [[source]]);
  getPgDbMock.mockReturnValue(db);

  const sourceStub = {
    getMetadata: vi.fn().mockResolvedValue(metadata),
    getAvailableCommands: vi.fn().mockResolvedValue({ commands: [{ name: 'profile-check' }] }),
  };
  const destinationStub = {
    getMetadata: vi.fn().mockResolvedValue(null),
    getMessageResult: vi.fn().mockResolvedValue({ type: 'message-not-found' }),
    getRuntimeAuthorizationStatus: vi.fn().mockResolvedValue('legacy'),
    registerSessionFromMetadata: vi.fn().mockResolvedValue({ success: true }),
    createSessionWithInitialAdmission: vi.fn(),
    send: vi.fn().mockResolvedValue({ type: 'ok' }),
  };
  const workspaceStub = {
    authorizeChildChat: vi.fn().mockResolvedValue({
      tokens: {
        'kilo-api': 'child-kilo-api-token',
        'kilo-gateway': 'child-kilo-gateway-token',
        'session-ingest': 'child-session-ingest-token',
      },
      seal: 'child-seal',
    }),
    recordChild: vi.fn().mockResolvedValue({ success: true }),
  };
  const sandboxSessionNamespace = {
    idFromName: vi.fn((name: string) => name),
    get: vi.fn((name: string) =>
      name === `${userId}:${metadata.identity.sessionId}` ? sourceStub : destinationStub
    ),
  };
  const legacySessionNamespace = { idFromName: vi.fn(), get: vi.fn() };
  const sandboxControlNamespace = { idFromName: vi.fn(), get: vi.fn() };
  const headers = new Headers();
  if (options?.internalSecret) {
    headers.set('x-internal-api-key', options.internalSecret);
  }
  const context = {
    userId,
    ...(options?.omitAuthToken ? {} : { authToken: options?.authToken ?? CURRENT_AUTH_TOKEN }),
    ...(options?.worktreeChatAdmission
      ? { worktreeChatAdmission: options.worktreeChatAdmission }
      : {}),
    ...(options?.cloudAgentAuthority ? { cloudAgentAuthority: options.cloudAgentAuthority } : {}),
    ...(options?.botId ? { botId: options.botId } : {}),
    ...(options?.legacyTokenOrganizationId
      ? { legacyTokenOrganizationId: options.legacyTokenOrganizationId }
      : {}),
    request: { headers } as Request,
    env: {
      CONTAINER_USAGE_METER: {
        getBillingMode: vi.fn().mockResolvedValue('shadow'),
        getBillingPolicy: vi.fn().mockResolvedValue({ policy: 'shadow', admitted: false }),
      },
      INTERNAL_API_SECRET: INTERNAL_SECRET,
      ...(options?.omitNextAuthSecret
        ? {}
        : { NEXTAUTH_SECRET: 'runtime-authorization-test-secret' }),
      HYPERDRIVE: { connectionString: 'postgres://worktree-handler-test' },
      SANDBOX_SESSION: sandboxSessionNamespace,
      CLOUD_AGENT_WORKSPACE: {
        idFromName: vi.fn((name: string) => name),
        get: vi.fn(() => workspaceStub),
      },
      CLOUD_AGENT_SESSION: legacySessionNamespace,
      SANDBOX_CONTROL: sandboxControlNamespace,
      SESSION_INGEST: {
        createSessionForCloudAgent: createSessionForCloudAgentMock,
        deleteSessionForCloudAgent: deleteSessionForCloudAgentMock,
      },
    },
  } as unknown as TRPCContext;
  const input = {
    sourceKiloSessionId: source.kiloSessionId,
    sourceCloudAgentSessionId: source.cloudAgentSessionId as `workspace_${string}`,
    operationKey: OPERATION_KEY,
    ...(options?.organizationId ? { kilocodeOrganizationId: options.organizationId } : {}),
    clientProvenance: 'browser' as const,
  };

  return {
    caller: router.createCaller(context),
    context,
    db,
    input,
    metadata,
    source,
    sourceStub,
    destinationStub,
    workspaceStub,
    sandboxSessionNamespace,
    legacySessionNamespace,
    sandboxControlNamespace,
  };
}

async function progressFor(
  input: ReturnType<typeof fixture>['input'],
  overrides: Record<string, unknown> = {}
) {
  const fingerprint = await sha256Hex(
    JSON.stringify({
      sourceKiloSessionId: input.sourceKiloSessionId,
      sourceCloudAgentSessionId: input.sourceCloudAgentSessionId,
      organizationId: input.kilocodeOrganizationId ?? null,
      worktreeId: WORKTREE_ID,
      clientProvenance: input.clientProvenance,
    })
  );
  return {
    cloudAgentSessionId: DESTINATION_WORKSPACE_ID,
    kiloSessionId: DESTINATION_KILO_SESSION_ID,
    worktreeId: WORKTREE_ID,
    createIntentFingerprint: fingerprint,
    ...overrides,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  generateSessionIdMock.mockReturnValue(DESTINATION_WORKSPACE_ID);
  generateKiloSessionIdMock.mockReturnValue(DESTINATION_KILO_SESSION_ID);
  assertOrganizationMembershipMock.mockResolvedValue(undefined);
  markReconcilePendingMock.mockResolvedValue(null);
  recordOperationProgressMock.mockImplementation(
    async (_db: WorkerDb, _rowId: string, progress: Record<string, unknown>) =>
      ledgerRow({ canonical_result: progress })
  );
  settleOperationMock.mockResolvedValue({ settled: true });
  deleteSessionForCloudAgentMock.mockResolvedValue(undefined);
  verifyKiloTokenForPolicyMock.mockResolvedValue({ claims: {} });
  assertKiloModelAvailableMock.mockResolvedValue(undefined);
  createRuntimeAuthorizationMock.mockResolvedValue({
    authorization: { id: 'destination-authorization', state: 'active' },
    tokens: {
      'kilo-api': 'destination-delegated-token',
      'kilo-gateway': 'destination-gateway-token',
      'session-ingest': 'destination-ingest-token',
    },
  });
  sealRuntimeAuthorizationMock.mockResolvedValue('destination-seal');
  createSessionForCloudAgentMock.mockResolvedValue({
    status: 'ready',
    clone: { sessionId: DESTINATION_KILO_SESSION_ID, copiedItemCount: 0 },
  });
  admitOperationMock.mockImplementation(
    async (
      _db: WorkerDb,
      input: { userId: string; orgId?: string; intent: string; resourceKey?: string }
    ) => ({
      admission: 'admitted',
      row: ledgerRow({
        kilo_user_id: input.userId,
        organization_id: input.orgId ?? null,
        intent: input.intent,
        resource_key: input.resourceKey ?? null,
      }),
    })
  );
});

describe('createWorktreeChat request validation and authorization', () => {
  it('rejects malformed identities, non-browser provenance, and unknown input fields', () => {
    const { input } = fixture();

    expect(CreateWorktreeChatInput.safeParse(input).success).toBe(true);
    expect(
      CreateWorktreeChatInput.safeParse({ ...input, sourceKiloSessionId: 'ses_invalid' }).success
    ).toBe(false);
    expect(
      CreateWorktreeChatInput.safeParse({
        ...input,
        sourceCloudAgentSessionId: 'agent_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      }).success
    ).toBe(false);
    expect(
      CreateWorktreeChatInput.safeParse({ ...input, operationKey: 'not-a-uuid' }).success
    ).toBe(false);
    expect(
      CreateWorktreeChatInput.safeParse({ ...input, clientProvenance: 'mobile' }).success
    ).toBe(false);
    expect(CreateWorktreeChatInput.safeParse({ ...input, unexpected: true }).success).toBe(false);
  });

  it('creates the chat under a client-proposed session id and rejects a malformed one', async () => {
    const { caller, input } = fixture();
    const proposed = 'ses_0123456789abABCDEFGHIJKLMN';
    createSessionForCloudAgentMock.mockResolvedValueOnce({
      status: 'ready',
      clone: { sessionId: proposed, copiedItemCount: 0 },
    });

    expect(
      CreateWorktreeChatInput.safeParse({ ...input, kiloSessionId: `${proposed.slice(0, -1)}-` })
        .success
    ).toBe(false);
    await expect(
      caller.createWorktreeChat({ ...input, kiloSessionId: proposed })
    ).resolves.toMatchObject({ kiloSessionId: proposed });
    expect(generateKiloSessionIdMock).not.toHaveBeenCalled();
    expect(createSessionForCloudAgentMock).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: proposed })
    );
  });

  it('rejects an organization-bound legacy token creating a personal worktree chat', async () => {
    const { caller, input } = fixture({ legacyTokenOrganizationId: ORGANIZATION_ID });

    await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(admitOperationMock).not.toHaveBeenCalled();
    expect(createSessionForCloudAgentMock).not.toHaveBeenCalled();
  });

  it('accepts a bound organization in another case', async () => {
    const { caller, input } = fixture({
      organizationId: ORGANIZATION_ID,
      legacyTokenOrganizationId: ORGANIZATION_ID,
    });

    await expect(
      caller.createWorktreeChat({
        ...input,
        kilocodeOrganizationId: ORGANIZATION_ID.toUpperCase(),
      })
    ).resolves.toEqual({
      cloudAgentSessionId: DESTINATION_WORKSPACE_ID,
      kiloSessionId: DESTINATION_KILO_SESSION_ID,
      worktreeId: WORKTREE_ID,
    });
    expect(assertOrganizationMembershipMock).toHaveBeenCalledWith(
      expect.anything(),
      USER_ID,
      ORGANIZATION_ID
    );
  });

  it('requires a user token before loading source ownership', async () => {
    const { caller, input } = fixture({ authToken: '' });

    await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(getPgDbMock).not.toHaveBeenCalled();
    expect(admitOperationMock).not.toHaveBeenCalled();
  });

  it('records a freshly registered scoped worktree chat as verified and replays without verification', async () => {
    const authority = {
      version: 1 as const,
      ownerId: USER_ID,
      parentSessionId: SOURCE_WORKSPACE_ID,
      organizationId: null,
      authorizationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    };
    const chatHash = await sha256Hex(
      `child-chat:${USER_ID}:${authority.parentSessionId}:${OPERATION_KEY}`
    );
    const chatSessionId =
      `workspace_${chatHash.slice(0, 8)}-${chatHash.slice(8, 12)}-4${chatHash.slice(13, 16)}-` +
      `8${chatHash.slice(17, 20)}-${chatHash.slice(20, 32)}`;
    const fresh = fixture({ cloudAgentAuthority: authority });
    await expect(fresh.caller.createWorktreeChat(fresh.input)).resolves.toMatchObject({
      cloudAgentSessionId: chatSessionId,
      worktreeId: WORKTREE_ID,
    });
    expect(fresh.workspaceStub.recordChild).toHaveBeenCalledWith({
      cloudAgentSessionId: chatSessionId,
      worktreeId: WORKTREE_ID,
      authority,
    });

    const replay = fixture({ cloudAgentAuthority: authority });
    const replayProgress = await progressFor(replay.input);
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_settled',
      row: ledgerRow({
        status: 'completed',
        canonical_result: {
          ...replayProgress,
          cloudAgentSessionId: chatSessionId,
          createIntentFingerprint: await sha256Hex(
            `${replayProgress.createIntentFingerprint}:${authority.parentSessionId}`
          ),
        },
      }),
    });
    await expect(replay.caller.createWorktreeChat(replay.input)).resolves.toMatchObject({
      cloudAgentSessionId: chatSessionId,
      worktreeId: WORKTREE_ID,
      replayed: true,
    });
    expect(replay.workspaceStub.recordChild).toHaveBeenCalledWith({
      cloudAgentSessionId: chatSessionId,
      worktreeId: WORKTREE_ID,
    });
  });

  it('falls back to a hint-only child registry write when verified recording is rejected', async () => {
    const authority = {
      version: 1 as const,
      ownerId: USER_ID,
      parentSessionId: SOURCE_WORKSPACE_ID,
      organizationId: null,
      authorizationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    };
    const { caller, input, workspaceStub } = fixture({ cloudAgentAuthority: authority });
    workspaceStub.recordChild
      .mockRejectedValueOnce(new Error('Cloud Agent parent authority denied'))
      .mockResolvedValue({ success: true });

    await expect(caller.createWorktreeChat(input)).resolves.toMatchObject({
      worktreeId: WORKTREE_ID,
    });
    expect(workspaceStub.recordChild).toHaveBeenCalledTimes(2);
    expect(workspaceStub.recordChild.mock.calls[0]?.[0]).toMatchObject({ authority });
    expect(workspaceStub.recordChild.mock.calls[1]?.[0]).not.toHaveProperty('authority');
  });

  it('creates a worktree chat for an owned source without an internal API key', async () => {
    const { caller, context, input, destinationStub } = fixture();

    expect(context.request.headers.get('x-internal-api-key')).toBeNull();
    await expect(caller.createWorktreeChat(input)).resolves.toEqual({
      cloudAgentSessionId: DESTINATION_WORKSPACE_ID,
      kiloSessionId: DESTINATION_KILO_SESSION_ID,
      worktreeId: WORKTREE_ID,
    });
    expect(createSessionForCloudAgentMock).toHaveBeenCalledTimes(1);
    expect(destinationStub.registerSessionFromMetadata).toHaveBeenCalledTimes(1);
    expect(destinationStub.registerSessionFromMetadata).toHaveBeenCalledWith(
      expect.objectContaining({ initialCommands: { commands: [{ name: 'profile-check' }] } })
    );
  });

  it('seals the destination from the browser admission without a bearer credential', async () => {
    const sealAdmission = vi.fn().mockResolvedValue({
      authorization: { id: 'admission-authorization', state: 'active' },
      tokens: {
        'kilo-api': 'admission-kilo-api',
        'kilo-gateway': 'admission-kilo-gateway',
        'session-ingest': 'admission-session-ingest',
      },
      expiresAt: '2030-01-01T00:00:00.000Z',
    });
    const assertStillAdmitted = vi.fn().mockResolvedValue(undefined);
    const admission: WorktreeChatAdmission = {
      kind: 'worktree-chat-browser',
      userId: USER_ID,
      organizationId: null,
      assertStillAdmitted,
      sealRuntimeAuthorization: sealAdmission,
    };
    const { caller, input, destinationStub } = fixture({
      worktreeChatAdmission: admission,
      omitAuthToken: true,
    });

    await expect(caller.createWorktreeChat(input)).resolves.toEqual({
      cloudAgentSessionId: DESTINATION_WORKSPACE_ID,
      kiloSessionId: DESTINATION_KILO_SESSION_ID,
      worktreeId: WORKTREE_ID,
    });
    expect(assertStillAdmitted).toHaveBeenCalledWith({
      connectionString: 'postgres://worktree-handler-test',
    });
    expect(sealAdmission).toHaveBeenCalledTimes(1);
    expect(sealAdmission).toHaveBeenCalledWith(
      expect.objectContaining({
        secret: 'runtime-authorization-test-secret',
        connectionString: 'postgres://worktree-handler-test',
        resourceId: DESTINATION_WORKSPACE_ID,
      })
    );
    expect(sealAdmission.mock.calls[0][0]).not.toHaveProperty('organizationId');
    // No bearer is verified or minted for this call: the admission is its only credential.
    expect(verifyKiloTokenForPolicyMock).not.toHaveBeenCalled();
    expect(createRuntimeAuthorizationMock).not.toHaveBeenCalled();
    expect(destinationStub.registerSessionFromMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeAuthorizationSeal: 'destination-seal',
        metadata: expect.objectContaining({
          auth: expect.objectContaining({ kilocodeToken: 'admission-kilo-api' }),
        }),
      })
    );
  });

  it('refuses a browser admission whose organization differs from the request', async () => {
    const admission: WorktreeChatAdmission = {
      kind: 'worktree-chat-browser',
      userId: USER_ID,
      organizationId: null,
      assertStillAdmitted: vi.fn(),
      sealRuntimeAuthorization: vi.fn(),
    };
    const { caller, input } = fixture({
      organizationId: ORGANIZATION_ID,
      worktreeChatAdmission: admission,
      omitAuthToken: true,
    });

    await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(getPgDbMock).not.toHaveBeenCalled();
  });

  it('refuses an unavailable signing secret before any session write', async () => {
    const admission: WorktreeChatAdmission = {
      kind: 'worktree-chat-browser',
      userId: USER_ID,
      organizationId: null,
      assertStillAdmitted: vi.fn().mockResolvedValue(undefined),
      sealRuntimeAuthorization: vi.fn(),
    };
    const { caller, input } = fixture({
      worktreeChatAdmission: admission,
      omitAuthToken: true,
      omitNextAuthSecret: true,
    });

    await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
    expect(getPgDbMock).not.toHaveBeenCalled();
    expect(createSessionForCloudAgentMock).not.toHaveBeenCalled();
  });

  it('refuses an account blocked after admission before any session write', async () => {
    const admission: WorktreeChatAdmission = {
      kind: 'worktree-chat-browser',
      userId: USER_ID,
      organizationId: null,
      assertStillAdmitted: vi.fn().mockRejectedValue(new Error('Invalid runtime admission')),
      sealRuntimeAuthorization: vi.fn(),
    };
    const { caller, input } = fixture({
      worktreeChatAdmission: admission,
      omitAuthToken: true,
    });

    await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(getPgDbMock).not.toHaveBeenCalled();
    expect(createSessionForCloudAgentMock).not.toHaveBeenCalled();
  });

  it('rejects another owner or a same-organization member without source ownership', async () => {
    const { caller, input } = fixture({
      organizationId: ORGANIZATION_ID,
      ownershipResults: [[]],
    });

    await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(assertOrganizationMembershipMock).toHaveBeenCalledWith(
      expect.anything(),
      USER_ID,
      ORGANIZATION_ID
    );
    expect(admitOperationMock).not.toHaveBeenCalled();
  });

  it('rejects revoked organization membership before reading source metadata', async () => {
    assertOrganizationMembershipMock.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'membership revoked' })
    );
    const { caller, input, sourceStub } = fixture({ organizationId: ORGANIZATION_ID });

    await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(sourceStub.getMetadata).not.toHaveBeenCalled();
    expect(admitOperationMock).not.toHaveBeenCalled();
  });

  it('rejects a source from another organization context', async () => {
    const source = ownershipRow({ organizationId: OTHER_ORGANIZATION_ID });
    const { caller, input } = fixture({
      organizationId: ORGANIZATION_ID,
      ownershipResults: [[source]],
    });

    await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(admitOperationMock).not.toHaveBeenCalled();
  });

  it('rejects bot-authenticated callers', async () => {
    const { caller, input, sourceStub } = fixture({ botId: 'bot-user' });

    await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(sourceStub.getMetadata).not.toHaveBeenCalled();
    expect(admitOperationMock).not.toHaveBeenCalled();
  });

  it.each([
    ['missing group', (row: OwnershipFixture) => ({ ...row, worktreeId: null })],
    ['malformed group', (row: OwnershipFixture) => ({ ...row, worktreeId: 'worktree_../../bad' })],
    [
      'child session',
      (row: OwnershipFixture) => ({ ...row, parentSessionId: SOURCE_KILO_SESSION_ID }),
    ],
    [
      'different scope',
      (row: OwnershipFixture) => ({ ...row, cloudAgentSessionScopeId: DESTINATION_WORKSPACE_ID }),
    ],
    ['automation origin', (row: OwnershipFixture) => ({ ...row, createdOnPlatform: 'slack' })],
  ])('rejects an ineligible ownership row: %s', async (_label, mutate) => {
    const { caller, input } = fixture({ ownershipResults: [[mutate(ownershipRow())]] });

    await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(admitOperationMock).not.toHaveBeenCalled();
  });

  it.each([
    [
      'owner mismatch',
      (metadata: SessionMetadata) => ({
        ...metadata,
        identity: { ...metadata.identity, userId: 'different-owner' },
      }),
    ],
    [
      'source Kilo mismatch',
      (metadata: SessionMetadata) => ({
        ...metadata,
        auth: { ...metadata.auth, kiloSessionId: DESTINATION_KILO_SESSION_ID },
      }),
    ],
    [
      'worktree mismatch',
      (metadata: SessionMetadata) => ({
        ...metadata,
        workspace: { ...metadata.workspace, worktreeId: OTHER_WORKTREE_ID },
      }),
    ],
    [
      'noncanonical path',
      (metadata: SessionMetadata) => ({
        ...metadata,
        workspace: { ...metadata.workspace, workspacePath: '/workspace/another-owner/worktree' },
      }),
    ],
    [
      'devcontainer session',
      (metadata: SessionMetadata) => ({
        ...metadata,
        workspace: { ...metadata.workspace, devcontainerRequested: true },
      }),
    ],
    [
      'retired runtime provider',
      (metadata: SessionMetadata) => ({
        ...metadata,
        workspace: { ...metadata.workspace, sandboxProvider: 'cloudflare' as const },
      }),
    ],
    [
      'repository mismatch',
      (metadata: SessionMetadata) => ({
        ...metadata,
        repository: { type: 'github' as const, repo: 'different/repository' },
      }),
    ],
  ])('rejects unsafe source metadata: %s', async (_label, mutate) => {
    const original = sourceMetadata();
    const { caller, input, sourceStub } = fixture({ metadata: original });
    sourceStub.getMetadata.mockResolvedValueOnce(mutate(original));

    await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(admitOperationMock).not.toHaveBeenCalled();
  });

  it('creates a sibling for a grouped owner', async () => {
    const { caller, input } = fixture();

    await expect(caller.createWorktreeChat(input)).resolves.toEqual({
      cloudAgentSessionId: DESTINATION_WORKSPACE_ID,
      kiloSessionId: DESTINATION_KILO_SESSION_ID,
      worktreeId: WORKTREE_ID,
    });
    expect(generateSessionIdMock).toHaveBeenCalledWith();
  });

  it.each(['cloud-agent-web', 'agent-manager', 'desktop'])(
    'creates a sibling from an inherited %s child workspace root without granting MCP',
    async createdOnPlatform => {
      verifyKiloTokenForPolicyMock.mockResolvedValue({
        claims: { aud: 'cloud-agent-next', runtimeAdmission: {} },
      });
      const metadata = sourceMetadataWithPreset('cloudflare-containers-standard-3');
      metadata.identity.createdOnPlatform = createdOnPlatform;
      metadata.parentCloudAgentSessionId = ALTERNATE_SOURCE_WORKSPACE_ID;
      metadata.allowSubagentSessions = false;
      const { caller, input, destinationStub } = fixture({
        metadata,
        organizationId: ORGANIZATION_ID,
        ownershipResults: [[ownershipRow({ createdOnPlatform, organizationId: ORGANIZATION_ID })]],
      });

      await expect(caller.createWorktreeChat(input)).resolves.toEqual({
        cloudAgentSessionId: DESTINATION_WORKSPACE_ID,
        kiloSessionId: DESTINATION_KILO_SESSION_ID,
        worktreeId: WORKTREE_ID,
      });
      expect(admitOperationMock).toHaveBeenCalled();
      const registered = destinationStub.registerSessionFromMetadata.mock.calls[0]?.[0]?.metadata;
      expect(registered.identity.createdOnPlatform).toBe(createdOnPlatform);
      expect(registered.allowSubagentSessions).toBe(false);
    }
  );

  it.each(['agent-manager', 'desktop'])(
    'rejects a non-child %s source on the legacy sibling endpoint',
    async createdOnPlatform => {
      const metadata = sourceMetadata();
      metadata.identity.createdOnPlatform = createdOnPlatform;
      const { caller, input } = fixture({
        metadata,
        ownershipResults: [[ownershipRow({ createdOnPlatform })]],
      });

      await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(admitOperationMock).not.toHaveBeenCalled();
    }
  );

  it('allows a non-child agent-manager source on the unified workspace endpoint', async () => {
    const metadata = sourceMetadata();
    metadata.identity.createdOnPlatform = 'agent-manager';
    admitOperationMock.mockRejectedValueOnce(new Error('admission-reached'));
    const { caller } = fixture({
      metadata,
      ownershipResults: [
        [{ organizationId: null, deletionStartedAt: null }],
        [ownershipRow({ createdOnPlatform: 'agent-manager', gitBranch: null, profileId: null })],
      ],
    });

    await expect(
      caller.createHostedWorkspaceSession({
        workspaceId: WORKTREE_ID,
        operationKey: OPERATION_KEY,
        clientProvenance: 'agent-manager',
        message: { prompt: 'Sibling chat' },
        agent: { mode: 'code', model: 'test-model' },
      })
    ).rejects.toThrow('admission-reached');
    expect(admitOperationMock).toHaveBeenCalled();
  });

  it('rejects a non-child desktop source on the unified workspace endpoint', async () => {
    const metadata = sourceMetadata();
    metadata.identity.createdOnPlatform = 'desktop';
    const { caller } = fixture({
      metadata,
      ownershipResults: [
        [{ organizationId: null, deletionStartedAt: null }],
        [ownershipRow({ createdOnPlatform: 'desktop', gitBranch: null, profileId: null })],
      ],
    });

    await expect(
      caller.createHostedWorkspaceSession({
        workspaceId: WORKTREE_ID,
        operationKey: OPERATION_KEY,
        clientProvenance: 'agent-manager',
        message: { prompt: 'Sibling chat' },
        agent: { mode: 'code', model: 'test-model' },
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(admitOperationMock).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'a V1 environment',
      environment: {
        environmentId: '11111111-1111-4111-8111-111111111111',
        owner: { type: 'user' as const, id: USER_ID },
        configurationRevision: 3,
        repository: { platform: 'github' as const, repoFullName: 'acme/repo' },
      },
    },
    {
      name: 'a V2 environment with the branch of each repository',
      environment: {
        environmentId: '11111111-1111-4111-8111-111111111111',
        owner: { type: 'user' as const, id: USER_ID },
        configurationRevision: 3,
        repositories: [
          {
            identity: { platform: 'github' as const, repoFullName: 'acme/repo' },
            repoFullName: 'acme/repo',
            leaf: 'repo',
            branch: 'feature/shared',
          },
          {
            identity: { platform: 'github' as const, repoFullName: 'acme/api' },
            repoFullName: 'acme/api',
            leaf: 'api',
            branch: 'feature/api',
          },
        ],
      },
    },
  ])('copies $name and the generated branch to the sibling', async ({ environment }) => {
    const metadata = sourceMetadata();
    metadata.environment = environment;
    metadata.workspace = { ...metadata.workspace, generatedBranchName: 'kilo/quiet-river-abc' };
    const { caller, input, destinationStub } = fixture({ metadata });

    await caller.createWorktreeChat(input);

    const registered = parseSessionMetadata({
      ...destinationStub.registerSessionFromMetadata.mock.calls[0]?.[0]?.metadata,
      metadataSchemaVersion: 2,
      lifecycle: { version: 1, timestamp: 1 },
    });
    expect(registered.environment).toEqual(environment);
    expect(registered.workspace?.generatedBranchName).toBe('kilo/quiet-river-abc');
  });

  it('copies the environment identity, revision and repository branches to a hosted sibling', async () => {
    const environment = {
      environmentId: '11111111-1111-4111-8111-111111111111',
      owner: { type: 'user' as const, id: USER_ID },
      configurationRevision: 3,
      repositories: [
        {
          identity: { platform: 'github' as const, repoFullName: 'acme/repo' },
          repoFullName: 'acme/repo',
          leaf: 'repo',
          branch: 'feature/shared',
        },
        {
          identity: { platform: 'github' as const, repoFullName: 'acme/api' },
          repoFullName: 'acme/api',
          leaf: 'api',
          branch: 'feature/api',
        },
      ],
    };
    const metadata = sourceMetadata();
    metadata.environment = environment;
    metadata.identity.createdOnPlatform = 'agent-manager';
    const { caller, destinationStub } = fixture({
      metadata,
      ownershipResults: [
        [{ organizationId: null, deletionStartedAt: null }],
        [ownershipRow({ createdOnPlatform: 'agent-manager', gitBranch: null, profileId: null })],
      ],
    });
    destinationStub.registerSessionFromMetadata.mockImplementationOnce(async () => {
      throw new Error('registration-captured');
    });

    await expect(
      caller.createHostedWorkspaceSession({
        workspaceId: WORKTREE_ID,
        operationKey: OPERATION_KEY,
        clientProvenance: 'agent-manager',
        message: { prompt: 'Sibling chat' },
        agent: { mode: 'code', model: 'test-model' },
      })
    ).rejects.toThrow('registration-captured');

    const registered = parseSessionMetadata({
      ...destinationStub.registerSessionFromMetadata.mock.calls[0]?.[0]?.metadata,
      metadataSchemaVersion: 2,
      lifecycle: { version: 1, timestamp: 1 },
    });
    expect(registered.environment).toEqual(environment);
  });
});

describe('createWorktreeChat sandbox preset inheritance', () => {
  it.each(
    [
      { egressMode: undefined, egressAllowlist: undefined },
      { egressMode: 'unrestricted' as const, egressAllowlist: undefined },
      ...[undefined, [], ['example.com']].map(egressAllowlist => ({
        egressMode: 'allowlist' as const,
        egressAllowlist,
      })),
    ].flatMap(policy => [undefined, false, true].map(egressAudit => ({ ...policy, egressAudit })))
  )(
    'inherits the native allocation policy %j',
    async ({ egressMode, egressAllowlist, egressAudit }) => {
      const metadata = sourceMetadataWithPreset('cloudflare-containers-standard-3');
      metadata.workspace = {
        ...metadata.workspace,
        egressMode,
        egressAllowlist,
        egressAudit,
      };
      const { caller, input, destinationStub } = fixture({
        metadata,
        organizationId: ORGANIZATION_ID,
      });
      await caller.createWorktreeChat(input);
      expect(destinationStub.registerSessionFromMetadata).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            workspace: expect.objectContaining({
              egressMode,
              egressAllowlist,
              egressAudit,
            }),
          }),
          sandboxSelection: expect.objectContaining(egressMode === undefined ? {} : { egressMode }),
        })
      );
      const registered = destinationStub.registerSessionFromMetadata.mock.calls[0]?.[0];
      expect(registered?.sandboxSelection.egressAllowlist).toEqual(egressAllowlist);
      expect(registered?.sandboxSelection.egressAudit).toBe(egressAudit);
    }
  );

  it.each([
    { changed: 'allowlist', egressMode: 'allowlist' as const, egressAudit: undefined },
    ...([undefined, 'unrestricted', 'allowlist'] as const).flatMap(egressMode =>
      [undefined, true].map(egressAudit => ({
        changed: 'audit',
        egressMode,
        egressAudit,
      }))
    ),
  ])(
    'rejects changed inherited policy on same-key replay: %j',
    async ({ changed, egressMode, egressAudit }) => {
      const metadata = sourceMetadataWithPreset('cloudflare-containers-standard-3');
      metadata.workspace = {
        ...metadata.workspace,
        egressMode,
        egressAllowlist: egressMode === 'allowlist' ? [] : undefined,
        egressAudit,
      };
      const source = ownershipRow({ organizationId: ORGANIZATION_ID });
      const { caller, input, destinationStub } = fixture({
        metadata,
        organizationId: ORGANIZATION_ID,
        ownershipResults: [[source], [source]],
      });
      await caller.createWorktreeChat(input);
      const progress = recordOperationProgressMock.mock.calls[0]?.[2] as Record<string, unknown>;
      metadata.workspace = {
        ...metadata.workspace,
        ...(changed === 'audit'
          ? { egressAudit: egressAudit !== true }
          : { egressAllowlist: ['example.com'] }),
      };
      admitOperationMock.mockResolvedValueOnce({
        admission: 'duplicate_settled',
        row: ledgerRow({
          organization_id: ORGANIZATION_ID,
          status: 'completed',
          canonical_result: progress,
        }),
      });
      await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({
        code: 'CONFLICT',
        message: 'operation_key_reuse_mismatch',
      });
      expect(destinationStub.registerSessionFromMetadata).toHaveBeenCalledTimes(1);
    }
  );

  it.each(SELECTABLE_SANDBOX_ALLOCATIONS)(
    'inherits %s after control-plane and selection rollouts are disabled',
    async sandboxAllocation => {
      const metadata = sourceMetadataWithPreset(sandboxAllocation);
      const { caller, context, input, destinationStub, sandboxControlNamespace } = fixture({
        metadata,
        organizationId: ORGANIZATION_ID,
      });
      context.env.SANDBOX_SELECTION_IDS = '';
      await caller.createWorktreeChat(input);
      const registration = destinationStub.registerSessionFromMetadata.mock.calls[0]?.[0];
      const registered = parseSessionMetadata({
        ...registration?.metadata,
        metadataSchemaVersion: 2,
        lifecycle: { version: 1, timestamp: 1 },
      });
      expect(registered.identity.sessionId).toBe(DESTINATION_WORKSPACE_ID);
      expect(registered.workspace).toEqual({ ...metadata.workspace, providerRuntime: undefined });
      expect(registered.workspace?.worktreeId).toBe(WORKTREE_ID);
      expect(registered.workspace?.sandboxAllocation).toBe(sandboxAllocation);
      expect(registered.workspace).not.toHaveProperty('resources');
      expect(recordOperationProgressMock).toHaveBeenCalledWith(
        expect.anything(),
        LEDGER_ROW_ID,
        expect.objectContaining({ sandboxAllocation })
      );
      expect(sandboxControlNamespace.get).not.toHaveBeenCalled();
    }
  );

  it.each([
    { sandboxAllocation: 'cloudflare-containers-standard-4' },
    { runtime: { sandboxAllocation: 'cloudflare-containers-standard-4' } },
    { workspace: { sandboxAllocation: 'cloudflare-containers-standard-4' } },
    { sandboxProvider: 'cloudflare-containers' },
    { resources: { vcpus: 4, memory: 8192 } },
  ])('rejects direct sibling allocation overrides before side effects: %j', async override => {
    const { caller, input, destinationStub } = fixture({
      metadata: sourceMetadataWithPreset('cloudflare-containers-standard-3'),
      organizationId: ORGANIZATION_ID,
    });
    await expect(caller.createWorktreeChat({ ...input, ...override })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(assertOrganizationMembershipMock).not.toHaveBeenCalled();
    expect(admitOperationMock).not.toHaveBeenCalled();
    expect(createSessionForCloudAgentMock).not.toHaveBeenCalled();
    expect(destinationStub.registerSessionFromMetadata).not.toHaveBeenCalled();
  });

  it.each(['cloudflare-containers-standard-4', undefined] as const)(
    'rejects same-key replay if the source preset changes to %s',
    async sandboxAllocation => {
      const metadata = sourceMetadataWithPreset('cloudflare-containers-standard-3');
      const source = ownershipRow({ organizationId: ORGANIZATION_ID });
      const { caller, input, destinationStub } = fixture({
        metadata,
        organizationId: ORGANIZATION_ID,
        ownershipResults: [[source], [source]],
      });
      await caller.createWorktreeChat(input);
      const progress = recordOperationProgressMock.mock.calls[0]?.[2] as Record<string, unknown>;
      metadata.workspace = { ...metadata.workspace, sandboxAllocation };
      admitOperationMock.mockResolvedValueOnce({
        admission: 'duplicate_settled',
        row: ledgerRow({
          organization_id: ORGANIZATION_ID,
          status: 'completed',
          canonical_result: progress,
        }),
      });
      await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({
        code: 'CONFLICT',
        message: 'operation_key_reuse_mismatch',
      });
      expect(createSessionForCloudAgentMock).toHaveBeenCalledTimes(1);
      expect(destinationStub.registerSessionFromMetadata).toHaveBeenCalledTimes(1);
      expect(destinationStub.getMetadata).not.toHaveBeenCalled();
    }
  );

  it('rejects recovered sibling metadata with a different size on the same provider', async () => {
    const metadata = sourceMetadataWithPreset('cloudflare-containers-standard-3');
    const source = ownershipRow({ organizationId: ORGANIZATION_ID });
    const { caller, input, destinationStub } = fixture({
      metadata,
      organizationId: ORGANIZATION_ID,
      ownershipResults: [[source], [source]],
    });
    destinationStub.registerSessionFromMetadata.mockRejectedValueOnce(
      new Error('registration response lost')
    );
    await expect(caller.createWorktreeChat(input)).rejects.toThrow('registration response lost');
    const progress = recordOperationProgressMock.mock.calls[0]?.[2] as Record<string, unknown>;
    const registered = destinationMetadata(metadata);
    registered.workspace = {
      ...registered.workspace,
      sandboxAllocation: 'cloudflare-containers-standard-4',
    };
    destinationStub.getMetadata.mockResolvedValueOnce(registered);
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: ledgerRow({
        organization_id: ORGANIZATION_ID,
        status: 'reconcile_pending',
        canonical_result: progress,
      }),
    });
    await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'operation_key_reuse_mismatch',
    });
    expect(createSessionForCloudAgentMock).toHaveBeenCalledTimes(1);
    expect(destinationStub.registerSessionFromMetadata).toHaveBeenCalledTimes(1);
    expect(settleOperationMock).not.toHaveBeenCalled();
  });

  it('inherits the hosted repository set and rejects a replaced member on reconciliation', async () => {
    const metadata = sourceMetadataWithPreset('cloudflare-containers-standard-3');
    const integrationId = '123e4567-e89b-42d3-a456-426614174022';
    const hostedGitHubRepositories = {
      integrationId,
      primary: { id: 101, fullName: 'acme/repo' },
      additional: [{ id: 102, fullName: 'acme/docs' }],
    };
    metadata.repository = {
      type: 'github',
      repo: 'Acme/Repo',
      upstreamBranch: 'feature/shared',
      githubIntegrationId: integrationId,
    };
    metadata.hostedGitHubRepositories = hostedGitHubRepositories;
    metadata.workspace = { ...metadata.workspace, generatedBranchName: 'kilo/quiet-river-abc' };
    const source = ownershipRow({ organizationId: ORGANIZATION_ID });
    const { caller, input, destinationStub } = fixture({
      metadata,
      organizationId: ORGANIZATION_ID,
      ownershipResults: [[source], [source]],
    });
    destinationStub.registerSessionFromMetadata.mockRejectedValueOnce(
      new Error('registration response lost')
    );
    await expect(caller.createWorktreeChat(input)).rejects.toThrow('registration response lost');
    expect(destinationStub.registerSessionFromMetadata.mock.calls[0]?.[0]?.metadata).toMatchObject({
      hostedGitHubRepositories,
      workspace: {
        worktreeId: WORKTREE_ID,
        branchName: 'feature/shared',
        generatedBranchName: 'kilo/quiet-river-abc',
      },
    });
    const progress = recordOperationProgressMock.mock.calls[0]?.[2] as Record<string, unknown>;
    const registered = destinationMetadata(metadata);
    registered.hostedGitHubRepositories = {
      ...hostedGitHubRepositories,
      additional: [{ id: 103, fullName: 'acme/docs' }],
    };
    destinationStub.getMetadata.mockResolvedValueOnce(registered);
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: ledgerRow({
        organization_id: ORGANIZATION_ID,
        status: 'reconcile_pending',
        canonical_result: progress,
      }),
    });
    await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'operation_key_reuse_mismatch',
    });
    expect(destinationStub.registerSessionFromMetadata).toHaveBeenCalledTimes(1);
    expect(settleOperationMock).not.toHaveBeenCalled();
  });

  it('refuses a ledger admission stored in another organization scope', async () => {
    const metadata = sourceMetadataWithPreset('cloudflare-containers-standard-3');
    const { caller, input, destinationStub } = fixture({
      metadata,
      organizationId: ORGANIZATION_ID,
    });
    admitOperationMock.mockResolvedValueOnce({ admission: 'organization_mismatch' });

    await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'operation_key_reuse_mismatch',
    });

    expect(createSessionForCloudAgentMock).not.toHaveBeenCalled();
    expect(destinationStub.registerSessionFromMetadata).not.toHaveBeenCalled();
    expect(settleOperationMock).not.toHaveBeenCalled();
  });

  it.each(['purpose', 'association'] as const)(
    'retains trusted GitHub purpose in siblings and rejects recovered %s substitution',
    async mismatch => {
      const metadata = sourceMetadataWithPreset('cloudflare-containers-standard-3');
      if (metadata.repository?.type !== 'github') throw new Error('Expected GitHub fixture');
      metadata.repository.githubAccessPurpose = 'agent';
      metadata.repository.githubIntegrationId = '123e4567-e89b-12d3-a456-426614174022';
      const source = ownershipRow({ organizationId: ORGANIZATION_ID });
      const { caller, input, destinationStub } = fixture({
        metadata,
        organizationId: ORGANIZATION_ID,
        ownershipResults: [[source], [source]],
      });
      destinationStub.registerSessionFromMetadata.mockRejectedValueOnce(
        new Error('registration response lost')
      );
      await expect(caller.createWorktreeChat(input)).rejects.toThrow('registration response lost');
      expect(
        destinationStub.registerSessionFromMetadata.mock.calls[0]?.[0]?.metadata.repository
      ).toMatchObject({
        githubAccessPurpose: 'agent',
        githubIntegrationId: metadata.repository.githubIntegrationId,
      });
      const progress = recordOperationProgressMock.mock.calls[0]?.[2] as Record<string, unknown>;
      const registered = destinationMetadata(metadata);
      if (registered.repository?.type !== 'github') throw new Error('Expected GitHub fixture');
      if (mismatch === 'purpose') registered.repository.githubAccessPurpose = 'workflow';
      else registered.repository.githubIntegrationId = '123e4567-e89b-12d3-a456-426614174099';
      destinationStub.getMetadata.mockResolvedValueOnce(registered);
      admitOperationMock.mockResolvedValueOnce({
        admission: 'duplicate_reconcile_pending',
        row: ledgerRow({
          organization_id: ORGANIZATION_ID,
          status: 'reconcile_pending',
          canonical_result: progress,
        }),
      });
      await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({
        code: 'CONFLICT',
        message: 'operation_key_reuse_mismatch',
      });
      expect(destinationStub.registerSessionFromMetadata).toHaveBeenCalledTimes(1);
      expect(settleOperationMock).not.toHaveBeenCalled();
    }
  );

  it('replays the inherited preset after rollouts are disabled without re-registering', async () => {
    const metadata = sourceMetadataWithPreset('cloudflare-containers-standard-4');
    const source = ownershipRow({ organizationId: ORGANIZATION_ID });
    const { caller, context, input, destinationStub } = fixture({
      metadata,
      organizationId: ORGANIZATION_ID,
      ownershipResults: [[source], [source]],
    });
    await caller.createWorktreeChat(input);
    const progress = recordOperationProgressMock.mock.calls[0]?.[2] as Record<string, unknown>;
    context.env.SANDBOX_SELECTION_IDS = '';
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_settled',
      row: ledgerRow({
        organization_id: ORGANIZATION_ID,
        status: 'completed',
        canonical_result: progress,
      }),
    });
    await expect(caller.createWorktreeChat(input)).resolves.toMatchObject({
      cloudAgentSessionId: DESTINATION_WORKSPACE_ID,
      kiloSessionId: DESTINATION_KILO_SESSION_ID,
      worktreeId: WORKTREE_ID,
      replayed: true,
    });
    expect(createSessionForCloudAgentMock).toHaveBeenCalledTimes(1);
    expect(destinationStub.registerSessionFromMetadata).toHaveBeenCalledTimes(1);
    expect(assertOrganizationMembershipMock).toHaveBeenCalledTimes(2);
  });
});

describe('createWorktreeChat ownership, metadata, and control-plane routing', () => {
  it('rejects a new destination before recording ownership when runtime admission is missing', async () => {
    const { caller, input, destinationStub } = fixture();
    verifyKiloTokenForPolicyMock.mockResolvedValue({ claims: { tokenPurpose: 'control' } });

    await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Runtime authorization denied',
    });
    expect(recordOperationProgressMock).not.toHaveBeenCalled();
    expect(createSessionForCloudAgentMock).not.toHaveBeenCalled();
    expect(destinationStub.registerSessionFromMetadata).not.toHaveBeenCalled();
  });

  it('preserves legacy registration for audience-bound tokens without modern policy markers', async () => {
    const controlToken = 'legacy.header.signature';
    verifyKiloTokenForPolicyMock.mockResolvedValue({
      claims: { aud: 'cloud-agent-next' },
    });
    const { caller, input, destinationStub } = fixture({ authToken: controlToken });

    await caller.createWorktreeChat(input);

    expect(createRuntimeAuthorizationMock).not.toHaveBeenCalled();
    expect(destinationStub.registerSessionFromMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          auth: { kiloSessionId: DESTINATION_KILO_SESSION_ID, kilocodeToken: controlToken },
        }),
      })
    );
  });

  it('derives and seals authority for the exact destination, never persisting control authority', async () => {
    const controlToken = 'header.payload.signature';
    verifyKiloTokenForPolicyMock.mockResolvedValue({
      claims: { aud: 'cloud-agent-next', runtimeAdmission: {} },
    });
    const { caller, input, destinationStub } = fixture({ authToken: controlToken });

    await caller.createWorktreeChat(input);

    expect(createRuntimeAuthorizationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        token: controlToken,
        resourceKind: 'cloud-agent-next',
        resourceId: DESTINATION_WORKSPACE_ID,
        audienceMode: 'per-destination',
      })
    );
    expect(destinationStub.registerSessionFromMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          auth: {
            kiloSessionId: DESTINATION_KILO_SESSION_ID,
            kilocodeToken: 'destination-delegated-token',
            runtimeTokens: {
              'kilo-api': 'destination-delegated-token',
              'kilo-gateway': 'destination-gateway-token',
              'session-ingest': 'destination-ingest-token',
            },
          },
        }),
        runtimeAuthorizationSeal: 'destination-seal',
      })
    );
    const progress = recordOperationProgressMock.mock.calls[0]?.[2] as Record<string, unknown>;
    const completed = settleOperationMock.mock.calls.at(-1)?.[1] as Record<string, unknown>;
    expect(JSON.stringify(progress)).not.toContain(controlToken);
    expect(JSON.stringify(progress)).not.toContain('destination-seal');
    expect(JSON.stringify(completed)).not.toContain(controlToken);
    expect(JSON.stringify(completed)).not.toContain('destination-seal');
  });

  it.each([
    { autoCommit: true, condenseOnComplete: true },
    { autoCommit: false, condenseOnComplete: true },
    { condenseOnComplete: true },
    undefined,
  ])('inherits source finalization without coercion: %j', async finalization => {
    const metadata = { ...sourceMetadata(), finalization };
    const { caller, input, destinationStub } = fixture({ metadata });

    await caller.createWorktreeChat(input);

    expect(
      destinationStub.registerSessionFromMetadata.mock.calls[0]?.[0]?.metadata.finalization
    ).toEqual(finalization);
  });

  it('records canonical IDs and source routing while new worktree creation is disabled', async () => {
    const {
      caller,
      input,
      db,
      metadata,
      destinationStub,
      sandboxSessionNamespace,
      legacySessionNamespace,
      sandboxControlNamespace,
    } = fixture();
    const steps: string[] = [];
    recordOperationProgressMock.mockImplementation(
      async (_db: WorkerDb, _rowId: string, progress: Record<string, unknown>) => {
        steps.push('progress');
        return ledgerRow({ canonical_result: progress });
      }
    );
    createSessionForCloudAgentMock.mockImplementation(async () => {
      steps.push('ownership');
      return {
        status: 'ready',
        clone: { sessionId: DESTINATION_KILO_SESSION_ID, copiedItemCount: 0 },
      };
    });
    destinationStub.registerSessionFromMetadata.mockImplementation(async () => {
      steps.push('register');
      return { success: true };
    });
    settleOperationMock.mockImplementation(async () => {
      steps.push('complete');
      return { settled: true };
    });

    await expect(caller.createWorktreeChat(input)).resolves.toEqual({
      cloudAgentSessionId: DESTINATION_WORKSPACE_ID,
      kiloSessionId: DESTINATION_KILO_SESSION_ID,
      worktreeId: WORKTREE_ID,
    });

    expect(steps).toEqual(['progress', 'ownership', 'register', 'complete']);
    expect(db.select).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: cli_sessions_v2.profile_id })
    );
    expect(admitOperationMock).toHaveBeenCalledWith(expect.anything(), {
      userId: USER_ID,
      orgId: undefined,
      domain: 'session',
      intent: 'create_worktree_chat',
      operationKey: OPERATION_KEY,
      resourceKey: WORKTREE_ID,
      taxonomy: 'safe-retry',
      leaseSeconds: 120,
    });
    expect(recordOperationProgressMock).toHaveBeenCalledWith(
      expect.anything(),
      LEDGER_ROW_ID,
      expect.objectContaining({
        cloudAgentSessionId: DESTINATION_WORKSPACE_ID,
        kiloSessionId: DESTINATION_KILO_SESSION_ID,
        worktreeId: WORKTREE_ID,
        createIntentFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      })
    );
    expect(createSessionForCloudAgentMock).toHaveBeenCalledWith({
      sessionId: DESTINATION_KILO_SESSION_ID,
      kiloUserId: USER_ID,
      cloudAgentSessionId: DESTINATION_WORKSPACE_ID,
      cloudAgentWorktreeId: WORKTREE_ID,
      cloudAgentWorktreeLocation: {
        sandboxId: metadata.workspace?.sandboxId,
        provider: 'cloudflare-containers',
      },
      organizationId: undefined,
      createdOnPlatform: 'cloud-agent-web',
      profileId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      title: expect.stringMatching(/^New session - /),
      gitUrl: 'https://github.com/acme/repo',
    });
    expect(destinationStub.registerSessionFromMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          identity: { ...metadata.identity, sessionId: DESTINATION_WORKSPACE_ID },
          auth: {
            kiloSessionId: DESTINATION_KILO_SESSION_ID,
            kilocodeToken: CURRENT_AUTH_TOKEN,
          },
          agent: metadata.agent,
          repository: {
            type: 'github',
            repo: 'Acme/Repo',
            upstreamBranch: 'feature/shared',
            githubInstallationId: '12345',
          },
          workspace: metadata.workspace,
          profile: metadata.profile,
          finalization: { autoCommit: true, condenseOnComplete: true },
        }),
      })
    );
    expect(sandboxSessionNamespace.idFromName).toHaveBeenCalledWith(
      `${USER_ID}:${DESTINATION_WORKSPACE_ID}`
    );
    expect(legacySessionNamespace.idFromName).not.toHaveBeenCalled();
    expect(legacySessionNamespace.get).not.toHaveBeenCalled();
    expect(sandboxControlNamespace.get).not.toHaveBeenCalled();
    expect(destinationStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(generateSessionIdMock).toHaveBeenCalledWith();
  });

  it('does not create ownership when canonical operation progress cannot be recorded', async () => {
    recordOperationProgressMock.mockResolvedValueOnce(null);
    const { caller, input, destinationStub } = fixture();

    await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(createSessionForCloudAgentMock).not.toHaveBeenCalled();
    expect(destinationStub.registerSessionFromMetadata).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'creates the sibling when source catalog reads fail (retryable: %s)',
    async retryable => {
      const { caller, input, sourceStub, destinationStub } = fixture();
      sourceStub.getAvailableCommands.mockRejectedValue(
        Object.assign(new Error('catalog unavailable'), { retryable })
      );

      await expect(caller.createWorktreeChat(input)).resolves.toMatchObject({
        cloudAgentSessionId: DESTINATION_WORKSPACE_ID,
        kiloSessionId: DESTINATION_KILO_SESSION_ID,
      });
      expect(sourceStub.getAvailableCommands).toHaveBeenCalledTimes(1);
      expect(destinationStub.registerSessionFromMetadata).toHaveBeenCalledWith(
        expect.objectContaining({ initialCommands: undefined })
      );
      expect(settleOperationMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ status: 'completed' })
      );
      expect(markReconcilePendingMock).not.toHaveBeenCalled();
      expect(logControlDiagnosticMock).toHaveBeenCalledWith(
        'worktree_chat_command_catalog',
        expect.objectContaining({ result: 'unavailable', reason: 'source_catalog_read_failed' }),
        'warn'
      );
    }
  );

  it.each([
    undefined,
    { kind: 'vercel', source: { kind: 'platform' } },
    { ...BYOC_PROVIDER_BINDING, kind: 'vercel' },
  ] as const)(
    'rejects a retired Vercel sibling binding %j without creating compute',
    async sandboxProviderBinding => {
      const metadata = sourceMetadata({ organizationId: ORGANIZATION_ID });
      metadata.workspace = {
        ...metadata.workspace,
        sandboxId: 'ses-0123456789abcdef',
        sandboxProvider: 'vercel',
        sandboxProviderBinding,
        sandboxRoute: undefined,
      };
      const { caller, input, destinationStub } = fixture({
        organizationId: ORGANIZATION_ID,
        metadata,
      });
      await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'worktree_source_not_eligible',
      });
      expect(destinationStub.registerSessionFromMetadata).not.toHaveBeenCalled();
      expect(createSessionForCloudAgentMock).not.toHaveBeenCalled();
      expect(admitOperationMock).not.toHaveBeenCalled();
    }
  );

  it.each([BYOC_PROVIDER_BINDING] as const)(
    'inherits the customer provider binding %j',
    async sandboxProviderBinding => {
      const metadata = sourceMetadata({ organizationId: ORGANIZATION_ID });
      metadata.workspace = {
        ...metadata.workspace,
        sandboxId: 'ses-0123456789abcdef',
        sandboxProvider: 'aws-ec2',
        sandboxProviderBinding,
        sandboxRoute: undefined,
      };
      const { caller, input, destinationStub } = fixture({
        organizationId: ORGANIZATION_ID,
        metadata,
      });

      await caller.createWorktreeChat(input);

      expect(assertOrganizationMembershipMock).toHaveBeenCalledWith(
        expect.anything(),
        USER_ID,
        ORGANIZATION_ID
      );
      expect(destinationStub.registerSessionFromMetadata).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            identity: expect.objectContaining({ orgId: ORGANIZATION_ID }),
            workspace: expect.objectContaining({
              sandboxId: 'ses-0123456789abcdef',
              sandboxProvider: 'aws-ec2',
              sandboxProviderBinding,
              worktreeId: WORKTREE_ID,
              workspacePath: getWorktreeWorkspacePath(ORGANIZATION_ID, USER_ID, WORKTREE_ID),
            }),
          }),
        })
      );
      const registration = destinationStub.registerSessionFromMetadata.mock.calls[0]?.[0];
      expect(registration?.metadata.repository).not.toHaveProperty('token');
      expect(registration?.metadata.auth.kilocodeToken).toBe(CURRENT_AUTH_TOKEN);
    }
  );

  it.each(['kilo/generated-assigned-branch', 'feature/assigned-branch'])(
    'inherits the assigned workspace branch %s instead of the upstream branch',
    async branchName => {
      const metadata = sourceMetadata();
      if (!metadata.workspace || !metadata.repository) throw new Error('Missing source metadata');
      metadata.workspace.branchName = branchName;
      metadata.repository.upstreamBranch = 'main';
      const { caller, input, destinationStub, sandboxControlNamespace } = fixture({ metadata });

      await caller.createWorktreeChat(input);

      const registered = destinationStub.registerSessionFromMetadata.mock.calls[0]?.[0]?.metadata;
      expect(registered?.workspace?.branchName).toBe(branchName);
      expect(registered?.repository?.upstreamBranch).toBe('main');
      expect(registered?.lifecycle.preparedAt).toBeUndefined();
      expect(destinationStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
      expect(sandboxControlNamespace.get).not.toHaveBeenCalled();
    }
  );

  it('preserves the legacy branch fallback for branchless source metadata', async () => {
    const metadata = sourceMetadata();
    if (!metadata.workspace || !metadata.repository) throw new Error('Missing source metadata');
    delete metadata.workspace.branchName;
    delete metadata.repository.upstreamBranch;

    const { caller, input, destinationStub } = fixture({ metadata });
    await caller.createWorktreeChat(input);

    expect(destinationStub.registerSessionFromMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          workspace: expect.objectContaining({ branchName: `session/${WORKTREE_ID}` }),
        }),
      })
    );
  });

  it('does not copy delegated lineage to a user-created sibling', async () => {
    for (const scope of [
      { allowSubagentSessions: true },
      { parentCloudAgentSessionId: SOURCE_WORKSPACE_ID },
    ]) {
      const metadata = { ...sourceMetadata(), ...scope };
      const { caller, input, destinationStub } = fixture({ metadata });
      await caller.createWorktreeChat(input);
      const registration = destinationStub.registerSessionFromMetadata.mock.calls[0]?.[0];
      expect(registration?.metadata.profile?.envVars).toEqual(metadata.profile?.envVars);
      expect(registration?.metadata.allowSubagentSessions).toBe(false);
      expect(registration?.metadata.parentCloudAgentSessionId).toBeUndefined();
    }
  });

  it('inherits sibling spawn permission from an MCP-enabled child in an isolated workspace', async () => {
    verifyKiloTokenForPolicyMock.mockResolvedValue({
      claims: { aud: 'cloud-agent-next', runtimeAdmission: {} },
    });
    const metadata = {
      ...sourceMetadataWithPreset('cloudflare-containers-standard-3'),
      allowSubagentSessions: true,
      parentCloudAgentSessionId: SOURCE_WORKSPACE_ID,
    };
    const { caller, input, destinationStub } = fixture({
      metadata,
      organizationId: ORGANIZATION_ID,
    });
    await caller.createWorktreeChat(input);
    const registration = destinationStub.registerSessionFromMetadata.mock.calls[0]?.[0];
    expect(registration?.metadata.allowSubagentSessions).toBe(true);
  });
});

describe('createWorktreeChat operation-ledger replay and conflict handling', () => {
  it('replays only canonical sanitized IDs for an identical completed operation', async () => {
    const { caller, input, destinationStub } = fixture({
      ownershipResults: [[ownershipRow()], [ownershipRow()]],
    });
    await caller.createWorktreeChat(input);
    const progress = recordOperationProgressMock.mock.calls[0]?.[2] as Record<string, unknown>;
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_settled',
      row: ledgerRow({ status: 'completed', canonical_result: progress }),
    });

    await expect(caller.createWorktreeChat(input)).resolves.toEqual({
      cloudAgentSessionId: DESTINATION_WORKSPACE_ID,
      kiloSessionId: DESTINATION_KILO_SESSION_ID,
      worktreeId: WORKTREE_ID,
      replayed: true,
    });
    expect(createSessionForCloudAgentMock).toHaveBeenCalledTimes(1);
    expect(destinationStub.registerSessionFromMetadata).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['first-chat intent', { intent: 'create_cloud', resource_key: null }],
    ['different domain', { domain: 'security' }],
    ['different user', { kilo_user_id: 'different-user' }],
    ['different organization', { organization_id: OTHER_ORGANIZATION_ID }],
    ['different worktree', { resource_key: OTHER_WORKTREE_ID }],
  ] as const)(
    'rejects an admitted identity collision before handling %s',
    async (_label, change) => {
      const { caller, input, destinationStub } = fixture();
      admitOperationMock.mockResolvedValueOnce({
        admission: 'duplicate_settled',
        row: ledgerRow({
          ...change,
          status: 'completed',
          canonical_result: await progressFor(input),
        }),
      });

      await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(recordOperationProgressMock).not.toHaveBeenCalled();
      expect(createSessionForCloudAgentMock).not.toHaveBeenCalled();
      expect(destinationStub.getMetadata).not.toHaveBeenCalled();
      expect(destinationStub.registerSessionFromMetadata).not.toHaveBeenCalled();
    }
  );

  it('rejects a same-worktree retry whose source chat changed before replay or reconciliation', async () => {
    const alternateSource = sourceMetadata({
      cloudAgentSessionId: ALTERNATE_SOURCE_WORKSPACE_ID,
      kiloSessionId: ALTERNATE_SOURCE_KILO_SESSION_ID,
    });
    const { caller, input, destinationStub } = fixture({ metadata: alternateSource });
    const progress = await progressFor({
      ...input,
      sourceKiloSessionId: SOURCE_KILO_SESSION_ID,
      sourceCloudAgentSessionId: SOURCE_WORKSPACE_ID,
    });
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: ledgerRow({ status: 'reconcile_pending', canonical_result: progress }),
    });

    await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(destinationStub.getMetadata).not.toHaveBeenCalled();
    expect(createSessionForCloudAgentMock).not.toHaveBeenCalled();
  });

  it.each(['duplicate_in_flight', 'duplicate_reconcile_in_progress'] as const)(
    'returns an in-progress conflict for %s without side effects',
    async admission => {
      const { caller, input, destinationStub } = fixture();
      admitOperationMock.mockResolvedValueOnce({ admission, row: ledgerRow() });

      await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({
        code: 'CONFLICT',
        message: 'creation_in_progress',
      });
      expect(destinationStub.registerSessionFromMetadata).not.toHaveBeenCalled();
      expect(createSessionForCloudAgentMock).not.toHaveBeenCalled();
    }
  );

  it('rejects a same-key retry that proposes a different session id', async () => {
    const { caller, input } = fixture();
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_settled',
      row: ledgerRow({ status: 'completed', canonical_result: await progressFor(input) }),
    });

    await expect(
      caller.createWorktreeChat({ ...input, kiloSessionId: 'ses_0123456789abABCDEFGHIJKLMN' })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(createSessionForCloudAgentMock).not.toHaveBeenCalled();
  });

  it('does not replay IDs from a failed settled operation', async () => {
    const { caller, input } = fixture();
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_settled',
      row: ledgerRow({ status: 'failed', canonical_result: await progressFor(input) }),
    });

    await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(createSessionForCloudAgentMock).not.toHaveBeenCalled();
  });
});

describe('createWorktreeChat ownership failures', () => {
  it.each([
    { delivery: 'a thrown error', outcome: new Error('worktree_deleting') },
    { delivery: 'a rejected result', outcome: { status: 'rejected', code: 'worktree_deleting' } },
  ])(
    'returns a conflict when ingest reports worktree deletion as $delivery',
    async ({ outcome }) => {
      const { context, input, db, destinationStub } = fixture();
      if (outcome instanceof Error) {
        createSessionForCloudAgentMock.mockRejectedValueOnce(outcome);
      } else {
        createSessionForCloudAgentMock.mockResolvedValueOnce(outcome);
      }
      const req = new Request('https://worktree.test/trpc/createWorktreeChat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      });
      const shouldCapture = vi.fn(({ error }: { error: TRPCError }) =>
        shouldCaptureCloudAgentException(error)
      );

      const response = await fetchRequestHandler({
        endpoint: '/trpc',
        req,
        router,
        createContext: () => ({ ...context, request: req }),
        onError: shouldCapture,
      });

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        error: { message: 'workspace_deleting', data: { code: 'CONFLICT' } },
      });
      expect(shouldCapture).toHaveReturnedWith(false);
      expect(settleOperationMock).toHaveBeenCalledExactlyOnceWith(db, {
        rowId: LEDGER_ROW_ID,
        status: 'failed',
        outcomeCode: 'ownership_row_rejected',
      });
      expect(markReconcilePendingMock).not.toHaveBeenCalled();
      expect(destinationStub.registerSessionFromMetadata).not.toHaveBeenCalled();
    }
  );

  it('propagates unexpected ingest errors as internal errors', async () => {
    const { caller, input, db, destinationStub } = fixture();
    const error = new Error('ingest unavailable');
    createSessionForCloudAgentMock.mockRejectedValueOnce(error);

    await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      cause: error,
    });
    expect(markReconcilePendingMock).toHaveBeenCalledExactlyOnceWith(db, { rowId: LEDGER_ROW_ID });
    expect(settleOperationMock).not.toHaveBeenCalled();
    expect(destinationStub.registerSessionFromMetadata).not.toHaveBeenCalled();
  });
});

describe('createWorktreeChat registration rollback and unknown-outcome reconciliation', () => {
  it('recreates a fresh destination seal after a lost response', async () => {
    const controlToken = 'header.payload.signature';
    verifyKiloTokenForPolicyMock.mockResolvedValue({
      claims: { aud: 'cloud-agent-next', runtimeAdmission: {} },
    });
    const { caller, input, metadata, destinationStub } = fixture({
      authToken: controlToken,
      ownershipResults: [[ownershipRow()], [ownershipRow()], [destinationOwnershipRow()]],
    });
    destinationStub.registerSessionFromMetadata.mockRejectedValueOnce(new Error('lost response'));

    await expect(caller.createWorktreeChat(input)).rejects.toThrow('lost response');
    const progress = recordOperationProgressMock.mock.calls[0]?.[2] as Record<string, unknown>;
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: ledgerRow({ status: 'reconcile_pending', canonical_result: progress }),
    });
    destinationStub.getMetadata.mockResolvedValueOnce(null);
    sealRuntimeAuthorizationMock.mockResolvedValueOnce('fresh-recovery-seal');

    await caller.createWorktreeChat(input);

    expect(createRuntimeAuthorizationMock).toHaveBeenCalledTimes(2);
    expect(destinationStub.registerSessionFromMetadata.mock.calls[1]?.[0]).toMatchObject({
      metadata: { auth: { kilocodeToken: 'destination-delegated-token' } },
      runtimeAuthorizationSeal: 'fresh-recovery-seal',
    });
    expect(JSON.stringify(metadata)).not.toContain('fresh-recovery-seal');
  });

  it('fails closed when current control authority is revoked during recovery', async () => {
    const controlToken = 'header.payload.signature';
    verifyKiloTokenForPolicyMock.mockResolvedValueOnce({
      claims: { aud: 'cloud-agent-next', runtimeAdmission: {} },
    });
    const { caller, input, destinationStub } = fixture({
      authToken: controlToken,
      ownershipResults: [[ownershipRow()], [ownershipRow()], [destinationOwnershipRow()]],
    });
    destinationStub.registerSessionFromMetadata.mockRejectedValueOnce(new Error('lost response'));
    await expect(caller.createWorktreeChat(input)).rejects.toThrow('lost response');

    const progress = recordOperationProgressMock.mock.calls[0]?.[2] as Record<string, unknown>;
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: ledgerRow({ status: 'reconcile_pending', canonical_result: progress }),
    });
    verifyKiloTokenForPolicyMock.mockRejectedValueOnce(new Error('revoked'));

    await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(destinationStub.registerSessionFromMetadata).toHaveBeenCalledTimes(1);
  });

  it('does not accept a modern committed destination without its private authorization record', async () => {
    const controlToken = 'header.payload.signature';
    verifyKiloTokenForPolicyMock.mockResolvedValue({
      claims: { aud: 'cloud-agent-next', runtimeAdmission: {} },
    });
    const { caller, input, metadata, destinationStub } = fixture({ authToken: controlToken });
    destinationStub.getMetadata.mockResolvedValueOnce(destinationMetadata(metadata));
    destinationStub.getRuntimeAuthorizationStatus.mockResolvedValueOnce('revoked');
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: ledgerRow({
        status: 'reconcile_pending',
        canonical_result: await progressFor(input),
      }),
    });

    await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(destinationStub.registerSessionFromMetadata).not.toHaveBeenCalled();
  });

  it.each([
    ['intent_mismatch', 'intent_mismatch'],
    ['authorization_unavailable', 'authorization_unavailable'],
    [undefined, 'unknown'],
    ['unexpected_internal_detail', 'unknown'],
    [{ detail: 'unexpected_internal_detail' }, 'unknown'],
  ])(
    'logs a safe reason for a registration rejection (%j) and preserves the failure behavior',
    async (rejectionReason, expectedReason) => {
      const { context, input, db, destinationStub } = fixture();
      const rawError = 'sensitive internal registration detail';
      destinationStub.registerSessionFromMetadata.mockResolvedValueOnce({
        success: false,
        code: 'BAD_REQUEST',
        error: rawError,
        ...(rejectionReason === undefined ? {} : { rejectionReason }),
      });

      const req = new Request('https://example.com/trpc/createWorktreeChat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      });
      const response = await fetchRequestHandler({
        endpoint: '/trpc',
        req,
        router,
        createContext: () => ({ ...context, request: req }),
      });

      expect(response.status).toBe(500);
      const body: unknown = await response.json();
      expect(body).toMatchObject({
        error: {
          message: 'worktree_chat_registration_failed',
          data: { code: 'INTERNAL_SERVER_ERROR' },
        },
      });
      expect(logControlDiagnosticMock).toHaveBeenCalledWith(
        'worktree_chat_result',
        expect.objectContaining({
          result: 'rejected',
          stage: 'registration',
          reason: 'registration_rejected',
          rejectionReason: expectedReason,
        }),
        'warn'
      );
      const output = JSON.stringify([body, logControlDiagnosticMock.mock.calls]);
      expect(output).not.toContain(rawError);
      expect(output).not.toContain('unexpected_internal_detail');
      expect(deleteSessionForCloudAgentMock).toHaveBeenCalledExactlyOnceWith({
        sessionId: DESTINATION_KILO_SESSION_ID,
        kiloUserId: USER_ID,
        onlyIfEmpty: true,
      });
      expect(settleOperationMock).toHaveBeenCalledExactlyOnceWith(db, {
        rowId: LEDGER_ROW_ID,
        status: 'failed',
        outcomeCode: 'registration_rejected',
      });
      expect(markReconcilePendingMock).not.toHaveBeenCalled();
    }
  );

  it.each([true, false, undefined])(
    'reconciles ambiguous registration without changing stored autoCommit=%s',
    async autoCommit => {
      const { caller, input, metadata, destinationStub } = fixture({
        ownershipResults: [[ownershipRow()], [ownershipRow()], [destinationOwnershipRow()]],
      });
      destinationStub.registerSessionFromMetadata.mockRejectedValueOnce(
        new Error('registration outcome unknown')
      );

      await expect(caller.createWorktreeChat(input)).rejects.toThrow(
        'registration outcome unknown'
      );
      expect(markReconcilePendingMock).toHaveBeenCalledWith(expect.anything(), {
        rowId: LEDGER_ROW_ID,
      });
      expect(deleteSessionForCloudAgentMock).not.toHaveBeenCalled();
      expect(settleOperationMock).not.toHaveBeenCalled();

      const progress = recordOperationProgressMock.mock.calls[0]?.[2] as Record<string, unknown>;
      admitOperationMock.mockResolvedValueOnce({
        admission: 'duplicate_reconcile_pending',
        row: ledgerRow({ status: 'reconcile_pending', canonical_result: progress }),
      });
      const registered = destinationMetadata(metadata);
      registered.finalization = { ...registered.finalization, autoCommit };
      destinationStub.getMetadata.mockResolvedValueOnce(registered);

      await expect(caller.createWorktreeChat(input)).resolves.toEqual({
        cloudAgentSessionId: DESTINATION_WORKSPACE_ID,
        kiloSessionId: DESTINATION_KILO_SESSION_ID,
        worktreeId: WORKTREE_ID,
        replayed: true,
      });
      expect(createSessionForCloudAgentMock).toHaveBeenCalledTimes(1);
      expect(destinationStub.registerSessionFromMetadata).toHaveBeenCalledTimes(1);
      expect(settleOperationMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ status: 'completed' })
      );
    }
  );

  it('reads committed metadata to recover a retryable registration failure without registering again', async () => {
    const { caller, input, metadata, destinationStub } = fixture();
    const transportError = Object.assign(new Error('retryable transport failure'), {
      retryable: true,
    });
    destinationStub.registerSessionFromMetadata.mockRejectedValueOnce(transportError);
    destinationStub.getMetadata.mockResolvedValueOnce(destinationMetadata(metadata));

    await expect(caller.createWorktreeChat(input)).resolves.toEqual({
      cloudAgentSessionId: DESTINATION_WORKSPACE_ID,
      kiloSessionId: DESTINATION_KILO_SESSION_ID,
      worktreeId: WORKTREE_ID,
    });
    expect(destinationStub.getMetadata).toHaveBeenCalledTimes(1);
    expect(destinationStub.registerSessionFromMetadata).toHaveBeenCalledTimes(1);
    expect(deleteSessionForCloudAgentMock).not.toHaveBeenCalled();
    expect(markReconcilePendingMock).not.toHaveBeenCalled();
    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 'completed' })
    );
  });

  it('resumes the recorded IDs when ownership exists but destination metadata is absent', async () => {
    const { caller, input, destinationStub } = fixture({
      ownershipResults: [[ownershipRow()], [destinationOwnershipRow()]],
    });
    admitOperationMock.mockResolvedValueOnce({
      admission: 'takeover',
      row: ledgerRow({ canonical_result: await progressFor(input) }),
    });

    await expect(caller.createWorktreeChat(input)).resolves.toEqual({
      cloudAgentSessionId: DESTINATION_WORKSPACE_ID,
      kiloSessionId: DESTINATION_KILO_SESSION_ID,
      worktreeId: WORKTREE_ID,
      replayed: true,
    });
    expect(destinationStub.getMetadata).toHaveBeenCalledTimes(1);
    expect(destinationStub.registerSessionFromMetadata).toHaveBeenCalledTimes(1);
    expect(createSessionForCloudAgentMock).not.toHaveBeenCalled();
    expect(generateSessionIdMock).not.toHaveBeenCalled();
  });

  it('recreates missing ownership without registering already-committed destination metadata twice', async () => {
    const { caller, input, metadata, destinationStub } = fixture({
      ownershipResults: [[ownershipRow()], []],
    });
    destinationStub.getMetadata.mockResolvedValueOnce(destinationMetadata(metadata));
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: ledgerRow({
        status: 'reconcile_pending',
        canonical_result: await progressFor(input),
      }),
    });

    await caller.createWorktreeChat(input);

    expect(createSessionForCloudAgentMock).toHaveBeenCalledTimes(1);
    expect(destinationStub.registerSessionFromMetadata).not.toHaveBeenCalled();
  });

  function placedSourceMetadata(): SessionMetadata {
    const metadata = sourceMetadata();
    return {
      ...metadata,
      workspace: {
        ...metadata.workspace,
        sandboxId: `sbx-${'c'.repeat(48)}`,
        sandboxRoute: undefined,
        sandboxKind: 'isolated',
      },
    };
  }

  it('copies the placed key and its kind into the sibling pin', async () => {
    const metadata = placedSourceMetadata();
    const { caller, input, destinationStub } = fixture({ metadata });

    await caller.createWorktreeChat(input);

    const registration = destinationStub.registerSessionFromMetadata.mock.calls[0]?.[0];
    expect(registration?.metadata.workspace).toMatchObject({
      sandboxId: metadata.workspace?.sandboxId,
      sandboxKind: 'isolated',
    });
    expect(registration?.sandboxSelection).toMatchObject({
      sandboxKind: 'isolated',
      billing: { sandboxKind: 'isolated' },
    });
  });

  it('rejects destination metadata with a different kind for the same key', async () => {
    const metadata = placedSourceMetadata();
    const { caller, input, destinationStub } = fixture({ metadata });
    const destination = destinationMetadata(metadata);
    destination.workspace = {
      ...destination.workspace,
      sandboxKind: 'code-review',
    };
    destinationStub.getMetadata.mockResolvedValueOnce(destination);
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: ledgerRow({
        status: 'reconcile_pending',
        canonical_result: await progressFor(input),
      }),
    });

    await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(destinationStub.registerSessionFromMetadata).not.toHaveBeenCalled();
  });

  it('rejects destination metadata that points at a different physical route', async () => {
    const { caller, input, metadata, destinationStub } = fixture();
    const destination = destinationMetadata(metadata);
    destination.workspace = {
      ...destination.workspace,
      sandboxId: 'usr-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      sandboxRoute: undefined,
    };
    destinationStub.getMetadata.mockResolvedValueOnce(destination);
    admitOperationMock.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: ledgerRow({
        status: 'reconcile_pending',
        canonical_result: await progressFor(input),
      }),
    });

    await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(destinationStub.registerSessionFromMetadata).not.toHaveBeenCalled();
    expect(createSessionForCloudAgentMock).not.toHaveBeenCalled();
  });

  describe.each(['transport retry', 'reconciliation'] as const)('%s BYOC inheritance', path => {
    it.each([
      {
        ...BYOC_PROVIDER_BINDING,
        source: { ...BYOC_PROVIDER_BINDING.source, organizationId: OTHER_ORGANIZATION_ID },
      },
      {
        ...BYOC_PROVIDER_BINDING,
        source: { ...BYOC_PROVIDER_BINDING.source, credentialId: OPERATION_KEY },
      },
    ] as const)('rejects a lost or changed provider binding %j', async sandboxProviderBinding => {
      const metadata = sourceMetadata({ organizationId: ORGANIZATION_ID });
      metadata.workspace = {
        ...metadata.workspace,
        sandboxId: 'ses-0123456789abcdef',
        sandboxProvider: 'aws-ec2',
        sandboxProviderBinding: BYOC_PROVIDER_BINDING,
        sandboxRoute: undefined,
      };
      const { caller, input, destinationStub } = fixture({
        organizationId: ORGANIZATION_ID,
        metadata,
      });
      const destination = destinationMetadata(metadata);
      destination.workspace = { ...destination.workspace, sandboxProviderBinding };
      destinationStub.getMetadata.mockResolvedValueOnce(destination);
      if (path === 'transport retry') {
        destinationStub.registerSessionFromMetadata.mockRejectedValueOnce(
          Object.assign(new Error('registration outcome unknown'), { retryable: true })
        );
      } else {
        admitOperationMock.mockResolvedValueOnce({
          admission: 'duplicate_reconcile_pending',
          row: ledgerRow({
            organization_id: ORGANIZATION_ID,
            status: 'reconcile_pending',
            canonical_result: await progressFor(input),
          }),
        });
      }

      await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({ code: 'CONFLICT' });

      expect(destinationStub.registerSessionFromMetadata).toHaveBeenCalledTimes(
        path === 'transport retry' ? 1 : 0
      );
      expect(createSessionForCloudAgentMock).toHaveBeenCalledTimes(
        path === 'transport retry' ? 1 : 0
      );
      expect(deleteSessionForCloudAgentMock).not.toHaveBeenCalled();
      expect(settleOperationMock).not.toHaveBeenCalled();
      if (path === 'transport retry') {
        expect(markReconcilePendingMock).toHaveBeenCalledWith(expect.anything(), {
          rowId: LEDGER_ROW_ID,
        });
      } else {
        expect(markReconcilePendingMock).not.toHaveBeenCalled();
      }
    });
  });

  it('does not report success when the completed ledger settlement is not recorded', async () => {
    settleOperationMock.mockResolvedValueOnce({ settled: false, row: null });
    const { caller, input, destinationStub } = fixture();

    await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(destinationStub.registerSessionFromMetadata).toHaveBeenCalledTimes(1);
    expect(markReconcilePendingMock).toHaveBeenCalledWith(expect.anything(), {
      rowId: LEDGER_ROW_ID,
    });
  });

  it('marks a missing ownership-create acknowledgement for reconciliation without registering', async () => {
    createSessionForCloudAgentMock.mockResolvedValueOnce(undefined);
    const { caller, input, destinationStub } = fixture();

    await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(markReconcilePendingMock).toHaveBeenCalledWith(expect.anything(), {
      rowId: LEDGER_ROW_ID,
    });
    expect(destinationStub.registerSessionFromMetadata).not.toHaveBeenCalled();
  });
});

describe('continuedSiblingIntentFingerprint', () => {
  const base = {
    workspaceId: WORKTREE_ID as `worktree_${string}`,
    organizationId: undefined,
    sourceKiloSessionId: SOURCE_KILO_SESSION_ID,
    agent: { mode: 'code', model: 'test-model' },
  };

  it('ignores the display title so a same-key retry reuses the destination', async () => {
    const first = await continuedSiblingIntentFingerprint(base);
    const renamed = await continuedSiblingIntentFingerprint(base);
    expect(first).toBe(renamed);
    expect(first).toMatch(/^[a-f0-9]{64}$/);
  });

  it('still fingerprints the clone source and the agent selection', async () => {
    const baseFingerprint = await continuedSiblingIntentFingerprint(base);
    expect(
      await continuedSiblingIntentFingerprint({
        ...base,
        sourceKiloSessionId: ALTERNATE_SOURCE_KILO_SESSION_ID,
      })
    ).not.toBe(baseFingerprint);
    expect(
      await continuedSiblingIntentFingerprint({
        ...base,
        agent: { mode: 'ask', model: 'other-model' },
      })
    ).not.toBe(baseFingerprint);
  });
});

describe('runSiblingCreate clone registration rollback', () => {
  function cloneSource(): WorktreeSource {
    const metadata = sourceMetadata();
    if (!metadata.workspace || !metadata.repository) {
      throw new Error('source fixture is incomplete');
    }
    return {
      ownership: ownershipRow() as WorktreeSource['ownership'],
      metadata,
      workspace: metadata.workspace as WorktreeSource['workspace'],
      repository: metadata.repository,
      worktreeId: WORKTREE_ID,
    } as WorktreeSource;
  }

  function cloneRun(context: TRPCContext, db: WorkerDb): SiblingCreateRun {
    return {
      db,
      ctx: context,
      source: cloneSource(),
      intent: 'continue_workspace_session',
      operationKey: OPERATION_KEY,
      organizationId: undefined,
      options: {
        fingerprint: 'a'.repeat(64),
        requestedKiloSessionId: undefined,
        agent: { mode: 'code', model: 'test-model' },
        clone: { cloneFromKiloSessionId: SOURCE_KILO_SESSION_ID },
        continuation: true,
        title: SOURCE_KILO_SESSION_ID,
      },
      mapProgress: () => ({}) as never,
    };
  }

  it('cleans up a cloned destination by clone source on registration rejection', async () => {
    const { context, db, destinationStub } = fixture();
    destinationStub.registerSessionFromMetadata.mockResolvedValueOnce({
      success: false,
      error: 'sensitive internal registration detail',
    });

    await expect(runSiblingCreate(cloneRun(context, db))).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'worktree_chat_registration_failed',
    });
    expect(deleteSessionForCloudAgentMock).toHaveBeenCalledWith({
      sessionId: DESTINATION_KILO_SESSION_ID,
      kiloUserId: USER_ID,
      cloneSourceSessionId: SOURCE_KILO_SESSION_ID,
    });
  });

  it('registers a callback-created sibling with its preissued authorization and destination', async () => {
    const { context, db, destinationStub } = fixture();
    destinationStub.getRuntimeAuthorizationStatus.mockResolvedValue({ state: 'active' });
    const run = cloneRun(context, db);
    const options = { ...run.options };
    delete options.clone;
    delete options.continuation;
    const preissued = { token: 'callback-runtime-token', seal: 'callback-runtime-seal' };

    await runSiblingCreate({
      ...run,
      intent: 'create_workspace_session',
      options: {
        ...options,
        requestedCloudAgentSessionId: DESTINATION_WORKSPACE_ID,
      },
      preissuedRuntimeAuthorization: preissued,
    });

    expect(generateSessionIdMock).not.toHaveBeenCalled();
    expect(createRuntimeAuthorizationMock).not.toHaveBeenCalled();
    expect(sealRuntimeAuthorizationMock).not.toHaveBeenCalled();
    const registration = destinationStub.registerSessionFromMetadata.mock.calls[0]?.[0];
    expect(registration).toMatchObject({
      metadata: {
        identity: { sessionId: DESTINATION_WORKSPACE_ID },
        auth: { kilocodeToken: 'callback-runtime-token' },
      },
      runtimeAuthorizationSeal: 'callback-runtime-seal',
    });
  });

  it('reuses a provided workspace source without resolving it again', async () => {
    const { context, db, sourceStub, destinationStub } = fixture();
    const source = cloneSource();
    const selectSpy = db.select as unknown as ReturnType<typeof vi.fn>;

    const result = await createContinuedWorkspaceSibling({
      db,
      ctx: context,
      workspaceId: WORKTREE_ID as WorktreeSource['worktreeId'],
      organizationId: undefined,
      operationKey: OPERATION_KEY,
      sourceKiloSessionId: SOURCE_KILO_SESSION_ID,
      title: 'continued sibling',
      agent: { mode: 'code', model: 'test-model' },
      source,
    });

    expect(selectSpy).not.toHaveBeenCalled();
    expect(sourceStub.getMetadata).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      cloudAgentSessionId: DESTINATION_WORKSPACE_ID,
      kiloSessionId: DESTINATION_KILO_SESSION_ID,
      worktreeId: WORKTREE_ID,
    });
    expect(admitOperationMock).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ intent: 'continue_workspace_session' })
    );
    expect(destinationStub.registerSessionFromMetadata).toHaveBeenCalledTimes(1);
  });

  it('keeps onlyIfEmpty cleanup for a non-clone sibling rejection', async () => {
    const { context, db, destinationStub } = fixture();
    destinationStub.registerSessionFromMetadata.mockResolvedValueOnce({ success: false });

    const run = cloneRun(context, db);
    const nonCloneOptions = { ...run.options };
    delete nonCloneOptions.clone;
    await expect(runSiblingCreate({ ...run, options: nonCloneOptions })).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'worktree_chat_registration_failed',
    });
    expect(deleteSessionForCloudAgentMock).toHaveBeenCalledWith({
      sessionId: DESTINATION_KILO_SESSION_ID,
      kiloUserId: USER_ID,
      onlyIfEmpty: true,
    });
  });
});

describe('createWorkspaceCallbackSession', () => {
  function callbackFixture(options?: { initialTurn?: () => Promise<unknown> }) {
    const workspace = fixture({
      organizationId: ORGANIZATION_ID,
      ownershipResults: [
        [{ organizationId: ORGANIZATION_ID, deletionStartedAt: null }],
        [
          ownershipRow({
            organizationId: ORGANIZATION_ID,
            profileId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          }),
        ],
      ],
    });
    workspace.destinationStub.getMetadata.mockResolvedValue(
      destinationMetadata(workspace.metadata)
    );
    if (options?.initialTurn) {
      workspace.destinationStub.getMessageResult.mockImplementation(options.initialTurn);
    }
    const messageId = createMessageId();
    return {
      workspace,
      messageId,
      input: {
        env: workspace.context.env,
        userId: USER_ID,
        authToken: 'callback-runtime-token',
        organizationId: ORGANIZATION_ID,
        workspaceId: WORKTREE_ID as WorktreeSource['worktreeId'],
        operationKey: OPERATION_KEY,
        siblingSessionId: DESTINATION_WORKSPACE_ID,
        messageId,
        prompt: 'Child result',
        title: 'Child result',
        runtimeAuthorization: {
          token: 'callback-runtime-token',
          tokens: {
            'kilo-api': 'callback-kilo-api',
            'kilo-gateway': 'callback-kilo-gateway',
            'session-ingest': 'callback-session-ingest',
          },
          seal: 'callback-runtime-seal',
        },
      },
    };
  }

  it('starts the destination metadata read alongside the initial-message check and reuses it', async () => {
    const { workspace, input } = callbackFixture();
    let metadataStarted = false;
    workspace.destinationStub.getMetadata.mockImplementation(async () => {
      metadataStarted = true;
      return destinationMetadata(workspace.metadata);
    });
    workspace.destinationStub.getMessageResult.mockImplementation(async () => {
      if (!metadataStarted) {
        throw new Error('Destination metadata read did not overlap the initial-message check');
      }
      return { type: 'message-not-found' };
    });

    await expect(createWorkspaceCallbackSession(input)).resolves.toMatchObject({
      cloudAgentSessionId: DESTINATION_WORKSPACE_ID,
      kiloSessionId: DESTINATION_KILO_SESSION_ID,
    });
    expect(workspace.destinationStub.getMetadata).toHaveBeenCalledTimes(1);
    expect(workspace.destinationStub.getMessageResult).toHaveBeenCalledTimes(1);
    expect(workspace.destinationStub.send).toHaveBeenCalledTimes(1);
    expect(workspace.destinationStub.send.mock.calls[0]?.[0]).toMatchObject({
      messageId: input.messageId,
    });
  });

  it('rejects a speculative metadata read failure when the message is missing', async () => {
    const { workspace, input } = callbackFixture();
    workspace.destinationStub.getMetadata.mockRejectedValue(new Error('metadata unavailable'));

    await expect(createWorkspaceCallbackSession(input)).rejects.toThrow('metadata unavailable');
    expect(workspace.destinationStub.send).not.toHaveBeenCalled();
  });

  it('keeps an already-admitted initial message successful when metadata fails', async () => {
    const { workspace, messageId, input } = callbackFixture({
      initialTurn: async () => ({
        type: 'found',
        result: { messageId, status: 'queued' },
      }),
    });
    workspace.destinationStub.getMetadata.mockRejectedValue(new Error('metadata unavailable'));

    await expect(createWorkspaceCallbackSession(input)).resolves.toMatchObject({
      cloudAgentSessionId: DESTINATION_WORKSPACE_ID,
      kiloSessionId: DESTINATION_KILO_SESSION_ID,
    });
    expect(workspace.destinationStub.send).not.toHaveBeenCalled();
  });

  it('keeps a failed initial message failure when metadata fails', async () => {
    const { workspace, messageId, input } = callbackFixture();
    workspace.destinationStub.getMessageResult.mockResolvedValue({
      type: 'found',
      result: { messageId, status: 'failed' },
    });
    workspace.destinationStub.getMetadata.mockRejectedValue(new Error('metadata unavailable'));

    await expect(createWorkspaceCallbackSession(input)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'session_creation_failed',
    });
    expect(workspace.destinationStub.send).not.toHaveBeenCalled();
    expect(settleOperationMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 'failed', outcomeCode: 'initial_turn_failed' })
    );
  });

  it('reuses verified membership from the callback delegation only for the same organization', async () => {
    const verified = callbackFixture();
    await createWorkspaceCallbackSession({
      ...verified.input,
      verifiedOrganizationId: ORGANIZATION_ID,
    });
    expect(assertOrganizationMembershipMock).not.toHaveBeenCalled();

    const unverified = callbackFixture();
    await createWorkspaceCallbackSession({
      ...unverified.input,
      verifiedOrganizationId: OTHER_ORGANIZATION_ID,
    });
    expect(assertOrganizationMembershipMock).toHaveBeenCalledWith(
      unverified.workspace.db,
      USER_ID,
      ORGANIZATION_ID
    );
  });
});
