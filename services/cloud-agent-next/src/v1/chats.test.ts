import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as RuntimeAuthorizationModule from '@kilocode/worker-utils/runtime-authorization';
import {
  createRuntimeAuthorization,
  sealRuntimeAuthorization,
} from '@kilocode/worker-utils/runtime-authorization';
import type * as AnswerAdmissionModule from '../session/answer-admission.js';
import { answerWithAdmission, type AnswerAdmissionOutcome } from '../session/answer-admission.js';
import type { Env } from '../types.js';
import type { V1Auth } from './auth.js';
import type * as CloudAgentProfileModule from '@kilocode/cloud-agent-profile';
import {
  chatMetadata,
  createChat,
  requireChat,
  chatProfileBundle,
  resolveChatLayers,
  replyInteraction,
  rejectInteraction,
  type ChatHandle,
} from './chats.js';
import { V1Failure } from './errors.js';
import type {
  WorkspaceSpecPayload,
  WorkspaceSpecRecord,
} from '../control-plane/sandbox/workspace-spec.js';
import type { SessionIngestBinding } from '../session-ingest-binding.js';
import { createMessageId } from '../session/message-id.js';
import type * as WorkspacesModule from './workspaces.js';
import { loadChat, requireSandbox, type SandboxHandle } from './workspaces.js';
import type * as MetadataModule from '../session/metadata.js';
import { fetchSessionMetadata } from '../session/metadata.js';
import { CurrentSessionMetadataSchema } from '../persistence/session-metadata.js';
import type * as QueueMessageModule from '../session/queue-message.js';
import { preflightAndQueuePromptMessage } from '../session/queue-message.js';
import { assertAccountHealthy, assertWorkspaceEntitled } from './admission.js';

vi.mock('./admission.js', () => ({
  assertAccountHealthy: vi.fn(),
  assertSandboxV1Enabled: vi.fn(),
  assertWorkspaceEntitled: vi.fn(),
}));

vi.mock('@kilocode/worker-utils/runtime-authorization', async importOriginal => ({
  ...(await importOriginal<typeof RuntimeAuthorizationModule>()),
  createRuntimeAuthorization: vi.fn(),
  sealRuntimeAuthorization: vi.fn(),
}));

vi.mock('../session/answer-admission.js', async importOriginal => ({
  ...(await importOriginal<typeof AnswerAdmissionModule>()),
  answerWithAdmission: vi.fn(),
}));

vi.mock('./workspaces.js', async importOriginal => ({
  ...(await importOriginal<typeof WorkspacesModule>()),
  loadChat: vi.fn(),
  requireSandbox: vi.fn(),
}));
vi.mock('../session/metadata.js', async importOriginal => ({
  ...(await importOriginal<typeof MetadataModule>()),
  fetchSessionMetadata: vi.fn(),
}));
const registerSessionFromMetadata = vi.hoisted(() => vi.fn());
vi.mock('../sandbox-session/session-stub.js', () => ({
  getSandboxSessionStub: () => ({ registerSessionFromMetadata }),
}));
const mergeExplicitProfileConfigurationMock = vi.hoisted(() => vi.fn());
vi.mock('@kilocode/cloud-agent-profile', async importOriginal => ({
  ...(await importOriginal<typeof CloudAgentProfileModule>()),
  mergeExplicitProfileConfiguration: mergeExplicitProfileConfigurationMock,
}));
vi.mock('../db/pg.js', () => ({ getPgDb: vi.fn(() => ({})) }));
vi.mock('../session/queue-message.js', async importOriginal => ({
  ...(await importOriginal<typeof QueueMessageModule>()),
  preflightAndQueuePromptMessage: vi.fn(),
}));

const env = {} as unknown as Env;
const auth = {
  principal: { userId: 'user-1', orgId: null },
  token: 'worker-internal-bearer',
} as unknown as V1Auth;

