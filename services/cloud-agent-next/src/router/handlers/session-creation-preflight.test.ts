import type * as CloudAgentProfile from '@kilocode/cloud-agent-profile';
import type * as EnvironmentSecretReadsModule from '../../environment-secret-reads.js';
import type * as OrganizationAdmission from '../../session/organization-admission.js';
import { BALANCE_BYPASS_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import { TRPCError } from '@trpc/server';
import jwt from 'jsonwebtoken';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../../logger.js';
import { serviceToken, stubKeySet, testSigner } from '../../internal-service-auth.test-fixture.js';
import type { SessionCreateRequest } from '../../session/session-requests.js';
import type { TRPCContext } from '../../types.js';

const {
  db,
  mergeProfileConfigurationMock,
  mergeExplicitProfileConfigurationMock,
  getCloudAgentUserSettingsMock,
  loadEnvironmentForSessionMock,
  loadHostedEnvironmentForSessionMock,
  loadSetupRunForSessionMock,
  assertKiloModelAvailableMock,
  assertRepositoryAccessMock,
  assertEnvironmentRepositoriesAccessMock,
  assertOrganizationMembershipMock,
  assertOrganizationAutomationAdmittedMock,
  parentSpawnContextMock,
  parentMetadataMock,
  balanceMock,
  recordEnvironmentSecretReadMock,
} = vi.hoisted(() => ({
  db: { mockedDb: true },
  mergeProfileConfigurationMock: vi.fn(),
  mergeExplicitProfileConfigurationMock: vi.fn(),
  getCloudAgentUserSettingsMock: vi.fn(async () => ({
    builtinAgents: {},
    modelContextLimits: {},
    webSearchPreference: 'default',
    autoGit: { autoCommit: true, autoBranch: true },
  })),
  loadEnvironmentForSessionMock: vi.fn(),
  loadHostedEnvironmentForSessionMock: vi.fn(),
  loadSetupRunForSessionMock: vi.fn(),
  assertKiloModelAvailableMock: vi.fn(),
  assertRepositoryAccessMock: vi.fn(),
  assertEnvironmentRepositoriesAccessMock: vi.fn(),
  assertOrganizationMembershipMock: vi.fn(),
  assertOrganizationAutomationAdmittedMock: vi.fn(),
  parentSpawnContextMock: vi.fn(),
  parentMetadataMock: vi.fn(),
  balanceMock: vi.fn(),
  recordEnvironmentSecretReadMock: vi.fn(),
}));

vi.mock('@kilocode/cloud-agent-profile', async importActual => {
  const actual = await importActual<typeof CloudAgentProfile>();
  return {
    ...actual,
    mergeProfileConfiguration: mergeProfileConfigurationMock,
    mergeExplicitProfileConfiguration: mergeExplicitProfileConfigurationMock,
    getCloudAgentUserSettings: getCloudAgentUserSettingsMock,
    loadEnvironmentForSession: loadEnvironmentForSessionMock,
    loadHostedEnvironmentForSession: loadHostedEnvironmentForSessionMock,
    loadSetupRunForSession: loadSetupRunForSessionMock,
  };
});

vi.mock('../../db/pg.js', () => ({
  getPgDb: vi.fn(() => db),
}));

vi.mock('../../model-validation.js', () => ({
  assertKiloModelAvailable: assertKiloModelAvailableMock,
}));

vi.mock('../../session/validate-repository-access.js', () => ({
  assertRepositoryAccessBeforeSessionCreation: assertRepositoryAccessMock,
  assertEnvironmentRepositoriesAccess: assertEnvironmentRepositoriesAccessMock,
}));

vi.mock('./organization-membership.js', () => ({
  assertOrganizationMembership: assertOrganizationMembershipMock,
}));

vi.mock('../../session/organization-admission.js', async importActual => {
  const actual = await importActual<typeof OrganizationAdmission>();
  return {
    ...actual,
    assertOrganizationAutomationAdmitted: assertOrganizationAutomationAdmittedMock,
  };
});

// The workspace records its policy from the chat that created it; the fake
// derives it from that chat's metadata through the production helper.
vi.mock('../../control-plane/workspace/workspace-stub.js', async () => {
  const { workspaceEgressFromMetadata } = await import('../../cloud-agent-authority.js');
  const { CurrentSessionMetadataSchema } = await import('../../persistence/session-metadata.js');
  return {
    getWorkspaceStub: () => ({
      getSpawnContext: async (authority: unknown) => {
        const context = await parentSpawnContextMock(authority);
        const metadata = await parentMetadataMock();
        return {
          ...context,
          egress: metadata
            ? workspaceEgressFromMetadata(CurrentSessionMetadataSchema.parse(metadata))
            : undefined,
        };
      },
    }),
  };
});
vi.mock('../../balance-validation.js', () => ({ validateBalanceOnly: balanceMock }));
vi.mock('../../environment-secret-reads.js', async importOriginal => ({
  ...(await importOriginal<typeof EnvironmentSecretReadsModule>()),
  recordEnvironmentSecretRead: recordEnvironmentSecretReadMock,
}));

import {
  preflightSessionCreation,
  profileResolutionPolicyForSessionCreateOrigin,
  resolveContinuationMode,
} from './session-creation-preflight.js';

function environmentLoad(
  layer: Record<string, unknown>,
  environmentId: string,
  sandboxAllocation: string | null = null
) {
  return {
    layer,
    sandboxAllocation,
    egressMode: null,
    egressAllowlist: null,
    reference: {
      environmentId,
      owner: { type: 'user' as const, id: 'user-123' },
      configurationRevision: 3,
      repository: { platform: 'github' as const, repoFullName: 'acme/repo' },
    },
  };
}

const PARENT_SESSION_ID = 'workspace_12345678-1234-4234-8234-123456789abc';

function parentMetadata(workspace?: Record<string, unknown>, identity?: Record<string, unknown>) {
  return {
    metadataSchemaVersion: 2,
    identity: { sessionId: PARENT_SESSION_ID, userId: 'user-123', ...identity },
    auth: {},
    ...(workspace ? { workspace } : {}),
    lifecycle: { version: 1, timestamp: 1 },
  };
}

const snapshotOrigin = 'https://sealed-snapshots.example.com';

const context = {
  env: {
    HYPERDRIVE: { connectionString: 'postgres://preflight-test' },
    CODE_REVIEW_EVAL_SNAPSHOT_ORIGIN: snapshotOrigin,
  } as TRPCContext['env'],
  userId: 'user-123',
  authToken: 'test-auth-token',
};

function request(overrides: Partial<SessionCreateRequest> = {}): SessionCreateRequest {
  return {
    initialTurn: { type: 'prompt', id: 'message-123', prompt: 'Test prompt' },
    agent: { mode: 'code', model: 'kilo/test-model' },
    repository: { type: 'github', repo: 'acme/repo' },
    ...overrides,
  };
}

function userSettings(overrides: Record<string, unknown> = {}) {
  return {
    builtinAgents: {},
    modelContextLimits: {},
    webSearchPreference: 'default',
    autoGit: { autoCommit: true, autoBranch: true },
    ...overrides,
  };
}

describe('session creation preflight', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mergeProfileConfigurationMock.mockResolvedValue({});
    mergeExplicitProfileConfigurationMock.mockResolvedValue({});
    recordEnvironmentSecretReadMock.mockResolvedValue(undefined);
    getCloudAgentUserSettingsMock.mockResolvedValue(userSettings());
    loadEnvironmentForSessionMock.mockResolvedValue({ status: 'none' });
    loadSetupRunForSessionMock.mockResolvedValue(null);
    assertKiloModelAvailableMock.mockResolvedValue(undefined);
    assertRepositoryAccessMock.mockResolvedValue(undefined);
    assertEnvironmentRepositoriesAccessMock.mockResolvedValue(undefined);
    assertOrganizationMembershipMock.mockResolvedValue(undefined);
    parentSpawnContextMock.mockResolvedValue({
      token: 'trusted-parent-model-token',
      createdOnPlatform: 'cloud-agent-web',
    });
    parentMetadataMock.mockResolvedValue(parentMetadata());
    balanceMock.mockResolvedValue({ success: true });
  });

  it.each([
    ['a public caller', {}],
    ['the web workload', { internalServiceWorkload: 'web' }],
    ['the code-review workload', { internalServiceWorkload: 'kilo-code-review-worker' }],
    ['the local dev-stack workload', { internalServiceWorkload: 'dev-stack' }],
  ])(
    'refuses a code-review-replay create from %s before ownership work',
    async (_label, caller) => {
      const creation = request({
        repository: { type: 'git', url: 'https://snapshots.example.com/repo.git' },
        options: { createdOnPlatform: 'code-review-replay' },
      });
      await expect(
        preflightSessionCreation(creation, { ...context, ...caller }, 'prepareSession')
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Code-review replay requires the internal eval workload',
      });
      expect(assertOrganizationMembershipMock).not.toHaveBeenCalled();
      expect(mergeProfileConfigurationMock).not.toHaveBeenCalled();
    }
  );

  it('admits a code-review-replay create from the internal eval workload with explicit-profile-only resolution', async () => {
    const creation = request({
      repository: {
        type: 'git',
        url: 'https://sealed-snapshots.example.com/s/capability/repo.git',
      },
      options: { createdOnPlatform: 'code-review-replay' },
      runtime: { egressMode: 'allowlist', egressAudit: true },
    });
    const resolved = await preflightSessionCreation(
      creation,
      { ...context, internalServiceWorkload: 'kilo-code-review-eval' },
      'prepareSession'
    );
    expect(resolved.options?.createdOnPlatform).toBe('code-review-replay');
    expect(resolved.runtime).toEqual({
      egressMode: 'allowlist',
      egressAudit: true,
    });
    expect(profileResolutionPolicyForSessionCreateOrigin('code-review-replay')).toEqual({
      defaultProfileResolution: 'explicit-profile-only',
    });
  });

  it.each([
    ['omitted mode', { egressAudit: true }],
    ['omitted audit', { egressMode: 'allowlist' as const }],
    ['audit false', { egressMode: 'allowlist' as const, egressAudit: false }],
    ['unrestricted with audit', { egressMode: 'unrestricted' as const, egressAudit: true }],
  ])('rejects a code-review-replay create with %s egress policy', async (_label, runtime) => {
    const creation = request({
      repository: {
        type: 'git',
        url: 'https://sealed-snapshots.example.com/s/capability/repo.git',
      },
      options: { createdOnPlatform: 'code-review-replay' },
      runtime,
    });
    await expect(
      preflightSessionCreation(
        creation,
        { ...context, internalServiceWorkload: 'kilo-code-review-eval' },
        'prepareSession'
      )
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('rejects extra caller and profile hosts on a code-review-replay create', async () => {
    const base = {
      repository: {
        type: 'git' as const,
        url: 'https://sealed-snapshots.example.com/s/capability/repo.git',
      },
      options: { createdOnPlatform: 'code-review-replay' },
    };
    await expect(
      preflightSessionCreation(
        request({
          ...base,
          runtime: {
            egressMode: 'allowlist',
            egressAllowlist: ['caller.example.com'],
            egressAudit: true,
          },
        }),
        { ...context, internalServiceWorkload: 'kilo-code-review-eval' },
        'prepareSession'
      )
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Code-review replay derives its egress allowlist on the server',
    });

    mergeExplicitProfileConfigurationMock.mockResolvedValueOnce({
      networkSecrets: {
        TOKEN: {
          allowedHosts: ['profile.example.com'],
          locations: ['header'],
          envelope: {
            encryptedData: 'synthetic',
            encryptedDEK: 'synthetic',
            algorithm: 'rsa-aes-256-gcm',
            version: 1,
          },
        },
      },
    });
    await expect(
      preflightSessionCreation(
        request({
          ...base,
          profile: { id: '00000000-0000-4000-8000-000000000001' },
          runtime: { egressMode: 'allowlist', egressAudit: true },
        }),
        { ...context, internalServiceWorkload: 'kilo-code-review-eval' },
        'prepareSession'
      )
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Code-review replay profiles cannot add egress hosts',
    });
  });

  it.each([
    'https://github.com/Kilo-Org/kilocode.git',
    'https://github.com/s/capability/repo.git',
    'https://snapshots.example.com/repo.git',
    'https://other-snapshots.example.com/s/capability/repo.git',
  ])('rejects a non-snapshot replay repository host: %s', async url => {
    await expect(
      preflightSessionCreation(
        request({
          repository: { type: 'git', url },
          options: { createdOnPlatform: 'code-review-replay' },
          runtime: { egressMode: 'allowlist', egressAudit: true },
        }),
        { ...context, internalServiceWorkload: 'kilo-code-review-eval' },
        'prepareSession'
      )
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it.each([undefined, '', 'http://sealed-snapshots.example.com', snapshotOrigin + '/path'])(
    'rejects a code-review-replay create when the configured eval snapshot origin is invalid: %s',
    async configuredOrigin => {
      await expect(
        preflightSessionCreation(
          request({
            repository: {
              type: 'git',
              url: 'https://sealed-snapshots.example.com/s/capability/repo.git',
            },
            options: { createdOnPlatform: 'code-review-replay' },
            runtime: { egressMode: 'allowlist', egressAudit: true },
          }),
          {
            ...context,
            env: {
              ...context.env,
              ...(configuredOrigin === undefined
                ? { CODE_REVIEW_EVAL_SNAPSHOT_ORIGIN: undefined }
                : { CODE_REVIEW_EVAL_SNAPSHOT_ORIGIN: configuredOrigin }),
            },
            internalServiceWorkload: 'kilo-code-review-eval',
          },
          'prepareSession'
        )
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
  );

  it('checks organization access for an automation caller and not for an interactive create', async () => {
    const creation = request({
      options: { kilocodeOrganizationId: 'org-1', createdOnPlatform: 'cloud-agent-web' },
    });

    await preflightSessionCreation(
      creation,
      { ...context, internalServiceWorkload: 'kilo-code-review-worker' },
      'prepareSession'
    );

    expect(assertOrganizationMembershipMock).toHaveBeenCalledWith(db, context.userId, 'org-1');
    expect(assertOrganizationAutomationAdmittedMock).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        origin: 'code-review',
        procedure: 'prepareSession',
      })
    );

    assertOrganizationAutomationAdmittedMock.mockClear();

    // The web app admits its interactive creates under the `web` STS workload;
    // that caller keeps its existing path on the same route the organization UI uses.
    await preflightSessionCreation(
      creation,
      { ...context, internalServiceWorkload: 'web' },
      'prepareSession'
    );

    expect(assertOrganizationAutomationAdmittedMock).not.toHaveBeenCalled();
  });

  it('stops an automation create before registration when the organization is access-blocked', async () => {
    const creation = request({ options: { kilocodeOrganizationId: 'org-1' } });
    assertOrganizationAutomationAdmittedMock.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'Organization trial has expired.' })
    );

    await expect(
      preflightSessionCreation(
        creation,
        { ...context, internalServiceWorkload: 'cloudflare-webhook-agent-ingest' },
        'prepareSession'
      )
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization trial has expired.',
    });
  });

  it('checks current parent authority and billing using trusted runtime credentials, not the scoped bearer', async () => {
    const authority = {
      version: 1 as const,
      ownerId: context.userId,
      parentSessionId: 'workspace_12345678-1234-4234-8234-123456789abc',
      organizationId: null,
      authorizationId: '12345678-1234-4234-8234-123456789abc',
      expiresAt: Math.floor(Date.now() / 1000) + 24 * 3600,
    };
    const creation = request({
      parentCloudAgentSessionId: authority.parentSessionId,
      options: { createdOnPlatform: 'cloud-agent' },
    });
    const scopedContext = {
      ...context,
      authToken: jwt.sign({ aud: 'cloud-agent-next' }, 'fixture'),
      cloudAgentAuthority: authority,
    };
    const resolved = await preflightSessionCreation(creation, scopedContext, 'prepareSession');
    expect(parentSpawnContextMock).toHaveBeenCalledWith(authority);
    expect(balanceMock).toHaveBeenCalledWith(
      'trusted-parent-model-token',
      undefined,
      context.env,
      undefined
    );
    expect(assertRepositoryAccessMock).toHaveBeenCalled();
    expect(mergeProfileConfigurationMock).toHaveBeenCalled();
    expect(assertKiloModelAvailableMock).not.toHaveBeenCalled();
    expect(resolved.parentCloudAgentSessionId).toBe(authority.parentSessionId);
    expect(resolved.options?.createdOnPlatform).toBe('cloud-agent-web');
    balanceMock.mockClear();
    const freeContext = {
      ...scopedContext,
      env: { ...context.env, INTERNAL_API_SECRET: 'fixture-internal-secret' },
      request: new Request('https://fixture.invalid/trpc/prepareSession', {
        headers: {
          'x-internal-api-key': 'fixture-internal-secret',
          'x-skip-balance-check': 'true',
        },
      }),
    };
    await preflightSessionCreation(creation, freeContext, 'prepareSession');
    expect(balanceMock).not.toHaveBeenCalled();
    await preflightSessionCreation(
      creation,
      {
        ...freeContext,
        request: new Request('https://fixture.invalid/trpc/prepareSession', {
          headers: { 'x-internal-api-key': 'forged', 'x-skip-balance-check': 'true' },
        }),
      },
      'prepareSession'
    );
    expect(balanceMock).toHaveBeenCalledOnce();
    balanceMock.mockClear();
    parentSpawnContextMock.mockRejectedValueOnce(new Error('parent revoked'));
    assertRepositoryAccessMock.mockClear();
    await expect(
      preflightSessionCreation(creation, scopedContext, 'prepareSession')
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(assertRepositoryAccessMock).not.toHaveBeenCalled();
  });

  it('skips the parent balance under STS only with a bypass token of the admitting workload', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const signer = await testSigner();
    const otherSigner = await testSigner();
    stubKeySet(signer);
    const authority = {
      version: 1 as const,
      ownerId: context.userId,
      parentSessionId: PARENT_SESSION_ID,
      organizationId: null,
      authorizationId: '12345678-1234-4234-8234-123456789abc',
      expiresAt: Math.floor(Date.now() / 1000) + 24 * 3600,
    };
    const creation = request({ parentCloudAgentSessionId: authority.parentSessionId });
    const bypass = (workload: string, by = signer) =>
      serviceToken(by, { workload, scope: 'cloud-agent-next:balance.bypass' });
    const stsContext = (headers: Record<string, string>, internalServiceWorkload?: string) => ({
      ...context,
      env: {
        ...context.env,
        INTERNAL_API_SECRET: 'fixture-internal-secret',
        STS_ENVIRONMENT: 'production',
      },
      authToken: jwt.sign({ aud: 'cloud-agent-next' }, 'fixture'),
      cloudAgentAuthority: authority,
      internalServiceWorkload,
      request: new Request('https://fixture.invalid/trpc/prepareSession', {
        headers: { 'x-skip-balance-check': 'true', ...headers },
      }),
    });

    await preflightSessionCreation(
      creation,
      stsContext({ [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await bypass('web') }, 'web'),
      'prepareSession'
    );
    expect(balanceMock).not.toHaveBeenCalled();

    for (const [headers, workload] of [
      [{ [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await bypass('kilo-code-review-worker') }, 'web'],
      [{ [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await bypass('web', otherSigner) }, 'web'],
      [{ 'x-internal-api-key': 'fixture-internal-secret' }, 'web'],
      [
        {
          'x-kilo-service-authorization': 'Bearer unverified-action',
          [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await bypass('web'),
        },
        undefined,
      ],
      [{ [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await bypass('web') }, undefined],
    ] as const) {
      balanceMock.mockClear();
      await preflightSessionCreation(creation, stsContext(headers, workload), 'prepareSession');
      expect(balanceMock).toHaveBeenCalledOnce();
    }
    expect(
      warn.mock.calls
        .map(([line]) => String(line))
        .filter(line => line.includes('cloud_agent_next_balance_bypass_refused'))
        .map(line => JSON.parse(line))
        .map(line => [line.site, line.reason])
    ).toEqual([
      ['authority_preflight', 'workload_mismatch'],
      ['authority_preflight', 'signature'],
      ['authority_preflight', 'missing_bypass_credential'],
      ['authority_preflight', 'unverified_action_credential'],
      ['authority_preflight', 'delegated_authority'],
    ]);
    vi.unstubAllGlobals();
    warn.mockRestore();
  });

  it.each(['cloud-agent-web', 'agent-manager', 'desktop'])(
    'inherits the validated parent origin %s instead of caller provenance',
    async createdOnPlatform => {
      parentSpawnContextMock.mockResolvedValue({
        token: 'trusted-parent-model-token',
        createdOnPlatform,
      });
      const authority = {
        version: 1 as const,
        ownerId: context.userId,
        parentSessionId: 'workspace_12345678-1234-4234-8234-123456789abc',
        organizationId: null,
        authorizationId: '12345678-1234-4234-8234-123456789abc',
        expiresAt: Math.floor(Date.now() / 1000) + 24 * 3600,
      };
      const creation = request({
        parentCloudAgentSessionId: authority.parentSessionId,
        options: { createdOnPlatform: 'cloud-agent', clientProvenance: 'browser' },
      });

      const resolved = await preflightSessionCreation(
        creation,
        {
          ...context,
          authToken: jwt.sign({ aud: 'cloud-agent-next' }, 'fixture'),
          cloudAgentAuthority: authority,
        },
        'prepareSession'
      );

      expect(resolved.options?.createdOnPlatform).toBe(createdOnPlatform);
      expect(balanceMock).toHaveBeenCalledWith(
        'trusted-parent-model-token',
        undefined,
        context.env,
        undefined
      );
    }
  );

  it('inherits resolved configuration from a non-interactive parent and rechecks access', async () => {
    const environment = environmentLoad({}, 'c78fbb23-49b8-4d57-8cdf-d93863ed26a1').reference;
    const profile = { envVars: { PROFILE_MARKER: 'inherited' } };
    parentSpawnContextMock.mockResolvedValue({
      token: 'trusted-parent-model-token',
      createdOnPlatform: 'code-review',
      configuration: { environment, profile },
    });
    const authority = {
      version: 1 as const,
      ownerId: context.userId,
      parentSessionId: 'workspace_12345678-1234-4234-8234-123456789abc',
      organizationId: null,
      authorizationId: '12345678-1234-4234-8234-123456789abc',
      expiresAt: Math.floor(Date.now() / 1000) + 24 * 3600,
    };

    await expect(
      preflightSessionCreation(
        request({ parentCloudAgentSessionId: authority.parentSessionId }),
        { ...context, cloudAgentAuthority: authority },
        'prepareSession'
      )
    ).resolves.toMatchObject({
      options: { createdOnPlatform: 'code-review' },
      profile: { resolved: profile },
      environment,
    });

    expect(balanceMock).toHaveBeenCalledWith(
      'trusted-parent-model-token',
      undefined,
      context.env,
      undefined
    );
    expect(assertRepositoryAccessMock).toHaveBeenCalled();
    expect(assertEnvironmentRepositoriesAccessMock).toHaveBeenCalledWith(
      expect.objectContaining({ environment })
    );
    expect(mergeProfileConfigurationMock).not.toHaveBeenCalled();
  });

  it('does not bypass existing billing or accept mismatched lineage', async () => {
    const authority = {
      version: 1 as const,
      ownerId: context.userId,
      parentSessionId: 'workspace_12345678-1234-4234-8234-123456789abc',
      organizationId: null,
      authorizationId: '12345678-1234-4234-8234-123456789abc',
      expiresAt: Math.floor(Date.now() / 1000) + 24 * 3600,
    };
    const scopedContext = { ...context, cloudAgentAuthority: authority };
    const creation = request({ parentCloudAgentSessionId: authority.parentSessionId });
    balanceMock.mockResolvedValueOnce({
      success: false,
      status: 402,
      message: 'Insufficient credits',
    });
    await expect(
      preflightSessionCreation(creation, scopedContext, 'prepareSession')
    ).rejects.toMatchObject({ code: 'PAYMENT_REQUIRED' });
    for (const parentCloudAgentSessionId of ['workspace_other', undefined]) {
      await expect(
        preflightSessionCreation(
          request({ parentCloudAgentSessionId }),
          scopedContext,
          'prepareSession'
        )
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
  });

  it('owns the ordered admission path and returns profile-resolved configuration', async () => {
    const steps: string[] = [];
    const organizationId = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';
    const runtimeAgent = {
      slug: 'reviewer',
      name: 'Reviewer',
      config: { prompt: 'Review the diff', mode: 'subagent' },
    };
    assertOrganizationMembershipMock.mockImplementationOnce(async () => {
      steps.push('organization');
    });
    assertRepositoryAccessMock.mockImplementationOnce(async () => {
      steps.push('repository');
    });
    mergeProfileConfigurationMock.mockImplementationOnce(async () => {
      steps.push('profile');
      return { envVars: { RESOLVED: 'true' }, agents: [runtimeAgent] };
    });
    assertKiloModelAvailableMock.mockImplementationOnce(async () => {
      steps.push('model');
    });
    const endpointValidator = vi.fn(() => {
      steps.push('endpoint');
    });
    const input = request({
      agent: { mode: 'reviewer', model: 'kilo/test-model' },
      profile: { id: '123e4567-e89b-12d3-a456-426614174011' },
      options: {
        kilocodeOrganizationId: organizationId,
        createdOnPlatform: 'cloud-agent-web',
      },
    });

    const resolved = await preflightSessionCreation(
      input,
      context,
      'prepareSession',
      endpointValidator
    );

    expect(steps).toEqual(['organization', 'repository', 'profile', 'endpoint', 'model']);
    expect(assertOrganizationMembershipMock).toHaveBeenCalledWith(db, 'user-123', organizationId);
    expect(mergeProfileConfigurationMock).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        profileId: '123e4567-e89b-12d3-a456-426614174011',
        owner: { type: 'organization', id: organizationId },
        userId: 'user-123',
        includePersonalDefault: true,
        repoFullName: 'acme/repo',
        platform: 'github',
      })
    );
    expect(endpointValidator).toHaveBeenCalledWith(resolved);
    expect(resolved).toEqual({
      ...input,
      finalization: { autoCommit: true, autoBranch: true },
      profile: {
        ...input.profile,
        resolved: {
          envVars: { RESOLVED: 'true' },
          setupCommands: undefined,
          encryptedSecrets: undefined,
          mcpServers: undefined,
          runtimeSkills: undefined,
          runtimeAgents: [runtimeAgent],
          kiloCommands: undefined,
        },
      },
    });
    expect(assertKiloModelAvailableMock).toHaveBeenCalledWith({
      env: context.env,
      submittedModel: 'kilo/test-model',
      originalToken: 'test-auth-token',
      originalOrganizationId: organizationId,
      createdOnPlatform: 'cloud-agent-web',
      procedure: 'prepareSession',
    });
  });

  it('stops at rejected organization authorization', async () => {
    assertOrganizationMembershipMock.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'Membership rejected' })
    );

    await expect(
      preflightSessionCreation(
        request({
          options: { kilocodeOrganizationId: 'f47ac10b-58cc-4372-a567-0e02b2c3d479' },
        }),
        context,
        'start'
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(assertRepositoryAccessMock).not.toHaveBeenCalled();
    expect(mergeProfileConfigurationMock).not.toHaveBeenCalled();
    expect(assertKiloModelAvailableMock).not.toHaveBeenCalled();
  });

  it('stops at rejected repository authorization', async () => {
    const endpointValidator = vi.fn();
    assertRepositoryAccessMock.mockRejectedValueOnce(
      new TRPCError({ code: 'BAD_REQUEST', message: 'Repository rejected' })
    );

    await expect(
      preflightSessionCreation(request(), context, 'start', endpointValidator)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(mergeProfileConfigurationMock).not.toHaveBeenCalled();
    expect(endpointValidator).not.toHaveBeenCalled();
    expect(assertKiloModelAvailableMock).not.toHaveBeenCalled();
  });

  it.each(['cloud-agent-web', 'slack', 'github', 'linear', 'discord'])(
    'resolves implicit profiles for approved %s creation',
    async createdOnPlatform => {
      await preflightSessionCreation(
        request({ options: { createdOnPlatform } }),
        context,
        'prepareSession'
      );

      expect(mergeProfileConfigurationMock).toHaveBeenCalledOnce();
    }
  );

  it.each([undefined, '', 'unknown', 'code-review'])(
    'does not resolve implicit profiles for non-approved origin %s',
    async createdOnPlatform => {
      await preflightSessionCreation(
        request({ options: { createdOnPlatform } }),
        context,
        'prepareSession'
      );

      expect(mergeProfileConfigurationMock).not.toHaveBeenCalled();
    }
  );

  it('resolves an explicit profile for a non-approved origin with the explicit merge', async () => {
    await preflightSessionCreation(
      request({
        profile: { id: '123e4567-e89b-12d3-a456-426614174011' },
        options: { createdOnPlatform: 'code-review' },
      }),
      context,
      'prepareSession'
    );

    expect(mergeExplicitProfileConfigurationMock).toHaveBeenCalledOnce();
    expect(mergeProfileConfigurationMock).not.toHaveBeenCalled();
  });

  it('accepts a built-in mode without resolved runtime agents', async () => {
    await expect(
      preflightSessionCreation(
        request({ agent: { mode: 'code', model: 'kilo/test-model' } }),
        context,
        'start'
      )
    ).resolves.toBeDefined();
  });

  it('accepts a custom mode from the resolved profile', async () => {
    mergeProfileConfigurationMock.mockResolvedValueOnce({
      agents: [
        {
          slug: 'reviewer',
          name: 'Reviewer',
          config: { prompt: 'Review the diff', mode: 'subagent' },
        },
      ],
    });

    await expect(
      preflightSessionCreation(
        request({
          agent: { mode: 'reviewer', model: 'kilo/test-model' },
          options: { createdOnPlatform: 'cloud-agent-web' },
        }),
        context,
        'start'
      )
    ).resolves.toBeDefined();
  });

  it('rejects a missing custom mode before endpoint or model validation', async () => {
    const endpointValidator = vi.fn();

    await expect(
      preflightSessionCreation(
        request({ agent: { mode: 'missing-agent', model: 'kilo/test-model' } }),
        context,
        'start',
        endpointValidator
      )
    ).rejects.toThrow('does not match any runtimeAgents');

    expect(endpointValidator).not.toHaveBeenCalled();
    expect(assertKiloModelAvailableMock).not.toHaveBeenCalled();
  });

  it.each(['webhook', 'scheduled'])(
    'defers repository-agent membership on the internal prepareSession route for %s',
    async createdOnPlatform => {
      await expect(
        preflightSessionCreation(
          request({
            agent: { mode: 'missing-agent', model: 'kilo/test-model' },
            options: { createdOnPlatform },
          }),
          context,
          'prepareSession'
        )
      ).resolves.toBeDefined();
    }
  );

  it.each(['webhook', 'scheduled'])(
    'does not trust a public start %s label to defer repository-agent membership',
    async createdOnPlatform => {
      await expect(
        preflightSessionCreation(
          request({
            agent: { mode: 'missing-agent', model: 'kilo/test-model' },
            options: { createdOnPlatform },
          }),
          context,
          'start'
        )
      ).rejects.toThrow('does not match any runtimeAgents');
    }
  );

  it.each(['webhook', 'scheduled'])(
    'rejects a delegated prepareSession custom mode from a %s parent workspace',
    async createdOnPlatform => {
      parentSpawnContextMock.mockResolvedValueOnce({
        token: 'trusted-parent-model-token',
        createdOnPlatform,
      });
      const authority = {
        version: 1 as const,
        ownerId: context.userId,
        parentSessionId: PARENT_SESSION_ID,
        organizationId: null,
        authorizationId: '12345678-1234-4234-8234-123456789abc',
        expiresAt: Math.floor(Date.now() / 1000) + 24 * 3600,
      };

      await expect(
        preflightSessionCreation(
          request({
            parentCloudAgentSessionId: PARENT_SESSION_ID,
            agent: { mode: 'missing-agent', model: 'kilo/test-model' },
          }),
          { ...context, cloudAgentAuthority: authority },
          'prepareSession'
        )
      ).rejects.toThrow('does not match any runtimeAgents');
    }
  );

  it.each([
    {
      name: 'command',
      initialTurn: {
        type: 'command' as const,
        id: 'message-command',
        command: 'compact',
        arguments: '--aggressive',
      },
    },
    { name: 'clone-only', initialTurn: undefined },
  ])('skips model validation for a $name request', async ({ initialTurn }) => {
    await preflightSessionCreation(request({ initialTurn }), context, 'prepareSession');

    expect(assertKiloModelAvailableMock).not.toHaveBeenCalled();
  });

  it.each(['aud', 'tokenPurpose', 'credentialExchange'])(
    'skips model validation for a bearer carrying %s',
    async claim => {
      await preflightSessionCreation(
        request(),
        { ...context, authToken: jwt.sign({ [claim]: 'kilo-api' }, 'preflight-test-secret') },
        'start'
      );

      expect(assertKiloModelAvailableMock).not.toHaveBeenCalled();
    }
  );

  it('validates the model for a user bearer without control-policy claims', async () => {
    await preflightSessionCreation(
      request(),
      { ...context, authToken: jwt.sign({ sub: 'user-123' }, 'preflight-test-secret') },
      'start'
    );

    expect(assertKiloModelAvailableMock).toHaveBeenCalledOnce();
  });

  it('preserves inline envVars for a Security Agent session without a profile', async () => {
    const resolved = await preflightSessionCreation(
      request({
        options: { createdOnPlatform: 'security-agent' },
        profile: { overrides: { envVars: { GIT_LFS_SKIP_SMUDGE: '1' } } },
      }),
      context,
      'prepareSession'
    );

    expect(mergeProfileConfigurationMock).not.toHaveBeenCalled();
    expect(resolved.profile?.resolved?.envVars).toEqual({ GIT_LFS_SKIP_SMUDGE: '1' });
  });

  describe('repository environment resolution', () => {
    const environmentId = '123e4567-e89b-12d3-a456-426614174099';
    const githubRepository = { type: 'github' as const, repo: 'acme/repo' };
    const webOptions = { createdOnPlatform: 'cloud-agent-web' };

    it('resolves the repository environment on an approved origin and merges it under the profile layers', async () => {
      const layer = { envVars: { FROM_ENV: 'env' }, setupCommands: ['env-command'] };
      loadEnvironmentForSessionMock.mockResolvedValueOnce({
        status: 'match',
        environment: environmentLoad(layer, environmentId, 'cloudflare-containers-standard-4'),
      });
      mergeProfileConfigurationMock.mockResolvedValueOnce({
        envVars: { FROM_ENV: 'env' },
        setupCommands: ['env-command'],
        environmentSetupCommandCount: 1,
      });

      const resolved = await preflightSessionCreation(
        request({ repository: githubRepository, options: webOptions }),
        context,
        'prepareSession'
      );

      expect(loadEnvironmentForSessionMock).toHaveBeenCalledWith(db, {
        owner: { type: 'user', id: 'user-123' },
        repository: { platform: 'github', repoFullName: 'acme/repo' },
      });
      expect(mergeProfileConfigurationMock).toHaveBeenCalledWith(
        db,
        expect.objectContaining({ environment: layer })
      );
      expect(resolved.profile?.resolved?.setupCommands).toEqual(['env-command']);
      expect(resolved.profile?.resolved?.environmentSetupCommandCount).toBe(1);
      expect(resolved.environment).toEqual(environmentLoad({}, environmentId).reference);
      expect(resolved.environmentSandboxAllocation).toBe('cloudflare-containers-standard-4');
    });

    it('uses explicit profile resolution for a hosted environment on an explicit-profile-only origin', async () => {
      const layer = { envVars: { FROM_ENV: 'env' }, setupCommands: ['env-command'] };
      loadHostedEnvironmentForSessionMock.mockResolvedValueOnce({
        status: 'match',
        environment: environmentLoad(layer, environmentId),
      });
      mergeExplicitProfileConfigurationMock.mockResolvedValueOnce({
        envVars: { FROM_ENV: 'env' },
        setupCommands: ['env-command'],
        environmentSetupCommandCount: 1,
      });

      const resolved = await preflightSessionCreation(
        request({
          repository: githubRepository,
          requestedEnvironment: { id: environmentId, configurationRevision: 4 },
          options: { createdOnPlatform: 'agent-manager' },
        }),
        context,
        'createHostedWorkspace',
        undefined,
        { hostedEnvironmentSelection: true }
      );

      expect(loadEnvironmentForSessionMock).not.toHaveBeenCalled();
      expect(loadHostedEnvironmentForSessionMock).toHaveBeenCalledWith(db, {
        owner: { type: 'user', id: 'user-123' },
        repository: { platform: 'github', repoFullName: 'acme/repo' },
        environmentId,
      });
      expect(mergeExplicitProfileConfigurationMock).toHaveBeenCalledWith(
        db,
        expect.objectContaining({ environment: layer, profileId: undefined })
      );
      expect(mergeProfileConfigurationMock).not.toHaveBeenCalled();
      expect(resolved.profile?.resolved?.setupCommands).toEqual(['env-command']);
      expect(resolved.profile?.resolved?.environmentSetupCommandCount).toBe(1);
      expect(resolved.environment).toEqual(environmentLoad({}, environmentId).reference);
    });

    it('refuses a start whose AWS reference was cleaned up after it was read', async () => {
      const awsLayer = {
        networkSecrets: {
          TOKEN: {
            allowedHosts: ['example.com'],
            locations: ['header'],
            aws: {
              installation: '123e4567-e89b-12d3-a456-426614174000',
              parameter:
                '/kilo/123e4567-e89b-12d3-a456-426614174000/secrets/123e4567-e89b-12d3-a456-426614174001',
              version: 1,
            },
          },
        },
      };
      loadEnvironmentForSessionMock
        .mockResolvedValueOnce({
          status: 'match',
          environment: environmentLoad(awsLayer, environmentId),
        })
        // The cleanup deleted the environment between the first read and the marker commit.
        .mockResolvedValueOnce({ status: 'requested-not-found' });

      await expect(
        preflightSessionCreation(
          request({ repository: githubRepository, options: webOptions }),
          context,
          'prepareSession'
        )
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(recordEnvironmentSecretReadMock).toHaveBeenCalledWith(
        context.env,
        { type: 'user', id: 'user-123' },
        environmentId
      );
    });

    it('refuses a start when the AWS protection marker cannot be recorded', async () => {
      const awsLayer = {
        networkSecrets: {
          TOKEN: {
            allowedHosts: ['example.com'],
            locations: ['header'],
            aws: {
              installation: '123e4567-e89b-12d3-a456-426614174000',
              parameter:
                '/kilo/123e4567-e89b-12d3-a456-426614174000/secrets/123e4567-e89b-12d3-a456-426614174001',
              version: 1,
            },
          },
        },
      };
      loadEnvironmentForSessionMock.mockResolvedValueOnce({
        status: 'match',
        environment: environmentLoad(awsLayer, environmentId),
      });
      recordEnvironmentSecretReadMock.mockRejectedValueOnce(new Error('database unavailable'));

      await expect(
        preflightSessionCreation(
          request({ repository: githubRepository, options: webOptions }),
          context,
          'prepareSession'
        )
      ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
      expect(loadEnvironmentForSessionMock).toHaveBeenCalledOnce();
    });

    it('accepts a start whose AWS reference is unchanged after the marker', async () => {
      const awsLayer = {
        networkSecrets: {
          TOKEN: {
            allowedHosts: ['example.com'],
            locations: ['header'],
            aws: {
              installation: '123e4567-e89b-12d3-a456-426614174000',
              parameter:
                '/kilo/123e4567-e89b-12d3-a456-426614174000/secrets/123e4567-e89b-12d3-a456-426614174001',
              version: 1,
            },
          },
        },
      };
      const load = {
        status: 'match' as const,
        environment: environmentLoad(awsLayer, environmentId),
      };
      loadEnvironmentForSessionMock.mockResolvedValueOnce(load).mockResolvedValueOnce(load);

      const resolved = await preflightSessionCreation(
        request({ repository: githubRepository, options: webOptions }),
        context,
        'prepareSession'
      );

      expect(recordEnvironmentSecretReadMock).toHaveBeenCalledWith(
        context.env,
        { type: 'user', id: 'user-123' },
        environmentId
      );
      expect(loadEnvironmentForSessionMock).toHaveBeenCalledTimes(2);
      expect(resolved.environment?.environmentId).toBe(environmentId);
    });

    it('carries an explicit zero environment setup boundary', async () => {
      const layer = { setupCommands: [] };
      loadEnvironmentForSessionMock.mockResolvedValueOnce({
        status: 'match',
        environment: environmentLoad(layer, environmentId),
      });
      mergeProfileConfigurationMock.mockResolvedValueOnce({
        setupCommands: ['inline-command'],
        environmentSetupCommandCount: 0,
      });

      const resolved = await preflightSessionCreation(
        request({ repository: githubRepository, options: webOptions }),
        context,
        'prepareSession'
      );

      expect(resolved.profile?.resolved?.setupCommands).toEqual(['inline-command']);
      expect(resolved.profile?.resolved?.environmentSetupCommandCount).toBe(0);
    });

    it('omits the allocation when the environment has none', async () => {
      loadEnvironmentForSessionMock.mockResolvedValueOnce({
        status: 'match',
        environment: environmentLoad({}, environmentId),
      });

      const resolved = await preflightSessionCreation(
        request({ repository: githubRepository, options: webOptions }),
        context,
        'prepareSession'
      );

      expect(loadEnvironmentForSessionMock).toHaveBeenCalledOnce();
      expect(resolved.environment?.environmentId).toBe(environmentId);
      expect(resolved).not.toHaveProperty('environmentSandboxAllocation');
    });

    it.each([
      { name: 'no origin', options: undefined },
      { name: 'code review', options: { createdOnPlatform: 'code-review' } },
      { name: 'security agent', options: { createdOnPlatform: 'security-agent' } },
    ])(
      'does not apply an environment for $name, even with an explicit profile',
      async ({ options }) => {
        const resolved = await preflightSessionCreation(
          request({
            repository: githubRepository,
            profile: { id: '123e4567-e89b-12d3-a456-426614174011' },
            ...(options ? { options } : {}),
          }),
          context,
          'start'
        );

        expect(loadEnvironmentForSessionMock).not.toHaveBeenCalled();
        expect(mergeExplicitProfileConfigurationMock).toHaveBeenCalledWith(
          db,
          expect.objectContaining({ environment: undefined })
        );
        expect(mergeProfileConfigurationMock).not.toHaveBeenCalled();
        expect(resolved.environment).toBeUndefined();
      }
    );

    it('drops a client-supplied environment reference, allocation and setup binding', async () => {
      const resolved = await preflightSessionCreation(
        request({
          repository: githubRepository,
          options: webOptions,
          environment: environmentLoad({}, environmentId).reference,
          environmentSandboxAllocation: 'vercel-large',
          environmentSetup: {
            runId: '22222222-2222-4222-8222-222222222222',
            environmentId,
            role: 'setup',
          },
        }),
        context,
        'prepareSession'
      );

      expect(resolved.environment).toBeUndefined();
      expect(resolved.environmentSandboxAllocation).toBeUndefined();
      expect(resolved).not.toHaveProperty('environmentSetup');
    });

    it('runs without an environment when the repository has none', async () => {
      const resolved = await preflightSessionCreation(
        request({ repository: githubRepository, options: webOptions }),
        context,
        'prepareSession'
      );

      expect(loadEnvironmentForSessionMock).toHaveBeenCalledOnce();
      expect(mergeProfileConfigurationMock).toHaveBeenCalledWith(
        db,
        expect.objectContaining({ environment: undefined })
      );
      expect(resolved.environment).toBeUndefined();
    });

    describe('several environments contain the repository', () => {
      const conflict = {
        status: 'conflict' as const,
        environments: [
          { id: '123e4567-e89b-12d3-a456-426614174001', name: 'Frontend' },
          { id: '123e4567-e89b-12d3-a456-426614174002', name: 'Full stack' },
        ],
      };

      it('fails a start that requires a choice, and names the environments', async () => {
        loadEnvironmentForSessionMock.mockResolvedValueOnce(conflict);

        const error = await preflightSessionCreation(
          request({
            repository: githubRepository,
            options: webOptions,
            requireEnvironmentChoice: true,
          }),
          context,
          'prepareSession'
        ).catch((caught: unknown) => caught);

        expect(error).toMatchObject({ code: 'CONFLICT' });
        expect((error as Error).message).toContain(
          '"Frontend" (123e4567-e89b-12d3-a456-426614174001)'
        );
        expect((error as Error).message).toContain(
          '"Full stack" (123e4567-e89b-12d3-a456-426614174002)'
        );
        expect(mergeProfileConfigurationMock).not.toHaveBeenCalled();
      });

      it.each([
        { name: 'a browser web start', options: { ...webOptions, clientProvenance: 'browser' } },
        { name: 'a mobile web start', options: { ...webOptions, clientProvenance: 'mobile' } },
        { name: 'a web start without provenance', options: webOptions },
      ] as const)('resolves no environment for $name without the marker', async ({ options }) => {
        loadEnvironmentForSessionMock.mockResolvedValueOnce(conflict);

        const resolved = await preflightSessionCreation(
          request({ repository: githubRepository, options }),
          context,
          'prepareSession'
        );

        expect(resolved.environment).toBeUndefined();
        expect(mergeProfileConfigurationMock).toHaveBeenCalledWith(
          db,
          expect.objectContaining({ environment: undefined })
        );
      });

      it.each(['slack', 'github', 'linear', 'discord', 'webhook', 'scheduled'])(
        'fails a start that requires a choice for the automatic origin %s',
        async origin => {
          loadEnvironmentForSessionMock.mockResolvedValueOnce(conflict);

          await expect(
            preflightSessionCreation(
              request({
                repository: githubRepository,
                options: { createdOnPlatform: origin },
                requireEnvironmentChoice: true,
              }),
              context,
              'prepareSession'
            )
          ).rejects.toMatchObject({ code: 'CONFLICT' });
          expect(mergeProfileConfigurationMock).not.toHaveBeenCalled();
        }
      );

      it('resolves the selected environment, with no conflict, when an id is sent', async () => {
        loadEnvironmentForSessionMock.mockResolvedValueOnce({
          status: 'match',
          environment: environmentLoad({ envVars: { A: '1' } }, environmentId),
        });

        const resolved = await preflightSessionCreation(
          request({
            repository: githubRepository,
            options: webOptions,
            requestedEnvironment: { id: environmentId },
            requireEnvironmentChoice: true,
          }),
          context,
          'prepareSession'
        );

        expect(loadEnvironmentForSessionMock).toHaveBeenCalledWith(
          db,
          expect.objectContaining({ environmentId })
        );
        expect(resolved.environment).toMatchObject({ environmentId });
      });

      it.each(['slack', 'github', 'linear', 'discord', 'webhook', 'scheduled'])(
        'resolves no environment for the automatic origin %s',
        async origin => {
          loadEnvironmentForSessionMock.mockResolvedValueOnce(conflict);

          const resolved = await preflightSessionCreation(
            request({ repository: githubRepository, options: { createdOnPlatform: origin } }),
            context,
            'prepareSession'
          );

          expect(resolved.environment).toBeUndefined();
          expect(mergeProfileConfigurationMock).toHaveBeenCalledWith(
            db,
            expect.objectContaining({ environment: undefined })
          );
        }
      );
    });

    it('fails with a specific error when the requested environment is not found', async () => {
      loadEnvironmentForSessionMock.mockResolvedValueOnce({ status: 'requested-not-found' });

      await expect(
        preflightSessionCreation(
          request({
            repository: githubRepository,
            options: webOptions,
            requestedEnvironment: { id: environmentId },
          }),
          context,
          'prepareSession'
        )
      ).rejects.toMatchObject({
        code: 'NOT_FOUND',
        message: 'The selected environment was not found',
      });
    });

    it('fails with a specific error when the requested environment lacks the repository', async () => {
      loadEnvironmentForSessionMock.mockResolvedValueOnce({
        status: 'requested-without-repository',
      });

      await expect(
        preflightSessionCreation(
          request({
            repository: githubRepository,
            options: webOptions,
            requestedEnvironment: { id: environmentId },
          }),
          context,
          'prepareSession'
        )
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'The selected environment does not contain this repository',
      });
    });

    describe('additional repositories of the selected environment', () => {
      const repositoryOf = (repoFullName: string) => ({
        identity: { platform: 'github' as const, repoFullName },
        repoFullName,
        leaf: repoFullName.split('/')[1],
      });
      const v2Match = {
        status: 'match' as const,
        environment: {
          layer: {},
          sandboxAllocation: null,
          reference: {
            environmentId,
            owner: { type: 'user' as const, id: 'user-123' },
            configurationRevision: 3,
            repositories: [repositoryOf('acme/repo'), repositoryOf('acme/api')],
          },
        },
      };
      const preflight = (requestedEnvironment: SessionCreateRequest['requestedEnvironment']) =>
        preflightSessionCreation(
          request({ repository: githubRepository, options: webOptions, requestedEnvironment }),
          context,
          'prepareSession'
        );

      it('accepts a member that is not the launch repository and keeps the selection', async () => {
        loadEnvironmentForSessionMock.mockResolvedValueOnce(v2Match);
        const requestedEnvironment = {
          id: environmentId,
          repositories: [{ repoFullName: 'Acme/API', branch: 'feature/api' }],
        };

        const resolved = await preflight(requestedEnvironment);

        expect(resolved.requestedEnvironment).toEqual(requestedEnvironment);
        expect(resolved.environment?.repositories?.map(entry => entry.repoFullName)).toEqual([
          'acme/repo',
          'acme/api',
        ]);
      });

      it('authorizes the members of the resolved environment against the launch repository', async () => {
        loadEnvironmentForSessionMock.mockResolvedValueOnce(v2Match);

        await preflight(undefined);

        expect(assertEnvironmentRepositoriesAccessMock).toHaveBeenCalledWith(
          expect.objectContaining({
            userId: 'user-123',
            repository: { type: 'github', repo: 'acme/repo' },
            environment: expect.objectContaining({
              repositories: [
                expect.objectContaining({ repoFullName: 'acme/repo' }),
                expect.objectContaining({ repoFullName: 'acme/api' }),
              ],
            }),
          })
        );
      });

      it('fails the start before the endpoint check when a member is not authorized', async () => {
        loadEnvironmentForSessionMock.mockResolvedValueOnce(v2Match);
        const endpointValidator = vi.fn();
        assertEnvironmentRepositoriesAccessMock.mockRejectedValueOnce(
          new TRPCError({ code: 'BAD_REQUEST', message: 'Repository acme/api: not installed' })
        );

        await expect(
          preflightSessionCreation(
            request({ repository: githubRepository, options: webOptions }),
            context,
            'start',
            endpointValidator
          )
        ).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message: expect.stringContaining('acme/api'),
        });

        expect(endpointValidator).not.toHaveBeenCalled();
        expect(assertKiloModelAvailableMock).not.toHaveBeenCalled();
      });

      it('rejects a repository that is not a member and names it', async () => {
        loadEnvironmentForSessionMock.mockResolvedValueOnce(v2Match);

        await expect(
          preflight({ id: environmentId, repositories: [{ repoFullName: 'acme/other' }] })
        ).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message: expect.stringContaining('acme/other'),
        });
      });

      it('rejects the launch repository and names it', async () => {
        loadEnvironmentForSessionMock.mockResolvedValueOnce(v2Match);

        await expect(
          preflight({ id: environmentId, repositories: [{ repoFullName: 'acme/repo' }] })
        ).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message: expect.stringContaining('acme/repo'),
        });
      });

      it('rejects a repository that is listed twice and names it', async () => {
        loadEnvironmentForSessionMock.mockResolvedValueOnce(v2Match);

        await expect(
          preflight({
            id: environmentId,
            repositories: [{ repoFullName: 'acme/api' }, { repoFullName: 'ACME/api' }],
          })
        ).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message: expect.stringContaining('ACME/api'),
        });
      });

      it('rejects an entry for a V1 environment and names the repository', async () => {
        loadEnvironmentForSessionMock.mockResolvedValueOnce({
          status: 'match',
          environment: environmentLoad({}, environmentId),
        });

        await expect(
          preflight({ id: environmentId, repositories: [{ repoFullName: 'acme/api' }] })
        ).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message: expect.stringContaining('acme/api'),
        });
      });

      it('rejects an entry when no environment resolved and names the repository', async () => {
        await expect(
          preflight({ id: environmentId, repositories: [{ repoFullName: 'acme/api' }] })
        ).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message: expect.stringContaining('acme/api'),
        });
      });

      it('accepts a selection with no additional repositories for either environment kind', async () => {
        loadEnvironmentForSessionMock.mockResolvedValueOnce(v2Match);
        await expect(preflight({ id: environmentId })).resolves.toMatchObject({
          environment: { environmentId },
        });
        loadEnvironmentForSessionMock.mockResolvedValueOnce({
          status: 'match',
          environment: environmentLoad({}, environmentId),
        });
        await expect(preflight({ id: environmentId, repositories: [] })).resolves.toMatchObject({
          environment: { environmentId },
        });
      });
    });

    it('looks up an organization launch under the organization owner', async () => {
      const organizationId = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';

      await preflightSessionCreation(
        request({
          repository: githubRepository,
          options: { ...webOptions, kilocodeOrganizationId: organizationId },
        }),
        context,
        'start'
      );

      expect(loadEnvironmentForSessionMock).toHaveBeenCalledWith(
        db,
        expect.objectContaining({ owner: { type: 'organization', id: organizationId } })
      );
      expect(assertOrganizationMembershipMock).toHaveBeenCalledWith(db, 'user-123', organizationId);
    });

    it.each([
      {
        name: 'github',
        repository: { type: 'github' as const, repo: 'acme/other' },
        identity: { platform: 'github', repoFullName: 'acme/other' },
      },
      {
        name: 'gitlab',
        repository: { type: 'gitlab' as const, url: 'https://gitlab.com/group/project' },
        identity: { platform: 'gitlab', cloneUrl: 'https://gitlab.com/group/project.git' },
      },
      {
        name: 'self-hosted gitlab',
        repository: {
          type: 'gitlab' as const,
          url: 'https://GitLab.Example.com/group/sub/project.git',
        },
        identity: {
          platform: 'gitlab',
          cloneUrl: 'https://gitlab.example.com/group/sub/project.git',
        },
      },
      {
        name: 'bitbucket',
        repository: {
          type: 'bitbucket' as const,
          url: 'https://bitbucket.org/team/repo.git',
          workspaceUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          repositoryUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        },
        identity: {
          platform: 'bitbucket',
          workspaceUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          repositoryUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        },
      },
    ])(
      'looks up a $name repository by its canonical identity',
      async ({ repository, identity }) => {
        await preflightSessionCreation(
          request({ repository, options: webOptions }),
          context,
          'start'
        );

        expect(loadEnvironmentForSessionMock).toHaveBeenCalledWith(
          db,
          expect.objectContaining({ repository: identity })
        );
      }
    );

    it.each([
      {
        name: 'a generic git repository',
        repository: { type: 'git' as const, url: 'https://example.com/repo.git' },
      },
      { name: 'an invalid GitLab URL', repository: { type: 'gitlab' as const, url: 'not a url' } },
    ])('starts $name without an environment', async ({ repository }) => {
      const resolved = await preflightSessionCreation(
        request({ repository, options: webOptions }),
        context,
        'start'
      );

      expect(loadEnvironmentForSessionMock).not.toHaveBeenCalled();
      expect(resolved).not.toHaveProperty('environmentSandboxAllocation');
      expect(resolved.environment).toBeUndefined();
    });

    it('rejects an over-limit merged plaintext value with a fixed message and no value', async () => {
      const longValue = 'x'.repeat(300);
      loadEnvironmentForSessionMock.mockResolvedValueOnce({
        status: 'match',
        environment: environmentLoad({ envVars: { LONG_PLAINTEXT: longValue } }, environmentId),
      });
      mergeProfileConfigurationMock.mockResolvedValueOnce({
        envVars: { LONG_PLAINTEXT: longValue },
      });

      const error: unknown = await preflightSessionCreation(
        request({ repository: githubRepository, options: webOptions }),
        context,
        'start'
      ).catch(caught => caught);

      expect(error).toMatchObject({
        code: 'BAD_REQUEST',
        message: 'resolved configuration exceeds session limits',
      });
      expect((error as Error).message).not.toContain(longValue);
    });

    it('rejects more than 20 concatenated setup commands', async () => {
      const setupCommands = Array.from({ length: 21 }, (_, index) => `command ${index}`);
      loadEnvironmentForSessionMock.mockResolvedValueOnce({
        status: 'match',
        environment: environmentLoad({ setupCommands }, environmentId),
      });
      mergeProfileConfigurationMock.mockResolvedValueOnce({ setupCommands });

      await expect(
        preflightSessionCreation(
          request({ repository: githubRepository, options: webOptions }),
          context,
          'start'
        )
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'resolved configuration exceeds session limits',
      });
    });
  });

  describe('repository environment network policy', () => {
    const githubRepository = { type: 'github' as const, repo: 'acme/repo' };
    const webOptions = { createdOnPlatform: 'cloud-agent-web' };

    function policyEnvironment(
      egressMode: 'allowlist' | 'unrestricted' | null,
      egressAllowlist: string[] | null,
      sandboxAllocation: string | null = null
    ) {
      return {
        status: 'match',
        environment: {
          ...environmentLoad({}, '123e4567-e89b-12d3-a456-426614174099', sandboxAllocation),
          egressMode,
          egressAllowlist,
        },
      };
    }

    it('applies None and Limited before admission, with or without a saved allocation', async () => {
      loadEnvironmentForSessionMock.mockResolvedValueOnce(policyEnvironment('allowlist', [], null));
      const none = await preflightSessionCreation(
        request({ repository: githubRepository, options: webOptions }),
        context,
        'start'
      );
      expect(none.runtime).toEqual({ egressMode: 'allowlist', egressAllowlist: [] });
      expect(none).not.toHaveProperty('environmentSandboxAllocation');

      loadEnvironmentForSessionMock.mockResolvedValueOnce(
        policyEnvironment('allowlist', ['api.example.com'], 'cloudflare-containers-standard-3')
      );
      const limited = await preflightSessionCreation(
        request({ repository: githubRepository, options: webOptions }),
        context,
        'start'
      );
      expect(limited.runtime).toEqual({
        egressMode: 'allowlist',
        egressAllowlist: ['api.example.com'],
      });
      expect(limited.environmentSandboxAllocation).toBe('cloudflare-containers-standard-3');
    });

    it.each([
      { name: 'Full', egressMode: 'unrestricted' as const, egressAllowlist: null },
      { name: 'legacy absent', egressMode: null, egressAllowlist: null },
    ])(
      'leaves an unspecified runtime unchanged for $name',
      async ({ egressMode, egressAllowlist }) => {
        loadEnvironmentForSessionMock.mockResolvedValueOnce(
          policyEnvironment(egressMode, egressAllowlist, 'cloudflare-containers-standard-3')
        );

        const resolved = await preflightSessionCreation(
          request({ repository: githubRepository, options: webOptions }),
          context,
          'start'
        );

        expect(resolved).not.toHaveProperty('runtime');
        expect(resolved.environmentSandboxAllocation).toBe('cloudflare-containers-standard-3');
      }
    );

    it('keeps explicit unrestricted and allowlist input over the saved policy', async () => {
      loadEnvironmentForSessionMock.mockResolvedValue(
        policyEnvironment('allowlist', ['saved.example.com'])
      );

      const unrestricted = await preflightSessionCreation(
        request({
          repository: githubRepository,
          options: webOptions,
          runtime: { egressMode: 'unrestricted' },
        }),
        context,
        'start'
      );
      expect(unrestricted.runtime).toEqual({ egressMode: 'unrestricted' });

      const allowlist = await preflightSessionCreation(
        request({
          repository: githubRepository,
          options: webOptions,
          runtime: { egressMode: 'allowlist', egressAllowlist: ['explicit.example.com'] },
        }),
        context,
        'start'
      );
      expect(allowlist.runtime).toEqual({
        egressMode: 'allowlist',
        egressAllowlist: ['explicit.example.com'],
      });
    });

    it('inherits when only an allocation is supplied with undefined egress values', async () => {
      loadEnvironmentForSessionMock.mockResolvedValueOnce(
        policyEnvironment('allowlist', ['api.example.com'], null)
      );

      const resolved = await preflightSessionCreation(
        request({
          repository: githubRepository,
          options: webOptions,
          runtime: {
            sandboxAllocation: 'cloudflare-containers-standard-3',
            egressMode: undefined,
            egressAllowlist: undefined,
          },
        }),
        context,
        'start'
      );

      expect(resolved.runtime).toEqual({
        sandboxAllocation: 'cloudflare-containers-standard-3',
        egressMode: 'allowlist',
        egressAllowlist: ['api.example.com'],
      });
    });
  });
});

