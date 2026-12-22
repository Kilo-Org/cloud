import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AwsResolver from '../byoc/aws-credential-resolver.js';
import type * as ByocOwner from '../byoc/owner.js';
import type * as SandboxSelectionModule from '../sandbox-selection.js';
import { V1Failure } from './errors.js';

const billingPolicyForOwner = vi.fn();
const enrolledByocOwner = vi.fn();
const fetchAwsByocConnection = vi.fn();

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
  environmentBuildTargetPolicy,
} = await import('./admission.js');

const env = { ENVIRONMENT: 'test' } as never;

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
  billingPolicyForOwner.mockResolvedValue({ policy: 'shadow', admitted: false });
  enrolledByocOwner.mockReturnValue({ userId: 'enrolled-user' });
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

describe('admitLiveEnvironmentBuildTarget', () => {
  const enrolledEnv = {
    ENVIRONMENT: 'test',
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
