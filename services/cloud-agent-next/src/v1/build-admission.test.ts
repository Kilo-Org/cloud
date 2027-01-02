import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AwsResolver from '../byoc/aws-credential-resolver.js';
import type * as ByocOwner from '../byoc/owner.js';
import type * as KiloTokenAuthModule from '@kilocode/worker-utils/kilo-token-auth';
import type * as OrganizationMembershipModule from '@kilocode/worker-utils/organization-membership';
import type * as SandboxSelectionModule from '../sandbox-selection.js';
import { logger } from '../logger.js';
import { V1Failure } from './errors.js';

const billingPolicyForOwner = vi.fn();
const enrolledByocOwner = vi.fn();
const fetchAwsByocConnection = vi.fn();
const findKiloUserPepper = vi.fn();
const hasEffectiveOrganizationAccess = vi.fn();

vi.mock('@kilocode/worker-utils/kilo-token-auth', async importOriginal => ({
  ...(await importOriginal<typeof KiloTokenAuthModule>()),
  findKiloUserPepper,
}));
vi.mock('@kilocode/worker-utils/organization-membership', async importOriginal => ({
  ...(await importOriginal<typeof OrganizationMembershipModule>()),
  hasEffectiveOrganizationAccess,
}));
vi.mock('../db/pg.js', () => ({ getPgDb: () => ({}) }));

vi.mock('../sandbox-selection.js', async importOriginal => ({
  ...(await importOriginal<typeof SandboxSelectionModule>()),
  billingPolicyForOwner,
}));
vi.mock('../byoc/owner.js', async importOriginal => ({
  ...(await importOriginal<typeof ByocOwner>()),
  enrolledByocOwner: (...args: unknown[]) => enrolledByocOwner(...args),
}));
vi.mock('../byoc/aws-credential-resolver.js', async importOriginal => ({
  ...(await importOriginal<typeof AwsResolver>()),
  fetchAwsByocConnection,
}));

const {
  admitEnvironmentBuildTarget,
  admitLiveEnvironmentBuildTarget,
  assertAccountHealthy,
  clearBillingPolicyCache,
  environmentBuildTargetPolicy,
} = await import('./admission.js');

const env = { ENVIRONMENT: 'test', HYPERDRIVE: { connectionString: 'postgres://unused' } } as never;

function principal(userId: string) {
  return { userId, orgId: null };
}

async function refusal(promise: Promise<unknown>): Promise<V1Failure> {
  const error = await promise.catch((caught: unknown) => caught);
  if (!(error instanceof V1Failure)) throw new Error(`Expected a V1Failure, got ${String(error)}`);
  return error;
}

beforeEach(() => {
  vi.clearAllMocks();
  clearBillingPolicyCache();
  billingPolicyForOwner.mockResolvedValue({ policy: 'shadow', admitted: false });
  enrolledByocOwner.mockReturnValue({ userId: 'enrolled-user' });
  findKiloUserPepper.mockResolvedValue({ pepper: null, blocked: false });
  hasEffectiveOrganizationAccess.mockResolvedValue(true);
});