describe('user built-in agent overrides', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mergeProfileConfigurationMock.mockResolvedValue({});
    recordEnvironmentSecretReadMock.mockResolvedValue(undefined);
    getCloudAgentUserSettingsMock.mockResolvedValue(userSettings());
    loadEnvironmentForSessionMock.mockResolvedValue({ status: 'none' });
    assertKiloModelAvailableMock.mockResolvedValue(undefined);
    assertRepositoryAccessMock.mockResolvedValue(undefined);
    assertEnvironmentRepositoriesAccessMock.mockResolvedValue(undefined);
    parentSpawnContextMock.mockResolvedValue({
      token: 'trusted-parent-model-token',
      createdOnPlatform: 'cloud-agent-web',
    });
    parentMetadataMock.mockResolvedValue(parentMetadata());
    balanceMock.mockResolvedValue({ success: true });
  });

  it('injects the user overrides into a web session profile resolution', async () => {
    getCloudAgentUserSettingsMock.mockResolvedValue(
      userSettings({
        builtinAgents: {
          explore: { model: 'kilo/anthropic/claude-haiku-4.5' },
          plan: { disable: true },
        },
      })
    );

    const resolved = await preflightSessionCreation(
      request({ options: { createdOnPlatform: 'cloud-agent-web' } }),
      context,
      'prepareSession'
    );

    expect(getCloudAgentUserSettingsMock).toHaveBeenCalledTimes(1);
    expect(getCloudAgentUserSettingsMock).toHaveBeenCalledWith(db, context.userId);
    expect(resolved.profile?.resolved?.builtinAgents).toEqual({
      explore: { model: 'kilo/anthropic/claude-haiku-4.5' },
      plan: { disable: true },
    });
  });

  it('injects the user overrides even when the origin skips default profile resolution', async () => {
    getCloudAgentUserSettingsMock.mockResolvedValue(
      userSettings({
        builtinAgents: {
          compaction: { model: 'kilo/anthropic/claude-haiku-4.5' },
        },
      })
    );

    const resolved = await preflightSessionCreation(
      request({ options: { createdOnPlatform: 'code-review' } }),
      context,
      'prepareSession'
    );

    expect(mergeProfileConfigurationMock).not.toHaveBeenCalled();
    expect(resolved.profile?.resolved?.builtinAgents).toEqual({
      compaction: { model: 'kilo/anthropic/claude-haiku-4.5' },
    });
  });

  it.each(['cloud-agent-web', 'code-review'])(
    'uses defaults when the preference read fails for %s',
    async createdOnPlatform => {
      getCloudAgentUserSettingsMock.mockRejectedValueOnce(new Error('database unavailable'));
      const childLogger = logger.withFields({});
      const warn = vi.spyOn(childLogger, 'warn').mockImplementation(() => {});
      const withFields = vi.spyOn(logger, 'withFields').mockReturnValue(childLogger);

      const resolved = await preflightSessionCreation(
        request({ options: { createdOnPlatform } }),
        context,
        'prepareSession'
      );

      expect(resolved.profile?.resolved?.builtinAgents).toBeUndefined();
      expect(assertKiloModelAvailableMock).toHaveBeenCalled();
      expect(withFields).toHaveBeenCalledWith({ userId: context.userId, errorClass: 'Error' });
      expect(warn).toHaveBeenCalledWith(
        'Unable to load built-in agent preferences; using defaults'
      );
    }
  );

  it('uses defaults when no valid builtin agent overrides remain', async () => {
    getCloudAgentUserSettingsMock.mockResolvedValueOnce(userSettings());

    const resolved = await preflightSessionCreation(
      request({ options: { createdOnPlatform: 'cloud-agent-web' } }),
      context,
      'prepareSession'
    );

    expect(resolved.profile?.resolved?.builtinAgents).toBeUndefined();
  });
});

