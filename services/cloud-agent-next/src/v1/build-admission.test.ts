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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.clearAllMocks();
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

  const orgTarget = {
    provider: 'cloudflare-containers',
    instance: 'standard-3',
  } as const;

  it('starts account and organization reads before either completes', async () => {
    const account = deferred<{ pepper: null; blocked: boolean }>();
    const membership = deferred<boolean>();
    findKiloUserPepper.mockReturnValueOnce(account.promise);
    hasEffectiveOrganizationAccess.mockReturnValueOnce(membership.promise);
    const pending = admitLiveEnvironmentBuildTarget(
      enrolledEnv,
      { userId: 'user-org-account-first', orgId: 'org-1' },
      orgTarget,
      { recordedAdmission: true }
    );
    expect(findKiloUserPepper).toHaveBeenCalledOnce();
    expect(hasEffectiveOrganizationAccess).toHaveBeenCalledOnce();

    let settled = false;
    const tracker = pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    account.resolve({ pepper: null, blocked: false });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);

    membership.resolve(true);
    await expect(pending).resolves.toEqual({ ok: true });
    await tracker;
  });

  it('finishes when the organization read completes before the account read', async () => {
    const account = deferred<{ pepper: null; blocked: boolean }>();
    const membership = deferred<boolean>();
    findKiloUserPepper.mockReturnValueOnce(account.promise);
    hasEffectiveOrganizationAccess.mockReturnValueOnce(membership.promise);
    const pending = admitLiveEnvironmentBuildTarget(
      enrolledEnv,
      { userId: 'user-org-membership-first', orgId: 'org-1' },
      orgTarget,
      { recordedAdmission: true }
    );
    expect(findKiloUserPepper).toHaveBeenCalledOnce();
    expect(hasEffectiveOrganizationAccess).toHaveBeenCalledOnce();

    let settled = false;
    const tracker = pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    membership.resolve(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);

    account.resolve({ pepper: null, blocked: false });
    await expect(pending).resolves.toEqual({ ok: true });
    await tracker;
  });

  it('keeps account refusal precedence when both live reads fail', async () => {
    findKiloUserPepper.mockRejectedValue(new Error('account database unavailable'));
    hasEffectiveOrganizationAccess.mockRejectedValue(new Error('membership database unavailable'));
    await expect(
      admitLiveEnvironmentBuildTarget(
        enrolledEnv,
        { userId: 'user-org-both-fail', orgId: 'org-1' },
        orgTarget,
        { recordedAdmission: true }
      )
    ).resolves.toEqual({
      ok: false,
      reason: 'account_check_unavailable',
      retryable: true,
    });
  });

  it('keeps a blocked account refusal over a revoked organization membership', async () => {
    findKiloUserPepper.mockResolvedValue({ pepper: null, blocked: true });
    hasEffectiveOrganizationAccess.mockResolvedValue(false);
    await expect(
      admitLiveEnvironmentBuildTarget(
        enrolledEnv,
        { userId: 'user-org-blocked-revoked', orgId: 'org-1' },
        orgTarget,
        { recordedAdmission: true }
      )
    ).resolves.toEqual({ ok: false, reason: 'account_blocked', retryable: false });
  });

  it('returns an account refusal without waiting for a pending organization read', async () => {
    const account = deferred<{ pepper: null; blocked: boolean }>();
    const membership = deferred<boolean>();
    findKiloUserPepper.mockReturnValueOnce(account.promise);
    hasEffectiveOrganizationAccess.mockReturnValueOnce(membership.promise);
    const pending = admitLiveEnvironmentBuildTarget(
      enrolledEnv,
      { userId: 'user-org-account-refused', orgId: 'org-1' },
      orgTarget,
      { recordedAdmission: true }
    );
    expect(findKiloUserPepper).toHaveBeenCalledOnce();
    expect(hasEffectiveOrganizationAccess).toHaveBeenCalledOnce();

    account.resolve({ pepper: null, blocked: true });
    await expect(pending).resolves.toEqual({
      ok: false,
      reason: 'account_blocked',
      retryable: false,
    });

    membership.reject(new Error('membership failure after account refusal'));
    await Promise.resolve();
    await Promise.resolve();
  });

  it('keeps a blocked account refusal when membership rejects first', async () => {
    const account = deferred<{ pepper: null; blocked: boolean }>();
    const membership = deferred<boolean>();
    findKiloUserPepper.mockReturnValueOnce(account.promise);
    hasEffectiveOrganizationAccess.mockReturnValueOnce(membership.promise);
    const pending = admitLiveEnvironmentBuildTarget(
      enrolledEnv,
      { userId: 'user-org-membership-rejected', orgId: 'org-1' },
      orgTarget,
      { recordedAdmission: true }
    );
    membership.reject(new Error('membership database unavailable'));
    await Promise.resolve();
    account.resolve({ pepper: null, blocked: true });
    await expect(pending).resolves.toEqual({
      ok: false,
      reason: 'account_blocked',
      retryable: false,
    });
  });

  it('keeps an unexpected account error over a revoked organization membership', async () => {
    const unexpected = new Error('unexpected account inspection failure');
    findKiloUserPepper.mockResolvedValueOnce(
      Object.defineProperty({}, 'blocked', {
        get() {
          throw unexpected;
        },
      })
    );
    hasEffectiveOrganizationAccess.mockResolvedValue(false);
    await expect(
      admitLiveEnvironmentBuildTarget(
        enrolledEnv,
        { userId: 'user-org-unexpected-account-error', orgId: 'org-1' },
        orgTarget,
        { recordedAdmission: true }
      )
    ).rejects.toBe(unexpected);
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