describe('assertAccountHealthy', () => {
  it('admits a healthy account without a lookup failure diagnostic', async () => {
    const withFields = vi.spyOn(logger, 'withFields');
    try {
      await expect(assertAccountHealthy(env, 'user-healthy')).resolves.toBeUndefined();
      expect(withFields).not.toHaveBeenCalled();
    } finally {
      withFields.mockRestore();
    }
  });

  it.each([
    ['missing', undefined],
    ['blocked', { pepper: null, blocked: true }],
  ])('refuses a %s account without a lookup failure diagnostic', async (_label, account) => {
    findKiloUserPepper.mockResolvedValue(account);
    const warn = vi.fn();
    const withFields = vi.spyOn(logger, 'withFields').mockReturnValue({ warn } as never);
    try {
      const error = await refusal(assertAccountHealthy(env, 'user-unhealthy'));
      expect(error.status).toBe(403);
      expect(error.code).toBe('account_blocked');
      expect(error.options.retryable).toBeUndefined();
      expect(withFields.mock.calls).toEqual([
        [
          {
            reason: 'account_blocked',
            logTag: 'sandbox_control',
            diagnosticEvent: 'cloud_agent_sandbox_v1_admission_refused',
          },
        ],
      ]);
    } finally {
      withFields.mockRestore();
    }
  });

  it('attributes a wrapped database lookup failure without leaking details', async () => {
    const databaseError = Object.assign(new Error('raw database detail marker alpha'), {
      name: 'DatabaseError',
      code: '08006',
    });
    findKiloUserPepper.mockRejectedValue(
      new Error('synthetic lookup failure for user-direct', { cause: databaseError })
    );
    const warn = vi.fn();
    const withFields = vi.spyOn(logger, 'withFields').mockReturnValue({ warn } as never);
    try {
      const error = await refusal(assertAccountHealthy(env, 'user-direct'));
      expect(error.status).toBe(503);
      expect(error.code).toBe('account_check_unavailable');
      expect(error.message).toBe('Account status is unavailable');
      expect(error.options).toEqual({ retryable: true, retryAfterSeconds: 2 });
      expect(withFields).toHaveBeenCalledWith({
        reason: 'account_check_unavailable',
        errorName: 'Error',
        sqlState: '08006',
        logTag: 'sandbox_control',
        diagnosticEvent: 'cloud_agent_account_check_unavailable',
      });
      expect(warn).toHaveBeenCalledWith('Sandbox control diagnostic');
      const logged = JSON.stringify(withFields.mock.calls);
      expect(logged).not.toContain('raw database detail marker');
      expect(logged).not.toContain('synthetic lookup failure');
      expect(logged).not.toContain('user-direct');
    } finally {
      withFields.mockRestore();
    }
  });
});