describe('user model context limits', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mergeProfileConfigurationMock.mockResolvedValue({});
    recordEnvironmentSecretReadMock.mockResolvedValue(undefined);
    getCloudAgentUserSettingsMock.mockResolvedValue(userSettings());
    loadEnvironmentForSessionMock.mockResolvedValue({ status: 'none' });
    assertKiloModelAvailableMock.mockResolvedValue(undefined);
    assertRepositoryAccessMock.mockResolvedValue(undefined);
    assertEnvironmentRepositoriesAccessMock.mockResolvedValue(undefined);
    parentSpawnContextMock.mockResolvedValue({
      token: 'trusted-parent-model-token',
      createdOnPlatform: 'cloud-agent-web',
    });
    parentMetadataMock.mockResolvedValue(parentMetadata());
    balanceMock.mockResolvedValue({ success: true });
  });

  it('injects the user caps into a web session profile resolution', async () => {
    getCloudAgentUserSettingsMock.mockResolvedValue(
      userSettings({ modelContextLimits: { 'openai/gpt-6.1-sol': 300_000 } })
    );

    const resolved = await preflightSessionCreation(
      request({ options: { createdOnPlatform: 'cloud-agent-web' } }),
      context,
      'prepareSession'
    );

    expect(getCloudAgentUserSettingsMock).toHaveBeenCalledTimes(1);
    expect(getCloudAgentUserSettingsMock).toHaveBeenCalledWith(db, context.userId);
    expect(resolved.profile?.resolved?.modelContextLimits).toEqual({
      'openai/gpt-6.1-sol': 300_000,
    });
  });

  it('carries the saved web search opt-out into personal workspace creation', async () => {
    getCloudAgentUserSettingsMock.mockResolvedValueOnce(
      userSettings({ webSearchPreference: 'off' })
    );
    const resolved = await preflightSessionCreation(
      request({ options: { createdOnPlatform: 'cloud-agent-web' } }),
      context,
      'prepareSession'
    );
    expect(getCloudAgentUserSettingsMock).toHaveBeenCalledWith(db, context.userId);
    expect(resolved.profile?.resolved?.webSearchDisabled).toBe(true);
  });

  it('carries an explicit web search provider into personal workspace creation', async () => {
    getCloudAgentUserSettingsMock.mockResolvedValueOnce(
      userSettings({ webSearchPreference: 'parallel' })
    );
    const resolved = await preflightSessionCreation(
      request({ options: { createdOnPlatform: 'cloud-agent-web' } }),
      context,
      'prepareSession'
    );
    expect(resolved.profile?.resolved?.webSearchProvider).toBe('parallel');
    expect(resolved.profile?.resolved?.webSearchDisabled).toBeUndefined();
  });

  it('ignores the personal web search setting for organization workspaces', async () => {
    getCloudAgentUserSettingsMock.mockResolvedValueOnce(
      userSettings({ webSearchPreference: 'off' })
    );
    const resolved = await preflightSessionCreation(
      request({
        options: {
          createdOnPlatform: 'cloud-agent-web',
          kilocodeOrganizationId: 'f47ac10b-58cc-4372-a567-0e02b2c3d479',
        },
      }),
      context,
      'prepareSession'
    );
    expect(getCloudAgentUserSettingsMock).toHaveBeenCalledTimes(1);
    expect(resolved.profile?.resolved?.webSearchDisabled).toBeUndefined();
  });

  it('uses the web search default when the preference read fails', async () => {
    getCloudAgentUserSettingsMock.mockRejectedValueOnce(new Error('database unavailable'));
    const childLogger = logger.withFields({});
    const warn = vi.spyOn(childLogger, 'warn').mockImplementation(() => {});
    const withFields = vi.spyOn(logger, 'withFields').mockReturnValue(childLogger);

    const resolved = await preflightSessionCreation(
      request({ options: { createdOnPlatform: 'cloud-agent-web' } }),
      context,
      'prepareSession'
    );

    expect(resolved.profile?.resolved?.webSearchDisabled).toBeUndefined();
    expect(resolved.profile?.resolved?.webSearchProvider).toBeUndefined();
    expect(withFields).toHaveBeenCalledWith({ userId: context.userId, errorClass: 'Error' });
    expect(warn).toHaveBeenCalledWith('Unable to load web search preferences; using defaults');
  });

  it('injects the user caps even when the origin skips default profile resolution', async () => {
    getCloudAgentUserSettingsMock.mockResolvedValue(
      userSettings({ modelContextLimits: { 'openai/gpt-6.1-sol': 300_000 } })
    );

    const resolved = await preflightSessionCreation(
      request({ options: { createdOnPlatform: 'code-review' } }),
      context,
      'prepareSession'
    );

    expect(mergeProfileConfigurationMock).not.toHaveBeenCalled();
    expect(resolved.profile?.resolved?.modelContextLimits).toEqual({
      'openai/gpt-6.1-sol': 300_000,
    });
  });

  it('uses defaults when the preference read fails', async () => {
    getCloudAgentUserSettingsMock.mockRejectedValueOnce(new Error('database unavailable'));
    const childLogger = logger.withFields({});
    const warn = vi.spyOn(childLogger, 'warn').mockImplementation(() => {});
    const withFields = vi.spyOn(logger, 'withFields').mockReturnValue(childLogger);

    const resolved = await preflightSessionCreation(
      request({ options: { createdOnPlatform: 'cloud-agent-web' } }),
      context,
      'prepareSession'
    );

    expect(resolved.profile?.resolved?.modelContextLimits).toBeUndefined();
    expect(withFields).toHaveBeenCalledWith({ userId: context.userId, errorClass: 'Error' });
    expect(warn).toHaveBeenCalledWith(
      'Unable to load model context limit preferences; using defaults'
    );
  });
});

