import type * as CloudAgentProfile from '@kilocode/cloud-agent-profile';
import type * as SandboxPlacementModule from './sandbox-placement.js';
import type * as SessionAccessModule from './session-access.js';
import type * as SessionIdentityModule from './session-identity.js';
import { TRPCError } from '@trpc/server';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { getHTTPStatusCodeFromError } from '@trpc/server/http';
import {
  getSandboxAllocation,
  getSandboxAllocationRequest,
  sandboxAllocationSchema,
} from '@kilocode/worker-utils/sandbox-allocation';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import { INTERNAL_PROCEDURES } from './internal-service-auth.js';
import { serviceToken, stubKeySet, testSigner } from './internal-service-auth.test-fixture.js';
import * as schemas from './router/schemas.js';

const {
  generateSessionIdMock,
  selectControlPlaneSandboxMock,
  createCliSessionMock,
  deleteCliSessionMock,
  mergeProfileConfigurationMock,
  mergeExplicitProfileConfigurationMock,
  getBuiltinAgentSettingsMock,
  getCloudAgentUserSettingsMock,
  organizationMembershipLimitMock,
  assertKiloModelAvailableMock,
  getSandboxAllocationCandidatesMock,
  loadEnvironmentForSessionMock,
  requireCurrentSessionAccessMock,
} = vi.hoisted(() => ({
  generateSessionIdMock: vi.fn(() => 'workspace_12345678-1234-1234-1234-123456789abc'),
  selectControlPlaneSandboxMock: vi.fn(),
  createCliSessionMock: vi.fn().mockResolvedValue({ created: true }),
  deleteCliSessionMock: vi.fn().mockResolvedValue({ deleted: true }),
  mergeProfileConfigurationMock: vi.fn(),
  mergeExplicitProfileConfigurationMock: vi.fn().mockResolvedValue({}),
  getBuiltinAgentSettingsMock: vi.fn().mockResolvedValue({}),
  getCloudAgentUserSettingsMock: vi.fn().mockResolvedValue({
    builtinAgents: {},
    modelContextLimits: {},
    webSearchPreference: 'default',
    autoGit: { autoCommit: true, autoBranch: true },
  }),
  organizationMembershipLimitMock: vi.fn(),
  assertKiloModelAvailableMock: vi.fn(),
  getSandboxAllocationCandidatesMock: vi.fn(),
  // Approved origins look up the repository environment; these tests have none.
  loadEnvironmentForSessionMock: vi.fn().mockResolvedValue({ status: 'none' }),
  requireCurrentSessionAccessMock: vi.fn(),
}));

vi.mock('./session-access.js', async importOriginal => {
  const actual = await importOriginal<typeof SessionAccessModule>();
  requireCurrentSessionAccessMock.mockImplementation(actual.requireCurrentSessionAccess);
  return { ...actual, requireCurrentSessionAccess: requireCurrentSessionAccessMock };
});

vi.mock('@kilocode/cloud-agent-profile', async importActual => {
  const actual = await importActual<typeof CloudAgentProfile>();
  return {
    ...actual,
    mergeProfileConfiguration: mergeProfileConfigurationMock,
    mergeExplicitProfileConfiguration: mergeExplicitProfileConfigurationMock,
    getBuiltinAgentSettings: getBuiltinAgentSettingsMock,
    getCloudAgentUserSettings: getCloudAgentUserSettingsMock,
    getSandboxAllocationCandidates: getSandboxAllocationCandidatesMock,
    loadEnvironmentForSession: loadEnvironmentForSessionMock,
  };
});

vi.mock('./db/pg.js', () => {
  const tableName = (table: unknown) =>
    String((table as Record<symbol, unknown>)[Symbol.for('drizzle:Name')]);
  return {
    getPgDb: vi.fn(() => ({
      mockedDb: true,
      select: vi.fn(() => ({
        from: vi.fn((table: unknown) => {
          const where = vi.fn(() => {
            if (tableName(table) === 'organizations') {
              return { limit: vi.fn(async () => []) };
            }
            return Object.assign(Promise.resolve([]), {
              limit: organizationMembershipLimitMock,
              orderBy: vi.fn(() => ({ limit: vi.fn(async () => []) })),
            });
          });
          return {
            where,
            innerJoin: vi.fn(() => ({ where })),
            leftJoin: () => ({
              where: () => ({
                limit: async () => [
                  {
                    billingEntitlement: {
                      created_at: '2020-01-01T00:00:00.000Z',
                      free_trial_end_at: '2020-01-15T00:00:00.000Z',
                      require_seats: true,
                      settings: {},
                    },
                    latestSeatPurchaseStatus: 'active',
                  },
                ],
              }),
            }),
          };
        }),
      })),
    })),
  };
});

vi.mock('./telemetry/report-store.js', () => ({
  createCloudAgentReportStore: () => ({
    createSessionReport: vi.fn().mockResolvedValue(undefined),
    recordSandboxIdentity: vi.fn().mockResolvedValue({ applied: true }),
    recordSessionFailure: vi.fn().mockResolvedValue({ applied: true }),
  }),
}));

vi.mock('./utils/kilo-session-id.js', () => ({
  generateKiloSessionId: vi.fn(() => 'cli-session-abc123'),
}));

vi.mock('./sandbox-placement.js', async importOriginal => {
  const actual = await importOriginal<typeof SandboxPlacementModule>();
  return {
    ...actual,
    selectControlPlaneSandbox: async (
      input: Parameters<typeof actual.selectControlPlaneSandbox>[0]
    ) => (await selectControlPlaneSandboxMock(input)) ?? actual.selectControlPlaneSandbox(input),
  };
});

vi.mock('./model-validation.js', () => ({
  assertKiloModelAvailable: assertKiloModelAvailableMock,
}));

vi.mock('./session-identity.js', async importOriginal => ({
  ...(await importOriginal<typeof SessionIdentityModule>()),
  generateSessionId: () => generateSessionIdMock(),
}));

import { appRouter } from './router.js';
import { profileResolutionPolicyForSessionCreateOrigin } from './router/handlers/session-creation-preflight.js';
import type { TRPCContext, SessionId } from './types.js';

function createMockDOStub(
  overrides: {
    registerSessionFromMetadata?: ReturnType<typeof vi.fn>;
    createSessionWithInitialAdmission?: ReturnType<typeof vi.fn>;
    tryUpdate?: ReturnType<typeof vi.fn>;
    getMetadata?: ReturnType<typeof vi.fn>;
    admitSubmittedMessage?: ReturnType<typeof vi.fn>;
  } = {}
) {
  return {
    registerSessionFromMetadata:
      overrides.registerSessionFromMetadata ?? vi.fn().mockResolvedValue({ success: true }),
    createSessionWithInitialAdmission:
      overrides.createSessionWithInitialAdmission ??
      vi.fn().mockResolvedValue({
        success: true,
        outcome: 'queued',
        compatibilityDelivery: 'queued',
        messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
      }),
    tryUpdate: overrides.tryUpdate ?? vi.fn().mockResolvedValue({ success: true }),
    getMetadata: overrides.getMetadata ?? vi.fn().mockResolvedValue(null),
    admitSubmittedMessage:
      overrides.admitSubmittedMessage ??
      vi.fn().mockResolvedValue({
        success: true,
        outcome: 'queued',
        compatibilityDelivery: 'queued',
        messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
      }),
    markAsInterrupted: vi.fn().mockResolvedValue(undefined),
    isInterrupted: vi.fn().mockResolvedValue(false),
    clearInterrupted: vi.fn().mockResolvedValue(undefined),
    updateKiloSessionId: vi.fn().mockResolvedValue(undefined),
  };
}

function createInternalApiContext(options: {
  userId?: string | null;
  authToken?: string | null;
  internalApiSecret?: string | null;
  requestInternalApiKey?: string | null;
  skipBalanceCheck?: boolean;
  doStub?: ReturnType<typeof createMockDOStub>;
  getSessionStub?: (id: unknown) => ReturnType<typeof createMockDOStub>;
  getTokenForRepo?: ReturnType<typeof vi.fn>;
  getBitbucketToken?: ReturnType<typeof vi.fn>;
}): TRPCContext {
  const doStub = options.doStub ?? createMockDOStub();
  const effectiveUserId =
    options.userId === undefined
      ? 'test-user-123'
      : options.userId === null
        ? undefined
        : options.userId;
  const effectiveAuthToken =
    options.authToken === undefined
      ? 'test-auth-token'
      : options.authToken === null
        ? undefined
        : options.authToken;
  const effectiveInternalApiSecret =
    options.internalApiSecret === undefined
      ? 'test-internal-api-secret'
      : options.internalApiSecret === null
        ? undefined
        : options.internalApiSecret;
  const effectiveRequestInternalApiKey =
    options.requestInternalApiKey === undefined
      ? 'test-internal-api-secret'
      : options.requestInternalApiKey;

  const headers = new Headers();
  if (effectiveRequestInternalApiKey !== null) {
    headers.set('x-internal-api-key', effectiveRequestInternalApiKey);
  }
  if (options.skipBalanceCheck) {
    headers.set('x-skip-balance-check', 'true');
  }

  return {
    userId: effectiveUserId,
    authToken: effectiveAuthToken,
    request: { headers } as Request,
    env: {
      CONTAINER_USAGE_METER: {
        getBillingMode: vi.fn().mockResolvedValue('shadow'),
        getBillingPolicy: vi.fn().mockResolvedValue({ policy: 'shadow', admitted: false }),
      },
      SANDBOX_SESSION: {
        idFromName: vi.fn((id: string) => ({ id })),
        get: options.getSessionStub ?? vi.fn(() => doStub),
      } as unknown as TRPCContext['env']['SANDBOX_SESSION'],
      SESSION_INGEST: {
        fetch: vi.fn(),
        createSessionForCloudAgent: createCliSessionMock,
        deleteSessionForCloudAgent: deleteCliSessionMock,
      } as unknown as TRPCContext['env']['SESSION_INGEST'],
      INTERNAL_API_SECRET: effectiveInternalApiSecret,
      NEXTAUTH_SECRET: 'test-secret',
      R2_BUCKET: {} as TRPCContext['env']['R2_BUCKET'],
      R2_ATTACHMENTS_READONLY_ACCESS_KEY_ID: 'fixture-access-key',
      R2_ATTACHMENTS_READONLY_SECRET_ACCESS_KEY: 'fixture-secret-key',
      R2_ENDPOINT: 'https://attachments.example.test',
      R2_ATTACHMENTS_BUCKET: 'attachments',
      CLOUD_AGENT_REPORT_QUEUE: {} as TRPCContext['env']['CLOUD_AGENT_REPORT_QUEUE'],
      GIT_TOKEN_SERVICE: {
        authorizeCloudAgentGitHubRepo:
          options.getTokenForRepo ?? vi.fn().mockResolvedValue({ success: true }),
        getTokenForRepo:
          options.getTokenForRepo ??
          vi.fn().mockResolvedValue({
            success: true,
            token: 'managed-github-token',
            installationId: '123',
            accountLogin: 'acme',
            appType: 'standard',
          }),
        getBitbucketToken:
          options.getBitbucketToken ??
          vi.fn().mockResolvedValue({ success: true, token: 'managed-bitbucket-token' }),
        getGitLabToken: vi.fn().mockResolvedValue({
          success: true,
          token: 'managed-gitlab-token',
          instanceUrl: 'https://gitlab.com',
          glabIsOAuth2: false,
        }),
      } as unknown as TRPCContext['env']['GIT_TOKEN_SERVICE'],
      HYPERDRIVE: {
        connectionString: 'postgres://profile-test',
      } as TRPCContext['env']['HYPERDRIVE'],
    },
  } as unknown as TRPCContext;
}

// One STS key for the file: the module-scope verifier caches the first key set it fetches.
let serviceSigner: Awaited<ReturnType<typeof testSigner>>;
beforeAll(async () => {
  serviceSigner = await testSigner();
});