describe('admitEnvironmentBuildTarget', () => {
  it.each([true, false])('keeps free native builders gated (admitted %s)', async admitted => {
    billingPolicyForOwner.mockResolvedValue({ policy: 'shadow', admitted });
    const error = await refusal(
      admitEnvironmentBuildTarget(env, principal('user-native-free'), {
        provider: 'cloudflare-containers',
        instance: 'standard-3',
      })
    );
    expect(error.status).toBe(403);
    expect(error.code).toBe('byoc_or_paid_compute_required');
    expect(billingPolicyForOwner).toHaveBeenCalledWith(
      env,
      { userId: 'user-native-free' },
      expect.any(String)
    );
  });

  it('admits a paid native builder', async () => {
    billingPolicyForOwner.mockResolvedValue({ policy: 'charged', admitted: true });
    await expect(
      admitEnvironmentBuildTarget(env, principal('user-native-paid'), {
        provider: 'cloudflare-containers',
        instance: 'standard-4',
      })
    ).resolves.toEqual({ policy: 'charged', skipComputeBalance: false });
    expect(billingPolicyForOwner).toHaveBeenCalledWith(
      env,
      { userId: 'user-native-paid' },
      'cloud-agent-next-sandbox-containers-standard4'
    );
  });

  it('refuses an unrecognized cloudflare-containers builder instance without a billing lookup', async () => {
    await expect(
      admitEnvironmentBuildTarget(env, principal('user-native-paid'), {
        provider: 'cloudflare-containers',
        instance: 'standard-9',
      } as never)
    ).rejects.toThrow('No kilo-managed allocation serves builder instance standard-9');
    expect(billingPolicyForOwner).not.toHaveBeenCalled();
  });

  it('queries the standard4 billing service for an allowlisted standard-4 builder', async () => {
    const allowlisted = {
      ENVIRONMENT: 'test',
      SANDBOX_V1_MANAGED_COMPUTE_IDS: 'user-allowlisted-standard4',
    } as never;
    billingPolicyForOwner.mockResolvedValue({ policy: 'shadow', admitted: true });
    await expect(
      admitEnvironmentBuildTarget(allowlisted, principal('user-allowlisted-standard4'), {
        provider: 'cloudflare-containers',
        instance: 'standard-4',
      })
    ).resolves.toEqual({ policy: 'shadow', skipComputeBalance: true });
    expect(billingPolicyForOwner).toHaveBeenCalledWith(
      allowlisted,
      { userId: 'user-allowlisted-standard4' },
      'cloud-agent-next-sandbox-containers-standard4'
    );
  });

  it('skips the compute balance for an included builder', async () => {
    billingPolicyForOwner.mockResolvedValue({ policy: 'exempt', admitted: true });
    await expect(
      admitEnvironmentBuildTarget(env, principal('user-native-policy'), {
        provider: 'cloudflare-containers',
        instance: 'standard-3',
      })
    ).resolves.toEqual({ policy: 'exempt', skipComputeBalance: true });
  });
  it.each([
    {
      name: 'exempt',
      policy: { policy: 'exempt', admitted: true },
      expected: { policy: 'exempt', skipComputeBalance: true },
    },
    {
      name: 'admitted shadow',
      policy: { policy: 'shadow', admitted: true },
      expected: { policy: 'shadow', skipComputeBalance: true },
    },
    {
      name: 'denied shadow',
      policy: { policy: 'shadow', admitted: false },
      expected: { policy: 'shadow', skipComputeBalance: false },
    },
  ])(
    'admits a native builder on the managed-compute allowlist and waives balance only for $name',
    async ({ policy, expected }) => {
      const allowlisted = {
        ENVIRONMENT: 'test',
        SANDBOX_V1_MANAGED_COMPUTE_IDS: 'user-allowlisted',
      } as never;
      billingPolicyForOwner.mockResolvedValue(policy);
      await expect(
        admitEnvironmentBuildTarget(allowlisted, principal('user-allowlisted'), {
          provider: 'cloudflare-containers',
          instance: 'standard-3',
        })
      ).resolves.toEqual(expected);
      expect(billingPolicyForOwner).toHaveBeenCalledWith(
        allowlisted,
        { userId: 'user-allowlisted' },
        'cloud-agent-next-sandbox-containers-standard3'
      );
    }
  );

  it('keeps the allowlist admission bypass when its balance policy lookup fails', async () => {
    const allowlisted = {
      ENVIRONMENT: 'test',
      SANDBOX_V1_MANAGED_COMPUTE_IDS: 'user-allowlisted',
    } as never;
    billingPolicyForOwner.mockRejectedValue(new Error('meter unavailable'));
    await expect(
      admitEnvironmentBuildTarget(allowlisted, principal('user-allowlisted'), {
        provider: 'cloudflare-containers',
        instance: 'standard-3',
      })
    ).resolves.toEqual({ policy: null, skipComputeBalance: false });
  });

  it('admits an AWS builder whose ready connection names its credential', async () => {
    const credentialId = '00000000-0000-4000-8000-0000000000c1';
    fetchAwsByocConnection.mockResolvedValue({
      credentialId,
      setupStatus: 'ready',
      userId: 'user-aws',
    });
    await expect(
      admitEnvironmentBuildTarget(env, principal('user-aws'), {
        provider: 'aws-ec2',
        instance: 'aws-ec2-8g',
        credentialId,
        baseImage: `aws-ec2-image:v1:${credentialId}/00000000-0000-4000-8000-000000000000/ami-0123456789abcdef0`,
      } as never)
    ).resolves.toEqual({ policy: null, skipComputeBalance: false });
  });

  it('refuses an unenrolled AWS builder without a backend lookup', async () => {
    enrolledByocOwner.mockReturnValue(undefined);
    const error = await refusal(
      admitEnvironmentBuildTarget(env, principal('user-aws-unenrolled'), {
        provider: 'aws-ec2',
        instance: 'aws-ec2-8g',
        credentialId: '00000000-0000-4000-8000-0000000000ca',
        baseImage: `aws-ec2-image:v1:00000000-0000-4000-8000-0000000000ca/00000000-0000-4000-8000-000000000000/ami-0123456789abcdef0`,
      } as never)
    );
    expect(error.code).toBe('byoc_or_paid_compute_required');
    expect(fetchAwsByocConnection).not.toHaveBeenCalled();
  });

  it('refuses an AWS builder whose connection is not ready', async () => {
    fetchAwsByocConnection.mockResolvedValue({
      credentialId: '00000000-0000-4000-8000-0000000000c2',
      setupStatus: 'pending',
      userId: 'user-aws-pending',
    });
    const error = await refusal(
      admitEnvironmentBuildTarget(env, principal('user-aws-pending'), {
        provider: 'aws-ec2',
        instance: 'aws-ec2-8g',
        credentialId: '00000000-0000-4000-8000-0000000000c2',
        baseImage: `aws-ec2-image:v1:00000000-0000-4000-8000-0000000000c2/00000000-0000-4000-8000-000000000000/ami-0123456789abcdef0`,
      } as never)
    );
    expect(error.code).toBe('byoc_or_paid_compute_required');
  });

  it('refuses a stored builder target on the retired Vercel compute', async () => {
    const error = await refusal(
      admitEnvironmentBuildTarget(env, principal('user-vercel'), {
        provider: 'vercel',
        credentialId: '00000000-0000-4000-8000-0000000000d2',
        teamId: 'team-1',
        projectId: 'project-1',
        runtimeBuildId: 'build-1',
        baseSnapshotId: 'snapshot-1',
        instance: 'vercel-small',
      } as never)
    );
    expect(error.code).toBe('provider_retired');
  });
});

