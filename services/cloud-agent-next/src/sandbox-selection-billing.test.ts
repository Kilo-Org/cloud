import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContainerBillingStatusRpcMethods } from '@kilocode/container-usage';
import {
  getSandboxAllocation,
  getSandboxAllocationRequest,
  isSandboxAllocationAvailable,
} from '@kilocode/worker-utils/sandbox-allocation';
import {
  assertSandboxAllocationAvailable,
  getSandboxSelectionCapabilities,
  getSandboxSelectionSnapshot,
  RETIRED_SANDBOX_ALLOCATION_MESSAGE,
} from './sandbox-selection.js';
import { ALL_ORGANIZATIONS } from './byoc/owner.js';
import { ByocAwsProviderError } from './byoc/aws-credential-resolver.js';
import type * as AwsCredentialResolverModule from './byoc/aws-credential-resolver.js';
import type * as SandboxProviderCapabilitiesModule from '@kilocode/worker-utils/sandbox-provider-capabilities';
import { appRouter } from './router.js';
import type { Env, TRPCContext } from './types.js';

const { fetchAwsByocConnectionMock, awsScmCliToolsUnavailable } = vi.hoisted(() => ({
  fetchAwsByocConnectionMock: vi.fn(),
  awsScmCliToolsUnavailable: { value: false },
}));
vi.mock('./byoc/aws-credential-resolver.js', async importActual => {
  const actual = await importActual<typeof AwsCredentialResolverModule>();
  return { ...actual, fetchAwsByocConnection: fetchAwsByocConnectionMock };
});
vi.mock('@kilocode/worker-utils/sandbox-provider-capabilities', async importActual => {
  const actual = await importActual<typeof SandboxProviderCapabilitiesModule>();
  return {
    ...actual,
    providerSupports: (
      provider: Parameters<typeof actual.providerSupports>[0],
      feature: Parameters<typeof actual.providerSupports>[1]
    ) =>
      provider === 'aws-ec2' && awsScmCliToolsUnavailable.value
        ? false
        : actual.providerSupports(provider, feature),
  };
});

const availableAllocations = (
  capabilities: Awaited<ReturnType<typeof getSandboxSelectionCapabilities>>
) =>
  capabilities.options
    .filter(option => option.unavailableReason === undefined)
    .map(option => getSandboxAllocation(option.allocation));

beforeEach(() => {
  fetchAwsByocConnectionMock.mockReset();
  awsScmCliToolsUnavailable.value = false;
});

