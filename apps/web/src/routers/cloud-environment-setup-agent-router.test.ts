/* eslint-disable @typescript-eslint/no-require-imports -- Jest mocks must be registered before loading the router. */
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import type * as TrpcServer from '@trpc/server';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import type * as AgentRouter from './cloud-environment-setup-agent-router';

const mockRequireAgentScope = jest.fn<(ctx: unknown, runId: string) => Promise<unknown>>();
const mockGetSetupRun = jest.fn<(db: unknown, runId: string, owner: unknown) => Promise<unknown>>();
const mockGetEnvironment =
  jest.fn<(db: unknown, environmentId: string, owner: unknown) => Promise<unknown>>();
const mockUpdateDraftByAgent = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockFailSetupRunByAgent = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockRecordVerification = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockEvaluateCompletionGate = jest.fn<(...args: unknown[]) => unknown>();
const mockGetSession = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockUserCloudAgentClient = jest.fn<() => Promise<{ getSession: typeof mockGetSession }>>();
const mockTransaction = jest.fn<(fn: (tx: unknown) => Promise<unknown>) => Promise<unknown>>();

jest.mock('@kilocode/web-shared/lib/trpc/init', () => {
  const { initTRPC } = require('@trpc/server') as typeof TrpcServer;
  const t = initTRPC.context().create();
  return {
    createTRPCRouter: t.router,
    baseProcedure: t.procedure,
    createCallerFactory: t.createCallerFactory,
  };
});

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  get db() {
    return { transaction: mockTransaction };
  },
}));

jest.mock('@kilocode/cloud-agent-profile', () => {
  const actual = jest.requireActual('@kilocode/cloud-agent-profile') as {
    ENVIRONMENT_LIMITS: Record<string, number>;
  };
  return {
    ENVIRONMENT_LIMITS: {
      ...actual.ENVIRONMENT_LIMITS,
      MAX_VARS: 7,
      MAX_PLAINTEXT_VALUE_LENGTH: 111,
      MAX_SECRET_VALUE_LENGTH: 2222,
    },
    getSetupRun: (...args: unknown[]) => mockGetSetupRun(...(args as [unknown, string, unknown])),
    getEnvironment: (...args: unknown[]) =>
      mockGetEnvironment(...(args as [unknown, string, unknown])),
    updateDraftByAgent: (...args: unknown[]) => mockUpdateDraftByAgent(...args),
    failSetupRunByAgent: (...args: unknown[]) => mockFailSetupRunByAgent(...args),
    addSecretRequests: jest.fn(),
    addNetworkRequests: jest.fn(),
    reserveVerification: jest.fn(),
    attachVerificationChild: jest.fn(),
    releaseVerification: jest.fn(),
    recordVerification: (...args: unknown[]) => mockRecordVerification(...args),
    evaluateCompletionGate: (...args: unknown[]) => mockEvaluateCompletionGate(...args),
    completeSetupRun: jest.fn(),
  };
});

jest.mock('@kilocode/worker-utils/setup-script', () => {
  const actual = jest.requireActual('@kilocode/worker-utils/setup-script') as {
    SETUP_SCRIPT_LIMITS: Record<string, number>;
  };
  return {
    ...actual,
    SETUP_SCRIPT_LIMITS: {
      ...actual.SETUP_SCRIPT_LIMITS,
      MAX_LENGTH: 12_345,
    },
    SETUP_COMMAND_INACTIVITY_TIMEOUT_MS: 123_000,
    SETUP_COMMAND_HARD_TIMEOUT_MS: 456_000,
  };
});

jest.mock('@/lib/cloud-agent/environment-setup/access', () => ({
  requireAgentScope: (...args: unknown[]) => mockRequireAgentScope(...(args as [unknown, string])),
}));

jest.mock('@/lib/cloud-agent/environment-setup/common', () => ({
  safeErrorMessage: (error: unknown) => String(error),
}));

jest.mock('@/lib/cloud-agent/secret-encryption', () => ({
  agentSecretEncryption: jest.fn(() => 'encryption'),
}));

jest.mock('@/lib/cloud-agent/environment-setup/paths', () => ({
  setupRepositoryPaths: () => [],
  setupWorkingDirectory: () => '/workspace',
}));

jest.mock('@/lib/cloud-agent/environment-setup/secret-references', () => ({
  verifySecretReferences: jest.fn(),
}));

jest.mock('@/lib/cloud-agent/environment-setup/egress-evidence', () => ({
  readEgressHosts: jest.fn(),
}));

