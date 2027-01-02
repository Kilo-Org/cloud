import { beforeEach, describe, expect, it, vi } from 'vitest';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import type * as KiloTokenAuthModule from '@kilocode/worker-utils/kilo-token-auth';
import { hasEffectiveOrganizationAccess } from '@kilocode/worker-utils/organization-membership';
import type * as OrganizationMembershipModule from '@kilocode/worker-utils/organization-membership';
import type * as AwsResolverModule from '../byoc/aws-credential-resolver.js';
import type { WorkspaceSpecRecord } from '../control-plane/sandbox/workspace-spec.js';
import type { Env } from '../types.js';
import { ByocAwsProviderError } from '../byoc/aws-errors.js';
import {
  assertContainerAccountAvailable,
  createAccountAdmissionContext,
} from '../container-account-admission.js';
import {
  ContainerAccountBlockedError,
  ContainerCapacityUnavailableError,
} from '../container-concurrency.js';
import { readContainerAccountBlocked } from '../container-account-admission.js';
import { fetchAwsByocConnection } from '../byoc/aws-credential-resolver.js';
import { logger } from '../logger.js';
import {
  admitWorkspaceCompute,
  assertWorkspaceEntitled,
  clearBillingPolicyCache,
  entitledProviders,
  resolvePlacement,
} from './admission.js';

vi.mock('../byoc/aws-credential-resolver.js', async importOriginal => ({
  ...(await importOriginal<typeof AwsResolverModule>()),
  fetchAwsByocConnection: vi.fn(),
}));
vi.mock('@kilocode/worker-utils/kilo-token-auth', async importOriginal => ({
  ...(await importOriginal<typeof KiloTokenAuthModule>()),
  findKiloUserPepper: vi.fn(),
}));
vi.mock('@kilocode/worker-utils/organization-membership', async importOriginal => ({
  ...(await importOriginal<typeof OrganizationMembershipModule>()),
  hasEffectiveOrganizationAccess: vi.fn(),
}));
vi.mock('../db/pg.js', () => ({ getPgDb: () => ({}) }));

const env = {
  ENVIRONMENT: 'test',
  HYPERDRIVE: { connectionString: 'postgres://unused' },
  SANDBOX_V1_ENABLED_IDS: '*',
  BYOC_AWS_IDS: '*',
} as unknown as Env;
const credentialId = '00000000-0000-4000-8000-000000000001';

function awsBinding(userId: string) {
  return { kind: 'aws-ec2' as const, source: { kind: 'byoc' as const, userId, credentialId } };
}

function workspace(providerBinding: unknown): WorkspaceSpecRecord {
  return {
    spec: { providerBinding, allocation: 'aws-ec2-4g' },
  } as WorkspaceSpecRecord;
}

beforeEach(() => {
  clearBillingPolicyCache();
  vi.mocked(findKiloUserPepper).mockReset().mockResolvedValue({ pepper: null, blocked: false });
  vi.mocked(fetchAwsByocConnection).mockReset();
  vi.mocked(hasEffectiveOrganizationAccess).mockReset().mockResolvedValue(true);
});

describe('a transient BYOC entitlement lookup', () => {
  it('is retryable inside the lease recheck instead of a definitive denial', async () => {
    const owner = { userId: 'user-lease', orgId: null };
    vi.mocked(fetchAwsByocConnection).mockRejectedValueOnce(
      new ByocAwsProviderError('byoc_aws_not_ready', { retryable: true })
    );
    await expect(
      admitWorkspaceCompute({
        env,
        owner,
        providerBinding: awsBinding(owner.userId),
        allocation: 'aws-ec2-4g',
      })
    ).resolves.toEqual({
      ok: false,
      reason: 'byoc_entitlement_unavailable',
      retryable: true,
    });
  });

  it('stays a definitive denial when the connection is not ready', async () => {
    const owner = { userId: 'user-absent', orgId: null };
    vi.mocked(fetchAwsByocConnection).mockRejectedValueOnce(
      new ByocAwsProviderError('byoc_aws_not_ready')
    );
    await expect(
      admitWorkspaceCompute({
        env,
        owner,
        providerBinding: awsBinding(owner.userId),
        allocation: 'aws-ec2-4g',
      })
    ).resolves.toEqual({ ok: false, reason: 'byoc_not_ready' });
  });

  it('is a retryable 503 at the API entry check', async () => {
    const owner = { userId: 'user-entry', orgId: null };
    vi.mocked(fetchAwsByocConnection).mockRejectedValueOnce(
      new ByocAwsProviderError('byoc_aws_not_ready', { retryable: true })
    );
    await expect(
      assertWorkspaceEntitled(env, owner, workspace(awsBinding(owner.userId)))
    ).rejects.toMatchObject({
      status: 503,
      code: 'byoc_entitlement_unavailable',
      options: { retryable: true },
    });
  });

  it('refuses a stored Vercel workspace binding as retired without a lookup', async () => {
    const owner = { userId: 'user-retired', orgId: null };
    await expect(
      admitWorkspaceCompute({
        env,
        owner,
        providerBinding: {
          kind: 'vercel',
          source: { kind: 'byoc', userId: owner.userId, credentialId },
        },
        allocation: 'vercel-small',
      })
    ).resolves.toEqual({ ok: false, reason: 'workspace_binding_retired' });
    expect(fetchAwsByocConnection).not.toHaveBeenCalled();
  });
});

