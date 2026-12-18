import { beforeEach, describe, expect, it, vi } from 'vitest';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import type * as KiloTokenAuthModule from '@kilocode/worker-utils/kilo-token-auth';
import { hasEffectiveOrganizationAccess } from '@kilocode/worker-utils/organization-membership';
import type * as OrganizationMembershipModule from '@kilocode/worker-utils/organization-membership';
import type * as AwsResolverModule from '../byoc/aws-credential-resolver.js';
import type { WorkspaceSpecRecord } from '../control-plane/sandbox/workspace-spec.js';
import type { Env } from '../types.js';
import { ByocAwsProviderError } from '../byoc/aws-errors.js';
import { fetchAwsByocConnection } from '../byoc/aws-credential-resolver.js';
import { admitWorkspaceCompute, assertWorkspaceEntitled, resolvePlacement } from './admission.js';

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

const env = {
  ENVIRONMENT: 'test',
  HYPERDRIVE: { connectionString: 'postgres://unused' },
  SANDBOX_V1_ENABLED_IDS: '*',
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
  vi.mocked(findKiloUserPepper).mockResolvedValue({ pepper: null, blocked: false });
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

describe('organization membership admission', () => {
  const binding = { kind: 'cloudflare-containers' as const };
  const allocation = 'cloudflare-containers-standard-3';

  function managedEnv(getBillingPolicy: ReturnType<typeof vi.fn>) {
    return {
      ...env,
      CONTAINER_USAGE_METER: { getBillingPolicy },
    } as unknown as Env;
  }

  it('admits an active organization member for fresh and recorded managed compute', async () => {
    const owner = { userId: 'user-org-active', orgId: 'org-active-managed' };
    const getBillingPolicy = vi.fn().mockResolvedValue({ policy: 'charged', admitted: true });
    await expect(
      admitWorkspaceCompute({
        env: managedEnv(getBillingPolicy),
        owner,
        providerBinding: binding,
        allocation,
      })
    ).resolves.toEqual({
      ok: true,
      freshAdmission: { policy: 'charged', admitted: true },
    });
    expect(hasEffectiveOrganizationAccess).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: owner.userId,
      organizationId: owner.orgId,
    });

    vi.mocked(hasEffectiveOrganizationAccess).mockClear();
    const recordedPolicy = vi.fn().mockResolvedValue({ policy: 'shadow', admitted: false });
    await expect(
      admitWorkspaceCompute({
        env: managedEnv(recordedPolicy),
        owner,
        providerBinding: binding,
        allocation,
        recordedAdmission: {
          admitted: true,
          policy: 'shadow',
          billingGeneration: 'gen-1',
        },
      })
    ).resolves.toEqual({ ok: true });
    expect(hasEffectiveOrganizationAccess).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: owner.userId,
      organizationId: owner.orgId,
    });
    expect(recordedPolicy).not.toHaveBeenCalled();
  });

  it('admits an active organization member for a ready AWS BYOC connection', async () => {
    const owner = { userId: 'user-org-active-aws', orgId: 'org-active-aws' };
    vi.mocked(fetchAwsByocConnection).mockResolvedValueOnce({
      credentialId,
      setupStatus: 'ready',
      credentialsEncrypted: null,
      organizationId: owner.orgId,
    } as Awaited<ReturnType<typeof fetchAwsByocConnection>>);
    await expect(
      admitWorkspaceCompute({
        env,
        owner,
        providerBinding: awsBinding(owner.userId),
        allocation: 'aws-ec2-4g',
      })
    ).resolves.toEqual({ ok: true });
    expect(hasEffectiveOrganizationAccess).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: owner.userId,
      organizationId: owner.orgId,
    });
  });

  it('denies a removed member before fresh managed placement', async () => {
    const owner = { userId: 'user-org-removed-managed', orgId: 'org-removed-managed' };
    const getBillingPolicy = vi.fn().mockResolvedValue({ policy: 'charged', admitted: true });
    vi.mocked(hasEffectiveOrganizationAccess).mockResolvedValueOnce(false);
    await expect(
      admitWorkspaceCompute({
        env: managedEnv(getBillingPolicy),
        owner,
        providerBinding: binding,
        allocation,
      })
    ).resolves.toEqual({ ok: false, reason: 'organization_not_admitted' });
    expect(getBillingPolicy).not.toHaveBeenCalled();
  });

  it('denies a removed member before reusing a recorded managed admission', async () => {
    const owner = { userId: 'user-org-removed-recorded', orgId: 'org-removed-recorded' };
    const getBillingPolicy = vi.fn().mockResolvedValue({ policy: 'charged', admitted: true });
    vi.mocked(hasEffectiveOrganizationAccess).mockResolvedValueOnce(false);
    await expect(
      admitWorkspaceCompute({
        env: managedEnv(getBillingPolicy),
        owner,
        providerBinding: binding,
        allocation,
        recordedAdmission: {
          admitted: true,
          policy: 'shadow',
          billingGeneration: 'gen-1',
        },
      })
    ).resolves.toEqual({ ok: false, reason: 'organization_not_admitted' });
    expect(getBillingPolicy).not.toHaveBeenCalled();
  });

  it('denies a removed member before checking an AWS BYOC connection', async () => {
    const owner = { userId: 'user-org-removed-aws', orgId: 'org-removed-aws' };
    vi.mocked(hasEffectiveOrganizationAccess).mockResolvedValueOnce(false);
    vi.mocked(fetchAwsByocConnection).mockResolvedValueOnce({
      credentialId,
      setupStatus: 'ready',
      credentialsEncrypted: null,
      organizationId: owner.orgId,
    } as Awaited<ReturnType<typeof fetchAwsByocConnection>>);
    await expect(
      admitWorkspaceCompute({
        env,
        owner,
        providerBinding: awsBinding(owner.userId),
        allocation: 'aws-ec2-4g',
      })
    ).resolves.toEqual({ ok: false, reason: 'organization_not_admitted' });
    expect(fetchAwsByocConnection).not.toHaveBeenCalled();
  });

  it('answers a retryable failure when the membership lookup is unavailable', async () => {
    const owner = { userId: 'user-org-unavailable', orgId: 'org-unavailable' };
    const getBillingPolicy = vi.fn().mockResolvedValue({ policy: 'charged', admitted: true });
    vi.mocked(hasEffectiveOrganizationAccess).mockRejectedValueOnce(new Error('database offline'));
    await expect(
      admitWorkspaceCompute({
        env: managedEnv(getBillingPolicy),
        owner,
        providerBinding: binding,
        allocation,
        recordedAdmission: {
          admitted: true,
          policy: 'shadow',
          billingGeneration: 'gen-1',
        },
      })
    ).resolves.toEqual({
      ok: false,
      reason: 'organization_membership_unavailable',
      retryable: true,
    });
    expect(getBillingPolicy).not.toHaveBeenCalled();
  });

  it('does not look up organization membership for a personal workspace', async () => {
    const getBillingPolicy = vi.fn().mockResolvedValue({ policy: 'charged', admitted: true });
    await expect(
      admitWorkspaceCompute({
        env: managedEnv(getBillingPolicy),
        owner: { userId: 'user-personal-no-org', orgId: null },
        providerBinding: binding,
        allocation,
      })
    ).resolves.toEqual({
      ok: true,
      freshAdmission: { policy: 'charged', admitted: true },
    });
    expect(hasEffectiveOrganizationAccess).not.toHaveBeenCalled();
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
});