function chat(kind: 'question' | 'permission'): ChatHandle {
  return {
    sessionId: 'ses-1',
    cloudAgentSessionId: 'workspace-1',
    worktreeId: 'worktree-1',
    stub: {
      getPendingInteractions: async () =>
        kind === 'question'
          ? { questions: [{ id: 'i-1' }], permissions: [] }
          : { questions: [], permissions: [{ id: 'i-1' }] },
    },
  } as unknown as ChatHandle;
}

beforeEach(() => {
  vi.mocked(answerWithAdmission).mockReset();
});

describe('a /v1 interaction reply', () => {
  it('admits the answer with the caller identity and the resolved payer', async () => {
    vi.mocked(answerWithAdmission).mockResolvedValue({ outcome: 'sent' });
    await expect(
      replyInteraction(env, auth, chat('question'), 'i-1', [['yes']])
    ).resolves.toBeUndefined();
    expect(answerWithAdmission).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        authToken: 'worker-internal-bearer',
        cloudAgentSessionId: 'workspace-1',
        resolvedPayer: { organizationId: null },
        reply: { action: 'answer', questionId: 'i-1', answers: [['yes']] },
      })
    );
  });

  it('maps a permission answer to one permission decision', async () => {
    vi.mocked(answerWithAdmission).mockResolvedValue({ outcome: 'sent' });
    await replyInteraction(env, auth, chat('permission'), 'i-1', [['yes']]);
    expect(answerWithAdmission).toHaveBeenCalledWith(
      expect.objectContaining({
        reply: { action: 'permission', permissionId: 'i-1', response: 'once' },
      })
    );
    // A reply already runs the route's entitlement check; it adds no continuation gate.
    expect(vi.mocked(answerWithAdmission).mock.calls[0]?.[0].beforeContinuation).toBeUndefined();
  });

  const refusals: Array<{
    outcome: Exclude<AnswerAdmissionOutcome, { outcome: 'sent' }>;
    status: number;
    code: string;
    retryable: boolean;
  }> = [
    { outcome: { outcome: 'queue-full' }, status: 429, code: 'queue_full', retryable: true },
    {
      outcome: { outcome: 'retryable' },
      status: 503,
      code: 'interaction_retry',
      retryable: true,
    },
    {
      outcome: { outcome: 'not_found' },
      status: 404,
      code: 'not_found',
      retryable: false,
    },
    {
      outcome: { outcome: 'not_pending' },
      status: 400,
      code: 'interaction_not_accepted',
      retryable: false,
    },
    {
      outcome: { outcome: 'invalid' },
      status: 400,
      code: 'interaction_invalid',
      retryable: false,
    },
    {
      outcome: { outcome: 'balance', status: 402, message: 'Insufficient credits' },
      status: 402,
      code: 'insufficient_credits',
      retryable: false,
    },
    {
      outcome: { outcome: 'balance', status: 500, message: 'Failed to verify balance' },
      status: 503,
      code: 'balance_unavailable',
      retryable: true,
    },
    {
      outcome: { outcome: 'unavailable' },
      status: 503,
      code: 'prompt_admission_unavailable',
      retryable: true,
    },
  ];

  it.each(refusals)(
    'answers a $outcome.outcome outcome as $status $code instead of a success',
    async ({ outcome, status, code, retryable }) => {
      vi.mocked(answerWithAdmission).mockResolvedValue(outcome);
      const failure = await replyInteraction(env, auth, chat('question'), 'i-1', [['yes']]).catch(
        (error: unknown) => error
      );
      expect(failure).toBeInstanceOf(V1Failure);
      expect(failure).toMatchObject({ status, code });
      expect((failure as V1Failure).options.retryable ?? false).toBe(retryable);
    }
  );

  it('refuses an answer to an interaction the chat no longer waits on', async () => {
    const failure = await replyInteraction(env, auth, chat('question'), 'unknown', [['yes']]).catch(
      (error: unknown) => error
    );
    expect(failure).toMatchObject({ status: 404, code: 'not_found' });
    expect(answerWithAdmission).not.toHaveBeenCalled();
  });

  it('gates a rejection continuation through the shared admission', async () => {
    vi.mocked(answerWithAdmission).mockResolvedValue({ outcome: 'sent' });
    await expect(rejectInteraction(env, auth, chat('question'), 'i-1')).resolves.toBeUndefined();
    expect(answerWithAdmission).toHaveBeenCalledWith(
      expect.objectContaining({
        reply: { action: 'reject', questionId: 'i-1' },
        beforeContinuation: expect.any(Function),
      })
    );
  });

  it('refuses an unhealthy account before looking up the worktree sandbox', async () => {
    const failure = new V1Failure(403, 'account_blocked', 'The account cannot use sandbox compute');
    vi.mocked(assertAccountHealthy).mockRejectedValueOnce(failure);
    vi.mocked(requireSandbox).mockClear();
    vi.mocked(assertWorkspaceEntitled).mockClear();
    vi.mocked(answerWithAdmission).mockResolvedValue({ outcome: 'sent' });

    await rejectInteraction(env, auth, chat('question'), 'i-1');

    const gate = vi.mocked(answerWithAdmission).mock.calls[0]?.[0].beforeContinuation;
    expect(gate).toBeDefined();
    await expect(gate?.()).rejects.toBe(failure);
    expect(requireSandbox).not.toHaveBeenCalled();
    expect(assertWorkspaceEntitled).not.toHaveBeenCalled();
  });
});