describe('managed workspace admission', () => {
  const binding = { kind: 'cloudflare-containers' as const };

  function managedEnv(getBillingPolicy: ReturnType<typeof vi.fn>) {
    return {
      ...env,
      CONTAINER_USAGE_METER: { getBillingPolicy },
    } as unknown as Env;
  }

  it.each([
    { policy: 'charged', admitted: true },
    { policy: 'exempt', admitted: true },
  ])('records a fresh admitted policy for %j', async admission => {
    const getBillingPolicy = vi.fn().mockResolvedValue(admission);
    await expect(
      admitWorkspaceCompute({
        env: managedEnv(getBillingPolicy),
        owner: { userId: 'user-managed', orgId: null },
        providerBinding: binding,
        allocation: 'cloudflare-containers-standard-3',
      })
    ).resolves.toEqual({
      ok: true,
      freshAdmission: { policy: admission.policy, admitted: true },
    });
    expect(getBillingPolicy).toHaveBeenCalledWith({
      service: 'cloud-agent-next-sandbox-containers-standard3',
      subject: { type: 'user', id: 'user-managed' },
    });
  });

  it.each([true, false])(
    'keeps managed access gated during rollout (admitted %s)',
    async admitted => {
      const getBillingPolicy = vi.fn().mockResolvedValue({ policy: 'shadow', admitted });
      await expect(
        admitWorkspaceCompute({
          env: managedEnv(getBillingPolicy),
          owner: { userId: 'user-shadow', orgId: null },
          providerBinding: binding,
          allocation: 'cloudflare-containers-standard-3',
        })
      ).resolves.toEqual({ ok: false, reason: 'managed_compute_not_paid' });
    }
  );

  it('refuses an unknown persisted allocation without a billing lookup', async () => {
    const getBillingPolicy = vi.fn();
    await expect(
      admitWorkspaceCompute({
        env: managedEnv(getBillingPolicy),
        owner: { userId: 'user-invalid-allocation', orgId: null },
        providerBinding: binding,
        allocation: 'not-a-real-allocation',
      })
    ).resolves.toEqual({ ok: false, reason: 'workspace_binding_invalid' });
    expect(getBillingPolicy).not.toHaveBeenCalled();
  });

  it('reuses a recorded admission without re-evaluating policy but keeps live checks', async () => {
    const getBillingPolicy = vi.fn().mockResolvedValue({ policy: 'shadow', admitted: false });
    const input = {
      env: managedEnv(getBillingPolicy),
      owner: { userId: 'user-recorded', orgId: null },
      providerBinding: binding,
      allocation: 'cloudflare-containers-standard-3',
      recordedAdmission: {
        admitted: true as const,
        policy: 'shadow' as const,
        billingGeneration: 'gen-1',
      },
    };
    await expect(admitWorkspaceCompute(input)).resolves.toEqual({ ok: true });
    expect(getBillingPolicy).not.toHaveBeenCalled();

    vi.mocked(findKiloUserPepper).mockResolvedValueOnce({ pepper: null, blocked: true });
    await expect(admitWorkspaceCompute(input)).resolves.toEqual({
      ok: false,
      reason: 'account_blocked',
    });

    await expect(
      admitWorkspaceCompute({
        ...input,
        env: { ...managedEnv(getBillingPolicy), SANDBOX_V1_ENABLED_IDS: '' },
      })
    ).resolves.toEqual({ ok: false, reason: 'rollout_not_enabled' });
  });

  it('denies a removed organization member even with a recorded admission', async () => {
    vi.mocked(hasEffectiveOrganizationAccess).mockResolvedValueOnce(false);
    const getBillingPolicy = vi.fn().mockResolvedValue({ policy: 'charged', admitted: true });
    await expect(
      admitWorkspaceCompute({
        env: managedEnv(getBillingPolicy),
        owner: { userId: 'user-removed', orgId: 'org-removed' },
        providerBinding: binding,
        allocation: 'cloudflare-containers-standard-3',
        recordedAdmission: { admitted: true, policy: 'charged', billingGeneration: 'gen-1' },
      })
    ).resolves.toEqual({ ok: false, reason: 'organization_access_revoked' });
    expect(hasEffectiveOrganizationAccess).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: 'user-removed',
      organizationId: 'org-removed',
    });
    expect(getBillingPolicy).not.toHaveBeenCalled();
  });

  it('treats a transient organization membership lookup failure as retryable', async () => {
    vi.mocked(hasEffectiveOrganizationAccess).mockRejectedValueOnce(new Error('db offline'));
    await expect(
      admitWorkspaceCompute({
        env: managedEnv(vi.fn()),
        owner: { userId: 'user-org', orgId: 'org-1' },
        providerBinding: binding,
        allocation: 'cloudflare-containers-standard-3',
        recordedAdmission: { admitted: true, policy: 'charged', billingGeneration: 'gen-1' },
      })
    ).resolves.toEqual({
      ok: false,
      reason: 'organization_membership_unavailable',
      retryable: true,
    });
  });

  it('reuses a recorded admission for an active organization member', async () => {
    const getBillingPolicy = vi.fn();
    await expect(
      admitWorkspaceCompute({
        env: managedEnv(getBillingPolicy),
        owner: { userId: 'user-active', orgId: 'org-1' },
        providerBinding: binding,
        allocation: 'cloudflare-containers-standard-3',
        recordedAdmission: { admitted: true, policy: 'charged', billingGeneration: 'gen-1' },
      })
    ).resolves.toEqual({ ok: true });
    expect(hasEffectiveOrganizationAccess).toHaveBeenCalledOnce();
    expect(getBillingPolicy).not.toHaveBeenCalled();
  });

  it('does not query organization membership for a personal workspace', async () => {
    await expect(
      admitWorkspaceCompute({
        env: managedEnv(vi.fn()),
        owner: { userId: 'user-personal', orgId: null },
        providerBinding: binding,
        allocation: 'cloudflare-containers-standard-3',
        recordedAdmission: { admitted: true, policy: 'charged', billingGeneration: 'gen-1' },
      })
    ).resolves.toEqual({ ok: true });
    expect(hasEffectiveOrganizationAccess).not.toHaveBeenCalled();
  });

  it('keeps the live BYOC check when a recorded admission exists', async () => {
    const owner = { userId: 'user-recorded-aws', orgId: null };
    vi.mocked(fetchAwsByocConnection).mockRejectedValueOnce(
      new ByocAwsProviderError('byoc_aws_not_ready')
    );
    await expect(
      admitWorkspaceCompute({
        env,
        owner,
        providerBinding: awsBinding(owner.userId),
        allocation: 'aws-ec2-4g',
        recordedAdmission: { admitted: true, billingGeneration: 'gen-1' },
      })
    ).resolves.toEqual({ ok: false, reason: 'byoc_not_ready' });
  });
});