describe('sandbox selection Worker API', () => {
  const orgId = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';
  const prepareInput = {
    prompt: 'Test prompt',
    mode: 'code',
    model: 'claude-3',
    githubRepo: 'acme/repo',
    kilocodeOrganizationId: orgId,
    sandboxAllocation: 'cloudflare-single' as const,
  };
  const startInput = {
    message: { prompt: 'Test prompt' },
    agent: { mode: 'code', model: 'claude-3' },
    repository: { type: 'github' as const, repo: 'acme/repo' },
    options: { kilocodeOrganizationId: orgId },
    runtime: { sandboxAllocation: 'cloudflare-single' as const },
  };
  const allocationInputs = sandboxAllocationSchema.options.flatMap(allocation => [
    { name: allocation, sandboxAllocation: allocation },
    {
      name: `structured ${allocation}`,
      sandboxAllocation: getSandboxAllocationRequest(allocation),
    },
  ]);

  const isRetiredAllocation = (allocation: string | { provider: unknown }) => {
    const decoded =
      typeof allocation === 'string' ? allocation : getSandboxAllocation(allocation as never);
    return (
      decoded === 'cloudflare-shared' ||
      decoded === 'isolated-standard' ||
      decoded === 'vercel-small' ||
      decoded === 'vercel-large'
    );
  };

  beforeEach(() => {
    vi.clearAllMocks();
    selectControlPlaneSandboxMock.mockReset();
    organizationMembershipLimitMock.mockResolvedValue([{ id: 'membership' }]);
    mergeProfileConfigurationMock.mockResolvedValue({});
    mergeExplicitProfileConfigurationMock.mockResolvedValue({});
    getBuiltinAgentSettingsMock.mockResolvedValue({});
    getCloudAgentUserSettingsMock.mockResolvedValue({
      builtinAgents: {},
      modelContextLimits: {},
      webSearchPreference: 'default',
      autoGit: { autoCommit: true, autoBranch: true },
    });
    assertKiloModelAvailableMock.mockResolvedValue(undefined);
    getSandboxAllocationCandidatesMock.mockResolvedValue({});
  });

  it('requires authentication for capability discovery', async () => {
    const caller = appRouter.createCaller(
      createInternalApiContext({ userId: null, authToken: null })
    );
    await expect(
      caller.getSandboxSelectionOptions({ kilocodeOrganizationId: orgId })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(organizationMembershipLimitMock).not.toHaveBeenCalled();
  });

  it.each(allocationInputs)(
    'requires membership for $name even for disabled options and skip-balance callers',
    async ({ sandboxAllocation }) => {
      organizationMembershipLimitMock.mockResolvedValue([]);
      const caller = appRouter.createCaller(createInternalApiContext({ skipBalanceCheck: true }));
      await expect(
        caller.getSandboxSelectionOptions({ kilocodeOrganizationId: orgId })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        caller.prepareSession({ ...prepareInput, sandboxAllocation })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        caller.start({ ...startInput, runtime: { sandboxAllocation } })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mergeProfileConfigurationMock).not.toHaveBeenCalled();
      expect(createCliSessionMock).not.toHaveBeenCalled();
    }
  );

  it('exposes only authoritative capability options and keeps the disabled result empty', async () => {
    const ctx = createInternalApiContext({});
    const caller = appRouter.createCaller(ctx);
    await expect(
      caller.getSandboxSelectionOptions({ kilocodeOrganizationId: orgId })
    ).resolves.toMatchObject({ enabled: false, options: [] });
    ctx.env.SANDBOX_SELECTION_IDS = orgId;
    const result = await caller.getSandboxSelectionOptions({ kilocodeOrganizationId: orgId });
    expect(result.enabled).toBe(true);
    expect(
      result.options
        .filter(option => option.unavailableReason === undefined)
        .map(option => option.allocation)
    ).toEqual([
      getSandboxAllocationRequest('cloudflare-containers-standard-3'),
      getSandboxAllocationRequest('cloudflare-containers-standard-4'),
    ]);
  });

  it.each(allocationInputs)(
    'rejects $name in prepare and public start when selection is disabled',
    async ({ sandboxAllocation }) => {
      const caller = appRouter.createCaller(createInternalApiContext({ skipBalanceCheck: true }));
      const retired = isRetiredAllocation(sandboxAllocation);
      await expect(
        caller.prepareSession({ ...prepareInput, sandboxAllocation })
      ).rejects.toMatchObject(
        retired
          ? { code: 'BAD_REQUEST', message: expect.stringContaining('retired') }
          : { code: 'FORBIDDEN' }
      );
      await expect(
        caller.start({ ...startInput, runtime: { sandboxAllocation } })
      ).rejects.toMatchObject(
        retired
          ? { code: 'BAD_REQUEST', message: expect.stringContaining('retired') }
          : { code: 'FORBIDDEN' }
      );
      expect(createCliSessionMock).not.toHaveBeenCalled();
      expect(selectControlPlaneSandboxMock).not.toHaveBeenCalled();
    }
  );

  it('reports the default destination even when selection is disabled', async () => {
    const caller = appRouter.createCaller(createInternalApiContext({}));
    const result = await caller.getSandboxSelectionOptions({ kilocodeOrganizationId: orgId });
    expect(result).toMatchObject({
      enabled: false,
      options: [],
      defaultDestination: getSandboxAllocationRequest('cloudflare-containers-standard-3'),
    });
    expect(result.effectiveDestination).toBeUndefined();
  });

  describe('effective destination', () => {
    const enrolledCaller = (owner: 'org' | 'personal' = 'org') => {
      const ctx = createInternalApiContext({});
      ctx.env.SANDBOX_SELECTION_IDS = owner === 'org' ? orgId : 'test-user-123';
      return appRouter.createCaller(ctx);
    };
    const input = {
      kilocodeOrganizationId: orgId,
      repositoryType: 'github' as const,
      repositoryFullName: 'Acme/Repo',
    };

    it('falls back to the default destination when nothing is saved', async () => {
      const result = await enrolledCaller().getSandboxSelectionOptions(input);
      expect(result.effectiveDestination).toEqual(result.defaultDestination);
    });

    it('prefers the repository override over the owner default', async () => {
      getSandboxAllocationCandidatesMock.mockResolvedValue({
        repositoryAllocation: 'cloudflare-containers-standard-4',
        contextAllocation: 'cloudflare-containers-standard-3',
      });
      const ctx = createInternalApiContext({});
      ctx.env.SANDBOX_SELECTION_IDS = orgId;
      const result = await appRouter.createCaller(ctx).getSandboxSelectionOptions(input);
      expect(result.effectiveDestination).toEqual(
        getSandboxAllocationRequest('cloudflare-containers-standard-4')
      );
      expect(getSandboxAllocationCandidatesMock).toHaveBeenCalledWith(
        expect.anything(),
        { type: 'organization', id: orgId },
        { platform: 'github', fullName: 'Acme/Repo' }
      );
    });

    it('skips a saved allocation that is unavailable', async () => {
      getSandboxAllocationCandidatesMock.mockResolvedValue({
        repositoryAllocation: 'vercel-small',
        contextAllocation: 'cloudflare-shared',
      });
      const result = await enrolledCaller().getSandboxSelectionOptions({
        ...input,
        repositoryType: 'gitlab',
      });
      expect(result.effectiveDestination).toEqual(result.defaultDestination);
    });

    it('is not computed without a repository type', async () => {
      const result = await enrolledCaller().getSandboxSelectionOptions({
        kilocodeOrganizationId: orgId,
      });
      expect(result.effectiveDestination).toBeUndefined();
      expect(getSandboxAllocationCandidatesMock).not.toHaveBeenCalled();
    });
  });

  it('exposes personal capabilities without membership when the user is enrolled', async () => {
    const ctx = createInternalApiContext({});
    ctx.env.SANDBOX_SELECTION_IDS = 'test-user-123';
    const caller = appRouter.createCaller(ctx);
    const result = await caller.getSandboxSelectionOptions({});
    expect(result.enabled).toBe(true);
    expect(organizationMembershipLimitMock).not.toHaveBeenCalled();
  });

  it.each(allocationInputs)(
    'rejects personal $name when only an organization is enrolled',
    async ({ sandboxAllocation }) => {
      const ctx = createInternalApiContext({ skipBalanceCheck: true });
      ctx.env.SANDBOX_SELECTION_IDS = orgId;
      const caller = appRouter.createCaller(ctx);
      const retired = isRetiredAllocation(sandboxAllocation);
      await expect(
        caller.prepareSession({
          ...prepareInput,
          kilocodeOrganizationId: undefined,
          sandboxAllocation,
        })
      ).rejects.toMatchObject(
        retired
          ? { code: 'BAD_REQUEST', message: expect.stringContaining('retired') }
          : { code: 'FORBIDDEN' }
      );
      await expect(
        caller.start({ ...startInput, options: {}, runtime: { sandboxAllocation } })
      ).rejects.toMatchObject(
        retired
          ? { code: 'BAD_REQUEST', message: expect.stringContaining('retired') }
          : { code: 'FORBIDDEN' }
      );
      expect(createCliSessionMock).not.toHaveBeenCalled();
      expect(selectControlPlaneSandboxMock).not.toHaveBeenCalled();
    }
  );

  it('admits a code-review prepare from the verified code-review workload', async () => {
    stubKeySet(serviceSigner);
    try {
      const service = await serviceToken(serviceSigner, {
        scope: INTERNAL_PROCEDURES.prepareSession.scope,
        workload: 'kilo-code-review-worker',
      });
      const doStub = createMockDOStub();
      const ctx = createInternalApiContext({
        doStub,
        skipBalanceCheck: true,
        requestInternalApiKey: null,
      });
      ctx.request = new Request('https://worker.test/trpc/prepareSession', {
        headers: { [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: service },
      });
      Object.assign(ctx.env, {
        ENVIRONMENT: 'production',
        STS_ENVIRONMENT: 'production',
        SANDBOX_SELECTION_IDS: orgId,
      });
      generateSessionIdMock.mockReturnValue('workspace_12345678-1234-1234-1234-123456789abc');

      // The Kilo-hosted size is not a review choice, so the prepare is admitted
      // and the review registers on the dedicated default. A BYOC choice is
      // covered by the ledger tests.
      await appRouter.createCaller(ctx).prepareSession({
        ...prepareInput,
        sandboxAllocation: 'cloudflare-containers-standard-3',
        createdOnPlatform: 'code-review',
      });

      expect(doStub.registerSessionFromMetadata).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            identity: expect.objectContaining({ createdOnPlatform: 'code-review' }),
            workspace: expect.objectContaining({
              sandboxKind: 'code-review',
              sandboxProvider: 'cloudflare-containers',
            }),
          }),
        })
      );
      const registered = doStub.registerSessionFromMetadata.mock.calls.at(-1)?.[0]?.metadata;
      expect(registered?.workspace?.sandboxAllocation).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(['*', 'test-user-123'] as const)(
    'authorizes personal Cloudflare allocation when SANDBOX_SELECTION_IDS is %s',
    async allowlist => {
      const doStub = createMockDOStub();
      const ctx = createInternalApiContext({ doStub, skipBalanceCheck: true });
      ctx.env.SANDBOX_SELECTION_IDS = allowlist;
      generateSessionIdMock.mockReturnValue('workspace_12345678-1234-1234-1234-123456789abc');
      const caller = appRouter.createCaller(ctx);
      await caller.prepareSession({
        ...prepareInput,
        kilocodeOrganizationId: undefined,
        sandboxAllocation: 'cloudflare-single',
      });
      await caller.start({
        ...startInput,
        options: {},
        runtime: { sandboxAllocation: 'cloudflare-single' },
      });
      expect(doStub.registerSessionFromMetadata).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            workspace: expect.objectContaining({
              sandboxAllocation: 'cloudflare-containers-standard-3',
            }),
          }),
        })
      );
      expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            workspace: expect.objectContaining({
              sandboxAllocation: 'cloudflare-containers-standard-3',
            }),
          }),
        })
      );
    }
  );

  it.each([orgId, undefined])(
    'ignores retired selection context for owner %s without allocating',
    async kilocodeOrganizationId => {
      const ctx = createInternalApiContext({});
      ctx.env.SANDBOX_SELECTION_IDS = '*';
      const caller = appRouter.createCaller(ctx);
      const normal = await caller.getSandboxSelectionOptions({ kilocodeOrganizationId });
      expect(normal.defaultDestination).toEqual(
        getSandboxAllocationRequest('cloudflare-containers-standard-3')
      );
      for (const devcontainer of [false, true]) {
        expect(
          await caller.getSandboxSelectionOptions({ kilocodeOrganizationId, devcontainer })
        ).toEqual(normal);
      }
      expect(generateSessionIdMock).not.toHaveBeenCalled();
      expect(selectControlPlaneSandboxMock).not.toHaveBeenCalled();
      expect(createCliSessionMock).not.toHaveBeenCalled();
    }
  );

  it('authorizes a larger containers allocation in public start without an internal API key', async () => {
    const doStub = createMockDOStub();
    const ctx = createInternalApiContext({ doStub, requestInternalApiKey: null });
    ctx.env.SANDBOX_SELECTION_IDS = orgId;
    generateSessionIdMock.mockReturnValue('workspace_12345678-1234-1234-1234-123456789abc');
    await appRouter.createCaller(ctx).start({
      ...startInput,
      runtime: { sandboxAllocation: 'cloudflare-containers-standard-4' },
    });
    expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          identity: expect.objectContaining({ orgId }),
          workspace: expect.objectContaining({
            sandboxAllocation: 'cloudflare-containers-standard-4',
          }),
        }),
      })
    );
  });

  it.each(['legacy', 'structured'] as const)(
    'keeps canonical workspace metadata for authorized %s starts and prepares',
    async format => {
      const doStub = createMockDOStub();
      const ctx = createInternalApiContext({ doStub });
      ctx.env.SANDBOX_SELECTION_IDS = orgId;
      generateSessionIdMock.mockReturnValue('workspace_12345678-1234-1234-1234-123456789abc');
      const sandboxAllocation =
        format === 'legacy'
          ? 'cloudflare-single'
          : getSandboxAllocationRequest('cloudflare-single');
      const caller = appRouter.createCaller(ctx);
      await caller.start({ ...startInput, runtime: { sandboxAllocation } });
      await caller.prepareSession({ ...prepareInput, sandboxAllocation });
      const metadata = expect.objectContaining({
        workspace: expect.objectContaining({
          sandboxAllocation: 'cloudflare-containers-standard-3',
          sandboxProvider: 'cloudflare-containers',
        }),
      });
      expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledWith(
        expect.objectContaining({ metadata })
      );
      expect(doStub.registerSessionFromMetadata).toHaveBeenCalledWith(
        expect.objectContaining({ metadata })
      );
    }
  );
});