const environmentReference = {
  environmentId: '11111111-1111-4111-8111-111111111111',
  owner: { type: 'user' as const, id: 'user-1' },
  configurationRevision: 2,
  repositories: [
    {
      identity: { platform: 'github' as const, repoFullName: 'acme/web' },
      repoFullName: 'acme/web',
      leaf: 'web',
      branch: 'trunk',
    },
    {
      identity: { platform: 'github' as const, repoFullName: 'acme/api' },
      repoFullName: 'acme/api',
      leaf: 'api',
      branch: 'trunk',
    },
  ],
};

function sandboxHandle(
  overrides: {
    gitUrl?: string | null;
    gitBranch?: string | null;
  } = {}
): SandboxHandle {
  return {
    row: {
      worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
      userId: 'user-1',
      orgId: null,
      runtimeLocations: [],
      gitUrl: overrides.gitUrl ?? null,
      gitBranch: overrides.gitBranch ?? null,
      deletionStartedAt: null,
      deletionCompletedAt: null,
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
    },
    control: {} as SandboxHandle['control'],
    status: 'running',
    sandboxId: 'ses-0123456789abcdef' as SandboxHandle['sandboxId'],
    runtime: null,
    summaryUnavailable: false,
  };
}

function environmentSpec(): WorkspaceSpecPayload {
  return {
    mode: 'environment',
    directory: '/workspace',
    owner: { userId: 'user-1', orgId: null },
    provider: 'kilo-managed',
    providerBinding: { kind: 'cloudflare-containers' },
    allocation: 'cloudflare-containers-standard-3',
    payer: { type: 'user', id: 'user-1' },
    placement: {
      provider: 'kilo-managed',
      egressMode: 'allowlist',
      egressAllowlist: ['registry.example.com'],
    },
    repositories: [
      { fullName: 'acme/web', branch: 'trunk' },
      { fullName: 'acme/api', branch: 'trunk' },
    ],
    environment: environmentReference,
    environmentSetupCommandCount: 1,
    environmentId: environmentReference.environmentId,
    profileId: '22222222-2222-4222-8222-222222222222',
    label: null,
    idleTimeoutMs: null,
  };
}