describe('AWS BYOC enrollment', () => {
  it('denies an unenrolled owner with a ready connection without a backend lookup', async () => {
    const unenrolledEnv = { ...env, BYOC_AWS_IDS: '' } as unknown as Env;
    const owner = { userId: 'user-unenrolled', orgId: null };
    vi.mocked(fetchAwsByocConnection).mockResolvedValue({
      credentialId,
      setupStatus: 'ready',
      userId: owner.userId,
    } as never);

    await expect(
      resolvePlacement(unenrolledEnv, owner, { provider: 'aws-ec2' })
    ).rejects.toMatchObject({ status: 403, code: 'byoc_or_paid_compute_required' });
    await expect(
      admitWorkspaceCompute({
        env: unenrolledEnv,
        owner,
        providerBinding: awsBinding(owner.userId),
        allocation: 'aws-ec2-4g',
      })
    ).resolves.toEqual({ ok: false, reason: 'byoc_not_ready' });
    await expect(
      assertWorkspaceEntitled(unenrolledEnv, owner, workspace(awsBinding(owner.userId)))
    ).rejects.toMatchObject({ status: 403, code: 'byoc_or_paid_compute_required' });
    expect(fetchAwsByocConnection).not.toHaveBeenCalled();
  });

  it('enrolls organizations with org:* and denies personal owners', async () => {
    const orgOnlyEnv = { ...env, BYOC_AWS_IDS: 'org:*' } as unknown as Env;
    vi.mocked(fetchAwsByocConnection).mockResolvedValue({
      credentialId,
      setupStatus: 'ready',
      organizationId: 'org-enrolled',
    } as never);

    await expect(
      resolvePlacement(
        orgOnlyEnv,
        { userId: 'user-personal', orgId: null },
        { provider: 'aws-ec2' }
      )
    ).rejects.toMatchObject({ status: 403, code: 'byoc_or_paid_compute_required' });
    expect(fetchAwsByocConnection).not.toHaveBeenCalled();

    await expect(
      resolvePlacement(
        orgOnlyEnv,
        { userId: 'user-org-member', orgId: 'org-enrolled' },
        { provider: 'aws-ec2' }
      )
    ).resolves.toMatchObject({ provider: 'aws-ec2', binding: { kind: 'aws-ec2' } });
  });

  it('does not enroll an organization when only a personal userId is listed', async () => {
    const personalOnlyEnv = { ...env, BYOC_AWS_IDS: 'user-personal-only' } as unknown as Env;
    const owner = { userId: 'user-personal-only', orgId: 'org-not-enrolled' };
    vi.mocked(fetchAwsByocConnection).mockResolvedValue({
      credentialId,
      setupStatus: 'ready',
      organizationId: owner.orgId,
    } as never);

    await expect(
      resolvePlacement(personalOnlyEnv, owner, { provider: 'aws-ec2' })
    ).rejects.toMatchObject({ status: 403, code: 'byoc_or_paid_compute_required' });
    expect(fetchAwsByocConnection).not.toHaveBeenCalled();
  });

  it('revokes a cached ready connection immediately after de-enrollment', async () => {
    const owner = { userId: 'user-deenrolled', orgId: null };
    const enrolledEnv = { ...env, BYOC_AWS_IDS: owner.userId } as unknown as Env;
    const deenrolledEnv = { ...env, BYOC_AWS_IDS: '' } as unknown as Env;
    vi.mocked(fetchAwsByocConnection).mockResolvedValue({
      credentialId,
      setupStatus: 'ready',
      userId: owner.userId,
    } as never);

    await expect(
      admitWorkspaceCompute({
        env: enrolledEnv,
        owner,
        providerBinding: awsBinding(owner.userId),
        allocation: 'aws-ec2-4g',
      })
    ).resolves.toEqual({ ok: true });
    expect(fetchAwsByocConnection).toHaveBeenCalledOnce();

    await expect(
      admitWorkspaceCompute({
        env: deenrolledEnv,
        owner,
        providerBinding: awsBinding(owner.userId),
        allocation: 'aws-ec2-4g',
      })
    ).resolves.toEqual({ ok: false, reason: 'byoc_not_ready' });
    await expect(
      assertWorkspaceEntitled(deenrolledEnv, owner, workspace(awsBinding(owner.userId)))
    ).rejects.toMatchObject({ status: 403, code: 'byoc_or_paid_compute_required' });
    expect(fetchAwsByocConnection).toHaveBeenCalledOnce();
  });
});