jest.mock('@/lib/cloud-agent/environment-setup/verification-prompt', () => ({
  buildVerificationPrompt: jest.fn(),
}));

jest.mock('@/lib/cloud-agent/environment-setup/worker', () => ({
  userCloudAgentClient: () => mockUserCloudAgentClient(),
}));

jest.mock('@/lib/cloud-agent/environment-setup/publish-validation', () => ({
  assertDraftPublishable: jest.fn(),
}));

jest.mock('@/lib/cloud-agent-next/github-prepare-params', () => ({
  resolveGitHubPrepareParams: jest.fn(),
}));

const { cloudEnvironmentSetupAgentRouter } =
  require('./cloud-environment-setup-agent-router') as typeof AgentRouter;

const RUN_ID = '33333333-3333-4333-8333-333333333333';
const DRAFT_ENV_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ENV_ID = '22222222-2222-4222-8222-222222222222';
const OWNER = { type: 'user' as const, id: 'user-1' };

function setupRun(draftEnvironmentId = DRAFT_ENV_ID) {
  return {
    id: RUN_ID,
    status: 'running' as const,
    draft_environment_id: draftEnvironmentId,
    data: {
      requirements: '',
      model: 'test/model',
      variant: null,
      sandbox_options: [],
      secret_requests: [],
      pending_verification: null,
      last_verification: null,
    },
    verification_limit: 6,
    verification_count: 0,
  };
}

function draft() {
  return {
    configurationRevision: 1,
    repositories: [{ platform: 'github' as const, repoFullName: 'acme/widgets' }],
    plainVars: [],
    secretKeys: [],
    sandboxAllocation: null,
    egressMode: 'unrestricted' as const,
    egressAllowlist: null,
    egressRequiredHosts: null,
    commands: [],
  };
}

function scope(environmentId = DRAFT_ENV_ID) {
  return {
    owner: OWNER,
    claim: { runId: RUN_ID, environmentId },
  };
}

function caller() {
  return createCallerFactory(cloudEnvironmentSetupAgentRouter)({} as TRPCContext);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockTransaction.mockImplementation(async fn => fn({ tx: true }));
});

afterEach(() => {
  jest.clearAllMocks();
});

describe('loadAgentDraft', () => {
  test('starts getSetupRun and getEnvironment concurrently', async () => {
    mockRequireAgentScope.mockResolvedValue(scope());
    let resolveRun!: (value: unknown) => void;
    let resolveDraft!: (value: unknown) => void;
    mockGetSetupRun.mockReturnValue(
      new Promise(resolve => {
        resolveRun = resolve;
      }) as Promise<unknown>
    );
    mockGetEnvironment.mockReturnValue(
      new Promise(resolve => {
        resolveDraft = resolve;
      }) as Promise<unknown>
    );

    const pending = caller().getDraft({ runId: RUN_ID });
    await new Promise(resolve => setImmediate(resolve));

    expect(mockGetSetupRun).toHaveBeenCalledTimes(1);
    expect(mockGetEnvironment).toHaveBeenCalledTimes(1);

    resolveRun(setupRun());
    resolveDraft(draft());
    await expect(pending).resolves.toMatchObject({ runId: RUN_ID });
  });

  test('preserves getSetupRun error precedence over getEnvironment error', async () => {
    mockRequireAgentScope.mockResolvedValue(scope());
    const runError = new TRPCError({ code: 'NOT_FOUND', message: 'run missing' });
    mockGetSetupRun.mockRejectedValue(runError);
    mockGetEnvironment.mockRejectedValue(new TRPCError({ code: 'NOT_FOUND', message: 'env' }));

    await expect(caller().getDraft({ runId: RUN_ID })).rejects.toBe(runError);
  });

  test('advertises the canonical setup limits and timeouts', async () => {
    mockRequireAgentScope.mockResolvedValue(scope());
    mockGetSetupRun.mockResolvedValue(setupRun());
    mockGetEnvironment.mockResolvedValue(draft());

    const result = await caller().getDraft({ runId: RUN_ID });

    expect(result.limits).toEqual({
      maxScriptLength: 12_345,
      maxVars: 7,
      maxPlainValueLength: 111,
      maxSecretValueLength: 2222,
      reservedKeys: 'HOME, SESSION_*, XDG_*, KILO*, OPENCODE*, sandbox control names',
      setupInactivityTimeoutSeconds: 123,
      setupTotalTimeoutSeconds: 456,
      verificationsRemaining: 6,
    });
  });

  test('rejects a claim mismatch before surfacing getEnvironment error', async () => {
    mockRequireAgentScope.mockResolvedValue(scope(OTHER_ENV_ID));
    mockGetSetupRun.mockResolvedValue(setupRun(DRAFT_ENV_ID));
    mockGetEnvironment.mockRejectedValue(new TRPCError({ code: 'NOT_FOUND', message: 'env' }));

    await expect(caller().getDraft({ runId: RUN_ID })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Environment setup draft does not match authority',
    });
  });
});