describe('billing enrollment sandbox selection', () => {
  it.each([{ userId: 'oauth/billing-user' }, { userId: 'oauth/member', orgId: 'billing-org' }])(
    'enables both native sizes for the paid owner %j',
    async owner => {
      const getBillingPolicy = vi.fn().mockResolvedValue({ policy: 'charged', admitted: true });
      const env = { CONTAINER_USAGE_METER: { getBillingPolicy } } as unknown as Env;

      const capabilities = await getSandboxSelectionCapabilities(env, owner);
      expect(capabilities.enabled).toBe(true);
      expect(getBillingPolicy.mock.calls.map(([input]) => input)).toEqual(
        ['3', '4'].map(size => ({
          service: `cloud-agent-next-sandbox-containers-standard${size}`,
          subject: owner.orgId
            ? { type: 'org', id: owner.orgId }
            : { type: 'user', id: owner.userId },
        }))
      );
      expect(capabilities.options.filter(option => !option.unavailableReason)).toEqual([
        { allocation: getSandboxAllocationRequest('cloudflare-containers-standard-3') },
        { allocation: getSandboxAllocationRequest('cloudflare-containers-standard-4') },
      ]);
      for (const allocation of [
        'cloudflare-containers-standard-3',
        'cloudflare-containers-standard-4',
      ] as const) {
        await expect(
          assertSandboxAllocationAvailable(env, owner, allocation)
        ).resolves.toBeUndefined();
      }
      await expect(assertSandboxAllocationAvailable(env, owner, 'vercel-large')).rejects.toThrow(
        RETIRED_SANDBOX_ALLOCATION_MESSAGE
      );
    }
  );

  it('exposes billing-enabled selection through the API', async () => {
    const env = {
      CONTAINER_USAGE_METER: {
        getBillingPolicy: vi.fn().mockResolvedValue({ policy: 'charged', admitted: true }),
      },
    } as unknown as Env;
    const caller = appRouter.createCaller({
      env,
      userId: 'oauth/billing-user',
      authToken: 'test-token',
      request: new Request('http://localhost'),
    } as TRPCContext);

    const capabilities = await caller.getSandboxSelectionOptions({});
    expect(capabilities.enabled).toBe(true);
    expect(capabilities.options.filter(option => !option.unavailableReason)).toHaveLength(2);
  });

  it('does not grant organization selection from personal billing', async () => {
    const getBillingPolicy = vi.fn(
      async (input: Parameters<ContainerBillingStatusRpcMethods['getBillingPolicy']>[0]) =>
        input.subject.type === 'user'
          ? { policy: 'charged', admitted: true }
          : { policy: 'shadow', admitted: false }
    );
    const env = { CONTAINER_USAGE_METER: { getBillingPolicy } } as unknown as Env;

    await expect(
      getSandboxSelectionCapabilities(env, { userId: 'oauth/billing-user', orgId: 'unpaid-org' })
    ).resolves.toMatchObject({ enabled: false, options: [] });
  });

  it.each(['3', '4'] as const)(
    'authorizes only standard-%s when billing enrollment is size-scoped',
    async size => {
      const getBillingPolicy = vi.fn(
        async (input: Parameters<ContainerBillingStatusRpcMethods['getBillingPolicy']>[0]) =>
          input.service === `cloud-agent-next-sandbox-containers-standard${size}`
            ? { policy: 'charged', admitted: true }
            : { policy: 'shadow', admitted: false }
      );
      const env = { CONTAINER_USAGE_METER: { getBillingPolicy } } as unknown as Env;
      const owner = { userId: 'oauth/billing-user' };
      const paidAllocation = `cloudflare-containers-standard-${size}` as const;
      const unpaidAllocation =
        size === '3' ? 'cloudflare-containers-standard-4' : 'cloudflare-containers-standard-3';

      const capabilities = await getSandboxSelectionCapabilities(env, owner);
      expect(capabilities.enabled).toBe(true);
      expect(capabilities.options.filter(option => !option.unavailableReason)).toEqual([
        { allocation: getSandboxAllocationRequest(paidAllocation) },
      ]);
      expect(isSandboxAllocationAvailable(capabilities, paidAllocation)).toBe(true);
      expect(isSandboxAllocationAvailable(capabilities, unpaidAllocation)).toBe(false);
      await expect(
        assertSandboxAllocationAvailable(env, owner, paidAllocation)
      ).resolves.toBeUndefined();
      await expect(
        assertSandboxAllocationAvailable(env, owner, unpaidAllocation)
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'Paid compute billing is not enabled for this sandbox size',
      });
    }
  );

  it('retries a transient billing lookup failure', async () => {
    const getBillingPolicy = vi
      .fn()
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValue({ policy: 'charged', admitted: true });
    const env = { CONTAINER_USAGE_METER: { getBillingPolicy } } as unknown as Env;

    await expect(
      getSandboxSelectionCapabilities(env, { userId: 'oauth/billing-user' })
    ).resolves.toMatchObject({ enabled: true });
    expect(getBillingPolicy).toHaveBeenCalledTimes(3);
  });

  it('reports a billing lookup failure instead of dropping a saved size', async () => {
    const getBillingPolicy = vi.fn().mockRejectedValue(new Error('unavailable'));
    const env = { CONTAINER_USAGE_METER: { getBillingPolicy } } as unknown as Env;

    await expect(
      getSandboxSelectionCapabilities(env, { userId: 'oauth/billing-user' })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(getBillingPolicy).toHaveBeenCalledTimes(4);
  });

  it('reports an unknown size policy even when another size is paid', async () => {
    const getBillingPolicy = vi.fn(
      async (input: Parameters<ContainerBillingStatusRpcMethods['getBillingPolicy']>[0]) => {
        if (input.service === 'cloud-agent-next-sandbox-containers-standard3') {
          return { policy: 'charged', admitted: true };
        }
        throw new Error('unavailable');
      }
    );
    const env = { CONTAINER_USAGE_METER: { getBillingPolicy } } as unknown as Env;

    await expect(
      getSandboxSelectionCapabilities(env, { userId: 'oauth/billing-user' })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(getBillingPolicy).toHaveBeenCalledTimes(3);
  });

  it('bounds a billing lookup that does not return', async () => {
    vi.useFakeTimers();
    try {
      const getBillingPolicy = vi.fn(() => new Promise(() => {}));
      const env = { CONTAINER_USAGE_METER: { getBillingPolicy } } as unknown as Env;
      const result = expect(
        getSandboxSelectionCapabilities(env, { userId: 'oauth/billing-user' })
      ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

      await vi.advanceTimersByTimeAsync(2_000);
      await result;
      expect(getBillingPolicy).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps existing selection independent of the meter', async () => {
    const getBillingPolicy = vi.fn().mockRejectedValue(new Error('unavailable'));
    const env = {
      SANDBOX_SELECTION_IDS: '*',
      CONTAINER_USAGE_METER: { getBillingPolicy },
    } as unknown as Env;

    await expect(
      getSandboxSelectionCapabilities(env, { userId: 'oauth/enrolled-user' })
    ).resolves.toMatchObject({ enabled: true });
    expect(getBillingPolicy).not.toHaveBeenCalled();
  });

  it('reuses precomputed capabilities without another RPC and keeps the same rejections', async () => {
    const getBillingPolicy = vi.fn(
      async (input: Parameters<ContainerBillingStatusRpcMethods['getBillingPolicy']>[0]) =>
        input.service === 'cloud-agent-next-sandbox-containers-standard3'
          ? { policy: 'charged', admitted: true }
          : { policy: 'shadow', admitted: false }
    );
    const env = { CONTAINER_USAGE_METER: { getBillingPolicy } } as unknown as Env;
    const owner = { userId: 'oauth/billing-user' };
    const snapshot = await getSandboxSelectionSnapshot(env, owner);
    expect(getBillingPolicy).toHaveBeenCalledTimes(2);
    const callsAfterSnapshot = getBillingPolicy.mock.calls.length;

    await expect(
      assertSandboxAllocationAvailable(
        env,
        owner,
        'cloudflare-containers-standard-3',
        undefined,
        undefined,
        snapshot
      )
    ).resolves.toBeUndefined();
    await expect(
      assertSandboxAllocationAvailable(
        env,
        owner,
        'cloudflare-containers-standard-4',
        undefined,
        undefined,
        snapshot
      )
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Paid compute billing is not enabled for this sandbox size',
    });
    await expect(
      assertSandboxAllocationAvailable(env, owner, 'vercel-large', undefined, undefined, snapshot)
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: RETIRED_SANDBOX_ALLOCATION_MESSAGE,
    });
    expect(getBillingPolicy).toHaveBeenCalledTimes(callsAfterSnapshot);
    const disabled = await getSandboxSelectionSnapshot(
      {
        CONTAINER_USAGE_METER: {
          getBillingPolicy: vi.fn().mockResolvedValue({ policy: 'shadow', admitted: false }),
        },
      } as unknown as Env,
      owner
    );
    const callsAfterDisabled = getBillingPolicy.mock.calls.length;
    expect(callsAfterDisabled).toBe(2);
    await expect(
      assertSandboxAllocationAvailable(
        env,
        owner,
        'cloudflare-containers-standard-3',
        undefined,
        undefined,
        disabled
      )
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Sandbox selection is not enabled for this owner',
    });
    expect(getBillingPolicy).toHaveBeenCalledTimes(callsAfterDisabled);
  });

  it('ignores a precomputed snapshot computed for another owner', async () => {
    const getBillingPolicy = vi.fn().mockResolvedValue({ policy: 'shadow', admitted: false });
    const env = {
      CONTAINER_USAGE_METER: { getBillingPolicy },
      SANDBOX_SELECTION_IDS: 'oauth/exempt-user',
    } as unknown as Env;
    const snapshot = await getSandboxSelectionSnapshot(env, {
      userId: 'oauth/exempt-user',
    });
    expect(snapshot.capabilities.enabled).toBe(true);
    expect(getBillingPolicy).not.toHaveBeenCalled();

    await expect(
      assertSandboxAllocationAvailable(
        env,
        { userId: 'oauth/billing-user' },
        'cloudflare-containers-standard-3',
        undefined,
        undefined,
        snapshot
      )
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Sandbox selection is not enabled for this owner',
    });
    expect(getBillingPolicy).toHaveBeenCalledTimes(2);
  });

  it('ignores a precomputed snapshot computed for another capability', async () => {
    const getBillingPolicy = vi.fn().mockResolvedValue({ policy: 'shadow', admitted: false });
    const env = {
      CONTAINER_USAGE_METER: { getBillingPolicy },
      SANDBOX_SELECTION_IDS: 'oauth/exempt-user',
    } as unknown as Env;
    const owner = { userId: 'oauth/exempt-user', orgId: 'org-review' };
    const snapshot = await getSandboxSelectionSnapshot(env, owner);
    expect(snapshot.capabilities.enabled).toBe(true);
    expect(getBillingPolicy).not.toHaveBeenCalled();

    await expect(
      assertSandboxAllocationAvailable(
        env,
        owner,
        'cloudflare-containers-standard-3',
        'review',
        undefined,
        snapshot
      )
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Sandbox selection is not enabled for this owner',
    });
    expect(getBillingPolicy).toHaveBeenCalledTimes(1);
  });

  it('ignores a precomputed snapshot computed for another organization', async () => {
    const getBillingPolicy = vi.fn().mockResolvedValue({ policy: 'shadow', admitted: false });
    const env = {
      CONTAINER_USAGE_METER: { getBillingPolicy },
      SANDBOX_SELECTION_IDS: 'org-a',
    } as unknown as Env;
    const userId = 'oauth/shared-user';
    const snapshot = await getSandboxSelectionSnapshot(env, { userId, orgId: 'org-a' });
    expect(snapshot.capabilities.enabled).toBe(true);
    expect(getBillingPolicy).not.toHaveBeenCalled();

    await expect(
      assertSandboxAllocationAvailable(
        env,
        { userId, orgId: 'org-b' },
        'cloudflare-containers-standard-3',
        undefined,
        undefined,
        snapshot
      )
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Sandbox selection is not enabled for this owner',
    });
    expect(getBillingPolicy).toHaveBeenCalledTimes(2);
  });

  it('ignores a precomputed snapshot computed for another context', async () => {
    const getBillingPolicy = vi.fn().mockResolvedValue({ policy: 'charged', admitted: true });
    const env = { CONTAINER_USAGE_METER: { getBillingPolicy } } as unknown as Env;
    const owner = { userId: 'oauth/billing-user' };
    const snapshot = await getSandboxSelectionSnapshot(env, owner, {
      ctx: { waitUntil: vi.fn() },
    });
    expect(getBillingPolicy).toHaveBeenCalledTimes(2);

    await expect(
      assertSandboxAllocationAvailable(
        env,
        owner,
        'cloudflare-containers-standard-3',
        undefined,
        { waitUntil: vi.fn() },
        snapshot
      )
    ).resolves.toBeUndefined();
    expect(getBillingPolicy).toHaveBeenCalledTimes(4);
  });
});

