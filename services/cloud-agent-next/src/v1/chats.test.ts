import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AnswerAdmissionModule from '../session/answer-admission.js';
import type * as RuntimeAuthorizationModule from '@kilocode/worker-utils/runtime-authorization';
import type * as ControlPlaneInputModule from '../session/control-plane-session-input.js';
import { answerWithAdmission, type AnswerAdmissionOutcome } from '../session/answer-admission.js';
import type { Env } from '../types.js';
import type { V1Auth } from './auth.js';
import {
  chatMetadata,
  chatProfileBundle,
  createChat,
  replyInteraction,
  rejectInteraction,
  type ChatHandle,
} from './chats.js';
import { V1Failure } from './errors.js';
import type { WorkspaceSpecPayload } from '../control-plane/sandbox/workspace-spec.js';
import type { SandboxHandle } from './workspaces.js';
import { CurrentSessionMetadataSchema } from '../persistence/session-metadata.js';

vi.mock('../session/answer-admission.js', async importOriginal => ({
  ...(await importOriginal<typeof AnswerAdmissionModule>()),
  answerWithAdmission: vi.fn(),
}));

const ownership = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('../persistence/hosted-session-ownership.js', () => ({
  createHostedSessionOwnership: ownership.create,
}));

const runtime = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('@kilocode/worker-utils/runtime-authorization', async importOriginal => ({
  ...(await importOriginal<typeof RuntimeAuthorizationModule>()),
  createRuntimeAuthorization: runtime.create,
  sealRuntimeAuthorization: vi.fn(async () => 'runtime-seal'),
}));
vi.mock('../secrets.js', () => ({
  readCloudAgentNextSecret: vi.fn(async () => 'nextauth-secret'),
}));

const sessionStubs = vi.hoisted(() => ({ ids: [] as string[], register: vi.fn() }));
vi.mock('../sandbox-session/session-stub.js', () => ({
  getSandboxSessionStub: (_env: unknown, _owner: string, id: string) => {
    sessionStubs.ids.push(id);
    return {
      getSession: async () => ({ type: 'session-not-found' }),
      registerSessionFromMetadata: sessionStubs.register,
    };
  },
}));

const queue = vi.hoisted(() => ({
  calls: [] as Array<{ cloudAgentSessionId: string; messageId: string }>,
}));
vi.mock('../session/queue-message.js', () => ({
  preflightAndQueuePromptMessage: async (input: {
    cloudAgentSessionId: string;
    turn: { id: string };
  }) => {
    queue.calls.push({
      cloudAgentSessionId: input.cloudAgentSessionId,
      messageId: input.turn.id,
    });
    return { messageId: input.turn.id, delivery: 'queued' as const };
  },
}));
vi.mock('../session/control-plane-session-input.js', async importOriginal => ({
  ...(await importOriginal<typeof ControlPlaneInputModule>()),
  buildControlPlaneSandboxSelection: () => ({ provider: 'cloudflare-containers' }),
}));
vi.mock('../db/pg.js', () => ({ getPgDb: () => ({}) }));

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

describe('a Sandbox v1 chat create', () => {
  const WORKTREE_ID = 'worktree_11111111-1111-4111-8111-111111111111';
  const FIRST_ID = 'workspace_11111111-1111-4111-8111-111111111111';
  const SECOND_ID = 'workspace_22222222-2222-4222-8222-222222222222';
  const spec = {
    mode: 'blank',
    directory: `/workspace/user-1/worktrees/${WORKTREE_ID}`,
    owner: { userId: 'user-1', orgId: null },
    provider: 'kilo-managed',
    providerBinding: { kind: 'cloudflare-containers' },
    allocation: 'cloudflare-containers-standard-3',
    payer: { type: 'user', id: 'user-1' },
    placement: {},
    repositories: [],
    environment: null,
    environmentId: null,
    profileId: null,
    label: null,
    idleTimeoutMs: null,
  } as const;

  function handle(): SandboxHandle {
    return {
      row: { worktreeId: WORKTREE_ID, gitUrl: null, gitBranch: null },
      control: {},
      status: 'running',
      sandboxId: 'ses-sandbox',
      runtime: { status: 'running', workspace: { spec } },
      summaryUnavailable: false,
    } as unknown as SandboxHandle;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    sessionStubs.ids = [];
    queue.calls = [];
    sessionStubs.register.mockResolvedValue({ success: true });
    runtime.create.mockResolvedValue({
      tokens: { 'kilo-api': 'token', 'kilo-gateway': 'token', 'session-ingest': 'token' },
      authorization: {},
    });
  });

  it('sends each created chat to the id its ownership write returned', async () => {
    ownership.create
      .mockResolvedValueOnce({ status: 'ready', cloudAgentSessionId: FIRST_ID })
      .mockResolvedValueOnce({ status: 'ready', cloudAgentSessionId: SECOND_ID });
    const env = {
      ENVIRONMENT: 'test',
      HYPERDRIVE: { connectionString: 'postgres://unused' },
    } as unknown as Env;
    const messageIdA = 'msg_018f1e2d3c4b-test-a';
    const messageIdB = 'msg_018f1e2d3c4b-test-b';

    await createChat(env, auth, handle(), {
      prompt: 'first prompt',
      model: 'test/model',
      messageId: messageIdA,
    });
    await createChat(env, auth, handle(), {
      prompt: 'second prompt',
      model: 'test/model',
      messageId: messageIdB,
    });

    expect(queue.calls).toEqual([
      { cloudAgentSessionId: FIRST_ID, messageId: messageIdA },
      { cloudAgentSessionId: SECOND_ID, messageId: messageIdB },
    ]);
    // Each create registers the chat on the id the ownership write chose, not the proposed one.
    const registered = sessionStubs.register.mock.calls.map(
      call => call[0].metadata.identity.sessionId
    );
    expect(registered).toEqual([FIRST_ID, SECOND_ID]);
    expect(ownership.create).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      expect.objectContaining({ cloudAgentSessionId: expect.stringMatching(/^workspace_/) }),
      { preferWorkspaceAnchor: true }
    );
  });
});
