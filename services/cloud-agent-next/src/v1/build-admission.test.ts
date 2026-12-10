import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AwsResolver from '../byoc/aws-credential-resolver.js';
import type * as VercelResolver from '../byoc/vercel-credential-resolver.js';
import { V1Failure } from './errors.js';

const billingModeForOwner = vi.fn();
const fetchAwsByocConnection = vi.fn();
const fetchByocVercelEnrollmentForUser = vi.fn();
const fetchByocVercelEnrollment = vi.fn();

vi.mock('../sandbox-selection.js', () => ({ billingModeForOwner }));
vi.mock('../byoc/aws-credential-resolver.js', async importOriginal => ({
  ...(await importOriginal<typeof AwsResolver>()),
  fetchAwsByocConnection,
}));
vi.mock('../byoc/vercel-credential-resolver.js', async importOriginal => ({
  ...(await importOriginal<typeof VercelResolver>()),
  fetchByocVercelEnrollment,
  fetchByocVercelEnrollmentForUser,
}));

const { admitEnvironmentBuildTarget } = await import('./admission.js');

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
  billingModeForOwner.mockResolvedValue('free');
});

describe('admitEnvironmentBuildTarget', () => {
  it('refuses the free native builder', async () => {
    const error = await refusal(
      admitEnvironmentBuildTarget(env, principal('user-native-free'), {
        provider: 'cloudflare-containers',
        instance: 'standard-3',
      })
    );
    expect(error.status).toBe(403);
    expect(error.code).toBe('byoc_or_paid_compute_required');
    expect(billingModeForOwner).toHaveBeenCalledWith(
      env,
      { userId: 'user-native-free' },
      expect.any(String)
    );
  });

  it('admits a paid native builder', async () => {
    billingModeForOwner.mockResolvedValue('paid');
    await expect(
      admitEnvironmentBuildTarget(env, principal('user-native-paid'), {
        provider: 'cloudflare-containers',
        instance: 'standard-4',
      })
    ).resolves.toBeUndefined();
  });

  it('admits a native builder on the managed-compute allowlist without a billing read', async () => {
    const allowlisted = {
      ENVIRONMENT: 'test',
      SANDBOX_V1_MANAGED_COMPUTE_IDS: 'user-allowlisted',
    } as never;
    await expect(
      admitEnvironmentBuildTarget(allowlisted, principal('user-allowlisted'), {
        provider: 'cloudflare-containers',
        instance: 'standard-3',
      })
    ).resolves.toBeUndefined();
    expect(billingModeForOwner).not.toHaveBeenCalled();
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
    ).resolves.toBeUndefined();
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

  it('refuses a Vercel builder enrolled under another credential', async () => {
    fetchByocVercelEnrollmentForUser.mockResolvedValue({
      setupStatus: 'ready',
      credentialId: '00000000-0000-4000-8000-0000000000d1',
      buildGeneration: 1,
    });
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
    expect(error.code).toBe('byoc_or_paid_compute_required');
  });
});