describe('user automatic git settings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getCloudAgentUserSettingsMock.mockResolvedValue(userSettings());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('applies the saved defaults to a web session with no explicit choice', async () => {
    getCloudAgentUserSettingsMock.mockResolvedValueOnce(
      userSettings({ autoGit: { autoCommit: false, autoBranch: true } })
    );

    const resolved = await preflightSessionCreation(
      request({ options: { createdOnPlatform: 'cloud-agent-web' } }),
      context,
      'prepareSession'
    );

    expect(getCloudAgentUserSettingsMock).toHaveBeenCalledTimes(1);
    expect(getCloudAgentUserSettingsMock).toHaveBeenCalledWith(db, context.userId);
    expect(resolved.finalization).toEqual({
      autoCommit: false,
      autoBranch: true,
    });
  });

  it('keeps an explicit per-session choice over the saved defaults', async () => {
    getCloudAgentUserSettingsMock.mockResolvedValueOnce(
      userSettings({ autoGit: { autoCommit: false, autoBranch: true } })
    );

    const resolved = await preflightSessionCreation(
      request({
        options: { createdOnPlatform: 'cloud-agent-web' },
        finalization: { autoCommit: true, autoBranch: false },
      }),
      context,
      'prepareSession'
    );

    expect(resolved.finalization).toEqual({
      autoCommit: true,
      autoBranch: false,
    });
  });

  const orgId = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';
  it.each([
    ['hosted CLI organization tenant', { hostedTenant: { organizationId: orgId } }],
    ['legacy organization-bound token', { legacyTokenOrganizationId: orgId }],
    ['UTS organization token', { utsSessionReaderOrganizationId: orgId }],
  ])('does not apply personal defaults for a %s', async (_name, credentialContext) => {
    await preflightSessionCreation(
      request({
        options: {
          createdOnPlatform: 'cloud-agent-web',
          kilocodeOrganizationId: orgId,
        },
      }),
      { ...context, ...credentialContext },
      'prepareSession'
    );

    expect(mergeProfileConfigurationMock).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        owner: { type: 'organization', id: orgId },
        userId: 'user-123',
        includePersonalDefault: false,
      })
    );
  });

  it('does not apply personal defaults for an organization-bound bot work grant', async () => {
    await preflightSessionCreation(
      request({
        options: {
          createdOnPlatform: 'slack',
          kilocodeOrganizationId: orgId,
        },
      }),
      {
        ...context,
        botWorkGrant: {
          binding: {
            grantId: '11111111-1111-4111-8111-111111111111',
            subject: 'user-123',
            target: 'installation:22222222-2222-4222-8222-222222222222',
            organizationId: orgId,
            purpose: 'slack-bot',
          },
          platform: 'slack',
          token: 'bot-token',
        },
      },
      'prepareSession'
    );

    expect(mergeProfileConfigurationMock).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        owner: { type: 'organization', id: orgId },
        userId: 'user-123',
        includePersonalDefault: false,
      })
    );
  });

  it('still applies personal defaults for a personal bot work grant', async () => {
    await preflightSessionCreation(
      request({
        options: {
          createdOnPlatform: 'slack',
        },
      }),
      {
        ...context,
        botWorkGrant: {
          binding: {
            grantId: '11111111-1111-4111-8111-111111111111',
            subject: 'user-123',
            target: 'installation:22222222-2222-4222-8222-222222222222',
            organizationId: null,
            purpose: 'slack-bot',
          },
          platform: 'slack',
          token: 'bot-token',
        },
      },
      'prepareSession'
    );

    expect(mergeProfileConfigurationMock).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        owner: { type: 'user', id: 'user-123' },
        includePersonalDefault: true,
      })
    );
  });

  it('does not apply personal defaults to an automation origin', async () => {
    getCloudAgentUserSettingsMock.mockResolvedValueOnce(
      userSettings({ autoGit: { autoCommit: false, autoBranch: false } })
    );
    const resolved = await preflightSessionCreation(
      request({ options: { createdOnPlatform: 'code-review' } }),
      context,
      'prepareSession'
    );

    expect(getCloudAgentUserSettingsMock).toHaveBeenCalledTimes(1);
    expect(resolved.finalization).toBeUndefined();
  });

  it('applies the personal defaults to an organization session', async () => {
    getCloudAgentUserSettingsMock.mockResolvedValueOnce(
      userSettings({ autoGit: { autoCommit: true, autoBranch: true } })
    );

    const resolved = await preflightSessionCreation(
      request({
        options: {
          createdOnPlatform: 'cloud-agent-web',
          kilocodeOrganizationId: 'f47ac10b-58cc-4372-a567-0e02b2c3d479',
        },
      }),
      context,
      'prepareSession'
    );

    expect(resolved.finalization).toEqual({
      autoCommit: true,
      autoBranch: true,
    });
  });

  it('keeps publication off when the preference read fails', async () => {
    getCloudAgentUserSettingsMock.mockRejectedValueOnce(new Error('database unavailable'));
    const childLogger = logger.withFields({});
    const warn = vi.spyOn(childLogger, 'warn').mockImplementation(() => {});
    const withFields = vi.spyOn(logger, 'withFields').mockReturnValue(childLogger);

    const resolved = await preflightSessionCreation(
      request({ options: { createdOnPlatform: 'cloud-agent-web' } }),
      context,
      'prepareSession'
    );

    expect(resolved.finalization).toEqual({
      autoCommit: false,
      autoBranch: true,
    });
    expect(withFields).toHaveBeenCalledWith({
      event: 'cloud_agent_auto_git_preferences_read_failed',
      userId: context.userId,
      errorClass: 'Error',
    });
    expect(warn).toHaveBeenCalledWith(
      'Unable to load automatic git preferences; keeping publication off'
    );
  });
});

