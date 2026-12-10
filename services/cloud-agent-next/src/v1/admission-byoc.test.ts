import { beforeEach, describe, expect, it, vi } from 'vitest';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import type * as KiloTokenAuthModule from '@kilocode/worker-utils/kilo-token-auth';
import type * as AwsResolverModule from '../byoc/aws-credential-resolver.js';
import type * as VercelResolverModule from '../byoc/vercel-credential-resolver.js';
import type { WorkspaceSpecRecord } from '../control-plane/sandbox/workspace-spec.js';
import type { Env } from '../types.js';
import { ByocAwsProviderError } from '../byoc/aws-errors.js';
import { fetchAwsByocConnection } from '../byoc/aws-credential-resolver.js';
import {
  ByocCredentialMissingError,
  ByocCredentialResolverError,
  fetchByocVercelEnrollment,
  fetchByocVercelEnrollmentForUser,
} from '../byoc/vercel-credential-resolver.js';
import { admitWorkspaceCompute, assertWorkspaceEntitled, resolvePlacement } from './admission.js';

vi.mock('../byoc/aws-credential-resolver.js', async importOriginal => ({
  ...(await importOriginal<typeof AwsResolverModule>()),
  fetchAwsByocConnection: vi.fn(),
}));
vi.mock('../byoc/vercel-credential-resolver.js', async importOriginal => ({
  ...(await importOriginal<typeof VercelResolverModule>()),
  fetchByocVercelEnrollment: vi.fn(),
  fetchByocVercelEnrollmentForUser: vi.fn(),
}));
vi.mock('@kilocode/worker-utils/kilo-token-auth', async importOriginal => ({
  ...(await importOriginal<typeof KiloTokenAuthModule>()),
  findKiloUserPepper: vi.fn(),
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
  vi.mocked(fetchByocVercelEnrollment).mockReset();
  vi.mocked(fetchByocVercelEnrollmentForUser).mockReset();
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

  it('keeps a Vercel resolver failure retryable and a missing enrollment definitive', async () => {
    const transient = { userId: 'user-vercel-up', orgId: null };
    vi.mocked(fetchByocVercelEnrollmentForUser).mockRejectedValueOnce(
      new ByocCredentialResolverError()
    );
    await expect(
      admitWorkspaceCompute({
        env,
        owner: transient,
        providerBinding: {
          kind: 'vercel',
          source: { kind: 'byoc', userId: transient.userId, credentialId },
        },
        allocation: 'vercel-small',
      })
    ).resolves.toMatchObject({
      ok: false,
      reason: 'byoc_entitlement_unavailable',
      retryable: true,
    });

    const absent = { userId: 'user-vercel-absent', orgId: null };
    vi.mocked(fetchByocVercelEnrollmentForUser).mockRejectedValueOnce(
      new ByocCredentialMissingError(absent.userId)
    );
    await expect(
      admitWorkspaceCompute({
        env,
        owner: absent,
        providerBinding: {
          kind: 'vercel',
          source: { kind: 'byoc', userId: absent.userId, credentialId },
        },
        allocation: 'vercel-small',
      })
    ).resolves.toEqual({ ok: false, reason: 'byoc_not_ready' });
  });
});

describe('the default provider of a new create', () => {
  const managedEnv = {
    ...env,
    SANDBOX_V1_MANAGED_COMPUTE_IDS: '*',
    CONTAINER_USAGE_METER: { getBillingMode: vi.fn(async () => 'paid') },
  } as unknown as Env;
  const unmanagedEnv = {
    ...env,
    CONTAINER_USAGE_METER: { getBillingMode: vi.fn(async () => 'shadow') },
  } as unknown as Env;

  it('falls through an unknown AWS lookup to a ready Vercel connection', async () => {
    const owner = { userId: 'user-default-vercel', orgId: null };
    vi.mocked(fetchAwsByocConnection).mockRejectedValueOnce(
      new ByocAwsProviderError('byoc_aws_not_ready', { retryable: true })
    );
    vi.mocked(fetchByocVercelEnrollmentForUser).mockResolvedValueOnce({
      credentialId,
      setupStatus: 'ready',
    } as Awaited<ReturnType<typeof fetchByocVercelEnrollmentForUser>>);

    await expect(resolvePlacement(env, owner, {})).resolves.toMatchObject({
      provider: 'vercel',
      allocation: 'vercel-small',
    });
  });

  it('falls through both unknown BYOC lookups to paid managed compute', async () => {
    const owner = { userId: 'user-default-managed', orgId: null };
    vi.mocked(fetchAwsByocConnection).mockRejectedValueOnce(
      new ByocAwsProviderError('byoc_aws_not_ready', { retryable: true })
    );
    vi.mocked(fetchByocVercelEnrollmentForUser).mockRejectedValueOnce(
      new ByocCredentialResolverError()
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
    vi.mocked(fetchByocVercelEnrollmentForUser).mockRejectedValueOnce(
      new ByocCredentialResolverError()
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
    expect(fetchByocVercelEnrollmentForUser).not.toHaveBeenCalled();
  });

  it('answers a retryable refusal when the only size-compatible provider is unknown', async () => {
    const owner = { userId: 'user-default-medium', orgId: null };
    vi.mocked(fetchAwsByocConnection).mockRejectedValueOnce(
      new ByocAwsProviderError('byoc_aws_not_ready', { retryable: true })
    );
    vi.mocked(fetchByocVercelEnrollmentForUser).mockResolvedValueOnce({
      credentialId,
      setupStatus: 'ready',
    } as Awaited<ReturnType<typeof fetchByocVercelEnrollmentForUser>>);

    // Vercel and paid managed compute are entitled here, but only AWS can serve `medium`.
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
    vi.mocked(fetchByocVercelEnrollmentForUser).mockResolvedValueOnce({
      credentialId,
      setupStatus: 'ready',
    } as Awaited<ReturnType<typeof fetchByocVercelEnrollmentForUser>>);

    await expect(resolvePlacement(managedEnv, owner, { size: 'large' })).resolves.toMatchObject({
      provider: 'vercel',
      allocation: 'vercel-large',
    });
  });

  it('refuses a size no entitled provider supports as unsupported, not as missing compute', async () => {
    const owner = { userId: 'user-default-medium-absent', orgId: null };
    vi.mocked(fetchAwsByocConnection).mockRejectedValueOnce(
      new ByocAwsProviderError('byoc_aws_not_ready')
    );
    vi.mocked(fetchByocVercelEnrollmentForUser).mockResolvedValueOnce({
      credentialId,
      setupStatus: 'ready',
    } as Awaited<ReturnType<typeof fetchByocVercelEnrollmentForUser>>);

    await expect(resolvePlacement(unmanagedEnv, owner, { size: 'medium' })).rejects.toMatchObject({
      status: 400,
      code: 'unsupported_size',
    });
  });

  it('ignores an unknown lookup of a provider that cannot serve the requested size', async () => {
    const owner = { userId: 'user-default-medium-incompatible', orgId: null };
    vi.mocked(fetchAwsByocConnection).mockRejectedValueOnce(
      new ByocAwsProviderError('byoc_aws_not_ready')
    );
    vi.mocked(fetchByocVercelEnrollmentForUser).mockRejectedValueOnce(
      new ByocCredentialResolverError()
    );

    // Vercel is unknown here, but it cannot serve `medium`; only a compatible unknown retries.
    await expect(resolvePlacement(unmanagedEnv, owner, { size: 'medium' })).rejects.toMatchObject({
      status: 403,
      code: 'byoc_or_paid_compute_required',
    });
  });
});