describe('the default provider of a new create', () => {
  const managedEnv = {
    ...env,
    SANDBOX_V1_MANAGED_COMPUTE_IDS: '*',
    CONTAINER_USAGE_METER: {
      getBillingMode: vi.fn(async () => 'paid'),
      getBillingPolicy: vi.fn(async () => ({ policy: 'charged', admitted: true })),
    },
  } as unknown as Env;
  const unmanagedEnv = {
    ...env,
    CONTAINER_USAGE_METER: {
      getBillingMode: vi.fn(async () => 'shadow'),
      getBillingPolicy: vi.fn(async () => ({ policy: 'shadow', admitted: false })),
    },
  } as unknown as Env;

  it('falls through an unknown AWS lookup to paid managed compute', async () => {
    const owner = { userId: 'user-default-managed', orgId: null };
    vi.mocked(fetchAwsByocConnection).mockRejectedValueOnce(
      new ByocAwsProviderError('byoc_aws_not_ready', { retryable: true })
    );

    await expect(resolvePlacement(managedEnv, owner, {})).resolves.toMatchObject({
      provider: 'kilo-managed',
      binding: { kind: 'cloudflare-containers' },
    });
  });

  it('answers a retryable refusal when no provider is confirmed', async () => {
    const owner = { userId: 'user-default-unknown', orgId: null };
    vi.mocked(fetchAwsByocConnection).mockRejectedValueOnce(
      new ByocAwsProviderError('byoc_aws_not_ready', { retryable: true })
    );

    await expect(resolvePlacement(unmanagedEnv, owner, {})).rejects.toMatchObject({
      status: 503,
      code: 'byoc_entitlement_unavailable',
      options: { retryable: true },
    });
  });

  it('keeps an explicit provider strict instead of falling through', async () => {
    const owner = { userId: 'user-explicit-aws', orgId: null };
    vi.mocked(fetchAwsByocConnection).mockRejectedValueOnce(
      new ByocAwsProviderError('byoc_aws_not_ready', { retryable: true })
    );

    await expect(
      resolvePlacement(managedEnv, owner, { provider: 'aws-ec2' })
    ).rejects.toMatchObject({ status: 503, code: 'byoc_entitlement_unavailable' });
  });

  it('answers a retryable refusal when the only size-compatible provider is unknown', async () => {
    const owner = { userId: 'user-default-medium', orgId: null };
    vi.mocked(fetchAwsByocConnection).mockRejectedValueOnce(
      new ByocAwsProviderError('byoc_aws_not_ready', { retryable: true })
    );

    // Paid managed compute is entitled here, but only AWS can serve `medium`.
    await expect(resolvePlacement(managedEnv, owner, { size: 'medium' })).rejects.toMatchObject({
      status: 503,
      code: 'byoc_entitlement_unavailable',
      options: { retryable: true },
    });
  });

  it('still falls through an unknown AWS lookup when the fallback serves the size', async () => {
    const owner = { userId: 'user-default-large', orgId: null };
    vi.mocked(fetchAwsByocConnection).mockRejectedValueOnce(
      new ByocAwsProviderError('byoc_aws_not_ready', { retryable: true })
    );

    await expect(resolvePlacement(managedEnv, owner, { size: 'large' })).resolves.toMatchObject({
      provider: 'kilo-managed',
      allocation: 'cloudflare-containers-standard-4',
    });
  });

  it('refuses a size no entitled provider supports as unsupported, not as missing compute', async () => {
    const owner = { userId: 'user-default-medium-absent', orgId: null };
    vi.mocked(fetchAwsByocConnection).mockRejectedValueOnce(
      new ByocAwsProviderError('byoc_aws_not_ready')
    );

    await expect(resolvePlacement(managedEnv, owner, { size: 'medium' })).rejects.toMatchObject({
      status: 400,
      code: 'unsupported_size',
    });
  });

  function meterEnv(getBillingPolicy: ReturnType<typeof vi.fn>, managedIds = ''): Env {
    return {
      ...env,
      SANDBOX_V1_MANAGED_COMPUTE_IDS: managedIds,
      CONTAINER_USAGE_METER: { getBillingPolicy },
    } as unknown as Env;
  }

  it.each([
    {
      label: 'default',
      requested: {},
      allocation: 'cloudflare-containers-standard-3',
      service: 'cloud-agent-next-sandbox-containers-standard3',
    },
    {
      label: 'small',
      requested: { size: 'small' as const },
      allocation: 'cloudflare-containers-standard-3',
      service: 'cloud-agent-next-sandbox-containers-standard3',
    },
    {
      label: 'large',
      requested: { size: 'large' as const },
      allocation: 'cloudflare-containers-standard-4',
      service: 'cloud-agent-next-sandbox-containers-standard4',
    },
  ])(
    'evaluates managed entitlement once for the selected $label allocation',
    async ({ label, requested, allocation, service }) => {
      const getBillingPolicy = vi.fn().mockResolvedValue({ policy: 'charged', admitted: true });
      const owner = { userId: `user-default-meter-${label}`, orgId: null };
      vi.mocked(fetchAwsByocConnection).mockRejectedValueOnce(
        new ByocAwsProviderError('byoc_aws_not_ready', { retryable: true })
      );

      await expect(
        resolvePlacement(meterEnv(getBillingPolicy), owner, requested)
      ).resolves.toMatchObject({ provider: 'kilo-managed', allocation });
      expect(getBillingPolicy).toHaveBeenCalledOnce();
      expect(getBillingPolicy).toHaveBeenCalledWith({
        service,
        subject: { type: 'user', id: owner.userId },
      });
    }
  );

  it('bypasses the meter for an allowlisted default managed placement', async () => {
    const getBillingPolicy = vi.fn();
    const owner = { userId: 'user-default-allowlisted', orgId: null };
    vi.mocked(fetchAwsByocConnection).mockRejectedValueOnce(
      new ByocAwsProviderError('byoc_aws_not_ready', { retryable: true })
    );

    await expect(
      resolvePlacement(meterEnv(getBillingPolicy, '*'), owner, { size: 'large' })
    ).resolves.toMatchObject({
      provider: 'kilo-managed',
      allocation: 'cloudflare-containers-standard-4',
    });
    expect(getBillingPolicy).not.toHaveBeenCalled();
  });

  it('fails closed for a denied default managed policy', async () => {
    const getBillingPolicy = vi.fn().mockResolvedValue({ policy: 'shadow', admitted: false });
    const owner = { userId: 'user-default-denied', orgId: null };
    vi.mocked(fetchAwsByocConnection).mockRejectedValueOnce(
      new ByocAwsProviderError('byoc_aws_not_ready')
    );

    await expect(
      resolvePlacement(meterEnv(getBillingPolicy), owner, { size: 'large' })
    ).rejects.toMatchObject({ status: 403, code: 'byoc_or_paid_compute_required' });
    expect(getBillingPolicy).toHaveBeenCalledOnce();
  });

  it('answers a retryable meter failure for a default managed placement', async () => {
    const getBillingPolicy = vi.fn().mockRejectedValue(new Error('meter unavailable'));
    const owner = { userId: 'user-default-meter-down', orgId: null };
    vi.mocked(fetchAwsByocConnection).mockRejectedValueOnce(
      new ByocAwsProviderError('byoc_aws_not_ready', { retryable: true })
    );

    await expect(resolvePlacement(meterEnv(getBillingPolicy), owner, {})).rejects.toMatchObject({
      status: 503,
      code: 'billing_policy_unavailable',
      options: { retryable: true },
    });
  });

  it('keeps a single fresh meter check for an explicit managed provider', async () => {
    const getBillingPolicy = vi.fn().mockResolvedValue({ policy: 'charged', admitted: true });
    const owner = { userId: 'user-explicit-managed', orgId: null };

    await expect(
      resolvePlacement(meterEnv(getBillingPolicy), owner, {
        provider: 'kilo-managed',
        size: 'large',
      })
    ).resolves.toMatchObject({
      provider: 'kilo-managed',
      allocation: 'cloudflare-containers-standard-4',
    });
    expect(getBillingPolicy).toHaveBeenCalledOnce();
    expect(fetchAwsByocConnection).not.toHaveBeenCalled();
  });
});