/**
 * Enrollment can be `org:*`, which enrolls every organization. Enrollment alone
 * must never replace the per-size container billing check, and a connection that
 * is not ready must not make the picker look available.
 */
describe('AWS BYOC enrollment and paid container billing', () => {
  const owner = { userId: 'oauth/org-member', orgId: 'org-aws' };
  const awsAllocations = ['aws-ec2-4g', 'aws-ec2-8g', 'aws-ec2-8g-4vcpu', 'aws-ec2-16g'];
  const awsEnv = (getBillingPolicy: unknown) =>
    ({
      BYOC_AWS_IDS: ALL_ORGANIZATIONS,
      CONTAINER_USAGE_METER: { getBillingPolicy },
    }) as unknown as Env;
  const connectionMissing = () =>
    fetchAwsByocConnectionMock.mockRejectedValue(
      new ByocAwsProviderError('byoc_credential_missing')
    );

  it.each([true, false])(
    'does not unlock sizes for an unconnected rollout organization (admitted %s)',
    async admitted => {
      connectionMissing();
      const getBillingPolicy = vi.fn().mockResolvedValue({ policy: 'shadow', admitted });
      const env = awsEnv(getBillingPolicy);

      await expect(getSandboxSelectionCapabilities(env, owner)).resolves.toMatchObject({
        enabled: false,
        options: [],
      });
      expect(getBillingPolicy.mock.calls.map(([input]) => input)).toEqual(
        ['3', '4'].map(size => ({
          service: `cloud-agent-next-sandbox-containers-standard${size}`,
          subject: { type: 'org', id: owner.orgId },
        }))
      );
      await expect(
        assertSandboxAllocationAvailable(env, owner, 'cloudflare-containers-standard-3')
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Sandbox selection is not enabled for this owner',
      });
    }
  );

  it('keeps the paid container sizes of an unconnected organization and refuses AWS', async () => {
    connectionMissing();
    const getBillingPolicy = vi.fn(
      async (input: Parameters<ContainerBillingStatusRpcMethods['getBillingPolicy']>[0]) =>
        input.service === 'cloud-agent-next-sandbox-containers-standard3'
          ? { policy: 'charged', admitted: true }
          : { policy: 'shadow', admitted: false }
    );
    const env = awsEnv(getBillingPolicy);

    const capabilities = await getSandboxSelectionCapabilities(env, owner);
    expect(capabilities.enabled).toBe(true);
    expect(availableAllocations(capabilities)).toEqual(['cloudflare-containers-standard-3']);
    const awsOptions = capabilities.options.filter(
      option => option.allocation.provider.id === 'aws-ec2'
    );
    expect(awsOptions).toHaveLength(4);
    expect(
      awsOptions.every(option => option.unavailableReason === 'AWS compute setup is not ready')
    ).toBe(true);

    await expect(
      assertSandboxAllocationAvailable(env, owner, 'cloudflare-containers-standard-4')
    ).rejects.toMatchObject({
      message: 'Paid compute billing is not enabled for this sandbox size',
    });
    await expect(assertSandboxAllocationAvailable(env, owner, 'aws-ec2-8g')).rejects.toMatchObject({
      message: 'AWS compute setup is not ready',
    });
  });

  it('enables a connected organization for sessions and reviews without unbilling containers', async () => {
    fetchAwsByocConnectionMock.mockResolvedValue({
      organizationId: owner.orgId,
      credentialId: '11111111-1111-4111-8111-111111111111',
      setupStatus: 'ready',
      credentialsEncrypted: {},
    });
    const getBillingPolicy = vi.fn().mockResolvedValue({ policy: 'shadow', admitted: false });
    const env = awsEnv(getBillingPolicy);

    const capabilities = await getSandboxSelectionCapabilities(env, owner);
    expect(capabilities.enabled).toBe(true);
    expect(availableAllocations(capabilities)).toEqual(awsAllocations);
    expect(getBillingPolicy).toHaveBeenCalledTimes(2);
    await expect(
      assertSandboxAllocationAvailable(env, owner, 'aws-ec2-8g')
    ).resolves.toBeUndefined();
    await expect(
      assertSandboxAllocationAvailable(env, owner, 'cloudflare-containers-standard-3')
    ).rejects.toMatchObject({
      message: 'Paid compute billing is not enabled for this sandbox size',
    });

    getBillingPolicy.mockClear();
    const review = await getSandboxSelectionCapabilities(env, owner, { capability: 'review' });
    expect(review.enabled).toBe(true);
    expect(availableAllocations(review)).toEqual(awsAllocations);
    expect(getBillingPolicy).not.toHaveBeenCalled();
    await expect(
      assertSandboxAllocationAvailable(env, owner, 'aws-ec2-16g', 'review')
    ).resolves.toBeUndefined();
  });

  it('keeps a personal account out of an organization-only enrollment', async () => {
    const getBillingPolicy = vi.fn().mockResolvedValue({ policy: 'charged', admitted: true });
    const env = awsEnv(getBillingPolicy);
    const personal = { userId: 'oauth/personal-user' };

    const capabilities = await getSandboxSelectionCapabilities(env, personal);
    expect(capabilities.enabled).toBe(true);
    expect(capabilities.options.every(option => option.allocation.provider.id !== 'aws-ec2')).toBe(
      true
    );
    expect(fetchAwsByocConnectionMock).not.toHaveBeenCalled();
    await expect(
      assertSandboxAllocationAvailable(env, personal, 'aws-ec2-4g')
    ).rejects.toMatchObject({
      message: 'Configure AWS BYOC in Cloud Agent settings to use AWS compute',
    });
  });

  it('does not start AWS BYOC readiness when every offered AWS option is ineligible', async () => {
    awsScmCliToolsUnavailable.value = true;
    fetchAwsByocConnectionMock.mockRejectedValue(
      new ByocAwsProviderError('byoc_credential_missing')
    );
    const getBillingPolicy = vi.fn().mockResolvedValue({ policy: 'shadow', admitted: false });
    const env = awsEnv(getBillingPolicy);

    const capabilities = await getSandboxSelectionCapabilities(env, owner, {
      capability: 'review',
    });
    expect(capabilities).toMatchObject({ enabled: false, options: [] });
    expect(fetchAwsByocConnectionMock).not.toHaveBeenCalled();
  });

  it('starts AWS BYOC readiness and container billing lookups concurrently', async () => {
    let resolveAws!: (connection: {
      organizationId: string;
      credentialId: string;
      setupStatus: 'ready';
      credentialsEncrypted: Record<string, never>;
    }) => void;
    const awsConnection = new Promise<Parameters<typeof resolveAws>[0]>(resolve => {
      resolveAws = resolve;
    });
    fetchAwsByocConnectionMock.mockReturnValue(awsConnection);
    const policyResolvers: Array<(policy: { policy: string; admitted: boolean }) => void> = [];
    const getBillingPolicy = vi.fn(
      () =>
        new Promise<{ policy: string; admitted: boolean }>(resolve => {
          policyResolvers.push(resolve);
        })
    );
    const env = awsEnv(getBillingPolicy);

    const pending = getSandboxSelectionCapabilities(env, owner);
    await Promise.resolve();
    expect(fetchAwsByocConnectionMock).toHaveBeenCalledTimes(1);
    expect(getBillingPolicy).toHaveBeenCalledTimes(2);
    expect(policyResolvers).toHaveLength(2);

    resolveAws({
      organizationId: owner.orgId,
      credentialId: '11111111-1111-4111-8111-111111111111',
      setupStatus: 'ready',
      credentialsEncrypted: {},
    });
    for (const resolve of policyResolvers) resolve({ policy: 'shadow', admitted: false });

    await expect(pending).resolves.toMatchObject({ enabled: true });
  });
});
