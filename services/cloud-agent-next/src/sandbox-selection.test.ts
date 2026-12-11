import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';
import {
  getSandboxAllocation,
  getSandboxAllocationProvider,
  getSandboxAllocationRequest,
  sandboxAllocationSchema,
} from '@kilocode/worker-utils/sandbox-allocation';
import {
  KILO_HOSTED_REVIEW_ALLOCATION_MESSAGE,
  VERCEL_RUNTIME_UPGRADE_REASON,
  assertSandboxAllocationAvailable,
  assertVercelRuntimeSupports,
  getSandboxSelectionCapabilities,
  isSandboxAllocationAvailable,
  resolveVercelSelectionReadiness,
  vercelRuntimeUpgradeReason,
} from './sandbox-selection.js';
import { vercelRuntimeBaseDigest } from './byoc/vercel-runtime-base.js';
import { logger } from './logger.js';
import { classifySandboxId, selectSandboxForNewSession } from './sandbox-id.js';
import { appRouter } from './router.js';
import { ByocCredentialMissingError } from './byoc/vercel-credential-resolver.js';
import type * as ByocCredentialResolverModule from './byoc/vercel-credential-resolver.js';
import type { Env, TRPCContext } from './types.js';

const { fetchByocVercelEnrollmentMock, fetchByocVercelEnrollmentForUserMock } = vi.hoisted(() => ({
  fetchByocVercelEnrollmentMock: vi.fn(),
  fetchByocVercelEnrollmentForUserMock: vi.fn(),
}));
vi.mock('./byoc/vercel-credential-resolver.js', async importActual => {
  const actual = await importActual<typeof ByocCredentialResolverModule>();
  return {
    ...actual,
    fetchByocVercelEnrollment: fetchByocVercelEnrollmentMock,
    fetchByocVercelEnrollmentForUser: fetchByocVercelEnrollmentForUserMock,
  };
});

const { assertOrganizationMembershipMock } = vi.hoisted(() => ({
  assertOrganizationMembershipMock: vi.fn(),
}));
vi.mock('./router/handlers/organization-membership.js', () => ({
  assertOrganizationMembership: assertOrganizationMembershipMock,
}));

const configured = Object.assign({} as Env, {
  CONTAINER_USAGE_METER: { getBillingMode: vi.fn().mockResolvedValue('shadow') },
  SANDBOX_SELECTION_IDS: 'org-id',
  VERCEL_TOKEN: 'test-token',
  VERCEL_TEAM_ID: 'team-id',
  VERCEL_PROJECT_ID: 'project-id',
  VERCEL_SANDBOX_SNAPSHOT_ID: 'snapshot-id',
  VERCEL_SANDBOX_RUNTIME_BUILD_ID: 'build-id',
  VERCEL_SANDBOX_RUNTIME: 'node24',
  VERCEL_SANDBOX_INITIAL_TIMEOUT_MS: '300000',
  VERCEL_SANDBOX_EXTEND_DURATION_MS: '600000',
});
const owner = { userId: 'oauth/user', orgId: 'org-id' };

type Capabilities = Awaited<ReturnType<typeof getSandboxSelectionCapabilities>>;

const availableOptions = (capabilities: Capabilities) =>
  capabilities.options
    .filter(
      option =>
        option.unavailableReason === undefined && option.repositoryUnavailableReason === undefined
    )
    .map(option => option.allocation);

beforeEach(() => {
  fetchByocVercelEnrollmentMock.mockReset();
  fetchByocVercelEnrollmentForUserMock.mockReset();
  assertOrganizationMembershipMock.mockReset();
  assertOrganizationMembershipMock.mockResolvedValue(undefined);
  fetchByocVercelEnrollmentMock.mockResolvedValue({
    organizationId: owner.orgId,
    credentialId: 'f47ac10b-58cc-4372-a567-0e02b2c3d4aa',
    setupStatus: 'ready',
  });
  fetchByocVercelEnrollmentForUserMock.mockResolvedValue({
    userId: owner.userId,
    credentialId: 'f47ac10b-58cc-4372-a567-0e02b2c3d4ab',
    setupStatus: 'ready',
  });
});