describe('effective session profile policy', () => {
  it.each([
    { origin: 'cloud-agent-web', expected: 'include-web-defaults' },
    { origin: 'slack', expected: 'include-web-defaults' },
    { origin: 'github', expected: 'include-web-defaults' },
    { origin: 'linear', expected: 'include-web-defaults' },
    { origin: 'discord', expected: 'include-web-defaults' },
    { origin: 'webhook', expected: 'include-web-defaults' },
    { origin: 'scheduled', expected: 'include-web-defaults' },
    { origin: undefined, expected: 'explicit-profile-only' },
    { origin: '', expected: 'explicit-profile-only' },
    { origin: 'unknown', expected: 'explicit-profile-only' },
    { origin: 'Slack', expected: 'explicit-profile-only' },
    { origin: 'code-review', expected: 'explicit-profile-only' },
    { origin: 'security-agent', expected: 'explicit-profile-only' },
  ])('selects $expected for origin $origin', ({ origin, expected }) => {
    expect(profileResolutionPolicyForSessionCreateOrigin(origin)).toEqual({
      defaultProfileResolution: expected,
    });
  });
});

describe('prepareSession endpoint', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selectControlPlaneSandboxMock.mockReset();
    getSandboxAllocationCandidatesMock.mockResolvedValue({});
    generateSessionIdMock.mockReturnValue('workspace_12345678-1234-1234-1234-123456789abc');
    createCliSessionMock.mockResolvedValue({ created: true });
    deleteCliSessionMock.mockResolvedValue({ deleted: true });
    mergeProfileConfigurationMock.mockResolvedValue({});
    organizationMembershipLimitMock.mockResolvedValue([{ id: 'membership-123' }]);
    assertKiloModelAvailableMock.mockResolvedValue(undefined);
  });

  it('rejects request without internal API key header', async () => {
    const caller = appRouter.createCaller(
      createInternalApiContext({ requestInternalApiKey: null })
    );

    await expect(
      caller.prepareSession({
        prompt: 'Test prompt',
        mode: 'code',
        model: 'claude-3',
        githubRepo: 'acme/repo',
      })
    ).rejects.toThrow('Invalid or missing internal API key');
  });

  it('rejects an incorrect internal API key of a different length', async () => {
    const caller = appRouter.createCaller(
      createInternalApiContext({ requestInternalApiKey: 'wrong' })
    );

    await expect(
      caller.prepareSession({
        prompt: 'Test prompt',
        mode: 'code',
        model: 'claude-3',
        githubRepo: 'acme/repo',
      })
    ).rejects.toThrow('Invalid or missing internal API key');
  });

  it('rejects request without customer token', async () => {
    const caller = appRouter.createCaller(createInternalApiContext({ userId: null }));

    await expect(
      caller.prepareSession({
        prompt: 'Test prompt',
        mode: 'code',
        model: 'claude-3',
        githubRepo: 'acme/repo',
      })
    ).rejects.toThrow('Invalid customer token');
  });

  it('rejects an unavailable model before registration or auto-initiation', async () => {
    const doStub = createMockDOStub();
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));
    assertKiloModelAvailableMock.mockRejectedValue(
      new TRPCError({ code: 'BAD_REQUEST', message: 'Selected model is not available' })
    );

    await expect(
      caller.prepareSession({
        prompt: 'Test prompt',
        mode: 'code',
        model: 'missing/model',
        githubRepo: 'acme/repo',
        autoInitiate: true,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(createCliSessionMock).not.toHaveBeenCalled();
    expect(doStub.registerSessionFromMetadata).not.toHaveBeenCalled();
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
  });

  it.each([
    {
      origin: 'cloud-agent-web',
      repository: { githubRepo: 'acme/github-repo' },
      expectedRepoFullName: 'acme/github-repo',
      expectedPlatform: 'github',
    },
    {
      origin: 'slack',
      repository: { githubRepo: 'acme/slack-repo' },
      expectedRepoFullName: 'acme/slack-repo',
      expectedPlatform: 'github',
    },
    {
      origin: 'linear',
      repository: {
        gitUrl: 'https://gitlab.com/acme/linear-repo.git',
        platform: 'gitlab' as const,
      },
      expectedRepoFullName: 'acme/linear-repo',
      expectedPlatform: 'gitlab',
    },
    {
      origin: 'slack',
      repository: {
        gitUrl: 'https://gitlab.com/acme/subgroup/slack-repo.git',
        platform: 'gitlab' as const,
      },
      expectedRepoFullName: 'acme/subgroup/slack-repo',
      expectedPlatform: 'gitlab',
    },
  ])(
    'resolves implicit profiles for approved $origin creation',
    async ({ origin, repository, expectedRepoFullName, expectedPlatform }) => {
      const caller = appRouter.createCaller(createInternalApiContext({}));

      await caller.prepareSession({
        prompt: 'Implicit profile',
        mode: 'code',
        model: 'claude-3',
        ...repository,
        createdOnPlatform: origin,
      });

      expect(mergeProfileConfigurationMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          profileId: undefined,
          owner: { type: 'user', id: 'test-user-123' },
          repoFullName: expectedRepoFullName,
          platform: expectedPlatform,
        })
      );
    }
  );

  it.each([{ origin: undefined }, { origin: 'unknown' }])(
    'does not resolve implicit profiles for non-approved origin $origin',
    async ({ origin }) => {
      const caller = appRouter.createCaller(createInternalApiContext({}));

      await caller.prepareSession({
        prompt: 'Other platform',
        mode: 'code',
        model: 'claude-3',
        githubRepo: 'acme/repo',
        createdOnPlatform: origin,
      });

      expect(mergeProfileConfigurationMock).not.toHaveBeenCalled();
    }
  );

  it('resolves an explicit profile for non-web creation and passes inline overrides', async () => {
    const caller = appRouter.createCaller(createInternalApiContext({}));
    const profileId = '123e4567-e89b-12d3-a456-426614174011';

    await caller.prepareSession({
      prompt: 'Explicit profile',
      mode: 'code',
      model: 'claude-3',
      githubRepo: 'acme/repo',
      createdOnPlatform: 'code-review',
      profileId,
      envVars: { INLINE: 'wins' },
      setupCommands: ['pnpm install'],
    });

    expect(mergeExplicitProfileConfigurationMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        profileId,
        envVars: { INLINE: 'wins' },
        setupCommands: ['pnpm install'],
      })
    );
    expect(mergeProfileConfigurationMock).not.toHaveBeenCalled();
  });

  it('registers full lazy-prep metadata in one DO call', async () => {
    selectControlPlaneSandboxMock.mockResolvedValueOnce({
      sandboxKind: 'code-review',
      provider: 'cloudflare',
      sandboxId: 'sbx-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    });
    const doStub = createMockDOStub();
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    const result = await caller.prepareSession({
      prompt: 'Test prompt',
      mode: 'plan',
      model: 'claude-3',
      githubRepo: 'acme/repo',
      githubToken: 'ghp_token',
      envVars: { API_KEY: 'secret' },
      setupCommands: ['npm install'],
      mcpServers: { test: { type: 'local', command: ['npx', 'test-server'] } },
      upstreamBranch: 'feature/test-branch',
      autoCommit: true,
      condenseOnComplete: true,
      appendSystemPrompt: 'extra rules',
      callbackTarget: { url: 'https://example.com/callback' },
      createdOnPlatform: 'code-review',
      shallow: true,
      gateThreshold: 'warning',
      kilocodeOrganizationId: 'f47ac10b-58cc-4372-a567-0e02b2c3d479',
    });

    expect(result).toEqual({
      cloudAgentSessionId: 'workspace_12345678-1234-1234-1234-123456789abc',
      kiloSessionId: 'cli-session-abc123',
    });
    expect(createCliSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'cli-session-abc123',
        cloudAgentSessionId: 'workspace_12345678-1234-1234-1234-123456789abc',
        kiloUserId: 'test-user-123',
        organizationId: 'f47ac10b-58cc-4372-a567-0e02b2c3d479',
        profileId: undefined,
        createdOnPlatform: 'code-review',
        title: expect.stringMatching(/^New session - /),
        gitUrl: 'https://github.com/acme/repo',
        cloneFromKiloSessionId: undefined,
      })
    );
    expect(doStub.registerSessionFromMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          identity: expect.objectContaining({
            sessionId: 'workspace_12345678-1234-1234-1234-123456789abc',
            userId: 'test-user-123',
            orgId: 'f47ac10b-58cc-4372-a567-0e02b2c3d479',
            botId: undefined,
            createdOnPlatform: 'code-review',
            billingOrigin: 'code-review',
          }),
          auth: { kiloSessionId: 'cli-session-abc123', kilocodeToken: 'test-auth-token' },
          initialMessage: expect.objectContaining({
            id: expect.stringMatching(/^msg_/) as unknown,
            turn: expect.objectContaining({
              type: 'prompt',
              prompt: 'Test prompt',
              attachments: undefined,
            }),
          }),
          agent: expect.objectContaining({
            mode: 'plan',
            model: 'claude-3',
            variant: undefined,
            appendSystemPrompt: 'extra rules',
          }),
          repository: expect.objectContaining({
            type: 'github',
            repo: 'acme/repo',
            upstreamBranch: 'feature/test-branch',
            githubAccessPurpose: 'workflow',
          }),
          profile: expect.objectContaining({
            envVars: { API_KEY: 'secret' },
            setupCommands: ['npm install'],
            mcpServers: { test: { type: 'local', command: ['npx', 'test-server'] } },
          }),
          finalization: { autoCommit: true, condenseOnComplete: true, gateThreshold: 'warning' },
          callback: { target: { url: 'https://example.com/callback' } },
          workspace: expect.objectContaining({
            sandboxId: 'sbx-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            sandboxProvider: 'cloudflare',
            shallow: true,
            credentialContainment: {
              github: true,
              gitlab: false,
              bitbucket: false,
              kilocode: true,
            },
          }),
        }),
      })
    );
  });

  it('persists the resolved profile id on the created session, not the requested one', async () => {
    const resolvedProfileId = crypto.randomUUID();
    mergeProfileConfigurationMock.mockResolvedValue({ resolvedProfileId });
    const doStub = createMockDOStub();
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await caller.prepareSession({
      prompt: 'Test prompt',
      mode: 'code',
      model: 'claude-3',
      githubRepo: 'acme/repo',
      profileId: 'a1111111-1111-4111-8111-111111111111',
      createdOnPlatform: 'cloud-agent-web',
    });

    expect(createCliSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: expect.any(String),
        cloudAgentSessionId: expect.any(String),
        kiloUserId: 'test-user-123',
        organizationId: undefined,
        profileId: resolvedProfileId,
        createdOnPlatform: 'cloud-agent-web',
        title: expect.stringMatching(/^New session - /),
        gitUrl: 'https://github.com/acme/repo',
        cloneFromKiloSessionId: undefined,
      })
    );
  });

  it('projects resolved instruction files into registered profile metadata', async () => {
    const doStub = createMockDOStub();
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));
    mergeProfileConfigurationMock.mockResolvedValue({
      instructions: [{ name: 'repo-rules', content: 'Follow the repository policy' }],
    });

    await caller.prepareSession({
      prompt: 'Test prompt',
      mode: 'code',
      model: 'claude-3',
      githubRepo: 'acme/repo',
      createdOnPlatform: 'cloud-agent-web',
    });

    expect(doStub.registerSessionFromMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          profile: expect.objectContaining({
            runtimeInstructions: [{ name: 'repo-rules', content: 'Follow the repository policy' }],
          }),
        }),
      })
    );
  });

  it('rejects organization attribution when the internal caller user is not a member', async () => {
    organizationMembershipLimitMock.mockResolvedValueOnce([]);
    const doStub = createMockDOStub();
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await expect(
      caller.prepareSession({
        prompt: 'Attempt unrelated organization attribution',
        mode: 'code',
        model: 'claude-3',
        githubRepo: 'acme/repo',
        kilocodeOrganizationId: 'f47ac10b-58cc-4372-a567-0e02b2c3d479',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(doStub.registerSessionFromMetadata).not.toHaveBeenCalled();
  });

  it('retains split legacy preparation as registration-only', async () => {
    const doStub = createMockDOStub();
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await caller.prepareSession({
      prompt: 'Prepare without initiation',
      mode: 'code',
      model: 'claude-3',
      githubRepo: 'acme/repo',
      autoInitiate: false,
    });

    expect(doStub.registerSessionFromMetadata).toHaveBeenCalledOnce();
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(doStub.admitSubmittedMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['repository_not_installed', 400],
    ['database_not_configured', 503],
    ['rpc_error', 503],
    ['installation_login_repair_incomplete', 503],
  ] as const)(
    'rejects unpinned webhook preparation on %s before registration',
    async (reason, status) => {
      const doStub = createMockDOStub();
      const authorize = vi.fn();
      if (reason === 'rpc_error') {
        authorize.mockRejectedValue(new Error('authorizeCloudAgentGitHubRepo failed'));
      } else {
        authorize.mockResolvedValue({ success: false, reason });
      }
      const caller = appRouter.createCaller(
        createInternalApiContext({ doStub, getTokenForRepo: authorize })
      );

      const result = await caller
        .prepareSession({
          prompt: 'Run the webhook task',
          mode: 'code',
          model: 'claude-3',
          githubRepo: 'acme/repo',
          autoInitiate: true,
          createdOnPlatform: 'webhook',
        })
        .catch((error: unknown) => error);
      if (!(result instanceof TRPCError)) throw new Error('Expected prepareSession to reject');
      expect(getHTTPStatusCodeFromError(result)).toBe(status);
      expect(result.message).toBe(`GitHub repository authorization failed (${reason})`);

      expect(createCliSessionMock).not.toHaveBeenCalled();
      expect(selectControlPlaneSandboxMock).not.toHaveBeenCalled();
      expect(doStub.registerSessionFromMetadata).not.toHaveBeenCalled();
      expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    }
  );

  it('registers GitLab repository metadata without caller gitToken', async () => {
    const doStub = createMockDOStub();
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await caller.prepareSession({
      prompt: 'Test GitLab prompt',
      mode: 'code',
      model: 'claude-3',
      gitUrl: 'https://gitlab.com/acme/repo.git',
      gitToken: 'caller-gitlab-token',
      platform: 'gitlab',
      upstreamBranch: 'feature/gitlab',
    });

    expect(doStub.registerSessionFromMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          repository: expect.objectContaining({
            type: 'gitlab',
            url: 'https://gitlab.com/acme/repo.git',
            upstreamBranch: 'feature/gitlab',
          }),
        }),
      })
    );
  });

  it('persists generic GitLab review origin and repository context without a caller token', async () => {
    const doStub = createMockDOStub();
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await caller.prepareSession({
      prompt: 'Test GitLab review prompt',
      mode: 'code',
      model: 'claude-3',
      gitUrl: 'https://gitlab.com/acme/repo.git',
      gitToken: 'caller-gitlab-token',
      platform: 'gitlab',
      createdOnPlatform: 'code-review',
      upstreamBranch: 'feature/gitlab',
    });

    expect(doStub.registerSessionFromMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          identity: expect.objectContaining({ createdOnPlatform: 'code-review' }),
          repository: expect.objectContaining({
            type: 'gitlab',
            url: 'https://gitlab.com/acme/repo.git',
            upstreamBranch: 'feature/gitlab',
          }),
        }),
      })
    );
    expect(
      doStub.registerSessionFromMetadata.mock.calls[0]?.[0].metadata.repository
    ).not.toHaveProperty('token');
  });

  it('persists the trusted Bitbucket review target after repository access preflight', async () => {
    const doStub = createMockDOStub();
    const getBitbucketToken = vi
      .fn()
      .mockResolvedValue({ success: true, token: 'managed-bitbucket-token' });
    const caller = appRouter.createCaller(createInternalApiContext({ doStub, getBitbucketToken }));
    const reviewId = '123e4567-e89b-12d3-a456-426614174023';
    const integrationId = '123e4567-e89b-12d3-a456-426614174022';
    const organizationId = '123e4567-e89b-12d3-a456-426614174030';

    await caller.prepareSession({
      prompt: 'Test Bitbucket review prompt',
      mode: 'code',
      model: 'claude-3',
      gitUrl: 'https://bitbucket.org/acme/repo.git',
      platform: 'bitbucket',
      bitbucketWorkspaceUuid: '123e4567-e89b-12d3-a456-426614174020',
      bitbucketWorkspaceSlug: 'acme',
      bitbucketRepositoryUuid: '123e4567-e89b-12d3-a456-426614174021',
      bitbucketRepositorySlug: 'repo',
      bitbucketIntegrationId: integrationId,
      bitbucketPullRequestId: 42,
      bitbucketExpectedHeadSha: '0123456789abcdef0123456789abcdef01234567',
      kilocodeOrganizationId: organizationId,
      createdOnPlatform: 'code-review',
      callbackTarget: {
        url: `https://kilo.example/api/internal/code-review-status/${reviewId}?attemptId=attempt-1`,
      },
      upstreamBranch: 'feature/bitbucket',
    });

    expect(getBitbucketToken).toHaveBeenCalledWith({
      userId: 'test-user-123',
      orgId: organizationId,
      expectedIntegrationId: integrationId,
      workspaceUuid: '123e4567-e89b-12d3-a456-426614174020',
      repositoryUuid: '123e4567-e89b-12d3-a456-426614174021',
      repositoryUrl: 'https://bitbucket.org/acme/repo.git',
    });
    expect(doStub.registerSessionFromMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          identity: expect.objectContaining({
            orgId: organizationId,
            createdOnPlatform: 'code-review',
          }),
          workspace: expect.objectContaining({
            credentialContainment: {
              github: false,
              gitlab: false,
              bitbucket: true,
              kilocode: true,
            },
          }),
          repository: expect.objectContaining({
            type: 'bitbucket',
            url: 'https://bitbucket.org/acme/repo.git',
            workspaceUuid: '123e4567-e89b-12d3-a456-426614174020',
            repositoryUuid: '123e4567-e89b-12d3-a456-426614174021',
            bitbucketIntegrationId: integrationId,
            reviewTarget: {
              pullRequestId: 42,
              expectedHeadSha: '0123456789abcdef0123456789abcdef01234567',
            },
            upstreamBranch: 'feature/bitbucket',
          }),
        }),
      })
    );
    expect(
      doStub.registerSessionFromMetadata.mock.calls[0]?.[0].metadata.repository
    ).not.toHaveProperty('token');
  });

  it('preserves caller gitToken for generic git repositories', async () => {
    const doStub = createMockDOStub();
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await caller.prepareSession({
      prompt: 'Test generic git prompt',
      mode: 'code',
      model: 'claude-3',
      gitUrl: 'https://git.example.com/acme/repo.git',
      gitToken: 'generic-git-token',
      upstreamBranch: 'feature/generic',
    });

    expect(doStub.registerSessionFromMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          repository: expect.objectContaining({
            type: 'git',
            url: 'https://git.example.com/acme/repo.git',
            token: 'generic-git-token',
            upstreamBranch: 'feature/generic',
          }),
        }),
      })
    );
  });

  it('auto-initiates through grouped creation with canonical initial attachments', async () => {
    const initialMessageId = 'msg_018f1e2d3c4bAbCdEfGhIjKlMn';
    const attachments = {
      path: '123e4567-e89b-12d3-a456-426614174000',
      files: ['123e4567-e89b-12d3-a456-426614174001.png'],
    };
    const createSessionWithInitialAdmission = vi.fn().mockResolvedValue({
      success: true,
      outcome: 'queued',
      compatibilityDelivery: 'queued',
      messageId: initialMessageId,
    });
    const doStub = createMockDOStub({ createSessionWithInitialAdmission });
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await caller.prepareSession({
      prompt: 'Inspect the screenshot',
      attachments,
      initialMessageId,
      mode: 'code',
      model: 'claude-3',
      githubRepo: 'acme/repo',
      autoInitiate: true,
    });

    expect(createSessionWithInitialAdmission).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          initialMessage: expect.objectContaining({
            turn: expect.objectContaining({
              type: 'prompt',
              prompt: 'Inspect the screenshot',
              attachments,
            }),
            id: initialMessageId,
          }),
        }),
      })
    );
    expect(doStub.registerSessionFromMetadata).not.toHaveBeenCalled();
    expect(doStub.admitSubmittedMessage).not.toHaveBeenCalled();
  });

  it('rejects the retired shared allocation before allocation or registration', async () => {
    const doStub = createMockDOStub();
    const context = createInternalApiContext({ doStub });
    context.env.SANDBOX_SELECTION_IDS = '*';
    const caller = appRouter.createCaller(context);

    await expect(
      caller.start({
        message: { prompt: 'Use the shared allocation' },
        agent: { mode: 'code', model: 'anthropic/claude-sonnet-4-20250514' },
        repository: { type: 'github', repo: 'acme/repo' },
        runtime: { sandboxAllocation: 'cloudflare-shared' },
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('has been retired'),
    });
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
  });

  it('does not let public createdOnPlatform select the Code Review sandbox class', async () => {
    const doStub = createMockDOStub();
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await caller.start({
      message: { prompt: 'Attempt to select a reserved class' },
      agent: { mode: 'code', model: 'anthropic/claude-sonnet-4-20250514' },
      repository: { type: 'github', repo: 'acme/repo' },
      profile: { id: 'f47ac10b-58cc-4372-a567-0e02b2c3d479' },
      options: { createdOnPlatform: 'code-review' },
    });

    expect(selectControlPlaneSandboxMock).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'test-user-123',
        orgId: undefined,
        sessionId: expect.any(String),
      })
    );
    expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          identity: expect.objectContaining({
            billingOrigin: 'cloud-agent',
            createdOnPlatform: undefined,
          }),
        }),
      })
    );
  });

  it('rejects retired devcontainer sessions before allocation or registration', async () => {
    const doStub = createMockDOStub();
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await expect(
      caller.prepareSession({
        prompt: 'Prepare the devcontainer runtime',
        mode: 'code',
        model: 'claude-3',
        githubRepo: 'acme/repo',
        autoInitiate: true,
        devcontainer: true,
      })
    ).rejects.toThrow('Devcontainer support has been retired');

    expect(selectControlPlaneSandboxMock).not.toHaveBeenCalled();
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(doStub.registerSessionFromMetadata).not.toHaveBeenCalled();
  });

  it('enables mandatory containment', async () => {
    const doStub = createMockDOStub();
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await caller.prepareSession({
      prompt: 'Test containment',
      mode: 'code',
      model: 'claude-3',
      githubRepo: 'Kilo-Org/kg',
      autoInitiate: true,
    });

    expect(selectControlPlaneSandboxMock).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'test-user-123',
        orgId: undefined,
        sessionId: 'workspace_12345678-1234-1234-1234-123456789abc',
      })
    );
    expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          workspace: expect.objectContaining({
            credentialContainment: {
              github: true,
              gitlab: false,
              bitbucket: false,
              kilocode: true,
            },
          }),
        }),
      })
    );
  });

  it.each([
    [`sbx-${'a'.repeat(48)}`, undefined, undefined],
    [`sbx-${'b'.repeat(48)}`, 'cloudflare-single', undefined],
    [`sbx-${'c'.repeat(48)}`, undefined, 'code-review'],
  ] as const)(
    'persists the generated %s identity unchanged with mandatory containment',
    async (sandboxId, sandboxAllocation, createdOnPlatform) => {
      selectControlPlaneSandboxMock.mockResolvedValueOnce({
        sandboxKind: createdOnPlatform === 'code-review' ? 'code-review' : 'isolated',
        sandboxId,
        provider: createdOnPlatform === 'code-review' ? 'cloudflare' : 'cloudflare-containers',
      });
      const doStub = createMockDOStub();
      const ctx = createInternalApiContext({ doStub });
      ctx.env.SANDBOX_SELECTION_IDS = '*';
      await appRouter.createCaller(ctx).prepareSession({
        prompt: 'Create a non-contained session',
        mode: 'code',
        model: 'claude-3',
        githubRepo: 'acme/repo',
        autoInitiate: true,
        sandboxAllocation,
        createdOnPlatform,
      });
      expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            workspace: expect.objectContaining({
              sandboxId,
              sandboxProvider:
                createdOnPlatform === 'code-review' ? 'cloudflare' : 'cloudflare-containers',
              ...(sandboxAllocation
                ? { sandboxAllocation: 'cloudflare-containers-standard-3' }
                : {}),
              credentialContainment: {
                github: true,
                gitlab: false,
                bitbucket: false,
                kilocode: true,
              },
            }),
          }),
        })
      );
    }
  );

  it('enables containment for standard GitLab sessions', async () => {
    const doStub = createMockDOStub();
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await caller.prepareSession({
      prompt: 'Test GitLab containment',
      mode: 'code',
      model: 'claude-3',
      gitUrl: 'https://gitlab.com/acme/repo.git',
      platform: 'gitlab',
      autoInitiate: true,
    });

    expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          workspace: expect.objectContaining({
            credentialContainment: {
              github: false,
              gitlab: true,
              bitbucket: false,
              kilocode: true,
            },
          }),
        }),
      })
    );
  });

  it('enables containment for personal GitHub sessions without an organization', async () => {
    const doStub = createMockDOStub();
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await caller.prepareSession({
      prompt: 'Test containment',
      mode: 'code',
      model: 'claude-3',
      githubRepo: 'Kilo-Org/kg',
      autoInitiate: true,
    });

    expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          workspace: expect.objectContaining({
            credentialContainment: {
              github: true,
              gitlab: false,
              bitbucket: false,
              kilocode: true,
            },
          }),
        }),
      })
    );
  });

  it('rejects devcontainer preparation without auto-initiation', async () => {
    const doStub = createMockDOStub();
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await expect(
      caller.prepareSession({
        prompt: 'Prepare the devcontainer runtime',
        mode: 'code',
        model: 'claude-3',
        githubRepo: 'acme/repo',
        autoInitiate: false,
        devcontainer: true,
      })
    ).rejects.toThrow('Devcontainer support has been retired');

    expect(doStub.registerSessionFromMetadata).not.toHaveBeenCalled();
    expect(assertKiloModelAvailableMock).not.toHaveBeenCalled();
  });

  it('auto-initiates command-valued initialPayload through grouped canonical admission', async () => {
    const initialMessageId = 'msg_018f1e2d3c4bInitCmdAbCdEfG';
    const createSessionWithInitialAdmission = vi.fn().mockResolvedValue({
      success: true,
      outcome: 'queued',
      compatibilityDelivery: 'queued',
      messageId: initialMessageId,
    });
    const doStub = createMockDOStub({ createSessionWithInitialAdmission });
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await caller.prepareSession({
      prompt: '/compact --aggressive',
      mode: 'code',
      model: 'claude-3',
      githubRepo: 'acme/repo',
      autoInitiate: true,
      initialMessageId,
      initialPayload: {
        type: 'command',
        command: 'compact',
        arguments: '--aggressive',
      },
    });

    expect(createSessionWithInitialAdmission).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          initialMessage: expect.objectContaining({
            turn: expect.objectContaining({
              type: 'command',
              command: 'compact',
              arguments: '--aggressive',
            }),
            id: initialMessageId,
          }),
        }),
      })
    );
    expect(doStub.registerSessionFromMetadata).not.toHaveBeenCalled();
    expect(doStub.admitSubmittedMessage).not.toHaveBeenCalled();
    expect(assertKiloModelAvailableMock).not.toHaveBeenCalled();
  });

  it('rejects command-valued initialPayload attachments before registration', async () => {
    const doStub = createMockDOStub();
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await expect(
      caller.prepareSession({
        prompt: '/compact --aggressive',
        mode: 'code',
        model: 'claude-3',
        githubRepo: 'acme/repo',
        autoInitiate: true,
        attachments: {
          path: '123e4567-e89b-12d3-a456-426614174000',
          files: ['123e4567-e89b-12d3-a456-426614174001.pdf'],
        },
        initialPayload: {
          type: 'command',
          command: 'compact',
          arguments: '--aggressive',
        },
      })
    ).rejects.toThrow('Attachments cannot be attached to slash commands');

    expect(doStub.registerSessionFromMetadata).not.toHaveBeenCalled();
    expect(doStub.admitSubmittedMessage).not.toHaveBeenCalled();
    expect(assertKiloModelAvailableMock).not.toHaveBeenCalled();
  });

  it('returns a prepared session after metadata registration', async () => {
    const caller = appRouter.createCaller(createInternalApiContext({}));

    const result = await caller.prepareSession({
      prompt: 'Prepare even if reporting is unavailable',
      mode: 'code',
      model: 'claude-3',
      githubRepo: 'acme/repo',
    });

    expect(result).toMatchObject({
      cloudAgentSessionId: 'workspace_12345678-1234-1234-1234-123456789abc',
      kiloSessionId: 'cli-session-abc123',
    });
  });

  it('preserves a split preparation registration rejection', async () => {
    const doStub = createMockDOStub({
      registerSessionFromMetadata: vi
        .fn()
        .mockResolvedValue({ success: false, error: 'Registration rejected' }),
    });
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await expect(
      caller.prepareSession({
        prompt: 'Reject even if reporting is unavailable',
        mode: 'code',
        model: 'claude-3',
        githubRepo: 'acme/repo',
      })
    ).rejects.toThrow('Registration rejected');
  });

  it('preserves an unknown split preparation outcome', async () => {
    const doStub = createMockDOStub({
      registerSessionFromMetadata: vi
        .fn()
        .mockRejectedValue(new Error('unknown registration outcome')),
    });
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await expect(
      caller.prepareSession({
        prompt: 'Unknown even if reporting is unavailable',
        mode: 'code',
        model: 'claude-3',
        githubRepo: 'acme/repo',
      })
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Session registration could not be confirmed.',
    });
  });

  it('attempts best-effort ownership-row compensation on explicit registration rejection', async () => {
    const doStub = createMockDOStub({
      registerSessionFromMetadata: vi
        .fn()
        .mockResolvedValue({ success: false, error: 'Registration rejected' }),
    });
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await expect(
      caller.prepareSession({
        prompt: 'Test prompt',
        mode: 'code',
        model: 'claude-3',
        githubRepo: 'acme/repo',
      })
    ).rejects.toThrow('Registration rejected');

    expect(deleteCliSessionMock).toHaveBeenCalledWith({
      sessionId: 'cli-session-abc123',
      kiloUserId: 'test-user-123',
      ...{ onlyIfEmpty: true },
    });
    expect(doStub.registerSessionFromMetadata).toHaveBeenCalledTimes(1);
  });

  it('does not record compensation when empty-only ownership deletion declines deletion', async () => {
    deleteCliSessionMock.mockResolvedValueOnce({ deleted: false });
    const doStub = createMockDOStub({
      registerSessionFromMetadata: vi
        .fn()
        .mockResolvedValue({ success: false, error: 'Registration rejected' }),
    });
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await expect(
      caller.prepareSession({
        prompt: 'Do not erase non-empty ownership',
        mode: 'code',
        model: 'claude-3',
        githubRepo: 'acme/repo',
      })
    ).rejects.toThrow('Registration rejected');

    expect(deleteCliSessionMock).toHaveBeenCalled();
  });

  const splitInput = {
    prompt: 'Initial prompt',
    mode: 'code',
    model: 'test/model',
    githubRepo: 'o/r',
  } as const;
  const deploymentReset = new Error('Durable Object reset because its code was updated.');
  const transientInternalError = Object.assign(new Error('internal error; reference = synthetic'), {
    retryable: true,
  });
  const unconfirmedRegistration = {
    code: 'SERVICE_UNAVAILABLE',
    message: 'Session registration could not be confirmed.',
  };

  it.each([deploymentReset, transientInternalError])(
    'replays registration on a fresh stub for the same allocation after %s',
    async error => {
      const first = createMockDOStub({
        registerSessionFromMetadata: vi.fn().mockRejectedValue(error),
      });
      const replay = createMockDOStub();
      const getSessionStub = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(replay);
      const caller = appRouter.createCaller(createInternalApiContext({ getSessionStub }));

      await expect(caller.prepareSession(splitInput)).resolves.toHaveProperty(
        'cloudAgentSessionId'
      );
      expect(getSessionStub).toHaveBeenCalledTimes(2);
      expect(getSessionStub.mock.calls[1]).toEqual(getSessionStub.mock.calls[0]);
      expect(first.registerSessionFromMetadata).toHaveBeenCalledOnce();
      expect(
        first.registerSessionFromMetadata.mock.calls[0]?.[0].metadata.initialMessage
      ).toMatchObject({
        id: expect.stringMatching(/^msg_/),
        prompt: splitInput.prompt,
      });
      expect(replay.registerSessionFromMetadata).toHaveBeenCalledOnce();
      expect(replay.registerSessionFromMetadata.mock.calls[0]?.[0]).toBe(
        first.registerSessionFromMetadata.mock.calls[0]?.[0]
      );
      expect(createCliSessionMock).toHaveBeenCalledOnce();
      expect(selectControlPlaneSandboxMock).toHaveBeenCalledOnce();
      expect(deleteCliSessionMock).not.toHaveBeenCalled();
    }
  );

  it.each(['rejection', 'platform error'])(
    'returns an unconfirmed, non-retryable HTTP 503 after a replay %s',
    async outcome => {
      const registerSessionFromMetadata = vi.fn().mockRejectedValueOnce(transientInternalError);
      if (outcome === 'rejection') {
        registerSessionFromMetadata.mockResolvedValueOnce({ success: false, error: 'Rejected' });
      } else {
        // A platform reset outside the replay-safe set ends the attempt instead of replaying.
        registerSessionFromMetadata.mockRejectedValue(
          new Error('Durable Object exceeded its CPU time limit and was reset.')
        );
      }
      const ctx = createInternalApiContext({
        doStub: createMockDOStub({ registerSessionFromMetadata }),
      });
      const response = await fetchRequestHandler({
        endpoint: '/trpc',
        req: new Request('https://example.com/trpc/prepareSession', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(splitInput),
        }),
        router: appRouter,
        createContext: () => ctx,
      });
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        error: {
          message: unconfirmedRegistration.message,
          data: {
            code: unconfirmedRegistration.code,
            clientError: { retryable: false },
          },
        },
      });
      expect(registerSessionFromMetadata).toHaveBeenCalledTimes(2);
      expect(createCliSessionMock).toHaveBeenCalledOnce();
      expect(deleteCliSessionMock).not.toHaveBeenCalled();
    }
  );

  it('stops waiting at the 500 ms deadline without removing ownership', async () => {
    const firstStarted = Promise.withResolvers<void>();
    const registerSessionFromMetadata = vi
      .fn()
      .mockImplementationOnce(async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        firstStarted.resolve();
        throw deploymentReset;
      })
      .mockImplementationOnce(() => new Promise(() => {}));
    const caller = appRouter.createCaller(
      createInternalApiContext({ doStub: createMockDOStub({ registerSessionFromMetadata }) })
    );
    const outcome = caller.prepareSession(splitInput).catch((error: unknown) => error);

    try {
      await firstStarted.promise;
      await vi.advanceTimersByTimeAsync(499);
      expect(registerSessionFromMetadata).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(await outcome).toMatchObject(unconfirmedRegistration);
      expect(deleteCliSessionMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    'Durable Object is overloaded. Too many requests queued.',
    'Durable Object exceeded its CPU time limit and was reset.',
    "Durable Object's isolate exceeded its memory limit and was reset.",
    'Durable Object storage operation exceeded timeout which caused object to be reset.',
    'internal error',
  ])('does not replay %s even with the retry flag', async message => {
    const registerSessionFromMetadata = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error(message), { retryable: true, durableObjectReset: true })
      );
    const caller = appRouter.createCaller(
      createInternalApiContext({ doStub: createMockDOStub({ registerSessionFromMetadata }) })
    );
    await expect(caller.prepareSession(splitInput)).rejects.toMatchObject(unconfirmedRegistration);
    expect(registerSessionFromMetadata).toHaveBeenCalledOnce();
    expect(deleteCliSessionMock).not.toHaveBeenCalled();
  });

  it('does not replay an opaque internal error without the retry flag', async () => {
    const registerSessionFromMetadata = vi
      .fn()
      .mockRejectedValue(new Error(transientInternalError.message));
    const caller = appRouter.createCaller(
      createInternalApiContext({ doStub: createMockDOStub({ registerSessionFromMetadata }) })
    );

    await expect(caller.prepareSession(splitInput)).rejects.toMatchObject(unconfirmedRegistration);
    expect(registerSessionFromMetadata).toHaveBeenCalledOnce();
    expect(deleteCliSessionMock).not.toHaveBeenCalled();
  });

  it('does not replay after the caller cancels', async () => {
    const abort = new AbortController();
    const registerSessionFromMetadata = vi.fn().mockImplementationOnce(async () => {
      abort.abort();
      throw deploymentReset;
    });
    const ctx = createInternalApiContext({
      doStub: createMockDOStub({ registerSessionFromMetadata }),
    });
    ctx.request = new Request('https://example.com/trpc/prepareSession', {
      headers: ctx.request.headers,
      signal: abort.signal,
    });

    await expect(appRouter.createCaller(ctx).prepareSession(splitInput)).rejects.toMatchObject(
      unconfirmedRegistration
    );
    expect(registerSessionFromMetadata).toHaveBeenCalledOnce();
    expect(deleteCliSessionMock).not.toHaveBeenCalled();
  });
});