describe('environmentBuildTargetPolicy', () => {
  it.each([
    { instance: 'standard-4', service: 'cloud-agent-next-sandbox-containers-standard4' },
    { instance: 'standard-3', service: 'cloud-agent-next-sandbox-containers-standard3' },
  ] as const)(
    'queries $service for a cloudflare-containers $instance builder target',
    async ({ instance, service }) => {
      await environmentBuildTargetPolicy(env, principal('user-policy'), {
        provider: 'cloudflare-containers',
        instance,
      });
      expect(billingPolicyForOwner).toHaveBeenCalledWith(env, { userId: 'user-policy' }, service);
    }
  );
});

describe('managed-compute billing policy cache', () => {
  const standard3 = {
    provider: 'cloudflare-containers',
    instance: 'standard-3',
  } as const;
  const standard4 = {
    provider: 'cloudflare-containers',
    instance: 'standard-4',
  } as const;

  it('reuses a resolved policy for repeated lookups of the same payer and service', async () => {
    billingPolicyForOwner.mockResolvedValue({ policy: 'shadow', admitted: false });
    await environmentBuildTargetPolicy(env, principal('user-cache-hit'), standard3);
    await environmentBuildTargetPolicy(env, principal('user-cache-hit'), standard3);
    await environmentBuildTargetPolicy(env, principal('user-cache-hit'), standard3);
    expect(billingPolicyForOwner).toHaveBeenCalledTimes(1);
  });

  it('keeps entries separate per environment, service, and payer subject', async () => {
    const otherEnv = { ...(env as object), ENVIRONMENT: 'other' } as never;
    const orgPrincipal = { userId: 'user-shared', orgId: 'org-shared' };
    await environmentBuildTargetPolicy(env, principal('user-keys'), standard3);
    await environmentBuildTargetPolicy(env, principal('user-keys'), standard4);
    await environmentBuildTargetPolicy(otherEnv, principal('user-keys'), standard3);
    await environmentBuildTargetPolicy(env, principal('user-keys-other'), standard3);
    await environmentBuildTargetPolicy(env, orgPrincipal, standard3);
    // Organization payers share one cache entry regardless of which member asked.
    await environmentBuildTargetPolicy(
      env,
      { userId: 'user-other', orgId: 'org-shared' },
      standard3
    );
    expect(billingPolicyForOwner).toHaveBeenCalledTimes(5);
  });

  it('caches denied and shadow outcomes across admission paths', async () => {
    billingPolicyForOwner.mockResolvedValue({ policy: 'shadow', admitted: false });
    await expect(
      admitEnvironmentBuildTarget(env, principal('user-cache-denied'), standard3)
    ).rejects.toMatchObject({ code: 'byoc_or_paid_compute_required' });
    await expect(
      admitEnvironmentBuildTarget(env, principal('user-cache-denied'), standard3)
    ).rejects.toMatchObject({ code: 'byoc_or_paid_compute_required' });
    expect(billingPolicyForOwner).toHaveBeenCalledTimes(1);
  });

  it('does not cache lookup failures and evicts a stale entry on failure', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      billingPolicyForOwner.mockResolvedValueOnce({ policy: 'charged', admitted: true });
      await expect(
        environmentBuildTargetPolicy(env, principal('user-cache-failure'), standard3)
      ).resolves.toEqual({ policy: 'charged', admitted: true });
      billingPolicyForOwner.mockRejectedValueOnce(new Error('meter unavailable'));
      now.mockReturnValue(1_060_000);
      await expect(
        environmentBuildTargetPolicy(env, principal('user-cache-failure'), standard3)
      ).resolves.toBeNull();
      billingPolicyForOwner.mockResolvedValueOnce({ policy: 'exempt', admitted: true });
      await expect(
        environmentBuildTargetPolicy(env, principal('user-cache-failure'), standard3)
      ).resolves.toEqual({ policy: 'exempt', admitted: true });
      expect(billingPolicyForOwner).toHaveBeenCalledTimes(3);
    } finally {
      now.mockRestore();
    }
  });

  it('keeps a fresher concurrent success when another lookup for the same key fails', async () => {
    let rejectFirst!: (error: Error) => void;
    let resolveSecond!: (admission: { policy: 'charged'; admitted: true }) => void;
    billingPolicyForOwner
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectFirst = reject;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveSecond = resolve;
          })
      );
    const first = environmentBuildTargetPolicy(env, principal('user-cache-race'), standard3);
    const second = environmentBuildTargetPolicy(env, principal('user-cache-race'), standard3);
    resolveSecond({ policy: 'charged', admitted: true });
    await expect(second).resolves.toEqual({ policy: 'charged', admitted: true });
    rejectFirst(new Error('meter unavailable'));
    await expect(first).resolves.toBeNull();
    await expect(
      environmentBuildTargetPolicy(env, principal('user-cache-race'), standard3)
    ).resolves.toEqual({ policy: 'charged', admitted: true });
    expect(billingPolicyForOwner).toHaveBeenCalledTimes(2);
  });

  it('retries immediately after a failed lookup', async () => {
    billingPolicyForOwner
      .mockRejectedValueOnce(new Error('meter unavailable'))
      .mockResolvedValueOnce({ policy: 'charged', admitted: true });
    await expect(
      environmentBuildTargetPolicy(env, principal('user-cache-retry'), standard3)
    ).resolves.toBeNull();
    await expect(
      environmentBuildTargetPolicy(env, principal('user-cache-retry'), standard3)
    ).resolves.toEqual({ policy: 'charged', admitted: true });
    expect(billingPolicyForOwner).toHaveBeenCalledTimes(2);
  });

  it('expires cached entries after 60 seconds', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(2_000_000);
    try {
      billingPolicyForOwner.mockResolvedValue({ policy: 'charged', admitted: true });
      await environmentBuildTargetPolicy(env, principal('user-cache-ttl'), standard3);
      now.mockReturnValue(2_059_999);
      await environmentBuildTargetPolicy(env, principal('user-cache-ttl'), standard3);
      expect(billingPolicyForOwner).toHaveBeenCalledTimes(1);
      now.mockReturnValue(2_060_000);
      await environmentBuildTargetPolicy(env, principal('user-cache-ttl'), standard3);
      expect(billingPolicyForOwner).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  it('evicts the oldest entry beyond 1024 cached payers', async () => {
    billingPolicyForOwner.mockResolvedValue({ policy: 'charged', admitted: true });
    for (let i = 0; i < 1025; i++) {
      await environmentBuildTargetPolicy(env, principal(`user-cache-bound-${i}`), standard3);
    }
    await environmentBuildTargetPolicy(env, principal('user-cache-bound-1'), standard3);
    expect(billingPolicyForOwner).toHaveBeenCalledTimes(1025);
    await environmentBuildTargetPolicy(env, principal('user-cache-bound-0'), standard3);
    expect(billingPolicyForOwner).toHaveBeenCalledTimes(1026);
  });

  it('clears all entries when invalidated', async () => {
    billingPolicyForOwner.mockResolvedValue({ policy: 'charged', admitted: true });
    await environmentBuildTargetPolicy(env, principal('user-cache-clear'), standard3);
    clearBillingPolicyCache();
    await environmentBuildTargetPolicy(env, principal('user-cache-clear'), standard3);
    expect(billingPolicyForOwner).toHaveBeenCalledTimes(2);
  });
});

