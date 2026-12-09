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
  fetchByocVercelEnrollmentForUser,
} from '../byoc/vercel-credential-resolver.js';
import { admitWorkspaceCompute, assertWorkspaceEntitled } from './admission.js';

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