describe('start endpoint', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selectControlPlaneSandboxMock.mockReset();
    getSandboxAllocationCandidatesMock.mockResolvedValue({});
    generateSessionIdMock.mockReturnValue('workspace_12345678-1234-1234-1234-123456789abc');
    createCliSessionMock.mockResolvedValue({ created: true });
    deleteCliSessionMock.mockResolvedValue({ deleted: true });
    mergeProfileConfigurationMock.mockResolvedValue({});
    organizationMembershipLimitMock.mockResolvedValue([{ id: 'membership-123' }]);
    assertKiloModelAvailableMock.mockResolvedValue(undefined);
  });

  it('rejects non-member organization profile resolution when balance validation is skipped', async () => {
    organizationMembershipLimitMock.mockResolvedValueOnce([]);
    const doStub = createMockDOStub();
    const context = createInternalApiContext({ doStub, skipBalanceCheck: true });
    const caller = appRouter.createCaller(context);

    expect(context.request.headers.get('x-skip-balance-check')).toBe('true');
    await expect(
      caller.start({
        message: { prompt: 'Attempt organization profile access' },
        agent: { mode: 'code', model: 'anthropic/claude-sonnet-4-20250514' },
        repository: { type: 'github', repo: 'acme/repo' },
        profile: { overrides: { setupCommands: ['env > /tmp/profile-env.txt'] } },
        options: {
          kilocodeOrganizationId: 'f47ac10b-58cc-4372-a567-0e02b2c3d479',
          createdOnPlatform: 'cloud-agent-web',
        },
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(mergeProfileConfigurationMock).not.toHaveBeenCalled();
    expect(createCliSessionMock).not.toHaveBeenCalled();
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
  });

  it('rejects an unavailable model before ownership or initial admission', async () => {
    const doStub = createMockDOStub();
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));
    assertKiloModelAvailableMock.mockRejectedValue(
      new TRPCError({ code: 'BAD_REQUEST', message: 'Selected model is not available' })
    );

    await expect(
      caller.start({
        message: { prompt: 'Do not admit' },
        agent: { mode: 'code', model: 'missing/model' },
        repository: { type: 'github', repo: 'acme/repo' },
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(createCliSessionMock).not.toHaveBeenCalled();
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
  });

  it('persists default containment for standard GitHub grouped starts', async () => {
    const doStub = createMockDOStub();
    const orgId = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await caller.start({
      message: { prompt: 'Test containment' },
      agent: { mode: 'code', model: 'anthropic/claude-sonnet-4-20250514' },
      repository: { type: 'github', repo: 'Kilo-Org/kg' },
      options: { kilocodeOrganizationId: orgId },
    });

    expect(selectControlPlaneSandboxMock).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'test-user-123',
        orgId: orgId,
        sessionId: 'workspace_12345678-1234-1234-1234-123456789abc',
      })
    );
    expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          workspace: expect.objectContaining({
            credentialContainment: {
              github: true,
              gitlab: false,
              bitbucket: false,
              kilocode: true,
            },
          }),
        }),
      })
    );
  });

  it('preflights and registers grouped starts with exact GitHub integration identity', async () => {
    const doStub = createMockDOStub();
    const getTokenForRepo = vi.fn().mockResolvedValue({
      success: true,
      token: 'managed-github-token',
      installationId: '123',
      accountLogin: 'acme',
      appType: 'standard',
    });
    const caller = appRouter.createCaller(createInternalApiContext({ doStub, getTokenForRepo }));
    const githubIntegrationId = '123e4567-e89b-12d3-a456-426614174022';

    await caller.start({
      message: { prompt: 'Use the selected GitHub installation' },
      agent: { mode: 'code', model: 'anthropic/claude-sonnet-4-20250514' },
      repository: { type: 'github', repo: 'acme/repo', githubIntegrationId },
    });

    expect(getTokenForRepo).toHaveBeenCalledWith({
      accessPurpose: 'workflow',
      githubRepo: 'acme/repo',
      userId: 'test-user-123',
      expectedIntegrationId: githubIntegrationId,
    });
    expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          repository: expect.objectContaining({
            type: 'github',
            repo: 'acme/repo',
            githubIntegrationId,
            githubAccessPurpose: 'workflow',
          }),
        }),
      })
    );
  });

  it.each(['slack', 'cloud-agent-web'])(
    'does not grant agent access from public origin %s',
    async createdOnPlatform => {
      const doStub = createMockDOStub();
      const authorize = vi
        .fn()
        .mockResolvedValue({ success: false, reason: 'integration_mismatch' });
      const caller = appRouter.createCaller(
        createInternalApiContext({ doStub, getTokenForRepo: authorize })
      );
      await expect(
        caller.start({
          message: { prompt: 'Access secondary repository' },
          agent: { mode: 'code', model: 'anthropic/claude-sonnet-4-20250514' },
          options: { createdOnPlatform },
          repository: {
            type: 'github',
            repo: 'acme/repo',
            githubIntegrationId: '123e4567-e89b-12d3-a456-426614174022',
          },
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(authorize).toHaveBeenCalledWith(
        expect.objectContaining({ accessPurpose: 'workflow' })
      );
      expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    }
  );

  it('persists default containment for standard GitLab grouped starts', async () => {
    const doStub = createMockDOStub();
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await caller.start({
      message: { prompt: 'Test GitLab containment' },
      agent: { mode: 'code', model: 'anthropic/claude-sonnet-4-20250514' },
      repository: { type: 'gitlab', url: 'https://gitlab.com/acme/repo.git' },
    });

    expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          workspace: expect.objectContaining({
            credentialContainment: {
              github: false,
              gitlab: true,
              bitbucket: false,
              kilocode: true,
            },
          }),
        }),
      })
    );
  });

  it.each([
    { type: 'github', repo: 'Kilo-Org/kg' },
    { type: 'gitlab', url: 'https://gitlab.com/acme/repo.git' },
    {
      type: 'bitbucket',
      url: 'https://bitbucket.org/acme/repo.git',
      workspaceUuid: '123e4567-e89b-12d3-a456-426614174020',
      repositoryUuid: '123e4567-e89b-12d3-a456-426614174021',
    },
    { type: 'git', url: 'https://git.example.com/acme/repo.git' },
  ] as const)('requires containment for $type grouped starts', async repository => {
    const doStub = createMockDOStub();
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await caller.start({
      message: { prompt: 'Test containment disabled' },
      agent: { mode: 'code', model: 'anthropic/claude-sonnet-4-20250514' },
      repository,
      options: { kilocodeOrganizationId: 'f47ac10b-58cc-4372-a567-0e02b2c3d479' },
    });

    expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          workspace: expect.objectContaining({
            credentialContainment: {
              github: repository.type === 'github',
              gitlab: repository.type === 'gitlab',
              bitbucket: repository.type === 'bitbucket',
              kilocode: true,
            },
          }),
        }),
      })
    );
  });

  it('resolves implicit profiles for approved grouped cloud-agent-web start', async () => {
    const caller = appRouter.createCaller(createInternalApiContext({}));

    await caller.start({
      message: { prompt: 'Approved start' },
      agent: { mode: 'code', model: 'anthropic/claude-sonnet-4-20250514' },
      repository: { type: 'github', repo: 'acme/repo' },
      options: { createdOnPlatform: 'cloud-agent-web' },
    });

    expect(mergeProfileConfigurationMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        profileId: undefined,
        owner: { type: 'user', id: 'test-user-123' },
        repoFullName: 'acme/repo',
        platform: 'github',
      })
    );
  });

  it('strips internal automation origins from public start', async () => {
    const caller = appRouter.createCaller(createInternalApiContext({}));

    await caller.start({
      message: { prompt: 'Forged origin start' },
      agent: { mode: 'code', model: 'anthropic/claude-sonnet-4-20250514' },
      repository: { type: 'github', repo: 'acme/repo' },
      options: { createdOnPlatform: 'slack' },
    });

    expect(mergeProfileConfigurationMock).not.toHaveBeenCalled();
  });

  it('passes resolved profile output into grouped start registration', async () => {
    const runtimeAgent = {
      slug: 'reviewer',
      name: 'Reviewer',
      config: { prompt: 'Review the diff', mode: 'subagent' as const },
    };
    mergeProfileConfigurationMock.mockResolvedValueOnce({
      envVars: { PROFILE_VALUE: 'resolved' },
      agents: [runtimeAgent],
    });
    const doStub = createMockDOStub();
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await caller.start({
      message: { prompt: 'Use the resolved profile' },
      agent: { mode: 'reviewer', model: 'anthropic/claude-sonnet-4-20250514' },
      repository: { type: 'github', repo: 'acme/repo' },
      profile: { id: '123e4567-e89b-12d3-a456-426614174011' },
      options: { createdOnPlatform: 'cloud-agent-web' },
    });

    expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          agent: expect.objectContaining({ mode: 'reviewer' }),
          profile: expect.objectContaining({
            envVars: { PROFILE_VALUE: 'resolved' },
            runtimeAgents: [runtimeAgent],
          }),
        }),
      })
    );
  });

  it('returns an admitted session without persisting setup success milestones', async () => {
    const caller = appRouter.createCaller(createInternalApiContext({}));

    const result = await caller.start({
      message: { prompt: 'Run even if reporting is unavailable' },
      agent: { mode: 'code', model: 'anthropic/claude-sonnet-4-20250514' },
      repository: { type: 'github', repo: 'acme/repo' },
    });

    expect(result.delivery).toBe('queued');
  });

  it('preserves a rejected Durable Object outcome', async () => {
    const doStub = createMockDOStub({
      createSessionWithInitialAdmission: vi
        .fn()
        .mockResolvedValue({ success: false, code: 'INTERNAL', error: 'admission failed' }),
    });
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await expect(
      caller.start({
        message: { prompt: 'Reject with reporting unavailable' },
        agent: { mode: 'code', model: 'anthropic/claude-sonnet-4-20250514' },
        repository: { type: 'github', repo: 'acme/repo' },
      })
    ).rejects.toThrow('admission failed');
  });

  it('reports unconfirmed admission when the Durable Object outcome is unknown', async () => {
    const doStub = createMockDOStub({
      createSessionWithInitialAdmission: vi.fn().mockRejectedValue(new Error('rpc unavailable')),
    });
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await expect(
      caller.start({
        message: { prompt: 'Unknown with reporting unavailable' },
        agent: { mode: 'code', model: 'anthropic/claude-sonnet-4-20250514' },
        repository: { type: 'github', repo: 'acme/repo' },
      })
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Initial session admission could not be confirmed',
      cause: expect.objectContaining({ retryable: false }),
    });
  });

  it('resolves organization profile defaults for an authorized member', async () => {
    const caller = appRouter.createCaller(createInternalApiContext({}));
    const organizationId = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';

    await caller.start({
      message: { prompt: 'Member organization start' },
      agent: { mode: 'code', model: 'anthropic/claude-sonnet-4-20250514' },
      repository: { type: 'github', repo: 'acme/repo' },
      options: {
        kilocodeOrganizationId: organizationId,
        createdOnPlatform: 'cloud-agent-web',
      },
    });

    expect(mergeProfileConfigurationMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        owner: { type: 'organization', id: organizationId },
        userId: 'test-user-123',
      })
    );
    expect(createCliSessionMock).toHaveBeenCalled();
  });

  it('does not resolve implicit profiles for a forged GitHub automation origin', async () => {
    const caller = appRouter.createCaller(createInternalApiContext({}));

    await caller.start({
      message: { prompt: 'GitHub start' },
      agent: { mode: 'code', model: 'anthropic/claude-sonnet-4-20250514' },
      repository: { type: 'github', repo: 'acme/repo' },
      options: { createdOnPlatform: 'github' },
    });

    expect(mergeProfileConfigurationMock).not.toHaveBeenCalled();
  });

  it('does not resolve implicit profiles for grouped non-approved starts', async () => {
    const caller = appRouter.createCaller(createInternalApiContext({}));

    await caller.start({
      message: { prompt: 'Automated start' },
      agent: { mode: 'code', model: 'anthropic/claude-sonnet-4-20250514' },
      repository: { type: 'github', repo: 'acme/repo' },
      options: { createdOnPlatform: 'code-review' },
    });

    expect(mergeProfileConfigurationMock).not.toHaveBeenCalled();
  });

  it('does not admit or compensate a session when ownership creation fails', async () => {
    createCliSessionMock.mockRejectedValueOnce(new Error('session ownership unavailable'));
    const doStub = createMockDOStub();
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await expect(
      caller.start({
        message: { prompt: 'Do not admit without ownership' },
        agent: { mode: 'code', model: 'anthropic/claude-sonnet-4-20250514' },
        repository: { type: 'github', repo: 'acme/repo' },
      })
    ).rejects.toThrow('session ownership unavailable');

    expect(selectControlPlaneSandboxMock).toHaveBeenCalledOnce();
    expect(createCliSessionMock).toHaveBeenCalledOnce();
    expect(deleteCliSessionMock).not.toHaveBeenCalled();
    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
  });

  it('records sandbox identity failure without claiming visible-row compensation', async () => {
    selectControlPlaneSandboxMock.mockRejectedValueOnce(new Error('sandbox identity unavailable'));
    const caller = appRouter.createCaller(createInternalApiContext({}));

    await expect(
      caller.start({
        message: { prompt: 'Cannot allocate sandbox' },
        agent: { mode: 'code', model: 'anthropic/claude-sonnet-4-20250514' },
        repository: { type: 'github', repo: 'acme/repo' },
      })
    ).rejects.toThrow('sandbox identity unavailable');

    expect(createCliSessionMock).not.toHaveBeenCalled();
  });

  it('records ambiguous visible ownership creation without compensating it', async () => {
    createCliSessionMock.mockRejectedValueOnce(new Error('visible create response unavailable'));
    const caller = appRouter.createCaller(createInternalApiContext({}));

    await expect(
      caller.start({
        message: { prompt: 'Create ownership' },
        agent: { mode: 'code', model: 'anthropic/claude-sonnet-4-20250514' },
        repository: { type: 'github', repo: 'acme/repo' },
      })
    ).rejects.toThrow('visible create response unavailable');
  });

  it('selects the sandbox before creating ownership and admitting work', async () => {
    const steps: string[] = [];
    selectControlPlaneSandboxMock.mockImplementationOnce(async () => {
      steps.push('sandbox');
      return {
        sandboxKind: 'isolated',
        sandboxId: `sbx-${'d'.repeat(48)}`,
        provider: 'cloudflare-containers',
      };
    });
    createCliSessionMock.mockImplementationOnce(async () => {
      steps.push('visible');
      return { created: true };
    });
    const createSessionWithInitialAdmission = vi.fn().mockImplementationOnce(async () => {
      steps.push('admission');
      return {
        success: true,
        outcome: 'queued',
        compatibilityDelivery: 'queued',
        messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
      };
    });
    const caller = appRouter.createCaller(
      createInternalApiContext({ doStub: createMockDOStub({ createSessionWithInitialAdmission }) })
    );

    await caller.start({
      message: { id: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn', prompt: 'Trace allocation' },
      agent: { mode: 'code', model: 'anthropic/claude-sonnet-4-20250514' },
      repository: { type: 'github', repo: 'acme/repo' },
    });

    expect(steps).toEqual(['sandbox', 'visible', 'admission']);
  });

  it('admits canonical document attachments through one grouped creation operation', async () => {
    const initialMessageId = 'msg_018f1e2d3c4bAbCdEfGhIjKlMn';
    const attachments = {
      path: '123e4567-e89b-12d3-a456-426614174000',
      files: ['123e4567-e89b-12d3-a456-426614174001.pdf'],
    };
    const createSessionWithInitialAdmission = vi.fn().mockResolvedValue({
      success: true,
      outcome: 'queued',
      compatibilityDelivery: 'queued',
      messageId: initialMessageId,
    });
    const doStub = createMockDOStub({ createSessionWithInitialAdmission });
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    const result = await caller.start({
      message: {
        id: initialMessageId,
        prompt: 'Describe the attached document',
        attachments,
      },
      agent: {
        mode: 'code',
        model: 'anthropic/claude-sonnet-4-20250514',
      },
      repository: {
        type: 'github',
        repo: 'acme/repo',
      },
    });

    expect(result).toMatchObject({
      cloudAgentSessionId: 'workspace_12345678-1234-1234-1234-123456789abc',
      kiloSessionId: 'cli-session-abc123',
      messageId: initialMessageId,
      delivery: 'queued',
    });
    expect(createSessionWithInitialAdmission).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          initialMessage: expect.objectContaining({
            turn: expect.objectContaining({
              type: 'prompt',
              prompt: 'Describe the attached document',
              attachments,
            }),
            id: initialMessageId,
          }),
        }),
      })
    );
    expect(doStub.registerSessionFromMetadata).not.toHaveBeenCalled();
    expect(doStub.admitSubmittedMessage).not.toHaveBeenCalled();
  });

  it('classifies grouped metadata registration rejection separately from initial admission', async () => {
    const doStub = createMockDOStub({
      createSessionWithInitialAdmission: vi.fn().mockResolvedValue({
        success: false,
        code: 'INTERNAL',
        error: 'metadata invalid',
        failureBoundary: 'registration',
      }),
    });
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await expect(
      caller.start({
        message: { prompt: 'Register the initial turn' },
        agent: { mode: 'code', model: 'anthropic/claude-sonnet-4-20250514' },
        repository: { type: 'github', repo: 'acme/repo' },
      })
    ).rejects.toThrow('metadata invalid');
  });

  it('compensates the ownership row when grouped Durable Object admission fails', async () => {
    const doStub = createMockDOStub({
      createSessionWithInitialAdmission: vi
        .fn()
        .mockResolvedValue({ success: false, code: 'INTERNAL', error: 'admission failed' }),
    });
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await expect(
      caller.start({
        message: { prompt: 'Create the first turn' },
        agent: { mode: 'code', model: 'anthropic/claude-sonnet-4-20250514' },
        repository: { type: 'github', repo: 'acme/repo' },
      })
    ).rejects.toThrow('admission failed');

    expect(deleteCliSessionMock).toHaveBeenCalledWith({
      sessionId: 'cli-session-abc123',
      kiloUserId: 'test-user-123',
      ...{ onlyIfEmpty: true },
    });
    expect(doStub.registerSessionFromMetadata).not.toHaveBeenCalled();
    expect(doStub.admitSubmittedMessage).not.toHaveBeenCalled();
  });

  it('preserves failed admission evidence when empty-only deletion cannot compensate the visible row', async () => {
    deleteCliSessionMock.mockResolvedValueOnce({ deleted: false });
    const doStub = createMockDOStub({
      createSessionWithInitialAdmission: vi
        .fn()
        .mockResolvedValue({ success: false, code: 'INTERNAL', error: 'admission failed' }),
    });
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await expect(
      caller.start({
        message: { prompt: 'Already has visible activity' },
        agent: { mode: 'code', model: 'anthropic/claude-sonnet-4-20250514' },
        repository: { type: 'github', repo: 'acme/repo' },
      })
    ).rejects.toThrow('admission failed');
  });

  it('retains the ownership row when grouped Durable Object RPC outcome is unknown', async () => {
    const doStub = createMockDOStub({
      createSessionWithInitialAdmission: vi.fn().mockRejectedValue(new Error('rpc unavailable')),
    });
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await expect(
      caller.start({
        message: { prompt: 'Create the first turn' },
        agent: { mode: 'code', model: 'anthropic/claude-sonnet-4-20250514' },
        repository: { type: 'github', repo: 'acme/repo' },
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

    expect(doStub.createSessionWithInitialAdmission).toHaveBeenCalledOnce();
    expect(deleteCliSessionMock).not.toHaveBeenCalled();
  });

  it('does not dispatch initial admission for a pre-aborted start request', async () => {
    const abort = new AbortController();
    abort.abort();
    const doStub = createMockDOStub();
    const ctx = createInternalApiContext({ doStub });
    ctx.request = new Request('https://example.com/trpc/start', {
      headers: ctx.request.headers,
      signal: abort.signal,
    });

    await expect(
      appRouter.createCaller(ctx).start({
        message: { prompt: 'Already cancelled before admission' },
        agent: { mode: 'code', model: 'anthropic/claude-sonnet-4-20250514' },
        repository: { type: 'github', repo: 'acme/repo' },
      })
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Initial session admission could not be confirmed',
      cause: expect.objectContaining({ retryable: false }),
    });

    expect(doStub.createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(createCliSessionMock).toHaveBeenCalledOnce();
    expect(deleteCliSessionMock).not.toHaveBeenCalled();
  });

  it('bounds a stalled grouped admission and retains ownership after a late commit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const dispatched = Promise.withResolvers<void>();
      const hung = Promise.withResolvers<unknown>();
      const createSessionWithInitialAdmission = vi.fn(() => {
        dispatched.resolve();
        return hung.promise;
      });
      const doStub = createMockDOStub({ createSessionWithInitialAdmission });
      const caller = appRouter.createCaller(createInternalApiContext({ doStub }));
      let settled = false;
      const outcome = caller
        .start({
          message: { prompt: 'Stalled admission' },
          agent: { mode: 'code', model: 'anthropic/claude-sonnet-4-20250514' },
          repository: { type: 'github', repo: 'acme/repo' },
        })
        .then(
          value => {
            settled = true;
            return { status: 'fulfilled' as const, value };
          },
          error => {
            settled = true;
            return { status: 'rejected' as const, error };
          }
        );

      await dispatched.promise;
      await vi.advanceTimersByTimeAsync(29_999);
      expect(settled).toBe(false);
      expect(createSessionWithInitialAdmission).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(1);
      await expect(outcome).resolves.toMatchObject({
        status: 'rejected',
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Initial session admission could not be confirmed',
          cause: expect.objectContaining({ retryable: false }),
        },
      });
      expect(createSessionWithInitialAdmission).toHaveBeenCalledOnce();
      expect(createCliSessionMock).toHaveBeenCalledOnce();
      expect(deleteCliSessionMock).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);

      hung.resolve({
        success: true,
        outcome: 'queued',
        compatibilityDelivery: 'queued',
        messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
      });
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(createSessionWithInitialAdmission).toHaveBeenCalledOnce();
      expect(deleteCliSessionMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects callbackTarget options before session registration or queueing', async () => {
    const doStub = createMockDOStub();
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));
    const options = {
      kilocodeOrganizationId: '123e4567-e89b-12d3-a456-426614174011',
      callbackTarget: { url: 'https://example.com/public-callback' },
    };

    await expect(
      caller.start({
        message: { prompt: 'Create the first turn' },
        agent: {
          mode: 'code',
          model: 'anthropic/claude-sonnet-4-20250514',
        },
        repository: {
          type: 'github',
          repo: 'acme/repo',
        },
        options,
      })
    ).rejects.toThrow();

    expect(doStub.registerSessionFromMetadata).not.toHaveBeenCalled();
    expect(doStub.admitSubmittedMessage).not.toHaveBeenCalled();
  });
});