describe('admitLiveEnvironmentBuildTarget', () => {
  const enrolledEnv = {
    ENVIRONMENT: 'test',
    HYPERDRIVE: { connectionString: 'postgres://unused' },
    BYOC_AWS_IDS: 'enrolled-user',
  } as never;

  it('refuses an AWS target whose owner lost enrollment but kept a ready connection', async () => {
    enrolledByocOwner.mockReturnValue(undefined);
    await expect(
      admitLiveEnvironmentBuildTarget(enrolledEnv, principal('unused'), {
        provider: 'aws-ec2',
        instance: 'aws-ec2-8g',
        credentialId: '00000000-0000-4000-8000-0000000000c3',
        baseImage: `aws-ec2-image:v1:00000000-0000-4000-8000-0000000000c3/00000000-0000-4000-8000-000000000000/ami-0123456789abcdef0`,
      })
    ).resolves.toEqual({ ok: false, reason: 'byoc_not_enrolled', retryable: false });
    expect(fetchAwsByocConnection).not.toHaveBeenCalled();
  });

  it('stops a running build pinned to the retired Vercel compute', async () => {
    await expect(
      admitLiveEnvironmentBuildTarget(enrolledEnv, principal('unused'), {
        provider: 'vercel',
        credentialId: '00000000-0000-4000-8000-0000000000d3',
        teamId: 'team-1',
        projectId: 'project-1',
        runtimeBuildId: 'build-1',
        baseSnapshotId: 'snapshot-1',
        instance: 'vercel-small',
      })
    ).resolves.toEqual({ ok: false, reason: 'provider_retired', retryable: false });
  });

  it('treats an unavailable billing lookup as retryable, not a denial', async () => {
    billingPolicyForOwner.mockRejectedValue(new Error('container usage meter unavailable'));
    await expect(
      admitLiveEnvironmentBuildTarget(enrolledEnv, principal('user-live-billing'), {
        provider: 'cloudflare-containers',
        instance: 'standard-3',
      })
    ).resolves.toEqual({ ok: false, reason: 'billing_policy_unavailable', retryable: true });
  });

  it('stops a blocked account from renewing a recorded managed admission', async () => {
    findKiloUserPepper.mockResolvedValue({ pepper: null, blocked: true });
    await expect(
      admitLiveEnvironmentBuildTarget(
        enrolledEnv,
        principal('user-blocked-native'),
        { provider: 'cloudflare-containers', instance: 'standard-3' },
        { recordedAdmission: true }
      )
    ).resolves.toEqual({ ok: false, reason: 'account_blocked', retryable: false });
    expect(billingPolicyForOwner).not.toHaveBeenCalled();
  });

  it('stops a blocked account from renewing a recorded BYOC admission', async () => {
    findKiloUserPepper.mockResolvedValue({ pepper: null, blocked: true });
    await expect(
      admitLiveEnvironmentBuildTarget(
        {
          ENVIRONMENT: 'test',
          HYPERDRIVE: { connectionString: 'postgres://unused' },
          BYOC_AWS_IDS: '*',
        } as never,
        principal('user-blocked-aws'),
        {
          provider: 'aws-ec2',
          instance: 'aws-ec2-8g',
          credentialId: '00000000-0000-4000-8000-0000000000c5',
          baseImage: `aws-ec2-image:v1:00000000-0000-4000-8000-0000000000c5/00000000-0000-4000-8000-000000000000/ami-0123456789abcdef0`,
        } as never,
        { recordedAdmission: true }
      )
    ).resolves.toEqual({ ok: false, reason: 'account_blocked', retryable: false });
    expect(fetchAwsByocConnection).not.toHaveBeenCalled();
  });

  it('treats an unavailable account lookup as retryable, not a denial', async () => {
    const databaseError = Object.assign(new Error('raw database detail marker beta'), {
      name: 'DatabaseError',
      code: '08006',
    });
    findKiloUserPepper.mockRejectedValue(
      new Error('synthetic lookup failure for user-account-unavailable', {
        cause: databaseError,
      })
    );
    const warn = vi.fn();
    const withFields = vi.spyOn(logger, 'withFields').mockReturnValue({ warn } as never);
    try {
      await expect(
        admitLiveEnvironmentBuildTarget(
          enrolledEnv,
          principal('user-account-unavailable'),
          { provider: 'cloudflare-containers', instance: 'standard-3' },
          { recordedAdmission: true }
        )
      ).resolves.toEqual({ ok: false, reason: 'account_check_unavailable', retryable: true });
      expect(withFields).toHaveBeenCalledWith({
        reason: 'account_check_unavailable',
        errorName: 'Error',
        sqlState: '08006',
        logTag: 'sandbox_control',
        diagnosticEvent: 'cloud_agent_account_check_unavailable',
      });
      expect(warn).toHaveBeenCalledWith('Sandbox control diagnostic');
      const logged = JSON.stringify(withFields.mock.calls);
      expect(logged).not.toContain('raw database detail marker');
      expect(logged).not.toContain('synthetic lookup failure');
      expect(logged).not.toContain('user-account-unavailable');
    } finally {
      withFields.mockRestore();
    }
  });

  it('stops a revoked organization member from renewing a recorded managed admission', async () => {
    hasEffectiveOrganizationAccess.mockResolvedValue(false);
    const owner = { userId: 'user-revoked-org', orgId: 'org-1' };
    await expect(
      admitLiveEnvironmentBuildTarget(
        enrolledEnv,
        owner,
        { provider: 'cloudflare-containers', instance: 'standard-3' },
        { recordedAdmission: true }
      )
    ).resolves.toEqual({ ok: false, reason: 'organization_access_revoked', retryable: false });
    expect(hasEffectiveOrganizationAccess).toHaveBeenCalledWith(
      {},
      { kiloUserId: owner.userId, organizationId: owner.orgId }
    );
    expect(billingPolicyForOwner).not.toHaveBeenCalled();
  });

  it('stops a revoked organization member from renewing a recorded BYOC admission', async () => {
    hasEffectiveOrganizationAccess.mockResolvedValue(false);
    const owner = { userId: 'user-revoked-org-aws', orgId: 'org-1' };
    await expect(
      admitLiveEnvironmentBuildTarget(
        {
          ENVIRONMENT: 'test',
          HYPERDRIVE: { connectionString: 'postgres://unused' },
          BYOC_AWS_IDS: '*',
        } as never,
        owner,
        {
          provider: 'aws-ec2',
          instance: 'aws-ec2-8g',
          credentialId: '00000000-0000-4000-8000-0000000000c6',
          baseImage: `aws-ec2-image:v1:00000000-0000-4000-8000-0000000000c6/00000000-0000-4000-8000-000000000000/ami-0123456789abcdef0`,
        } as never,
        { recordedAdmission: true }
      )
    ).resolves.toEqual({ ok: false, reason: 'organization_access_revoked', retryable: false });
    expect(fetchAwsByocConnection).not.toHaveBeenCalled();
  });

  it('treats an unavailable organization lookup as retryable, not a denial', async () => {
    hasEffectiveOrganizationAccess.mockRejectedValue(new Error('postgres unavailable'));
    await expect(
      admitLiveEnvironmentBuildTarget(
        enrolledEnv,
        { userId: 'user-org-unavailable', orgId: 'org-1' },
        { provider: 'cloudflare-containers', instance: 'standard-3' },
        { recordedAdmission: true }
      )
    ).resolves.toEqual({
      ok: false,
      reason: 'organization_membership_unavailable',
      retryable: true,
    });
  });

  it('skips the organization lookup for personal builds', async () => {
    await expect(
      admitLiveEnvironmentBuildTarget(
        enrolledEnv,
        principal('user-personal'),
        { provider: 'cloudflare-containers', instance: 'standard-3' },
        { recordedAdmission: true }
      )
    ).resolves.toEqual({ ok: true });
    expect(hasEffectiveOrganizationAccess).not.toHaveBeenCalled();
  });

  it('reuses a recorded managed admission for an active organization member', async () => {
    await expect(
      admitLiveEnvironmentBuildTarget(
        enrolledEnv,
        { userId: 'user-active-org', orgId: 'org-1' },
        { provider: 'cloudflare-containers', instance: 'standard-3' },
        { recordedAdmission: true }
      )
    ).resolves.toEqual({ ok: true });
    expect(hasEffectiveOrganizationAccess).toHaveBeenCalledWith(
      {},
      { kiloUserId: 'user-active-org', organizationId: 'org-1' }
    );
    expect(billingPolicyForOwner).not.toHaveBeenCalled();
  });

  it('reuses a recorded admission but keeps the live BYOC check', async () => {
    enrolledByocOwner.mockReturnValue(undefined);
    await expect(
      admitLiveEnvironmentBuildTarget(
        enrolledEnv,
        principal('user-recorded-aws'),
        {
          provider: 'aws-ec2',
          instance: 'aws-ec2-8g',
          credentialId: '00000000-0000-4000-8000-0000000000c4',
          baseImage: `aws-ec2-image:v1:00000000-0000-4000-8000-0000000000c4/00000000-0000-4000-8000-000000000000/ami-0123456789abcdef0`,
        } as never,
        { recordedAdmission: true }
      )
    ).resolves.toEqual({ ok: false, reason: 'byoc_not_enrolled', retryable: false });

    await expect(
      admitLiveEnvironmentBuildTarget(
        enrolledEnv,
        principal('user-recorded-native'),
        { provider: 'cloudflare-containers', instance: 'standard-3' },
        { recordedAdmission: true }
      )
    ).resolves.toEqual({ ok: true });
    expect(billingPolicyForOwner).not.toHaveBeenCalled();
  });
});