describe('setup agent mutations', () => {
  test('does not expose requestNetworkHosts', () => {
    expect(Object.keys(cloudEnvironmentSetupAgentRouter._def.procedures)).not.toContain(
      'requestNetworkHosts'
    );
  });

  test('rejects requiredHosts on updateDraft before invoking the service', async () => {
    mockRequireAgentScope.mockResolvedValue(scope());

    await expect(
      caller().updateDraft({
        runId: RUN_ID,
        expectedRevision: 1,
        requiredHosts: ['registry.npmjs.org'],
      } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(mockUpdateDraftByAgent).not.toHaveBeenCalled();
  });

  test('updateDraft skips pre-transaction reads and passes expected draft id', async () => {
    mockRequireAgentScope.mockResolvedValue(scope());
    mockUpdateDraftByAgent.mockResolvedValue({ configurationRevision: 2 });

    await caller().updateDraft({ runId: RUN_ID, expectedRevision: 1, script: 'npm install' });

    expect(mockGetSetupRun).not.toHaveBeenCalled();
    expect(mockGetEnvironment).not.toHaveBeenCalled();
    expect(mockUpdateDraftByAgent).toHaveBeenCalledWith(
      expect.anything(),
      'encryption',
      expect.objectContaining({
        runId: RUN_ID,
        owner: OWNER,
        expectedDraftEnvironmentId: DRAFT_ENV_ID,
      })
    );
  });

  test('fail skips pre-transaction reads and passes expected draft id', async () => {
    mockRequireAgentScope.mockResolvedValue(scope());
    mockFailSetupRunByAgent.mockResolvedValue(undefined);

    await caller().fail({ runId: RUN_ID, reason: 'blocked' });

    expect(mockGetSetupRun).not.toHaveBeenCalled();
    expect(mockGetEnvironment).not.toHaveBeenCalled();
    expect(mockFailSetupRunByAgent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        runId: RUN_ID,
        owner: OWNER,
        expectedDraftEnvironmentId: DRAFT_ENV_ID,
      })
    );
  });

  test('recordVerification stores agent-supplied results as unattested', async () => {
    const childSessionId = 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const pending = {
      operationKey: 'op-1',
      childSessionId,
      childKiloSessionId: 'kilo-child-1',
      configurationRevision: 1,
      checks: [{ name: 'tests', command: 'pnpm test', expect: 'exit 0' }],
      startedAt: '2026-11-04T00:00:00.000Z',
      sandboxAllocation: 'standard-2',
      egressAllowlist: null,
    };
    const baseRun = setupRun();
    const run = {
      ...baseRun,
      data: {
        ...baseRun.data,
        pending_verification: pending,
      },
    };
    mockRequireAgentScope.mockResolvedValue(scope());
    mockGetSetupRun.mockResolvedValue(run);
    mockGetEnvironment.mockResolvedValue(draft());
    mockGetSession.mockResolvedValue({
      kiloSessionId: 'kilo-child-1',
      environment: { configurationRevision: 1 },
      latestPreparation: { status: 'completed', setupDurationMs: 12 },
      egress: { mode: 'unrestricted' },
    });
    mockUserCloudAgentClient.mockResolvedValue({ getSession: mockGetSession });
    mockRecordVerification.mockResolvedValue(undefined);
    mockEvaluateCompletionGate.mockReturnValue({
      ok: false,
      reason: 'Verification results were not attested by the server.',
    });
    const results = [{ name: 'tests', passed: true, evidence: 'forged' }];

    const result = await caller().recordVerification({
      runId: RUN_ID,
      childSessionId,
      results,
    });

    expect(result.verification.resultsAttested).toBe(false);
    expect(mockRecordVerification).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        runId: RUN_ID,
        childSessionId,
        verification: expect.objectContaining({
          results,
          resultsAttested: false,
        }),
      })
    );
    expect(mockEvaluateCompletionGate).toHaveBeenCalledWith(
      expect.objectContaining({
        run: expect.objectContaining({
          last_verification: expect.objectContaining({
            results,
            resultsAttested: false,
          }),
        }),
      })
    );
  });
});