describe('entitled providers for the options catalog', () => {
  function withBilling(policy: string, admitted: boolean, byocIds = '*'): Env {
    return {
      ...env,
      BYOC_AWS_IDS: byocIds,
      CONTAINER_USAGE_METER: {
        getBillingPolicy: vi.fn(async () => ({ policy, admitted })),
      },
    } as unknown as Env;
  }

  const readyAws = (owner: { userId: string } | { organizationId: string }) =>
    ({
      credentialId,
      setupStatus: 'ready',
      ...owner,
    }) as never;

  it('returns aws-ec2 before kilo-managed for a dual-entitled caller', async () => {
    const principal = { userId: 'user-options-dual', orgId: null };
    vi.mocked(fetchAwsByocConnection).mockResolvedValueOnce(readyAws({ userId: principal.userId }));

    await expect(entitledProviders(withBilling('charged', true), principal)).resolves.toEqual([
      { provider: 'aws-ec2', persistence: 'durable' },
      { provider: 'kilo-managed', persistence: 'durable' },
    ]);
    expect(fetchAwsByocConnection).toHaveBeenCalledOnce();
  });

  it('omits aws-ec2 on a retryable lookup failure and does not cache the failure', async () => {
    const principal = { userId: 'user-options-transient', orgId: null };
    vi.mocked(fetchAwsByocConnection)
      .mockRejectedValueOnce(new ByocAwsProviderError('byoc_aws_not_ready', { retryable: true }))
      .mockResolvedValueOnce(readyAws({ userId: principal.userId }));

    await expect(entitledProviders(withBilling('charged', true), principal)).resolves.toEqual([
      { provider: 'kilo-managed', persistence: 'durable' },
    ]);
    await expect(entitledProviders(withBilling('charged', true), principal)).resolves.toEqual([
      { provider: 'aws-ec2', persistence: 'durable' },
      { provider: 'kilo-managed', persistence: 'durable' },
    ]);
    expect(fetchAwsByocConnection).toHaveBeenCalledTimes(2);
  });

  it('returns an empty list on a retryable lookup failure without managed entitlement', async () => {
    const principal = { userId: 'user-options-transient-unmanaged', orgId: null };
    vi.mocked(fetchAwsByocConnection).mockRejectedValueOnce(
      new ByocAwsProviderError('byoc_aws_not_ready', { retryable: true })
    );

    await expect(entitledProviders(withBilling('shadow', false), principal)).resolves.toEqual([]);
  });

  it.each([
    {
      label: 'a non-retryable lookup failure',
      setup: () =>
        vi
          .mocked(fetchAwsByocConnection)
          .mockRejectedValueOnce(new ByocAwsProviderError('byoc_aws_not_ready')),
    },
    {
      label: 'a non-ready connection',
      setup: () =>
        vi.mocked(fetchAwsByocConnection).mockResolvedValueOnce({
          credentialId,
          setupStatus: 'pending',
        } as never),
    },
  ])('omits aws-ec2 on $label while preserving kilo-managed', async ({ label, setup }) => {
    const principal = { userId: `user-options-${label.replaceAll(' ', '-')}`, orgId: null };
    setup();

    await expect(entitledProviders(withBilling('charged', true), principal)).resolves.toEqual([
      { provider: 'kilo-managed', persistence: 'durable' },
    ]);
  });

  it('returns an empty list for an unenrolled caller without a BYOC lookup', async () => {
    const principal = { userId: 'user-options-unenrolled', orgId: null };
    vi.mocked(fetchAwsByocConnection).mockResolvedValue(readyAws({ userId: principal.userId }));

    await expect(entitledProviders(withBilling('charged', false, ''), principal)).resolves.toEqual(
      []
    );
    expect(fetchAwsByocConnection).not.toHaveBeenCalled();
  });

  it('returns an empty list for shadow managed billing without BYOC entitlement', async () => {
    const principal = { userId: 'user-options-shadow', orgId: null };

    await expect(entitledProviders(withBilling('shadow', true, ''), principal)).resolves.toEqual(
      []
    );
    expect(fetchAwsByocConnection).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'personal', principal: { userId: 'user-options-byoc-only', orgId: null } },
    {
      label: 'organization',
      principal: { userId: 'user-options-org-member', orgId: 'org-options-byoc-only' },
    },
  ])('returns only aws-ec2 for a BYOC-only $label caller', async ({ principal }) => {
    vi.mocked(fetchAwsByocConnection).mockResolvedValueOnce(
      readyAws(
        principal.orgId === null
          ? { userId: principal.userId }
          : { organizationId: principal.orgId }
      )
    );

    await expect(entitledProviders(withBilling('shadow', false), principal)).resolves.toEqual([
      { provider: 'aws-ec2', persistence: 'durable' },
    ]);
  });
});