describe('sandbox selection policy', () => {
  it.each([
    {
      name: 'isolated Cloudflare by default',
      overrides: {},
      expected: getSandboxAllocationRequest('cloudflare-containers-standard-3'),
    },
    {
      name: 'enforced default skips Vercel',
      overrides: {
        CLOUD_AGENT_CONTAINER_BILLING_ENABLED: 'true',
        CLOUD_AGENT_CONTAINER_BILLING_ORG_IDS: owner.orgId,
      },
      expected: getSandboxAllocationRequest('cloudflare-containers-standard-3'),
    },
  ])('previews $name consistently with actual routing', async ({ overrides, expected }) => {
    const env = { ...configured, ...overrides } as Env;
    const capabilities = await getSandboxSelectionCapabilities(env, owner);
    expect(capabilities.defaultDestination).toEqual(expected);
    const actual = await selectSandboxForNewSession({
      env,
      ...owner,
      sessionId: 'workspace_12345678-1234-1234-1234-123456789012',
    });
    expect(actual.provider).toBe(expected.provider.id);
    if (actual.provider === 'cloudflare') {
      expect(classifySandboxId(actual.sandboxId)).toBe('isolated-small');
    }
  });

  it('authorizes a BYOC allocation from the matching BYOC capability', () => {
    expect(
      isSandboxAllocationAvailable(
        {
          enabled: true,
          options: [
            {
              allocation: { provider: { id: 'vercel', account: 'byoc' }, instanceType: 'small' },
            },
          ],
        },
        'vercel-small'
      )
    ).toBe(true);
  });

  it.each([{ userId: owner.userId }, owner])(
    'defaults owners to native medium without selection permission: %j',
    async owner => {
      const env = {
        ...configured,
        SANDBOX_SELECTION_IDS: '',
      } as Env;

      expect(await getSandboxSelectionCapabilities(env, owner)).toEqual({
        enabled: false,
        options: [],
        defaultDestination: getSandboxAllocationRequest('cloudflare-containers-standard-3'),
      });
      const actual = await selectSandboxForNewSession({
        env,
        ...owner,
        sessionId: 'workspace_12345678-1234-1234-1234-123456789012',
      });
      expect(actual.provider).toBe('cloudflare-containers');
    }
  );

  it.each([
    { SANDBOX_SELECTION_IDS: undefined },
    { SANDBOX_SELECTION_IDS: '' },
    { SANDBOX_SELECTION_IDS: 'other-org' },
    { SANDBOX_SELECTION_IDS: '', NODE_ENV: 'development' },
  ])('disables selection without the owner allowlist: %j', async overrides => {
    const env = { ...configured, ...overrides } as Env;
    const capabilities = await getSandboxSelectionCapabilities(env, owner);
    expect(capabilities).toMatchObject({ enabled: false, options: [] });
    // The default stays visible so the UI can say where sessions run.
    expect(capabilities.defaultDestination).toEqual(
      (await getSandboxSelectionCapabilities({ ...env, SANDBOX_SELECTION_IDS: '*' } as Env, owner))
        .defaultDestination
    );
    for (const preset of sandboxAllocationSchema.options) {
      await expect(assertSandboxAllocationAvailable(env, owner, preset)).rejects.toThrow(
        preset === 'cloudflare-shared' || preset === 'isolated-standard'
          ? 'has been retired'
          : 'not enabled'
      );
    }
  });

  it('offers both native sizes without BYOC credentials', async () => {
    const capabilities = await getSandboxSelectionCapabilities(configured as Env, owner);
    expect(availableOptions(capabilities)).toEqual([
      getSandboxAllocationRequest('cloudflare-containers-standard-3'),
      getSandboxAllocationRequest('cloudflare-containers-standard-4'),
    ]);
    expect(
      capabilities.options.some(
        option =>
          getSandboxAllocation(option.allocation) === 'cloudflare-shared' ||
          getSandboxAllocation(option.allocation) === 'isolated-standard'
      )
    ).toBe(false);
  });

  it('enables personal selection when the user is listed', async () => {
    const env = { ...configured, SANDBOX_SELECTION_IDS: owner.userId } as Env;
    const capabilities = await getSandboxSelectionCapabilities(env, { userId: owner.userId });
    expect(capabilities.enabled).toBe(true);
    expect(availableOptions(capabilities)).toHaveLength(2);
  });

  it('enables personal selection for wildcard rollouts', async () => {
    const env = { ...configured, SANDBOX_SELECTION_IDS: '*' } as Env;
    expect((await getSandboxSelectionCapabilities(env, { userId: owner.userId })).enabled).toBe(
      true
    );
  });

  it('does not enable personal selection from an organization-only allowlist', async () => {
    expect(
      await getSandboxSelectionCapabilities(configured as Env, { userId: owner.userId })
    ).toMatchObject({ enabled: false, options: [] });
  });

  it('enables an organization session when the user is listed', async () => {
    const env = { ...configured, SANDBOX_SELECTION_IDS: owner.userId } as Env;
    expect((await getSandboxSelectionCapabilities(env, owner)).enabled).toBe(true);
  });

  it('enables selection for a listed owner', async () => {
    const env = { ...configured } as Env;
    const capabilities = await getSandboxSelectionCapabilities(env, owner);
    expect(capabilities.enabled).toBe(true);
    expect(availableOptions(capabilities)).toHaveLength(2);
    expect(capabilities.options.every(option => !('available' in option))).toBe(true);
    expect(JSON.stringify(capabilities)).not.toContain('test-token');
    for (const preset of sandboxAllocationSchema.options) {
      if (preset.startsWith('vercel-'))
        await expect(assertSandboxAllocationAvailable(env, owner, preset)).rejects.toThrow(
          'Configure Vercel BYOC'
        );
      else if (getSandboxAllocationProvider(preset) === 'aws-ec2')
        await expect(assertSandboxAllocationAvailable(env, owner, preset)).rejects.toThrow(
          'Configure AWS BYOC'
        );
      else if (preset === 'cloudflare-shared' || preset === 'isolated-standard')
        await expect(assertSandboxAllocationAvailable(env, owner, preset)).rejects.toThrow(
          'has been retired'
        );
      else
        await expect(assertSandboxAllocationAvailable(env, owner, preset)).resolves.toBeUndefined();
    }
  });

  it('offers only EC2 from a ready AWS connection', async () => {
    const userId = 'oauth/aws-selection-user';
    const providers: Array<string | null> = [];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = new URL(input instanceof Request ? input.url : input);
      providers.push(url.searchParams.get('provider'));
      return Response.json({
        credentialId: '11111111-1111-4111-8111-111111111111',
        userId,
        setupStatus: 'ready',
        credentialsEncrypted: {},
      });
    });
    try {
      const env = {
        ...configured,
        BYOC_AWS_IDS: userId,
        KILOCODE_BACKEND_BASE_URL: 'https://backend.example.test',
        INTERNAL_API_SECRET_PROD: { get: async () => 'synthetic-internal-secret' },
      } as Env;
      const capabilities = await getSandboxSelectionCapabilities(env, { userId });
      const available = availableOptions(capabilities).map(getSandboxAllocation);
      expect(available).toEqual(
        expect.arrayContaining(['aws-ec2-4g', 'aws-ec2-8g', 'aws-ec2-8g-4vcpu', 'aws-ec2-16g'])
      );
      expect(available).not.toContain('aws-ecs-8g');
      expect(providers.length).toBeGreaterThan(0);
      expect(providers.every(provider => provider === 'aws-ec2')).toBe(true);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it.each(Object.keys(configured).filter(key => key.startsWith('VERCEL_')))(
    'disables only Vercel when operational configuration %s is absent',
    async key => {
      const env = { ...configured, [key]: undefined } as Env;
      const capabilities = await getSandboxSelectionCapabilities(env, owner);
      expect(capabilities.enabled).toBe(true);
      expect(availableOptions(capabilities)).toEqual([
        getSandboxAllocationRequest('cloudflare-containers-standard-3'),
        getSandboxAllocationRequest('cloudflare-containers-standard-4'),
      ]);
      for (const preset of ['vercel-small', 'vercel-large'] as const) {
        await expect(assertSandboxAllocationAvailable(env, owner, preset)).rejects.toThrow(
          'Configure Vercel BYOC'
        );
      }
      await expect(
        assertSandboxAllocationAvailable(env, owner, 'cloudflare-single')
      ).resolves.toBeUndefined();
      await expect(
        assertSandboxAllocationAvailable(env, owner, 'isolated-standard')
      ).rejects.toThrow('has been retired');
    }
  );

  it('enables the picker from BYOC enrollment without the selection allowlist and keeps Cloudflare default', async () => {
    const env = {
      ...configured,
      SANDBOX_SELECTION_IDS: '',
      BYOC_VERCEL_IDS: owner.orgId,
    } as Env;
    const capabilities = await getSandboxSelectionCapabilities(env, owner);
    expect(capabilities.enabled).toBe(true);
    expect(capabilities.defaultDestination).toEqual(
      getSandboxAllocationRequest('cloudflare-containers-standard-3')
    );
    expect(availableOptions(capabilities)).toEqual([
      getSandboxAllocationRequest('cloudflare-containers-standard-3'),
      getSandboxAllocationRequest('cloudflare-containers-standard-4'),
      getSandboxAllocationRequest('vercel-small'),
      getSandboxAllocationRequest('vercel-large'),
    ]);
    await expect(
      assertSandboxAllocationAvailable(env, owner, 'cloudflare-single')
    ).resolves.toBeUndefined();
    for (const preset of ['cloudflare-shared', 'isolated-standard'] as const) {
      await expect(assertSandboxAllocationAvailable(env, owner, preset)).rejects.toThrow(
        'has been retired'
      );
    }
    await expect(
      assertSandboxAllocationAvailable(env, owner, 'vercel-small')
    ).resolves.toBeUndefined();
  });

  it('resolves ready BYOC credentials without forcing Vercel over the Cloudflare default', async () => {
    const env = {
      ...configured,
      SANDBOX_SELECTION_IDS: '',
      BYOC_VERCEL_IDS: owner.orgId,
    } as Env;

    const readiness = await resolveVercelSelectionReadiness(env, owner);
    expect(readiness).toEqual({});

    const capabilities = await getSandboxSelectionCapabilities(env, owner, readiness);
    expect(capabilities.defaultDestination).toEqual(
      getSandboxAllocationRequest('cloudflare-containers-standard-3')
    );
    expect(isSandboxAllocationAvailable(capabilities, 'vercel-small')).toBe(true);
    expect(isSandboxAllocationAvailable(capabilities, 'cloudflare-containers-standard-3')).toBe(
      true
    );
  });

  it.each([
    ['pending', { setupStatus: 'pending' }],
    ['building', { setupStatus: 'building' }],
    ['failed', { setupStatus: 'failed' }],
  ] as const)(
    'disables only Vercel when BYOC credential setup is %s',
    async (_status, enrollment) => {
      const env = {
        ...configured,
        SANDBOX_SELECTION_IDS: owner.orgId,
        BYOC_VERCEL_IDS: owner.orgId,
      } as Env;
      fetchByocVercelEnrollmentMock.mockResolvedValue({
        organizationId: owner.orgId,
        credentialId: 'f47ac10b-58cc-4372-a567-0e02b2c3d4ac',
        ...enrollment,
      });

      const readiness = await resolveVercelSelectionReadiness(env, owner);
      expect(readiness.vercelUnavailableReason).toBeTruthy();

      const capabilities = await getSandboxSelectionCapabilities(env, owner, readiness);
      expect(capabilities.defaultDestination).toEqual(
        getSandboxAllocationRequest('cloudflare-containers-standard-3')
      );
      expect(availableOptions(capabilities)).toEqual([
        getSandboxAllocationRequest('cloudflare-containers-standard-3'),
        getSandboxAllocationRequest('cloudflare-containers-standard-4'),
      ]);
      expect(isSandboxAllocationAvailable(capabilities, 'vercel-small')).toBe(false);
      expect(isSandboxAllocationAvailable(capabilities, 'cloudflare-single')).toBe(true);
    }
  );

  it('disables only Vercel when BYOC credentials are missing', async () => {
    const env = {
      ...configured,
      SANDBOX_SELECTION_IDS: owner.orgId,
      BYOC_VERCEL_IDS: owner.orgId,
    } as Env;
    fetchByocVercelEnrollmentMock.mockRejectedValue(new ByocCredentialMissingError(owner.orgId));

    const readiness = await resolveVercelSelectionReadiness(env, owner);
    const capabilities = await getSandboxSelectionCapabilities(env, owner, readiness);
    expect(readiness.vercelUnavailableReason).toBeTruthy();
    expect(isSandboxAllocationAvailable(capabilities, 'vercel-small')).toBe(false);
    expect(isSandboxAllocationAvailable(capabilities, 'cloudflare-single')).toBe(true);
  });

  it('disables only Vercel when BYOC credential lookup fails', async () => {
    const env = {
      ...configured,
      SANDBOX_SELECTION_IDS: owner.orgId,
      BYOC_VERCEL_IDS: owner.orgId,
    } as Env;
    fetchByocVercelEnrollmentMock.mockRejectedValue(new Error('credential service unavailable'));

    const capabilities = await getSandboxSelectionCapabilities(env, owner, {
      ...(await resolveVercelSelectionReadiness(env, owner)),
    });
    expect(isSandboxAllocationAvailable(capabilities, 'vercel-small')).toBe(false);
    expect(isSandboxAllocationAvailable(capabilities, 'cloudflare-containers-standard-3')).toBe(
      true
    );
  });

  it('keeps Vercel statically selectable for launch even when credentials are not ready', async () => {
    const env = {
      ...configured,
      SANDBOX_SELECTION_IDS: owner.orgId,
      BYOC_VERCEL_IDS: owner.orgId,
    } as Env;
    await expect(
      assertSandboxAllocationAvailable(env, owner, 'vercel-small')
    ).resolves.toBeUndefined();
  });

  it('hands the invocation context to both BYOC enrollment lookups', async () => {
    const ctx = { waitUntil: vi.fn() };
    const env = { SANDBOX_SELECTION_IDS: '*', BYOC_VERCEL_IDS: '*' } as Env;

    await resolveVercelSelectionReadiness(env, owner, undefined, ctx);
    await resolveVercelSelectionReadiness(env, { userId: owner.userId }, undefined, ctx);

    expect(fetchByocVercelEnrollmentMock).toHaveBeenCalledWith(env, owner.orgId, ctx);
    expect(fetchByocVercelEnrollmentForUserMock).toHaveBeenCalledWith(env, owner.userId, ctx);
  });

  it('uses the personal BYOC credential lookup without platform credentials', async () => {
    const env = { SANDBOX_SELECTION_IDS: '*', BYOC_VERCEL_IDS: '*' } as Env;
    const personal = { userId: owner.userId };

    await expect(resolveVercelSelectionReadiness(env, personal)).resolves.toEqual({});
    expect(fetchByocVercelEnrollmentForUserMock).toHaveBeenCalledWith(env, owner.userId, undefined);
    expect(fetchByocVercelEnrollmentMock).not.toHaveBeenCalled();

    const capabilities = await getSandboxSelectionCapabilities(env, personal);
    expect(capabilities.defaultDestination).toEqual(
      getSandboxAllocationRequest('cloudflare-containers-standard-3')
    );
    expect(availableOptions(capabilities)).toContainEqual(
      getSandboxAllocationRequest('vercel-small')
    );
  });

  it('fails Vercel closed for enforced organization billing', async () => {
    const env = {
      ...configured,
      CLOUD_AGENT_CONTAINER_BILLING_ENABLED: 'true',
      CLOUD_AGENT_CONTAINER_BILLING_ORG_IDS: owner.orgId,
    } as Env;
    const capabilities = await getSandboxSelectionCapabilities(env, owner);
    expect(availableOptions(capabilities)).toEqual([
      getSandboxAllocationRequest('cloudflare-containers-standard-3'),
      getSandboxAllocationRequest('cloudflare-containers-standard-4'),
    ]);
    for (const preset of ['vercel-small', 'vercel-large'] as const) {
      await expect(assertSandboxAllocationAvailable(env, owner, preset)).rejects.toThrow(
        'Configure Vercel BYOC'
      );
    }
    await expect(
      assertSandboxAllocationAvailable(env, owner, 'cloudflare-single')
    ).resolves.toBeUndefined();
  });

  it('offers every Cloudflare containers size', async () => {
    const options = availableOptions(
      await getSandboxSelectionCapabilities(configured as Env, owner)
    );
    expect(options).toContainEqual(getSandboxAllocationRequest('cloudflare-containers-standard-3'));
    expect(options).toContainEqual(getSandboxAllocationRequest('cloudflare-containers-standard-4'));
    for (const allocation of [
      'cloudflare-containers-standard-3',
      'cloudflare-containers-standard-4',
    ] as const) {
      await expect(
        assertSandboxAllocationAvailable(configured as Env, owner, allocation)
      ).resolves.toBeUndefined();
    }
  });

  it('offers both native sizes under enforced organization billing', async () => {
    const env = {
      ...configured,
      CLOUD_AGENT_CONTAINER_BILLING_ENABLED: 'true',
      CLOUD_AGENT_CONTAINER_BILLING_ORG_IDS: owner.orgId,
    } as Env;
    const capabilities = await getSandboxSelectionCapabilities(env, owner);
    const options = capabilities.options.map(option => option.allocation);
    expect(options).toContainEqual(getSandboxAllocationRequest('cloudflare-containers-standard-3'));
    expect(options).toContainEqual(getSandboxAllocationRequest('cloudflare-containers-standard-4'));
    expect(capabilities.defaultDestination).toEqual(
      getSandboxAllocationRequest('cloudflare-containers-standard-3')
    );
    expect(options).toContainEqual(capabilities.defaultDestination);
    expect(isSandboxAllocationAvailable(capabilities, 'cloudflare-containers-standard-4')).toBe(
      true
    );
  });

  it.each(['github', 'gitlab', 'bitbucket'] as const)(
    'offers enrolled Vercel compute for managed %s repositories',
    async repositoryType => {
      const capabilities = await getSandboxSelectionCapabilities(
        { ...configured, BYOC_VERCEL_IDS: owner.orgId } as Env,
        owner,
        { repositoryType }
      );
      const vercel = capabilities.options.find(
        option => getSandboxAllocation(option.allocation) === 'vercel-small'
      );
      expect(vercel?.unavailableReason).toBeUndefined();
      expect(vercel?.repositoryUnavailableReason).toBeUndefined();
      expect(isSandboxAllocationAvailable(capabilities, 'vercel-small')).toBe(true);
    }
  );

  it.each(['git'] as const)('offers enrolled Vercel compute for %s', async repositoryType => {
    const capabilities = await getSandboxSelectionCapabilities(
      { ...configured, BYOC_VERCEL_IDS: owner.orgId } as Env,
      owner,
      {
        repositoryType,
      }
    );
    const vercel = capabilities.options.find(
      option => getSandboxAllocation(option.allocation) === 'vercel-small'
    );
    expect(vercel?.unavailableReason).toBeUndefined();
    expect(vercel?.repositoryUnavailableReason).toBeUndefined();
    expect(isSandboxAllocationAvailable(capabilities, 'vercel-small')).toBe(true);
  });

  it('offers enrolled Vercel compute for a remediation origin on the current base', async () => {
    const capabilities = await getSandboxSelectionCapabilities(
      { ...configured, BYOC_VERCEL_IDS: owner.orgId } as Env,
      owner,
      { capability: 'remediation' }
    );
    expect(isSandboxAllocationAvailable(capabilities, 'vercel-small')).toBe(true);
    expect(isSandboxAllocationAvailable(capabilities, 'cloudflare-single')).toBe(true);
  });

  it('marks Vercel unavailable with the upgrade reason while Cloudflare stays eligible', async () => {
    const capabilities = await getSandboxSelectionCapabilities(
      { ...configured, BYOC_VERCEL_IDS: owner.orgId } as Env,
      owner,
      { capability: 'remediation', vercelUnavailableReason: VERCEL_RUNTIME_UPGRADE_REASON }
    );
    const vercel = capabilities.options.find(
      option => getSandboxAllocation(option.allocation) === 'vercel-small'
    );
    expect(vercel?.unavailableReason).toBe(VERCEL_RUNTIME_UPGRADE_REASON);
    expect(vercel?.repositoryUnavailableReason).toBeUndefined();
    expect(isSandboxAllocationAvailable(capabilities, 'vercel-small')).toBe(false);
    expect(isSandboxAllocationAvailable(capabilities, 'cloudflare-single')).toBe(true);
  });

  it('rejects retired explicit allocations and keeps the single alias', async () => {
    for (const retired of ['cloudflare-shared', 'isolated-standard'] as const) {
      await expect(
        assertSandboxAllocationAvailable(configured as Env, owner, retired)
      ).rejects.toThrow('has been retired');
      expect(isSandboxAllocationAvailable({ enabled: true, options: [] }, retired)).toBe(false);
    }
    await expect(
      assertSandboxAllocationAvailable(configured as Env, owner, 'cloudflare-single')
    ).resolves.toBeUndefined();
    expect(isSandboxAllocationAvailable({ enabled: false, options: [] }, 'cloudflare-single')).toBe(
      false
    );
  });
});

describe('Vercel runtime upgrade gate', () => {
  const byocEnv = {
    ...configured,
    SANDBOX_SELECTION_IDS: owner.orgId,
    BYOC_VERCEL_IDS: owner.orgId,
  } as Env;

  function enrolledWith(runtimeDigest: string | null | undefined) {
    fetchByocVercelEnrollmentMock.mockResolvedValue({
      organizationId: owner.orgId,
      credentialId: 'f47ac10b-58cc-4372-a567-0e02b2c3d4ad',
      setupStatus: 'ready',
      ...(runtimeDigest === undefined ? {} : { runtimeDigest }),
    });
  }

  it('names the settings place and action', () => {
    expect(VERCEL_RUNTIME_UPGRADE_REASON).toContain('Cloud Agent settings');
    expect(VERCEL_RUNTIME_UPGRADE_REASON).toContain('Compute');
    expect(VERCEL_RUNTIME_UPGRADE_REASON).toContain('"Upgrade runtime"');
  });

  it('accepts the current base digest for a tool-dependent session', async () => {
    const current = await vercelRuntimeBaseDigest();
    await expect(
      vercelRuntimeUpgradeReason({ runtimeDigest: current }, 'remediation')
    ).resolves.toBeUndefined();
    enrolledWith(current);
    await expect(resolveVercelSelectionReadiness(byocEnv, owner, 'remediation')).resolves.toEqual(
      {}
    );
  });

  it.each([
    ['an older base digest', 'downloaded-base-v1:older'],
    ['no stored digest', null],
    ['an older web response', undefined],
  ] as const)('asks for an upgrade for %s', async (_name, runtimeDigest) => {
    await expect(vercelRuntimeUpgradeReason({ runtimeDigest }, 'remediation')).resolves.toBe(
      VERCEL_RUNTIME_UPGRADE_REASON
    );
    enrolledWith(runtimeDigest);
    await expect(resolveVercelSelectionReadiness(byocEnv, owner, 'remediation')).resolves.toEqual({
      vercelUnavailableReason: VERCEL_RUNTIME_UPGRADE_REASON,
    });
    await expect(
      assertVercelRuntimeSupports({ runtimeDigest }, 'remediation')
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: VERCEL_RUNTIME_UPGRADE_REASON });
  });

  it('does not block a session without a tool capability on an older base', async () => {
    enrolledWith('downloaded-base-v1:older');
    await expect(
      vercelRuntimeUpgradeReason({ runtimeDigest: 'downloaded-base-v1:older' }, undefined)
    ).resolves.toBeUndefined();
    await expect(resolveVercelSelectionReadiness(byocEnv, owner)).resolves.toEqual({});
    await expect(
      assertVercelRuntimeSupports({ runtimeDigest: null }, undefined)
    ).resolves.toBeUndefined();
  });

  it('reports setup readiness before the runtime digest', async () => {
    fetchByocVercelEnrollmentMock.mockResolvedValue({
      organizationId: owner.orgId,
      credentialId: 'f47ac10b-58cc-4372-a567-0e02b2c3d4ae',
      setupStatus: 'building',
    });
    const readiness = await resolveVercelSelectionReadiness(byocEnv, owner, 'remediation');
    expect(readiness.vercelUnavailableReason).toBeTruthy();
    expect(readiness.vercelUnavailableReason).not.toBe(VERCEL_RUNTIME_UPGRADE_REASON);
  });

  it('does not log a missing Vercel enrollment as an unexpected review lookup failure', async () => {
    const withFields = vi.spyOn(logger, 'withFields');
    try {
      fetchByocVercelEnrollmentMock.mockRejectedValue(new ByocCredentialMissingError(owner.orgId));
      await expect(resolveVercelSelectionReadiness(byocEnv, owner, 'review')).resolves.toEqual({
        vercelUnavailableReason: 'Vercel compute setup is not ready',
      });
      expect(withFields).not.toHaveBeenCalled();
    } finally {
      withFields.mockRestore();
    }
  });

  it('logs a generic review lookup failure once and keeps the default fallback', async () => {
    const withFields = vi.spyOn(logger, 'withFields');
    try {
      fetchByocVercelEnrollmentMock.mockRejectedValue(new Error('credential service unavailable'));
      await expect(resolveVercelSelectionReadiness(byocEnv, owner, 'review')).resolves.toEqual({
        vercelUnavailableReason: 'Vercel compute setup is not ready',
      });
      expect(withFields).toHaveBeenCalledTimes(1);
      expect(withFields).toHaveBeenCalledWith(
        expect.objectContaining({
          logTag: 'vercel_selection_readiness_lookup_failed',
          orgId: owner.orgId,
        })
      );
    } finally {
      withFields.mockRestore();
    }
  });

  it('does not log a general offer readiness failure', async () => {
    const withFields = vi.spyOn(logger, 'withFields');
    try {
      fetchByocVercelEnrollmentMock.mockRejectedValue(new Error('credential service unavailable'));
      await expect(resolveVercelSelectionReadiness(byocEnv, owner)).resolves.toEqual({
        vercelUnavailableReason: 'Vercel compute setup is not ready',
      });
      expect(withFields).not.toHaveBeenCalled();
    } finally {
      withFields.mockRestore();
    }
  });

  it('gates a review allocation on the snapshot the review tools need', async () => {
    enrolledWith(await vercelRuntimeBaseDigest());
    await expect(
      assertSandboxAllocationAvailable(byocEnv, owner, 'vercel-small', 'github', 'review')
    ).resolves.toBeUndefined();

    enrolledWith('downloaded-base-v1:older');
    await expect(
      assertSandboxAllocationAvailable(byocEnv, owner, 'vercel-small', 'github', 'review')
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: VERCEL_RUNTIME_UPGRADE_REASON });
    // A caller that needs no review tools keeps the static launch check.
    await expect(
      assertSandboxAllocationAvailable(byocEnv, owner, 'vercel-small', 'github')
    ).resolves.toBeUndefined();
  });

  it.each([
    ['no stored digest', null],
    ['an older web response', undefined],
  ] as const)('gates a review allocation with %s', async (_name, runtimeDigest) => {
    enrolledWith(runtimeDigest);
    await expect(
      assertSandboxAllocationAvailable(byocEnv, owner, 'vercel-small', 'github', 'review')
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: VERCEL_RUNTIME_UPGRADE_REASON });
  });
});