describe('the metadata of a chat on a pinned sandbox', () => {
  it('admits only chats with the stored Factory grant and repository', async () => {
    const orgId = crypto.randomUUID();
    const factory = {
      grantId: crypto.randomUUID(),
      workspaceId: crypto.randomUUID(),
      workflowId: crypto.randomUUID(),
      activationVersion: crypto.randomUUID(),
      repository: 'o/r',
    };
    const workflow = {
      ...auth,
      principal: { userId: 'user-1', orgId },
      factory,
      revalidate: async () => true,
      credential: 'workflow',
      previewCredential: { kind: 'workflow', exp: 1 },
    } satisfies V1Auth;
    const handle = sandboxHandle({ gitUrl: 'https://github.com/o/r' });
    const spec = {
      ...environmentSpec(),
      environment: null,
      profileId: null,
      environmentId: null,
      factoryGrantId: factory.grantId,
      mode: 'repository',
      repositories: [{ fullName: 'o/r', branch: 'main' }],
    } satisfies WorkspaceSpecPayload;
    const cloudAgentSessionId = `workspace_${crypto.randomUUID()}`;
    const metadata = chatMetadata({
      auth: workflow,
      handle,
      spec,
      cloudAgentSessionId,
      kiloSessionId: 'ses_1',
      runtimeAuth: {} as never,
      model: 'kilo/test',
    });
    expect(metadata.auth.factoryGrantId).toBe(factory.grantId);
    expect(metadata.repository).toMatchObject({ type: 'github', repo: 'o/r' });
    vi.mocked(loadChat).mockResolvedValue({
      orgId,
      cloudAgentSessionId,
      sessionId: 'ses_1',
      worktreeId: handle.row.worktreeId,
    });
    vi.mocked(fetchSessionMetadata).mockResolvedValue(metadata);
    vi.mocked(requireSandbox).mockResolvedValue(handle);
    const getFactoryChatClaim = vi.fn().mockResolvedValue({
      grantId: factory.grantId,
      sessionId: cloudAgentSessionId,
      kiloSessionId: 'ses_1',
    });
    const boundEnv = {
      ...env,
      SANDBOX_CONTROL: { getByName: () => ({ getFactoryChatClaim }) },
    } as unknown as Env;
    await expect(requireChat(boundEnv, workflow, cloudAgentSessionId)).resolves.toMatchObject({
      cloudAgentSessionId,
    });
    for (const other of [{ grantId: crypto.randomUUID() }, { repository: 'o/another' }]) {
      await expect(
        requireChat(
          boundEnv,
          { ...workflow, factory: { ...factory, ...other } },
          cloudAgentSessionId
        )
      ).rejects.toMatchObject({ status: 404 });
    }
    getFactoryChatClaim.mockResolvedValueOnce({
      grantId: factory.grantId,
      sessionId: cloudAgentSessionId,
      kiloSessionId: 'foreign-chat',
    });
    await expect(requireChat(boundEnv, workflow, cloudAgentSessionId)).rejects.toMatchObject({
      status: 404,
    });
    delete metadata.auth.factoryGrantId;
    await expect(requireChat(boundEnv, workflow, cloudAgentSessionId)).rejects.toMatchObject({
      status: 404,
    });
  });
  it('carries the pinned environment, the profile bundle and the workspace egress', () => {
    const spec = environmentSpec();
    const metadata = chatMetadata({
      auth,
      handle: sandboxHandle(),
      spec,
      cloudAgentSessionId: 'workspace_33333333-3333-4333-8333-333333333333',
      kiloSessionId: 'ses_test',
      runtimeAuth: {} as never,
      model: 'kilo/test',
      environment: spec.environment ?? undefined,
      profile: chatProfileBundle({
        resolvedProfileId: spec.profileId ?? undefined,
        envVars: { API_URL: 'https://api.example.com' },
        encryptedSecrets: {
          SERVICE_TOKEN: {
            encryptedData: 'data',
            encryptedDEK: 'dek',
            algorithm: 'rsa-aes-256-gcm',
            version: 1,
          },
        },
        networkSecrets: {
          NPM_TOKEN: {
            allowedHosts: ['registry.npmjs.org'],
            locations: ['header'],
            envelope: {
              encryptedData: 'data',
              encryptedDEK: 'dek',
              algorithm: 'rsa-aes-256-gcm',
              version: 1,
            },
          },
        },
        mcpServers: [
          {
            name: 'docs',
            type: 'remote',
            enabled: true,
            url: 'https://mcp.example.com',
            headers: {},
          },
        ],
        skills: [{ name: 'review', source: 'acme/review' }],
        agents: [{ slug: 'custom', name: 'Custom', config: { mode: 'primary' } }],
      }),
    });

    expect(CurrentSessionMetadataSchema.safeParse(metadata).success).toBe(true);
    expect(metadata.environment).toEqual(environmentReference);
    expect(metadata.profile?.resolvedProfileId).toBe(spec.profileId);
    expect(metadata.profile?.mcpServers).toMatchObject({ docs: { type: 'remote' } });
    expect(metadata.profile?.runtimeSkills).toEqual([{ name: 'review', source: 'acme/review' }]);
    expect(metadata.profile?.runtimeAgents).toMatchObject([{ slug: 'custom' }]);
    expect(metadata.profile?.envVars).toEqual({ API_URL: 'https://api.example.com' });
    expect(metadata.profile?.encryptedSecrets).toHaveProperty('SERVICE_TOKEN');
    expect(metadata.profile?.networkSecrets).toHaveProperty('NPM_TOKEN');
    // The pinned environment's first member is the launch repository.
    expect(metadata.repository).toEqual({
      type: 'github',
      repo: 'acme/web',
      upstreamBranch: 'trunk',
    });
    expect(metadata.workspace).toMatchObject({
      workspacePath: '/workspace',
      egressMode: 'allowlist',
      egressAllowlist: ['registry.example.com'],
    });
  });

  it('keeps the pinned directory and branch of a one-repository environment', () => {
    const spec: WorkspaceSpecPayload = {
      ...environmentSpec(),
      mode: 'repository',
      directory: '/workspace/app',
      repositories: [{ fullName: 'acme/widgets', branch: 'release' }],
      environment: null,
      environmentId: null,
      profileId: null,
      placement: {},
    };
    const metadata = chatMetadata({
      auth,
      handle: sandboxHandle({ gitUrl: 'https://github.com/acme/widgets', gitBranch: 'release' }),
      spec,
      cloudAgentSessionId: 'workspace_33333333-3333-4333-8333-333333333333',
      kiloSessionId: 'ses_test',
      runtimeAuth: {} as never,
      model: 'kilo/test',
    });
    expect(CurrentSessionMetadataSchema.safeParse(metadata).success).toBe(true);
    expect(metadata.environment).toBeUndefined();
    expect(metadata.profile).toBeUndefined();
    expect(metadata.repository).toEqual({
      type: 'github',
      repo: 'acme/widgets',
      upstreamBranch: 'release',
    });
    expect(metadata.workspace).toMatchObject({
      workspacePath: '/workspace/app',
      branchName: 'release',
    });
    expect(metadata.workspace?.egressMode).toBeUndefined();
  });
});