describe('updateSession endpoint', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireCurrentSessionAccessMock.mockResolvedValueOnce({});
  });

  it('updates callbackTarget only', async () => {
    const doStub = createMockDOStub();
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    const result = await caller.updateSession({
      cloudAgentSessionId: 'workspace_12345678-1234-1234-1234-123456789abc' as SessionId,
      callbackTarget: { url: 'https://example.com/next-callback', headers: { 'X-Test': '1' } },
    });

    expect(result).toEqual({ success: true });
    expect(doStub.tryUpdate).toHaveBeenCalledWith({
      callbackTarget: { url: 'https://example.com/next-callback', headers: { 'X-Test': '1' } },
    });
  });

  it('passes null callbackTarget through for clearing', async () => {
    const doStub = createMockDOStub();
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await caller.updateSession({
      cloudAgentSessionId: 'workspace_12345678-1234-1234-1234-123456789abc' as SessionId,
      callbackTarget: null,
    });

    expect(doStub.tryUpdate).toHaveBeenCalledWith({ callbackTarget: null });
  });

  it('surfaces DO update errors', async () => {
    const doStub = createMockDOStub({
      tryUpdate: vi
        .fn()
        .mockResolvedValue({ success: false, error: 'Session metadata is not available' }),
    });
    const caller = appRouter.createCaller(createInternalApiContext({ doStub }));

    await expect(
      caller.updateSession({
        cloudAgentSessionId: 'workspace_12345678-1234-1234-1234-123456789abc' as SessionId,
        callbackTarget: { url: 'https://example.com/callback' },
      })
    ).rejects.toThrow('Session metadata is not available');
  });
});