describe('review offer eligibility', () => {
  const orgId = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
  const admin = { userId: 'oauth/admin', orgId };

  it('does not grant a review from the administrator personal allowlist entry', async () => {
    const env = { ...configured, SANDBOX_SELECTION_IDS: admin.userId } as Env;

    const capabilities = await getSandboxSelectionCapabilities(env, admin, {
      capability: 'review',
    });
    expect(capabilities).toMatchObject({ enabled: false, options: [] });
    await expect(
      assertSandboxAllocationAvailable(
        env,
        admin,
        'cloudflare-containers-standard-3',
        'github',
        'review'
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // The same administrator keeps their general Cloud Agent offers.
    expect((await getSandboxSelectionCapabilities(env, admin)).enabled).toBe(true);
  });

  it('does not offer Kilo-hosted container sizes for a review', async () => {
    const env = { ...configured, SANDBOX_SELECTION_IDS: orgId } as Env;

    const capabilities = await getSandboxSelectionCapabilities(env, admin, {
      capability: 'review',
    });

    for (const allocation of [
      'cloudflare-containers-standard-3',
      'cloudflare-containers-standard-4',
    ] as const) {
      const option = capabilities.options.find(
        candidate => getSandboxAllocation(candidate.allocation) === allocation
      );
      expect(option?.unavailableReason).toBe(KILO_HOSTED_REVIEW_ALLOCATION_MESSAGE);
      expect(isSandboxAllocationAvailable(capabilities, allocation)).toBe(false);
    }

    // The same organization keeps both container sizes for general Cloud Agent work.
    expect(availableOptions(await getSandboxSelectionCapabilities(env, admin))).toEqual([
      getSandboxAllocationRequest('cloudflare-containers-standard-3'),
      getSandboxAllocationRequest('cloudflare-containers-standard-4'),
    ]);
  });

  it('keeps the policy refusal when billing fails for an organization with no selection', async () => {
    const getBillingMode = vi.fn().mockRejectedValue(new Error('unavailable'));
    const env = {
      ...configured,
      SANDBOX_SELECTION_IDS: '',
      BYOC_VERCEL_IDS: '',
      BYOC_AWS_IDS: '',
      CONTAINER_USAGE_METER: { getBillingMode },
    } as unknown as Env;

    await expect(
      getSandboxSelectionCapabilities(env, admin, { capability: 'review' })
    ).resolves.toMatchObject({ enabled: false, options: [] });
    await expect(
      assertSandboxAllocationAvailable(
        env,
        admin,
        'cloudflare-containers-standard-3',
        'github',
        'review'
      )
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Sandbox selection is not enabled for this owner',
    });
    expect(getBillingMode).not.toHaveBeenCalled();
  });

  it('keeps the hosted-size policy reason for a review when billing fails', async () => {
    const getBillingMode = vi.fn().mockRejectedValue(new Error('unavailable'));
    const env = {
      ...configured,
      SANDBOX_SELECTION_IDS: orgId,
      CONTAINER_USAGE_METER: { getBillingMode },
    } as unknown as Env;

    const capabilities = await getSandboxSelectionCapabilities(env, admin, {
      capability: 'review',
    });

    for (const allocation of [
      'cloudflare-containers-standard-3',
      'cloudflare-containers-standard-4',
    ] as const) {
      const option = capabilities.options.find(
        candidate => getSandboxAllocation(candidate.allocation) === allocation
      );
      expect(option?.unavailableReason).toBe(KILO_HOSTED_REVIEW_ALLOCATION_MESSAGE);
    }
    expect(getBillingMode).not.toHaveBeenCalled();

    // General Cloud Agent offers keep the billing check.
    const generalEnv = {
      ...configured,
      SANDBOX_SELECTION_IDS: '',
      CONTAINER_USAGE_METER: { getBillingMode },
    } as unknown as Env;
    await expect(getSandboxSelectionCapabilities(generalEnv, admin)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(getBillingMode).toHaveBeenCalledTimes(4);
  });

  it('never grants a review to a personal owner', async () => {
    const env = { ...configured, SANDBOX_SELECTION_IDS: '*' } as Env;

    await expect(
      getSandboxSelectionCapabilities(env, { userId: 'oauth/personal' }, { capability: 'review' })
    ).resolves.toMatchObject({ enabled: false, options: [] });
  });

  it('returns no review offer to a paid personal owner, before any billing lookup', async () => {
    const getBillingMode = vi.fn().mockResolvedValue('paid');
    const env = {
      ...configured,
      SANDBOX_SELECTION_IDS: '',
      CONTAINER_USAGE_METER: { getBillingMode },
    } as unknown as Env;
    const personal = { userId: 'oauth/personal' };

    await expect(
      getSandboxSelectionCapabilities(env, personal, { capability: 'review' })
    ).resolves.toMatchObject({ enabled: false, options: [] });
    expect(getBillingMode).not.toHaveBeenCalled();

    // The same personal account keeps its general paid Cloud Agent offers.
    const general = await getSandboxSelectionCapabilities(env, personal);
    expect(general.enabled).toBe(true);
    expect(isSandboxAllocationAvailable(general, 'cloudflare-containers-standard-3')).toBe(true);
    expect(getBillingMode).toHaveBeenCalled();
  });

  it('gates an organization Vercel review on the organization enrollment', async () => {
    const env = {
      ...configured,
      SANDBOX_SELECTION_IDS: '',
      BYOC_VERCEL_IDS: orgId,
    } as Env;
    fetchByocVercelEnrollmentMock.mockResolvedValue({
      organizationId: orgId,
      credentialId: 'f47ac10b-58cc-4372-a567-0e02b2c3d4af',
      setupStatus: 'ready',
      runtimeDigest: await vercelRuntimeBaseDigest(),
    });

    const readiness = await resolveVercelSelectionReadiness(env, admin, 'review');
    const capabilities = await getSandboxSelectionCapabilities(env, admin, {
      capability: 'review',
      ...readiness,
    });

    expect(readiness).toEqual({});
    expect(isSandboxAllocationAvailable(capabilities, 'vercel-small')).toBe(true);
  });
});

describe('sandbox selection API', () => {
  const caller = (env: Env) =>
    appRouter.createCaller({
      env,
      userId: owner.userId,
      authToken: 'test-token',
      request: new Request('http://localhost'),
    } as TRPCContext);

  const organizationId = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
  const scopedCaller = (env: Env, tokenOrganizationId: string | undefined) =>
    appRouter.createCaller({
      env,
      userId: '',
      authToken: '',
      utsAllocationOffersUserId: owner.userId,
      utsAllocationOffersOrganizationId: tokenOrganizationId,
      request: new Request('http://localhost'),
    } as TRPCContext);

  it('binds an organization-scoped offers identity to the organization it names', async () => {
    const env = {
      ...configured,
      HYPERDRIVE: { connectionString: 'postgres://test' },
    } as unknown as Env;

    await expect(
      scopedCaller(env, organizationId).getSandboxSelectionOptions({
        kilocodeOrganizationId: organizationId,
      })
    ).resolves.toBeDefined();
    expect(assertOrganizationMembershipMock).toHaveBeenCalledWith(
      expect.anything(),
      owner.userId,
      organizationId
    );

    assertOrganizationMembershipMock.mockClear();
    for (const input of [{ kilocodeOrganizationId: organizationId }, {}]) {
      await expect(
        scopedCaller(env, '22222222-2222-4222-8222-222222222222').getSandboxSelectionOptions(input)
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(assertOrganizationMembershipMock).not.toHaveBeenCalled();
  });

  it('serves the canonical tenant offers for an upper-case request id', async () => {
    const env = {
      ...configured,
      SANDBOX_SELECTION_IDS: organizationId,
      HYPERDRIVE: { connectionString: 'postgres://test' },
    } as unknown as Env;
    const canonical = await caller(env).getSandboxSelectionOptions({
      kilocodeOrganizationId: organizationId,
    });
    expect(canonical.enabled).toBe(true);
    expect(availableOptions(canonical).map(getSandboxAllocation)).toEqual(
      expect.arrayContaining(['cloudflare-containers-standard-3'])
    );

    await expect(
      scopedCaller(env, organizationId).getSandboxSelectionOptions({
        kilocodeOrganizationId: organizationId.toUpperCase(),
      })
    ).resolves.toEqual(canonical);
    expect(assertOrganizationMembershipMock).toHaveBeenCalledWith(
      expect.anything(),
      owner.userId,
      organizationId
    );
  });

  it('refuses a matching tenant whose membership was removed', async () => {
    const env = {
      ...configured,
      HYPERDRIVE: { connectionString: 'postgres://test' },
    } as unknown as Env;
    assertOrganizationMembershipMock.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'Organization membership is required' })
    );
    await expect(
      scopedCaller(env, organizationId).getSandboxSelectionOptions({
        kilocodeOrganizationId: organizationId,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('offers both providers when BYOC enrollment has ready credentials', async () => {
    const env = {
      ...configured,
      SANDBOX_SELECTION_IDS: '',
      BYOC_VERCEL_IDS: '*',
    } as Env;

    const result = await caller(env).getSandboxSelectionOptions({});
    expect(result.enabled).toBe(true);
    expect(result.defaultDestination).toEqual(
      getSandboxAllocationRequest('cloudflare-containers-standard-3')
    );
    expect(availableOptions(result)).toEqual([
      getSandboxAllocationRequest('cloudflare-containers-standard-3'),
      getSandboxAllocationRequest('cloudflare-containers-standard-4'),
      getSandboxAllocationRequest('vercel-small'),
      getSandboxAllocationRequest('vercel-large'),
    ]);
  });

  it('keeps Cloudflare choices and disables only Vercel when credentials are not ready', async () => {
    const env = {
      ...configured,
      SANDBOX_SELECTION_IDS: '',
      BYOC_VERCEL_IDS: '*',
    } as Env;
    fetchByocVercelEnrollmentForUserMock.mockResolvedValue({
      userId: owner.userId,
      credentialId: 'f47ac10b-58cc-4372-a567-0e02b2c3d4ad',
      setupStatus: 'pending',
    });

    const result = await caller(env).getSandboxSelectionOptions({});
    expect(result.defaultDestination).toEqual(
      getSandboxAllocationRequest('cloudflare-containers-standard-3')
    );
    expect(availableOptions(result)).toEqual([
      getSandboxAllocationRequest('cloudflare-containers-standard-3'),
      getSandboxAllocationRequest('cloudflare-containers-standard-4'),
    ]);
    const vercel = result.options.find(
      option => getSandboxAllocation(option.allocation) === 'vercel-small'
    );
    expect(vercel?.unavailableReason).toBeTruthy();
  });

  it('marks a stale Vercel runtime unavailable for a review offer only', async () => {
    const env = {
      ...configured,
      BYOC_VERCEL_IDS: organizationId,
      HYPERDRIVE: { connectionString: 'postgres://test' },
    } as unknown as Env;
    fetchByocVercelEnrollmentMock.mockResolvedValue({
      organizationId,
      credentialId: 'f47ac10b-58cc-4372-a567-0e02b2c3d4af',
      setupStatus: 'ready',
      runtimeDigest: 'downloaded-base-v1:older',
    });
    const input = {
      kilocodeOrganizationId: organizationId,
      repositoryType: 'github' as const,
    };

    const review = await caller(env).getSandboxSelectionOptions({
      ...input,
      capability: 'review',
    });
    const reviewVercel = review.options.find(
      option => getSandboxAllocation(option.allocation) === 'vercel-small'
    );
    expect(reviewVercel?.unavailableReason).toBe(VERCEL_RUNTIME_UPGRADE_REASON);
    expect(isSandboxAllocationAvailable(review, 'vercel-small')).toBe(false);
    // A Kilo-hosted container size is not a review choice either.
    expect(isSandboxAllocationAvailable(review, 'cloudflare-containers-standard-3')).toBe(false);

    // The general Cloud Agent offer keeps the static launch check and both choices.
    const general = await caller(env).getSandboxSelectionOptions({
      kilocodeOrganizationId: organizationId,
    });
    expect(isSandboxAllocationAvailable(general, 'vercel-small')).toBe(true);
    expect(isSandboxAllocationAvailable(general, 'cloudflare-containers-standard-3')).toBe(true);
  });
});