describe('BYOC entitlement lookup diagnostics', () => {
  const diagnosticFields = [
    'diagnosticEvent',
    'errorName',
    'logTag',
    'provider',
    'reason',
    'retryable',
  ];
  const optionsEnv = {
    ...env,
    BYOC_AWS_IDS: '*',
    CONTAINER_USAGE_METER: {
      getBillingPolicy: vi.fn(async () => ({ policy: 'charged', admitted: true })),
    },
  } as unknown as Env;

  function captureDiagnostics() {
    const warn = vi.fn();
    const withFields = vi.spyOn(logger, 'withFields').mockReturnValue({ warn } as never);
    return { warn, withFields };
  }

  function lookupDiagnostics(withFields: ReturnType<typeof captureDiagnostics>['withFields']) {
    return withFields.mock.calls
      .map(([fields]) => fields as Record<string, unknown>)
      .filter(fields => fields.diagnosticEvent === 'cloud_agent_byoc_entitlement_lookup_failed');
  }

  it.each([true, false])(
    'emits one bounded diagnostic for a retryable=%s options-catalog lookup failure',
    async retryable => {
      const principal = { userId: `user-byoc-diag-options-${retryable}`, orgId: null };
      vi.mocked(fetchAwsByocConnection).mockRejectedValueOnce(
        new ByocAwsProviderError('byoc_aws_not_ready', { retryable })
      );
      const { warn, withFields } = captureDiagnostics();
      try {
        await expect(entitledProviders(optionsEnv, principal)).resolves.toEqual([
          { provider: 'kilo-managed', persistence: 'durable' },
        ]);
        const diagnostics = lookupDiagnostics(withFields);
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]).toEqual({
          diagnosticEvent: 'cloud_agent_byoc_entitlement_lookup_failed',
          errorName: 'ByocAwsProviderError',
          logTag: 'sandbox_control',
          provider: 'aws-ec2',
          reason: 'byoc_aws_not_ready',
          retryable,
        });
        expect(Object.keys(diagnostics[0] ?? {}).every(key => diagnosticFields.includes(key))).toBe(
          true
        );
        for (const value of Object.values(diagnostics[0] ?? {})) {
          if (typeof value === 'string') expect(value.length).toBeLessThanOrEqual(128);
        }
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        withFields.mockRestore();
      }
    }
  );

  it('emits one bounded diagnostic for a non-retryable explicit placement lookup failure', async () => {
    const principal = { userId: 'user-byoc-diag-placement', orgId: null };
    vi.mocked(fetchAwsByocConnection).mockRejectedValueOnce(
      new ByocAwsProviderError('byoc_aws_not_ready')
    );
    const { withFields } = captureDiagnostics();
    try {
      await expect(
        resolvePlacement(optionsEnv, principal, { provider: 'aws-ec2' })
      ).rejects.toMatchObject({ status: 403, code: 'byoc_or_paid_compute_required' });
      const diagnostics = lookupDiagnostics(withFields);
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]).toEqual({
        diagnosticEvent: 'cloud_agent_byoc_entitlement_lookup_failed',
        errorName: 'ByocAwsProviderError',
        logTag: 'sandbox_control',
        provider: 'aws-ec2',
        reason: 'byoc_aws_not_ready',
        retryable: false,
      });
      expect(Object.keys(diagnostics[0] ?? {}).every(key => diagnosticFields.includes(key))).toBe(
        true
      );
      for (const value of Object.values(diagnostics[0] ?? {})) {
        if (typeof value === 'string') expect(value.length).toBeLessThanOrEqual(128);
      }
    } finally {
      withFields.mockRestore();
    }
  });

  it('shares one fresh account read for an exact personal actor and payer', async () => {
    const read = vi.fn(async () => ({ blocked: false }));
    const context = createAccountAdmissionContext(env, read);
    const getBillingPolicy = vi.fn().mockResolvedValue({ policy: 'charged', admitted: true });
    const billing = {
      subject: { type: 'user' as const, id: 'user-shared' },
      actor: { type: 'user' as const, id: 'user-shared' },
    };
    const [, admission] = await Promise.all([
      assertContainerAccountAvailable(env, billing, {
        accountAdmission: context,
        coveredPersonalUserId: 'user-shared',
      }),
      admitWorkspaceCompute({
        env: { ...env, CONTAINER_USAGE_METER: { getBillingPolicy } } as unknown as Env,
        owner: { userId: 'user-shared', orgId: null },
        providerBinding: { kind: 'cloudflare-containers' },
        allocation: 'cloudflare-containers-standard-3',
        accountAdmission: context,
      }),
    ]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(admission).toMatchObject({ ok: true });
  });

  it('keeps missing-user denial and concurrency-disabled behavior with a shared context', async () => {
    const read = vi.fn(async () => undefined);
    const context = createAccountAdmissionContext(env, read);
    const billing = {
      subject: { type: 'user' as const, id: 'user-missing' },
      actor: { type: 'user' as const, id: 'user-missing' },
    };
    await expect(
      admitWorkspaceCompute({
        env,
        owner: { userId: 'user-missing', orgId: null },
        providerBinding: { kind: 'cloudflare-containers' },
        allocation: 'cloudflare-containers-standard-3',
        accountAdmission: context,
      })
    ).resolves.toEqual({ ok: false, reason: 'account_blocked' });
    await expect(
      assertContainerAccountAvailable(env, billing, {
        accountAdmission: context,
        coveredPersonalUserId: 'user-missing',
      })
    ).rejects.toBeInstanceOf(ContainerAccountBlockedError);
    expect(read).toHaveBeenCalledTimes(1);

    const disabledRead = vi.fn();
    const disabled = createAccountAdmissionContext(env, disabledRead);
    await expect(
      assertContainerAccountAvailable(
        {
          ...env,
          CLOUD_AGENT_CONTAINER_CONCURRENCY_DISABLED: 'true',
        } as unknown as Env,
        billing,
        { accountAdmission: disabled, coveredPersonalUserId: 'user-missing' }
      )
    ).resolves.toBeUndefined();
    expect(disabledRead).not.toHaveBeenCalled();
  });

  it('shares one fresh account read for an org-billed launch along the covered owner', async () => {
    const read = vi.fn(async () => ({ blocked: false }));
    const context = createAccountAdmissionContext(env, read);
    const billing = {
      subject: { type: 'org' as const, id: 'org-shared' },
      actor: { type: 'user' as const, id: 'user-shared' },
    };
    await expect(
      assertContainerAccountAvailable(env, billing, {
        accountAdmission: context,
        coveredPersonalUserId: 'user-shared',
      })
    ).resolves.toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith('postgres://unused', 'user-shared');
  });

  it('falls back to the full check when a distinct user identity is not covered', async () => {
    const read = vi.fn(async () => ({ blocked: false }));
    const context = createAccountAdmissionContext(env, read);
    const billing = {
      subject: { type: 'user' as const, id: 'user-payer' },
      actor: { type: 'user' as const, id: 'user-shared' },
    };
    await expect(
      assertContainerAccountAvailable(env, billing, {
        accountAdmission: context,
        coveredPersonalUserId: 'user-shared',
      })
    ).rejects.toBeInstanceOf(ContainerCapacityUnavailableError);
    expect(read).not.toHaveBeenCalled();
  });

  it('keeps shared-read blocks and failure state observable for org-billed launches', async () => {
    const blockedContext = createAccountAdmissionContext(env, async () => ({ blocked: true }));
    await expect(
      assertContainerAccountAvailable(
        env,
        {
          subject: { type: 'org', id: 'org-shared' },
          actor: { type: 'user', id: 'user-shared' },
        },
        { accountAdmission: blockedContext, coveredPersonalUserId: 'user-shared' }
      )
    ).rejects.toBeInstanceOf(ContainerAccountBlockedError);
    expect(blockedContext.peek?.('user-shared')).toEqual({ exists: true, blocked: true });

    const failingContext = createAccountAdmissionContext(env, async () => {
      throw new Error('account lookup failed');
    });
    await expect(
      assertContainerAccountAvailable(
        env,
        {
          subject: { type: 'org', id: 'org-shared' },
          actor: { type: 'user', id: 'user-shared' },
        },
        { accountAdmission: failingContext, coveredPersonalUserId: 'user-shared' }
      )
    ).rejects.toBeInstanceOf(ContainerCapacityUnavailableError);
    expect(failingContext.failed?.('user-shared')).toBe(true);
  });

  it('treats missing account rows as blocked and all-present rows as unblocked', async () => {
    const dbWithRows = (
      rows: Array<{ id: string; blocked_at: string | null; blocked_reason: string | null }>
    ) => ({ select: () => ({ from: () => ({ where: async () => rows }) }) }) as never;
    const unblocked = { id: 'user-1', blocked_at: null, blocked_reason: null };
    await expect(
      readContainerAccountBlocked(dbWithRows([]), {
        subject: { type: 'org', id: 'org-1' },
        actor: { type: 'bot', id: 'automation' },
      })
    ).resolves.toBe(false);
    await expect(
      readContainerAccountBlocked(dbWithRows([unblocked]), {
        subject: { type: 'user', id: 'user-1' },
        actor: { type: 'user', id: 'user-1' },
      })
    ).resolves.toBe(false);
    await expect(
      readContainerAccountBlocked(dbWithRows([]), {
        subject: { type: 'user', id: 'user-1' },
        actor: { type: 'user', id: 'user-1' },
      })
    ).resolves.toBe(true);
    await expect(
      readContainerAccountBlocked(
        dbWithRows([{ id: 'user-1', blocked_at: '2026-01-01', blocked_reason: null }]),
        {
          subject: { type: 'user', id: 'user-1' },
          actor: { type: 'user', id: 'user-1' },
        }
      )
    ).resolves.toBe(true);
  });

  it('does not log an absent BYOC connection as a lookup failure', async () => {
    const principal = { userId: 'user-byoc-diag-missing', orgId: null };
    vi.mocked(fetchAwsByocConnection).mockRejectedValueOnce(
      new ByocAwsProviderError('byoc_credential_missing')
    );
    const { warn, withFields } = captureDiagnostics();
    try {
      await expect(entitledProviders(optionsEnv, principal)).resolves.toEqual([
        { provider: 'kilo-managed', persistence: 'durable' },
      ]);
      expect(lookupDiagnostics(withFields)).toHaveLength(0);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      withFields.mockRestore();
    }
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('live identity admission concurrency', () => {
  const binding = { kind: 'cloudflare-containers' as const };
  const recordedAdmission = {
    admitted: true as const,
    policy: 'charged' as const,
    billingGeneration: 'gen-1',
  };
  const healthyAccount = { pepper: null, blocked: false };

  function orgAdmission(userId: string, orgId: string | null = 'org-concurrent') {
    return admitWorkspaceCompute({
      env,
      owner: { userId, orgId },
      providerBinding: binding,
      allocation: 'cloudflare-containers-standard-3',
      recordedAdmission,
    });
  }

  it('starts the account and membership reads without awaiting either first', async () => {
    const account = deferred<typeof healthyAccount>();
    const membership = deferred<boolean>();
    vi.mocked(findKiloUserPepper).mockReturnValueOnce(account.promise);
    vi.mocked(hasEffectiveOrganizationAccess).mockReturnValueOnce(membership.promise);

    const pending = orgAdmission('user-overlap');

    expect(findKiloUserPepper).toHaveBeenCalledOnce();
    expect(hasEffectiveOrganizationAccess).toHaveBeenCalledOnce();
    await flushMicrotasks();

    expect(findKiloUserPepper).toHaveBeenCalledOnce();
    expect(hasEffectiveOrganizationAccess).toHaveBeenCalledOnce();

    account.resolve(healthyAccount);
    membership.resolve(true);
    await expect(pending).resolves.toEqual({ ok: true });
    expect(findKiloUserPepper).toHaveBeenCalledOnce();
    expect(hasEffectiveOrganizationAccess).toHaveBeenCalledOnce();
  });

  it('resolves when membership finishes before the account read', async () => {
    const account = deferred<typeof healthyAccount>();
    const membership = deferred<boolean>();
    vi.mocked(findKiloUserPepper).mockReturnValueOnce(account.promise);
    vi.mocked(hasEffectiveOrganizationAccess).mockReturnValueOnce(membership.promise);

    const pending = orgAdmission('user-membership-first');
    membership.resolve(true);
    await flushMicrotasks();

    account.resolve(healthyAccount);
    await expect(pending).resolves.toEqual({ ok: true });
    expect(findKiloUserPepper).toHaveBeenCalledOnce();
    expect(hasEffectiveOrganizationAccess).toHaveBeenCalledOnce();
  });

  it('resolves when the account read finishes before membership', async () => {
    const account = deferred<typeof healthyAccount>();
    const membership = deferred<boolean>();
    vi.mocked(findKiloUserPepper).mockReturnValueOnce(account.promise);
    vi.mocked(hasEffectiveOrganizationAccess).mockReturnValueOnce(membership.promise);

    const pending = orgAdmission('user-account-first');
    account.resolve(healthyAccount);
    await flushMicrotasks();

    membership.resolve(true);
    await expect(pending).resolves.toEqual({ ok: true });
    expect(findKiloUserPepper).toHaveBeenCalledOnce();
    expect(hasEffectiveOrganizationAccess).toHaveBeenCalledOnce();
  });

  it('keeps a blocked account refusal ahead of a revoked membership', async () => {
    const account = deferred<typeof healthyAccount>();
    const membership = deferred<boolean>();
    vi.mocked(findKiloUserPepper).mockReturnValueOnce(account.promise);
    vi.mocked(hasEffectiveOrganizationAccess).mockReturnValueOnce(membership.promise);

    const pending = orgAdmission('user-precedence-blocked');
    membership.resolve(false);
    await flushMicrotasks();
    account.resolve({ pepper: null, blocked: true });

    await expect(pending).resolves.toEqual({
      ok: false,
      reason: 'account_blocked',
    });
    expect(hasEffectiveOrganizationAccess).toHaveBeenCalledOnce();
  });

  it('keeps an account lookup failure ahead of a membership lookup failure', async () => {
    const account = deferred<typeof healthyAccount>();
    const membership = deferred<boolean>();
    vi.mocked(findKiloUserPepper).mockReturnValueOnce(account.promise);
    vi.mocked(hasEffectiveOrganizationAccess).mockReturnValueOnce(membership.promise);

    const pending = orgAdmission('user-precedence-failure');
    membership.reject(new Error('membership unavailable'));
    await flushMicrotasks();
    account.reject(new Error('account unavailable'));

    await expect(pending).resolves.toEqual({
      ok: false,
      reason: 'account_check_unavailable',
      retryable: true,
    });
    expect(hasEffectiveOrganizationAccess).toHaveBeenCalledOnce();
  });

  it('returns an account refusal promptly while membership is still pending', async () => {
    const account = deferred<typeof healthyAccount>();
    const membership = deferred<boolean>();
    vi.mocked(findKiloUserPepper).mockReturnValueOnce(account.promise);
    vi.mocked(hasEffectiveOrganizationAccess).mockReturnValueOnce(membership.promise);

    const pending = orgAdmission('user-prompt-refusal');
    account.resolve({ pepper: null, blocked: true });
    await expect(pending).resolves.toEqual({
      ok: false,
      reason: 'account_blocked',
    });

    membership.reject(new Error('late membership failure'));
    await flushMicrotasks();
  });

  it('handles a synchronous membership setup failure as retryable', async () => {
    vi.mocked(hasEffectiveOrganizationAccess).mockImplementationOnce(() => {
      throw new Error('synchronous membership setup failure');
    });

    await expect(orgAdmission('user-sync-membership')).resolves.toEqual({
      ok: false,
      reason: 'organization_membership_unavailable',
      retryable: true,
    });
    expect(findKiloUserPepper).toHaveBeenCalledOnce();
    expect(hasEffectiveOrganizationAccess).toHaveBeenCalledOnce();
  });

  it('keeps account refusal ahead of a synchronous membership setup failure', async () => {
    vi.mocked(findKiloUserPepper).mockResolvedValueOnce({ pepper: null, blocked: true });
    vi.mocked(hasEffectiveOrganizationAccess).mockImplementationOnce(() => {
      throw new Error('synchronous membership setup failure');
    });

    await expect(orgAdmission('user-sync-account-precedence')).resolves.toEqual({
      ok: false,
      reason: 'account_blocked',
    });
  });

  it('starts a synchronous membership setup failure while the account read is still pending', async () => {
    const account = deferred<typeof healthyAccount>();
    vi.mocked(findKiloUserPepper).mockReturnValueOnce(account.promise);
    vi.mocked(hasEffectiveOrganizationAccess).mockImplementationOnce(() => {
      throw new Error('synchronous membership setup failure');
    });

    const pending = orgAdmission('user-sync-overlap');
    const membershipStartedBeforeAccount = vi.mocked(hasEffectiveOrganizationAccess).mock.calls
      .length;
    expect(membershipStartedBeforeAccount).toBe(1);

    await flushMicrotasks();
    expect(hasEffectiveOrganizationAccess).toHaveBeenCalledOnce();

    account.resolve(healthyAccount);
    await expect(pending).resolves.toEqual({
      ok: false,
      reason: 'organization_membership_unavailable',
      retryable: true,
    });
    expect(membershipStartedBeforeAccount).toBe(1);
    expect(findKiloUserPepper).toHaveBeenCalledOnce();
    expect(hasEffectiveOrganizationAccess).toHaveBeenCalledOnce();
  });

  it('does not look up membership for personal admissions', async () => {
    await expect(orgAdmission('user-personal-only', null)).resolves.toEqual({ ok: true });
    expect(findKiloUserPepper).toHaveBeenCalledOnce();
    expect(hasEffectiveOrganizationAccess).not.toHaveBeenCalled();
  });

  it('reads account and membership fresh on a later attempt that sees revocation', async () => {
    vi.mocked(hasEffectiveOrganizationAccess)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);

    await expect(orgAdmission('user-revoked-later')).resolves.toEqual({ ok: true });
    await expect(orgAdmission('user-revoked-later')).resolves.toEqual({
      ok: false,
      reason: 'organization_access_revoked',
    });
    expect(findKiloUserPepper).toHaveBeenCalledTimes(2);
    expect(hasEffectiveOrganizationAccess).toHaveBeenCalledTimes(2);
  });
});