function factoryChatFixture() {
  const orgId = crypto.randomUUID();
  const workflow = {
    ...auth,
    credential: 'workflow',
    previewCredential: { kind: 'workflow', exp: 1 },
    principal: { userId: 'user-1', orgId },
    factory: {
      grantId: crypto.randomUUID(),
      workspaceId: crypto.randomUUID(),
      workflowId: crypto.randomUUID(),
      activationVersion: crypto.randomUUID(),
      repository: 'o/r',
    },
  } satisfies V1Auth;
  const claimFactoryChat = vi
    .fn<SandboxHandle['control']['claimFactoryChat']>()
    .mockResolvedValue('reserved');
  const releaseFactoryChat = vi
    .fn<SandboxHandle['control']['releaseFactoryChat']>()
    .mockResolvedValue(undefined);
  const createSessionForCloudAgent = vi
    .fn<SessionIngestBinding['createSessionForCloudAgent']>()
    .mockImplementation(async params => ({
      status: 'ready',
      cloudAgentSessionId: params.cloudAgentSessionId,
      clone: { sessionId: params.sessionId, copiedItemCount: 0 },
    }));
  const worker = {
    NEXTAUTH_SECRET: 'test-secret',
    ENVIRONMENT: 'development',
    HYPERDRIVE: { connectionString: 'test-db' },
    SESSION_INGEST: { createSessionForCloudAgent },
  } as unknown as Env;
  const base = sandboxHandle({ gitUrl: 'https://github.com/o/r' });
  const handle = {
    ...base,
    control: { ...base.control, claimFactoryChat, releaseFactoryChat },
    runtime: {
      status: 'active',
      workspace: {
        spec: {
          ...environmentSpec(),
          mode: 'repository',
          factoryGrantId: workflow.factory.grantId,
          environment: null,
          environmentId: null,
          profileId: null,
        },
      } as WorkspaceSpecRecord,
    },
  } satisfies SandboxHandle;
  const input = { prompt: 'hello', model: 'kilo/test', messageId: createMessageId() };
  vi.mocked(createRuntimeAuthorization)
    .mockReset()
    .mockResolvedValue({
      tokens: {
        'kilo-api': 'runtime-token',
        'kilo-gateway': 'runtime-token',
        'session-ingest': 'runtime-token',
      },
    } as Awaited<ReturnType<typeof createRuntimeAuthorization>>);
  vi.mocked(sealRuntimeAuthorization).mockResolvedValue('sealed');
  registerSessionFromMetadata.mockResolvedValue({ success: true });
  vi.mocked(preflightAndQueuePromptMessage).mockImplementation(
    async ({ cloudAgentSessionId, turn }) => {
      if (!turn.id) throw new Error('Expected the initial message ID');
      return {
        cloudAgentSessionId,
        status: 'started',
        streamUrl: '/stream',
        messageId: turn.id,
        delivery: 'queued',
      };
    }
  );
  return {
    worker,
    workflow,
    handle,
    input,
    claimFactoryChat,
    releaseFactoryChat,
    createSessionForCloudAgent,
  };
}

