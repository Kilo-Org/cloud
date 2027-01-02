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
  RETIRED_SANDBOX_ALLOCATION_MESSAGE,
  assertSandboxAllocationAvailable,
  eligibleSavedSandboxAllocations,
  getSandboxSelectionCapabilities,
  isSandboxAllocationAvailable,
} from './sandbox-selection.js';
import { classifySandboxId, selectSandboxForNewSession } from './sandbox-id.js';
import { appRouter } from './router.js';
import type { Env, TRPCContext } from './types.js';

const { assertOrganizationMembershipMock } = vi.hoisted(() => ({
  assertOrganizationMembershipMock: vi.fn(),
}));
vi.mock('./router/handlers/organization-membership.js', () => ({
  assertOrganizationMembership: assertOrganizationMembershipMock,
}));

const configured = Object.assign({} as Env, {
  CONTAINER_USAGE_METER: {
    getBillingPolicy: vi.fn().mockResolvedValue({ policy: 'shadow', admitted: false }),
  },
  SANDBOX_SELECTION_IDS: 'org-id',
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
  assertOrganizationMembershipMock.mockReset();
  assertOrganizationMembershipMock.mockResolvedValue(undefined);
});

describe('eligibleSavedSandboxAllocations', () => {
  it('keeps eligible saved allocations in repository-before-context order', () => {
    expect(
      eligibleSavedSandboxAllocations(
        ['cloudflare-containers-standard-4', 'cloudflare-containers-standard-3'],
        undefined
      )
    ).toEqual(['cloudflare-containers-standard-4', 'cloudflare-containers-standard-3']);
    expect(
      eligibleSavedSandboxAllocations(
        ['cloudflare-single', 'made-up-allocation', 'cloudflare-containers-standard-4'],
        undefined
      )
    ).toEqual(['cloudflare-containers-standard-4']);
  });

  it('drops saved allocations whose provider cannot enforce the requested egress policy', () => {
    expect(
      eligibleSavedSandboxAllocations(['cloudflare-single', 'cloudflare-containers-standard-4'], {
        egressMode: 'allowlist',
      })
    ).toEqual(['cloudflare-containers-standard-4']);
    expect(
      eligibleSavedSandboxAllocations(['cloudflare-single', 'cloudflare-containers-standard-4'], {
        egressAudit: true,
      })
    ).toEqual(['cloudflare-containers-standard-4']);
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
      name: 'the enforced billing default',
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
          options: [{ allocation: getSandboxAllocationRequest('aws-ec2-4g') }],
        },
        'aws-ec2-4g'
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
        preset === 'cloudflare-shared' ||
          preset === 'isolated-standard' ||
          preset.startsWith('vercel-')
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
          RETIRED_SANDBOX_ALLOCATION_MESSAGE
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

  it('rejects retired explicit allocations and keeps the single alias', async () => {
    for (const retired of [
      'cloudflare-shared',
      'isolated-standard',
      'vercel-small',
      'vercel-large',
    ] as const) {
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
      assertSandboxAllocationAvailable(env, admin, 'cloudflare-containers-standard-3', 'review')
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
    const getBillingPolicy = vi.fn().mockRejectedValue(new Error('unavailable'));
    const env = {
      ...configured,
      SANDBOX_SELECTION_IDS: '',
      BYOC_AWS_IDS: '',
      CONTAINER_USAGE_METER: { getBillingPolicy },
    } as unknown as Env;

    await expect(
      getSandboxSelectionCapabilities(env, admin, { capability: 'review' })
    ).resolves.toMatchObject({ enabled: false, options: [] });
    await expect(
      assertSandboxAllocationAvailable(env, admin, 'cloudflare-containers-standard-3', 'review')
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Sandbox selection is not enabled for this owner',
    });
    expect(getBillingPolicy).toHaveBeenCalledTimes(4);
  });

  it('keeps the hosted-size policy reason for a review when billing fails', async () => {
    const getBillingPolicy = vi.fn().mockRejectedValue(new Error('unavailable'));
    const env = {
      ...configured,
      SANDBOX_SELECTION_IDS: orgId,
      CONTAINER_USAGE_METER: { getBillingPolicy },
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
    expect(getBillingPolicy).not.toHaveBeenCalled();

    // General Cloud Agent offers keep the billing check.
    const generalEnv = {
      ...configured,
      SANDBOX_SELECTION_IDS: '',
      CONTAINER_USAGE_METER: { getBillingPolicy },
    } as unknown as Env;
    await expect(getSandboxSelectionCapabilities(generalEnv, admin)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(getBillingPolicy).toHaveBeenCalledTimes(4);
  });

  it('keeps the dedicated review container policy for a review offer', async () => {
    const getBillingPolicy = vi.fn().mockResolvedValue({ policy: 'charged', admitted: true });
    const env = {
      ...configured,
      SANDBOX_SELECTION_IDS: '',
      BYOC_AWS_IDS: '',
      CONTAINER_USAGE_METER: { getBillingPolicy },
    } as unknown as Env;

    const capabilities = await getSandboxSelectionCapabilities(env, admin, {
      capability: 'review',
    });
    expect(capabilities.enabled).toBe(true);
    expect(getBillingPolicy).toHaveBeenCalledWith({
      service: 'cloud-agent-next-sandbox-containers-code-review',
      subject: { type: 'org', id: orgId },
    });
  });

  it('never grants a review to a personal owner', async () => {
    const env = { ...configured, SANDBOX_SELECTION_IDS: '*' } as Env;

    await expect(
      getSandboxSelectionCapabilities(env, { userId: 'oauth/personal' }, { capability: 'review' })
    ).resolves.toMatchObject({ enabled: false, options: [] });
  });

  it('returns no review offer to a paid personal owner, before any billing lookup', async () => {
    const getBillingPolicy = vi.fn().mockResolvedValue({ policy: 'charged', admitted: true });
    const env = {
      ...configured,
      SANDBOX_SELECTION_IDS: '',
      CONTAINER_USAGE_METER: { getBillingPolicy },
    } as unknown as Env;
    const personal = { userId: 'oauth/personal' };

    await expect(
      getSandboxSelectionCapabilities(env, personal, { capability: 'review' })
    ).resolves.toMatchObject({ enabled: false, options: [] });
    expect(getBillingPolicy).not.toHaveBeenCalled();

    // The same personal account keeps its general paid Cloud Agent offers.
    const general = await getSandboxSelectionCapabilities(env, personal);
    expect(general.enabled).toBe(true);
    expect(isSandboxAllocationAvailable(general, 'cloudflare-containers-standard-3')).toBe(true);
    expect(getBillingPolicy).toHaveBeenCalled();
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
});