describe('environment setup sessions', () => {
  const draftEnvironmentId = '123e4567-e89b-12d3-a456-426614174088';
  const otherEnvironmentId = '123e4567-e89b-12d3-a456-426614174077';
  const runId = '22222222-2222-4222-8222-222222222222';
  const githubRepository = { type: 'github' as const, repo: 'acme/repo' };
  const webOptions = { createdOnPlatform: 'cloud-agent-web' };

  beforeEach(() => {
    vi.clearAllMocks();
    mergeProfileConfigurationMock.mockResolvedValue({});
    recordEnvironmentSecretReadMock.mockResolvedValue(undefined);
    loadEnvironmentForSessionMock.mockResolvedValue({ status: 'none' });
    loadSetupRunForSessionMock.mockResolvedValue(null);
    assertKiloModelAvailableMock.mockResolvedValue(undefined);
    assertRepositoryAccessMock.mockResolvedValue(undefined);
    assertEnvironmentRepositoriesAccessMock.mockResolvedValue(undefined);
    assertOrganizationMembershipMock.mockResolvedValue(undefined);
    parentSpawnContextMock.mockResolvedValue({
      token: 'trusted-parent-model-token',
      createdOnPlatform: 'cloud-agent-web',
    });
    parentMetadataMock.mockResolvedValue(parentMetadata());
    balanceMock.mockResolvedValue({ success: true });
  });

  function setupRequest(overrides: Partial<SessionCreateRequest> = {}): SessionCreateRequest {
    return request({
      repository: githubRepository,
      options: webOptions,
      requestedEnvironment: { id: draftEnvironmentId },
      environmentSetupRunId: runId,
      ...overrides,
    });
  }

  function matchedEnvironment(
    egress: {
      egressMode: 'allowlist' | 'unrestricted' | null;
      egressAllowlist: string[] | null;
      egressRequiredHosts?: string[];
    } = { egressMode: null, egressAllowlist: null }
  ) {
    return {
      status: 'match' as const,
      environment: {
        ...environmentLoad({}, draftEnvironmentId),
        ...egress,
      },
    };
  }

  it('binds a setup session to the starting run and resolves the draft', async () => {
    loadSetupRunForSessionMock.mockResolvedValueOnce({
      status: 'starting',
      draftEnvironmentId,
    });
    loadEnvironmentForSessionMock.mockResolvedValueOnce(matchedEnvironment());

    const resolved = await preflightSessionCreation(setupRequest(), context, 'prepareSession');

    expect(loadSetupRunForSessionMock).toHaveBeenCalledWith(db, {
      runId,
      owner: { type: 'user', id: 'user-123' },
    });
    expect(loadEnvironmentForSessionMock).toHaveBeenCalledWith(db, {
      owner: { type: 'user', id: 'user-123' },
      repository: { platform: 'github', repoFullName: 'acme/repo' },
      environmentId: draftEnvironmentId,
      allowDraft: { setupRunId: runId },
    });
    expect(resolved.environmentSetup).toEqual({
      runId,
      environmentId: draftEnvironmentId,
      role: 'setup',
    });
    expect(resolved.environment?.environmentId).toBe(draftEnvironmentId);
  });

  it('gives only the admitted setup session full audited access for discovery', async () => {
    loadSetupRunForSessionMock.mockResolvedValueOnce({ status: 'starting', draftEnvironmentId });
    loadEnvironmentForSessionMock.mockResolvedValueOnce(
      matchedEnvironment({
        egressMode: 'allowlist',
        egressAllowlist: ['existing.example.com'],
        egressRequiredHosts: ['approved.example.com'],
      })
    );

    const resolved = await preflightSessionCreation(
      setupRequest({
        runtime: { sandboxAllocation: 'cloudflare-containers-standard-3' },
      }),
      context,
      'prepareSession'
    );

    expect(resolved.runtime).toEqual({
      sandboxAllocation: 'cloudflare-containers-standard-3',
      egressMode: 'unrestricted',
      egressAudit: true,
    });
  });

  it.each([
    { name: 'a wrong draft', run: { status: 'starting', draftEnvironmentId: otherEnvironmentId } },
    { name: 'an already running run', run: { status: 'running', draftEnvironmentId } },
    { name: 'a missing run', run: null },
  ])('rejects a setup session for $name', async ({ run }) => {
    loadSetupRunForSessionMock.mockResolvedValueOnce(run);

    await expect(
      preflightSessionCreation(setupRequest(), context, 'prepareSession')
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Environment setup run is not available',
    });

    expect(loadEnvironmentForSessionMock).not.toHaveBeenCalled();
  });

  it('rejects a setup session under an authority token', async () => {
    const authority = {
      version: 1 as const,
      ownerId: context.userId,
      parentSessionId: PARENT_SESSION_ID,
      organizationId: null,
      authorizationId: '12345678-1234-4234-8234-123456789abc',
      expiresAt: Math.floor(Date.now() / 1000) + 24 * 3600,
    };

    await expect(
      preflightSessionCreation(
        setupRequest({ parentCloudAgentSessionId: PARENT_SESSION_ID }),
        { ...context, cloudAgentAuthority: authority },
        'prepareSession'
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(loadSetupRunForSessionMock).not.toHaveBeenCalled();
  });

  it('rejects a resolved environment that does not match the binding', async () => {
    loadSetupRunForSessionMock.mockResolvedValueOnce({
      status: 'starting',
      draftEnvironmentId,
    });
    loadEnvironmentForSessionMock.mockResolvedValueOnce({
      status: 'match',
      environment: environmentLoad({}, otherEnvironmentId),
    });

    await expect(
      preflightSessionCreation(setupRequest(), context, 'prepareSession')
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Environment setup run is not available',
    });
  });

  it.each([
    {
      name: 'both fields',
      overrides: {
        environmentSetupRunId: runId,
        verificationOf: { runId },
      },
    },
    {
      name: 'a setup run without a requested environment',
      overrides: {
        environmentSetupRunId: runId,
        requestedEnvironment: undefined,
      },
    },
  ])('rejects $name', async ({ overrides }) => {
    await expect(
      preflightSessionCreation(setupRequest(overrides), context, 'prepareSession')
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  describe('verification children', () => {
    const authority = {
      version: 1 as const,
      ownerId: context.userId,
      parentSessionId: PARENT_SESSION_ID,
      organizationId: null,
      authorizationId: '12345678-1234-4234-8234-123456789abc',
      expiresAt: Math.floor(Date.now() / 1000) + 24 * 3600,
      environmentSetup: { runId, environmentId: draftEnvironmentId },
    };
    const parentSetupBinding = {
      runId,
      environmentId: draftEnvironmentId,
    };

    function verificationRequest(
      overrides: Partial<SessionCreateRequest> = {}
    ): SessionCreateRequest {
      return request({
        repository: githubRepository,
        parentCloudAgentSessionId: PARENT_SESSION_ID,
        options: { createdOnPlatform: 'cloud-agent' },
        requestedEnvironment: { id: draftEnvironmentId },
        verificationOf: { runId },
        ...overrides,
      });
    }

    function scopedContext(): TRPCContext {
      return { ...context, cloudAgentAuthority: authority } as TRPCContext;
    }

    it('runs draft setup in the verification session under the draft policy', async () => {
      parentSpawnContextMock.mockResolvedValueOnce({
        token: 'trusted-parent-model-token',
        createdOnPlatform: 'cloud-agent-web',
        environmentSetup: parentSetupBinding,
      });
      mergeProfileConfigurationMock.mockResolvedValueOnce({
        setupCommands: ['install-dependencies'],
        environmentSetupCommandCount: 1,
      });
      loadSetupRunForSessionMock.mockResolvedValueOnce({
        status: 'running',
        draftEnvironmentId,
      });
      loadEnvironmentForSessionMock.mockResolvedValueOnce(
        matchedEnvironment({
          egressMode: 'allowlist',
          egressAllowlist: ['draft.example.com'],
          egressRequiredHosts: ['required.example.com'],
        })
      );
      parentMetadataMock.mockResolvedValue(
        parentMetadata({
          sandboxProvider: 'cloudflare-containers',
          sandboxId: 'ses-0123456789abcdef',
          egressMode: 'allowlist',
          egressAllowlist: ['parent.example.com'],
          egressAudit: true,
        })
      );

      const resolved = await preflightSessionCreation(
        verificationRequest(),
        scopedContext(),
        'prepareSession'
      );

      expect(loadEnvironmentForSessionMock).toHaveBeenCalledWith(
        db,
        expect.objectContaining({
          environmentId: draftEnvironmentId,
          allowDraft: { setupRunId: runId },
        })
      );
      expect(resolved.environmentSetup).toEqual({
        runId,
        environmentId: draftEnvironmentId,
        role: 'verification',
      });
      expect(resolved.runtime).toEqual({
        egressMode: 'allowlist',
        egressAllowlist: ['draft.example.com', 'required.example.com'],
        egressAudit: true,
      });
      expect(resolved.profile?.resolved?.setupCommands).toEqual(['install-dependencies']);
      expect(resolved.profile?.resolved?.environmentSetupCommandCount).toBeUndefined();
    });

    it('keeps the default restricted policy for ordinary children of a setup session', async () => {
      parentSpawnContextMock.mockResolvedValueOnce({
        token: 'trusted-parent-model-token',
        createdOnPlatform: 'cloud-agent-web',
        environmentSetup: parentSetupBinding,
      });
      loadEnvironmentForSessionMock.mockResolvedValueOnce(
        matchedEnvironment({ egressMode: 'allowlist', egressAllowlist: ['default.example.com'] })
      );
      parentMetadataMock.mockResolvedValue(
        parentMetadata({
          sandboxProvider: 'cloudflare-containers',
          sandboxId: 'ses-0123456789abcdef',
          egressMode: 'unrestricted',
          egressAudit: true,
        })
      );
      const resolved = await preflightSessionCreation(
        verificationRequest({ requestedEnvironment: undefined, verificationOf: undefined }),
        scopedContext(),
        'prepareSession'
      );
      expect(resolved.runtime).toMatchObject({
        egressMode: 'allowlist',
        egressAllowlist: ['default.example.com'],
      });
    });

    it('does not copy the parent audit onto another sandbox provider', async () => {
      parentSpawnContextMock.mockResolvedValueOnce({
        token: 'trusted-parent-model-token',
        createdOnPlatform: 'cloud-agent-web',
        environmentSetup: parentSetupBinding,
      });
      parentMetadataMock.mockResolvedValue(
        parentMetadata({
          sandboxProvider: 'cloudflare-containers',
          sandboxId: 'ses-0123456789abcdef',
          egressAudit: true,
        })
      );
      loadSetupRunForSessionMock.mockResolvedValueOnce({
        status: 'running',
        draftEnvironmentId,
      });
      loadEnvironmentForSessionMock.mockResolvedValueOnce(matchedEnvironment());

      const resolved = await preflightSessionCreation(
        verificationRequest({ runtime: { sandboxAllocation: 'vercel-large' } }),
        scopedContext(),
        'prepareSession'
      );

      expect(resolved.runtime).toEqual({ sandboxAllocation: 'vercel-large' });
    });

    it.each([
      {
        name: 'a claim mismatch',
        authoritySetup: {
          runId: '33333333-3333-4333-8333-333333333333',
          environmentId: draftEnvironmentId,
        },
        parentSetup: parentSetupBinding,
      },
      {
        name: 'a parent without the setup binding',
        authoritySetup: { runId, environmentId: draftEnvironmentId },
        parentSetup: undefined,
      },
    ])('rejects $name', async ({ authoritySetup, parentSetup }) => {
      parentSpawnContextMock.mockResolvedValueOnce({
        token: 'trusted-parent-model-token',
        createdOnPlatform: 'cloud-agent-web',
        ...(parentSetup ? { environmentSetup: parentSetup } : {}),
      });
      loadSetupRunForSessionMock.mockResolvedValueOnce({
        status: 'running',
        draftEnvironmentId,
      });

      await expect(
        preflightSessionCreation(
          verificationRequest(),
          {
            ...context,
            cloudAgentAuthority: { ...authority, environmentSetup: authoritySetup },
          } as TRPCContext,
          'prepareSession'
        )
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      expect(loadEnvironmentForSessionMock).not.toHaveBeenCalled();
    });
  });

  describe('required hosts', () => {
    it('merges the environment hosts into an allowlist session', async () => {
      loadEnvironmentForSessionMock.mockResolvedValueOnce(
        matchedEnvironment({
          egressMode: 'allowlist',
          egressAllowlist: ['api.example.com'],
          egressRequiredHosts: ['api.example.com', 'required.example.com'],
        })
      );

      const resolved = await preflightSessionCreation(
        request({ repository: githubRepository, options: webOptions }),
        context,
        'start'
      );

      expect(resolved.runtime).toEqual({
        egressMode: 'allowlist',
        egressAllowlist: ['api.example.com', 'required.example.com'],
      });
    });

    it('does not add required hosts to an unrestricted session', async () => {
      loadEnvironmentForSessionMock.mockResolvedValueOnce(
        matchedEnvironment({
          egressMode: 'unrestricted',
          egressAllowlist: null,
          egressRequiredHosts: ['required.example.com'],
        })
      );

      const resolved = await preflightSessionCreation(
        request({ repository: githubRepository, options: webOptions }),
        context,
        'start'
      );

      expect(resolved).not.toHaveProperty('runtime');
    });

    it('rejects an effective allowlist that exceeds 100 hosts', async () => {
      const allowlist = Array.from({ length: 60 }, (_, index) => `saved-${index}.example.com`);
      const requiredHosts = Array.from(
        { length: 50 },
        (_, index) => `required-${index}.example.com`
      );
      loadEnvironmentForSessionMock.mockResolvedValueOnce(
        matchedEnvironment({
          egressMode: 'allowlist',
          egressAllowlist: allowlist,
          egressRequiredHosts: requiredHosts,
        })
      );

      await expect(
        preflightSessionCreation(
          request({ repository: githubRepository, options: webOptions }),
          context,
          'start'
        )
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: "The allowlist and the environment's required hosts together exceed 100 hostnames",
      });
    });
  });
});

describe('scoped child network policy', () => {
  const authority = {
    version: 1 as const,
    ownerId: context.userId,
    parentSessionId: PARENT_SESSION_ID,
    organizationId: null,
    authorizationId: '12345678-1234-4234-8234-123456789abc',
    expiresAt: Math.floor(Date.now() / 1000) + 24 * 3600,
  };
  const scopedContext = {
    ...context,
    authToken: jwt.sign({ aud: 'cloud-agent-next' }, 'fixture'),
    cloudAgentAuthority: authority,
  };

  function childRequest(overrides: Partial<SessionCreateRequest> = {}): SessionCreateRequest {
    return request({
      parentCloudAgentSessionId: PARENT_SESSION_ID,
      options: { createdOnPlatform: 'cloud-agent' },
      ...overrides,
    });
  }

  function allowlistMetadata(egressAllowlist: string[]) {
    return parentMetadata({
      sandboxProvider: 'cloudflare-containers',
      sandboxId: 'ses-0123456789abcdef',
      egressMode: 'allowlist',
      egressAllowlist,
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mergeProfileConfigurationMock.mockResolvedValue({});
    recordEnvironmentSecretReadMock.mockResolvedValue(undefined);
    getCloudAgentUserSettingsMock.mockResolvedValue(userSettings());
    loadEnvironmentForSessionMock.mockResolvedValue({ status: 'none' });
    loadSetupRunForSessionMock.mockResolvedValue(null);
    assertRepositoryAccessMock.mockResolvedValue(undefined);
    assertOrganizationMembershipMock.mockResolvedValue(undefined);
    parentSpawnContextMock.mockResolvedValue({
      token: 'trusted-parent-model-token',
      createdOnPlatform: 'cloud-agent-web',
    });
    parentMetadataMock.mockResolvedValue(parentMetadata());
    balanceMock.mockResolvedValue({ success: true });
  });

  it('inherits None as an empty additional-domain allowlist', async () => {
    parentMetadataMock.mockResolvedValue(allowlistMetadata([]));

    const resolved = await preflightSessionCreation(
      childRequest(),
      scopedContext,
      'prepareSession'
    );

    expect(resolved.runtime).toEqual({ egressMode: 'allowlist', egressAllowlist: [] });
    expect(resolved.options?.createdOnPlatform).toBe('cloud-agent-web');
  });

  it('inherits Limited domains normalized from the parent record', async () => {
    parentMetadataMock.mockResolvedValue(allowlistMetadata(['Z.Example.COM.', 'example.com']));

    const resolved = await preflightSessionCreation(
      childRequest(),
      scopedContext,
      'prepareSession'
    );

    expect(resolved.runtime).toEqual({
      egressMode: 'allowlist',
      egressAllowlist: ['example.com', 'z.example.com'],
    });
  });

  it.each([
    {
      name: 'unrestricted',
      metadata: () =>
        parentMetadata({
          sandboxProvider: 'cloudflare-containers',
          sandboxId: 'ses-0123456789abcdef',
          egressMode: 'unrestricted',
        }),
    },
    { name: 'legacy without workspace', metadata: () => parentMetadata() },
  ])('keeps a $name parent unrestricted without a runtime write', async ({ metadata }) => {
    parentMetadataMock.mockResolvedValue(metadata());

    const resolved = await preflightSessionCreation(
      childRequest(),
      scopedContext,
      'prepareSession'
    );

    expect(resolved).not.toHaveProperty('runtime');
  });

  it.each(['allowlist', 'unrestricted', undefined] as const)(
    'inherits auditing from a parent with mode %s',
    async egressMode => {
      parentMetadataMock.mockResolvedValue(
        parentMetadata({
          sandboxProvider: 'cloudflare-containers',
          sandboxId: 'ses-0123456789abcdef',
          egressMode,
          ...(egressMode === 'allowlist' ? { egressAllowlist: ['api.example.com'] } : {}),
          egressAudit: true,
        })
      );

      const resolved = await preflightSessionCreation(
        childRequest(),
        scopedContext,
        'prepareSession'
      );

      expect(resolved.runtime).toEqual({
        egressMode: egressMode ?? 'unrestricted',
        ...(egressMode === 'allowlist' ? { egressAllowlist: ['api.example.com'] } : {}),
        egressAudit: true,
      });
    }
  );

  it('drops an environment allowlist when inheriting unrestricted auditing', async () => {
    loadEnvironmentForSessionMock.mockResolvedValue({
      status: 'match',
      environment: {
        ...environmentLoad(
          {},
          '123e4567-e89b-12d3-a456-426614174099',
          'cloudflare-containers-standard-3'
        ),
        egressMode: 'allowlist',
        egressAllowlist: ['environment.example.com'],
      },
    });
    parentMetadataMock.mockResolvedValue(
      parentMetadata({
        sandboxProvider: 'cloudflare-containers',
        sandboxId: 'ses-0123456789abcdef',
        egressMode: 'unrestricted',
        egressAudit: true,
      })
    );

    const resolved = await preflightSessionCreation(
      childRequest(),
      scopedContext,
      'prepareSession'
    );

    expect(resolved.runtime).toEqual({ egressMode: 'unrestricted', egressAudit: true });
  });

  it('keeps an explicit child policy', async () => {
    parentMetadataMock.mockResolvedValue(allowlistMetadata(['api.example.com']));

    const resolved = await preflightSessionCreation(
      childRequest({ runtime: { egressMode: 'unrestricted' } }),
      scopedContext,
      'prepareSession'
    );

    expect(resolved.runtime).toEqual({ egressMode: 'unrestricted' });
  });

  it('stops before reading workspace policy when authority is revoked', async () => {
    parentSpawnContextMock.mockRejectedValueOnce(new Error('authority revoked'));

    await expect(
      preflightSessionCreation(childRequest(), scopedContext, 'prepareSession')
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(parentMetadataMock).not.toHaveBeenCalled();
  });
});

describe('profile resolution policy', () => {
  it.each([
    { origin: 'cloud-agent-web', expected: 'include-web-defaults' },
    { origin: 'webhook', expected: 'include-web-defaults' },
    { origin: 'scheduled', expected: 'include-web-defaults' },
    { origin: undefined, expected: 'explicit-profile-only' },
    { origin: 'unknown', expected: 'explicit-profile-only' },
  ])('selects $expected for origin $origin', ({ origin, expected }) => {
    expect(profileResolutionPolicyForSessionCreateOrigin(origin)).toEqual({
      defaultProfileResolution: expected,
    });
  });
});

describe('resolveContinuationMode', () => {
  it('keeps a built-in mode and reports no fallback', () => {
    expect(resolveContinuationMode('code', {})).toEqual({ mode: 'code', modeFallback: false });
  });

  it('keeps a mode that matches a runtimeAgents slug', () => {
    expect(
      resolveContinuationMode('reviewer', { runtimeAgents: [{ slug: 'reviewer' }] } as never)
    ).toEqual({ mode: 'reviewer', modeFallback: false });
  });

  it('falls back to code for an unknown mode without failing', () => {
    expect(resolveContinuationMode('local-custom-mode', {})).toEqual({
      mode: 'code',
      modeFallback: true,
    });
  });
});

describe('preflight continuation mode resolution', () => {
  it('applies the mode fallback without mutating the caller request', async () => {
    const creation = request({
      agent: { mode: 'local-custom-mode', model: 'kilo/test-model' },
      clone: { cloneFromKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa' },
      options: {
        createdOnPlatform: 'cloud-agent-web',
        clientProvenance: 'agent-manager',
        workspaceContinuation: true,
        operationKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      },
    });

    const resolved = await preflightSessionCreation(
      creation,
      context,
      'continueHostedWorkspace',
      undefined,
      {
        includeWebDefaults: true,
        continuationModeResolution: true,
      }
    );

    expect(resolved.agent.mode).toBe('code');
    // The caller's request object is not rewritten in place.
    expect(creation.agent.mode).toBe('local-custom-mode');
    expect(resolveContinuationMode(creation.agent.mode, resolved.profile?.resolved ?? {})).toEqual({
      mode: 'code',
      modeFallback: true,
    });
  });

  it('rejects a legacy RSA override when KMS_GCP is bound and accepts it when unbound', async () => {
    const legacyEnvelope = {
      encryptedData: 'AAAA',
      encryptedDEK: 'BBBB',
      algorithm: 'rsa-aes-256-gcm' as const,
      version: 1 as const,
    };
    const creation = request({
      profile: {
        overrides: {
          encryptedSecrets: { LEGACY_SECRET: legacyEnvelope },
        },
      },
    });

    await expect(
      preflightSessionCreation(creation, context, 'startSession')
    ).resolves.toMatchObject({
      profile: { resolved: { encryptedSecrets: { LEGACY_SECRET: legacyEnvelope } } },
    });

    const kmsContext = {
      ...context,
      env: {
        ...context.env,
        KMS_GCP: { fetch: vi.fn() } as unknown as TRPCContext['env']['KMS_GCP'],
      },
    };
    await expect(
      preflightSessionCreation(creation, kmsContext, 'startSession')
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Legacy RSA credential envelopes are not accepted for new sessions',
    });
  });
});