it('does not reserve the Factory chat before runtime authorization succeeds', async () => {
  const { worker, workflow, handle, input, claimFactoryChat, createSessionForCloudAgent } =
    factoryChatFixture();
  vi.mocked(createRuntimeAuthorization).mockRejectedValueOnce(
    new Error('Authorization unavailable')
  );
  await expect(createChat(worker, workflow, handle, input)).rejects.toThrow(
    'Authorization unavailable'
  );
  expect(claimFactoryChat).not.toHaveBeenCalled();
  expect(createSessionForCloudAgent).not.toHaveBeenCalled();

  const messageId = createMessageId();
  await expect(
    createChat(worker, workflow, handle, { ...input, messageId })
  ).resolves.toMatchObject({
    initialTurn: { messageId },
  });
});

it('releases the exclusive Factory claim on a definitive pre-write refusal', async () => {
  const {
    worker,
    workflow,
    handle,
    input,
    claimFactoryChat,
    releaseFactoryChat,
    createSessionForCloudAgent,
  } = factoryChatFixture();
  createSessionForCloudAgent.mockResolvedValueOnce({
    status: 'rejected',
    code: 'organization_access_denied',
  });
  await expect(createChat(worker, workflow, handle, input)).rejects.toMatchObject({
    status: 400,
    code: 'chat_not_created',
  });
  expect(claimFactoryChat).toHaveBeenCalledBefore(createSessionForCloudAgent);
  expect(releaseFactoryChat).toHaveBeenCalledExactlyOnceWith(claimFactoryChat.mock.calls[0]?.[0]);

  const messageId = createMessageId();
  await expect(
    createChat(worker, workflow, handle, { ...input, messageId })
  ).resolves.toMatchObject({
    initialTurn: { messageId },
  });
});