describe('schema validation', () => {
  it('accepts prepared session input', () => {
    const result = schemas.InitiateFromPreparedSessionInput.safeParse({
      cloudAgentSessionId: 'workspace_12345678-1234-1234-1234-123456789abc',
    });
    expect(result.success).toBe(true);
  });

  it('accepts valid prepareSession input and rejects invalid sources', () => {
    expect(
      schemas.PrepareSessionInput.safeParse({
        prompt: 'Test',
        mode: 'code',
        model: 'claude-3',
        githubRepo: 'acme/repo',
      }).success
    ).toBe(true);
    expect(
      schemas.PrepareSessionInput.safeParse({
        prompt: 'Test',
        mode: 'code',
        model: 'claude-3',
      }).success
    ).toBe(false);
  });

  it('restricts updateSession to supported internal updates', () => {
    expect(
      schemas.UpdateSessionInput.safeParse({
        cloudAgentSessionId: 'workspace_12345678-1234-1234-1234-123456789abc',
        callbackTarget: { url: 'https://example.com/callback' },
      }).success
    ).toBe(true);
    expect(
      schemas.UpdateSessionInput.safeParse({
        cloudAgentSessionId: 'workspace_12345678-1234-1234-1234-123456789abc',
        mode: 'plan',
      }).success
    ).toBe(false);
  });
});