it('keeps the Factory claim when the initial turn fails after ownership is ready', async () => {
  const { worker, workflow, handle, input, releaseFactoryChat, createSessionForCloudAgent } =
    factoryChatFixture();
  vi.mocked(preflightAndQueuePromptMessage).mockRejectedValueOnce(
    new Error('Could not queue turn')
  );
  await expect(createChat(worker, workflow, handle, input)).rejects.toThrow('Could not queue turn');
  expect(createSessionForCloudAgent).toHaveBeenCalledOnce();
  expect(releaseFactoryChat).not.toHaveBeenCalled();
});

it('reserves the receipt-derived Factory chat before ownership, and retries the same identity after an unknown outcome', async () => {
  const {
    worker,
    workflow,
    handle,
    input,
    claimFactoryChat,
    releaseFactoryChat,
    createSessionForCloudAgent,
  } = factoryChatFixture();
  claimFactoryChat
    .mockResolvedValueOnce('reserved')
    .mockResolvedValueOnce('reserved')
    .mockResolvedValueOnce('chat_conflict');
  createSessionForCloudAgent.mockRejectedValue(new Error('Ownership RPC response lost'));
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(createChat(worker, workflow, handle, input)).rejects.toThrow(
      'Ownership RPC response lost'
    );
  }
  const claim = claimFactoryChat.mock.calls[0]?.[0];
  expect(claim).toMatchObject({
    grantId: workflow.factory.grantId,
    sessionId: 'workspace_11111111-1111-4111-8111-111111111111',
  });
  const replay = claimFactoryChat.mock.calls[1]?.[0];
  expect(replay).toMatchObject({
    grantId: claim?.grantId,
    sessionId: claim?.sessionId,
    kiloSessionId: claim?.kiloSessionId,
  });
  expect(replay?.rollbackToken).not.toBe(claim?.rollbackToken);
  expect(createSessionForCloudAgent).toHaveBeenCalledTimes(2);
  expect(createSessionForCloudAgent).toHaveBeenCalledWith(
    expect.objectContaining({
      cloudAgentSessionId: claim?.sessionId,
      sessionId: claim?.kiloSessionId,
      preferWorkspaceAnchor: false,
    })
  );
  expect(createSessionForCloudAgent.mock.calls[0]).toEqual(
    createSessionForCloudAgent.mock.calls[1]
  );
  expect(claimFactoryChat).toHaveBeenCalledBefore(createSessionForCloudAgent);
  await expect(
    createChat(worker, workflow, handle, { ...input, messageId: createMessageId() })
  ).rejects.toMatchObject({
    status: 409,
    code: 'workspace_chat_exists',
  });
  expect(createSessionForCloudAgent).toHaveBeenCalledTimes(2);
  expect(releaseFactoryChat).not.toHaveBeenCalled();
});

describe('resolveChatLayers KMS-only admission gate', () => {
  it('rejects a legacy RSA profile envelope when KMS_GCP is bound and accepts it when unbound', async () => {
    const legacyEnvelope = {
      encryptedData: 'AAAA',
      encryptedDEK: 'BBBB',
      algorithm: 'rsa-aes-256-gcm' as const,
      version: 1 as const,
    };
    mergeExplicitProfileConfigurationMock.mockResolvedValue({
      resolvedProfileId: 'prof-1',
      envVars: {},
      encryptedSecrets: { LEGACY_SECRET: legacyEnvelope },
      setupCommands: [],
      mcpServers: [],
      skills: [],
      agents: [],
      kiloCommands: [],
      instructions: [],
    });
    const spec = {
      environment: null,
      profileId: 'prof-1',
    } as unknown as WorkspaceSpecPayload;

    await expect(resolveChatLayers(env, auth, spec)).resolves.toMatchObject({
      profile: { encryptedSecrets: { LEGACY_SECRET: legacyEnvelope } },
    });

    const kmsEnv = { KMS_GCP: { fetch: vi.fn() } } as unknown as Env;
    await expect(resolveChatLayers(kmsEnv, auth, spec)).rejects.toMatchObject({
      status: 400,
      code: 'invalid_configuration',
    });
  });
});