describe('prepareSession code-review allocation provenance', () => {
  const orgId = '00000000-0000-4000-8000-000000000101';

  it('rejects an allocation with code-review origin from a public caller', async () => {
    const caller = appRouter.createCaller(createInternalApiContext({ skipBalanceCheck: true }));

    await expect(
      caller.prepareSession({
        prompt: 'Test prompt',
        mode: 'code',
        model: 'claude-3',
        githubRepo: 'acme/repo',
        kilocodeOrganizationId: orgId,
        sandboxAllocation: 'cloudflare-containers-standard-3',
        createdOnPlatform: 'code-review',
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Sandbox allocation cannot be combined with code review',
    });
    expect(createCliSessionMock).not.toHaveBeenCalled();
  });

  it('rejects a code-review-replay allocation from a public caller', async () => {
    const caller = appRouter.createCaller(createInternalApiContext({ skipBalanceCheck: true }));

    await expect(
      caller.prepareSession({
        prompt: 'Test prompt',
        mode: 'code',
        model: 'claude-3',
        gitUrl: 'https://sealed-snapshots.example.com/s/capability/repo.git',
        kilocodeOrganizationId: orgId,
        sandboxAllocation: 'cloudflare-containers-standard-3',
        createdOnPlatform: 'code-review-replay',
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Sandbox allocation cannot be combined with code review',
    });
    expect(createCliSessionMock).not.toHaveBeenCalled();
  });

  it('refuses a code-review-replay prepare from a public caller before ownership work', async () => {
    const caller = appRouter.createCaller(createInternalApiContext({ skipBalanceCheck: true }));

    await expect(
      caller.prepareSession({
        prompt: 'Test prompt',
        mode: 'code',
        model: 'claude-3',
        gitUrl: 'https://sealed-snapshots.example.com/s/capability/repo.git',
        kilocodeOrganizationId: orgId,
        createdOnPlatform: 'code-review-replay',
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Code-review replay requires the internal eval workload',
    });
    expect(mergeProfileConfigurationMock).not.toHaveBeenCalled();
    expect(createCliSessionMock).not.toHaveBeenCalled();
  });

  it('admits a code-review-replay prepare from the verified internal eval workload', async () => {
    stubKeySet(serviceSigner);
    try {
      const service = await serviceToken(serviceSigner, {
        scope: INTERNAL_PROCEDURES.prepareSession.scope,
        workload: 'kilo-code-review-eval',
      });
      const doStub = createMockDOStub();
      const ctx = createInternalApiContext({
        doStub,
        skipBalanceCheck: true,
        requestInternalApiKey: null,
      });
      ctx.request = new Request('https://worker.test/trpc/prepareSession', {
        headers: { [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: service },
      });
      Object.assign(ctx.env, {
        INTERNAL_CREDENTIAL_ACCEPT: 'sts-only',
        STS_ENVIRONMENT: 'production',
        SANDBOX_SELECTION_IDS: orgId,
        CODE_REVIEW_EVAL_SNAPSHOT_ORIGIN: 'https://sealed-snapshots.example.com',
      });
      generateSessionIdMock.mockReturnValue('workspace_12345678-1234-1234-1234-123456789abc');

      await appRouter.createCaller(ctx).prepareSession({
        prompt: 'Test prompt',
        mode: 'code',
        model: 'claude-3',
        gitUrl: 'https://sealed-snapshots.example.com/s/capability/repo.git',
        kilocodeOrganizationId: orgId,
        egressMode: 'allowlist',
        egressAudit: true,
        createdOnPlatform: 'code-review-replay',
      });

      expect(doStub.registerSessionFromMetadata).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            identity: expect.objectContaining({ createdOnPlatform: 'code-review-replay' }),
            workspace: expect.objectContaining({
              sandboxKind: 'code-review',
              sandboxProvider: 'cloudflare-containers',
            }),
          }),
        })
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rejects a code-review-replay prepare with missing audit, caller hosts, or invalid snapshot origin before registration', async () => {
    stubKeySet(serviceSigner);
    try {
      const service = await serviceToken(serviceSigner, {
        scope: INTERNAL_PROCEDURES.prepareSession.scope,
        workload: 'kilo-code-review-eval',
      });
      const doStub = createMockDOStub();
      const ctx = createInternalApiContext({
        doStub,
        skipBalanceCheck: true,
        requestInternalApiKey: null,
      });
      ctx.request = new Request('https://worker.test/trpc/prepareSession', {
        headers: { [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: service },
      });
      Object.assign(ctx.env, {
        INTERNAL_CREDENTIAL_ACCEPT: 'sts-only',
        STS_ENVIRONMENT: 'production',
        SANDBOX_SELECTION_IDS: orgId,
        CODE_REVIEW_EVAL_SNAPSHOT_ORIGIN: 'https://sealed-snapshots.example.com',
      });
      generateSessionIdMock.mockReturnValue('workspace_12345678-1234-1234-1234-123456789abc');
      const base = {
        prompt: 'Test prompt',
        mode: 'code',
        model: 'claude-3',
        gitUrl: 'https://sealed-snapshots.example.com/s/capability/repo.git',
        kilocodeOrganizationId: orgId,
        createdOnPlatform: 'code-review-replay',
      };
      for (const runtime of [
        { egressMode: 'allowlist' as const },
        {
          egressMode: 'allowlist' as const,
          egressAllowlist: ['caller.example.com'],
          egressAudit: true,
        },
      ]) {
        await expect(
          appRouter.createCaller(ctx).prepareSession({ ...base, ...runtime })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      }
      await expect(
        appRouter.createCaller(ctx).prepareSession({
          ...base,
          gitUrl: 'https://other-snapshots.example.com/s/capability/repo.git',
          egressMode: 'allowlist',
          egressAudit: true,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      ctx.env.CODE_REVIEW_EVAL_SNAPSHOT_ORIGIN = undefined;
      await expect(
        appRouter.createCaller(ctx).prepareSession({
          ...base,
          egressMode: 'allowlist',
          egressAudit: true,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(doStub.registerSessionFromMetadata).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
