import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import type { WorkerDb } from '@kilocode/db/client';
import type { EnvironmentReference } from '@kilocode/cloud-agent-profile';
import type { EgressMode } from '@kilocode/worker-utils/egress-allowlist';
import type * as vercelCredentialResolver from '../byoc/vercel-credential-resolver.js';
import type * as vercelOwner from '../byoc/vercel-owner.js';
import type * as awsCredentialResolver from '../byoc/aws-credential-resolver.js';
import type { Env } from '../types.js';

const resolveSaved = vi.hoisted(() => vi.fn());
const fetchCredential = vi.hoisted(() => vi.fn());
const fetchEnrollment = vi.hoisted(() => vi.fn());
const fetchEnrollmentForUser = vi.hoisted(() => vi.fn());
const enrolledOwner = vi.hoisted(() => vi.fn());
const fetchAwsConnection = vi.hoisted(() => vi.fn());
const resolveEc2Configuration = vi.hoisted(() => vi.fn());
const resolveLiveStack = vi.hoisted(() => vi.fn());

vi.mock('../session/sandbox-allocation-resolution.js', () => ({
  resolveSavedSandboxAllocation: resolveSaved,
}));
vi.mock('../byoc/vercel-credential-resolver.js', async importOriginal => ({
  ...(await importOriginal<typeof vercelCredentialResolver>()),
  fetchByocVercelCredential: fetchCredential,
  fetchByocVercelEnrollment: fetchEnrollment,
  fetchByocVercelEnrollmentForUser: fetchEnrollmentForUser,
}));
vi.mock('../byoc/vercel-owner.js', async importOriginal => ({
  ...(await importOriginal<typeof vercelOwner>()),
  enrolledByocVercelOwner: enrolledOwner,
}));
vi.mock('../byoc/aws-credential-resolver.js', async importOriginal => ({
  ...(await importOriginal<typeof awsCredentialResolver>()),
  fetchAwsByocConnection: fetchAwsConnection,
  resolveAwsEc2ByocConfiguration: resolveEc2Configuration,
}));
vi.mock('../byoc/aws-ec2-runtime.js', () => ({
  createAwsEc2RuntimeAccess: () => async () => ({ resolveStack: resolveLiveStack }),
}));

import { resolveEnvironmentBuildTarget } from './target.js';
import {
  ByocCredentialMissingError,
  ByocCredentialResolverError,
} from '../byoc/vercel-credential-resolver.js';

const OWNER = { type: 'organization' as const, id: '22222222-2222-4222-8222-222222222222' };
const REFERENCE: EnvironmentReference = {
  environmentId: 'environment-1',
  owner: OWNER,
  configurationRevision: 1,
  repository: { platform: 'github', repoFullName: 'acme/widgets' },
};
const CREDENTIAL_ID = '44444444-4444-4444-8444-444444444444';
const INSTALLATION = '55555555-5555-4555-8555-555555555555';
const ENV = {
  BYOC_VERCEL_IDS: OWNER.id,
  BYOC_AWS_IDS: OWNER.id,
  SANDBOX_CONTAINERS: {},
  RUNTIME_STARTUP_MODE: 'downloaded',
  NATIVE_RUNTIME_IMAGE: 'runtime-free',
  RUNTIME_RELEASE_DESCRIPTOR: 'a'.repeat(64),
  RUNTIME_RELEASE_BUCKET: {},
} as unknown as Env;

const CONTEXT = { waitUntil: vi.fn() };

function target(commands: string[] = [], egressMode: EgressMode | null = null) {
  return resolveEnvironmentBuildTarget({
    env: ENV,
    ctx: CONTEXT,
    db: {} as WorkerDb,
    reference: REFERENCE,
    repoFullName: 'acme/widgets',
    commands,
    sandboxAllocation: null,
    egressMode,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  resolveLiveStack.mockResolvedValue({
    installation: INSTALLATION,
    imageId: 'ami-0123456789abcdef0',
  });
  enrolledOwner.mockReturnValue({ organizationId: OWNER.id });
  fetchEnrollment.mockResolvedValue({
    credentialId: CREDENTIAL_ID,
    setupStatus: 'ready',
    buildGeneration: 'generation-1',
    runtimeBuildId: 'runtime-1',
    runtimeSnapshotId: 'snap-base',
  });
  fetchCredential.mockResolvedValue({
    credentialId: CREDENTIAL_ID,
    teamId: 'team-1',
    projectId: 'project-1',
    setupStatus: 'ready',
    buildGeneration: 'generation-1',
    runtimeBuildId: 'runtime-1',
    runtimeSnapshotId: 'snap-base',
  });
});

describe('resolveEnvironmentBuildTarget', () => {
  it('keeps the EC2 builder at its current size for a new sandbox tier', async () => {
    resolveSaved.mockResolvedValue('aws-ec2-4g');
    fetchAwsConnection.mockResolvedValue({ credentialId: CREDENTIAL_ID, setupStatus: 'ready' });
    resolveEc2Configuration.mockResolvedValue({
      installation: INSTALLATION,
      imageId: 'ami-0123456789abcdef0',
    });
    await expect(target()).resolves.toMatchObject({
      ok: true,
      target: { provider: 'aws-ec2', instance: 'aws-ec2-8g' },
    });
  });

  it('routes a saved EC2 allocation to the EC2 builder and pins its connection and storage layout', async () => {
    resolveSaved.mockResolvedValue('aws-ec2-8g');
    fetchAwsConnection.mockResolvedValue({ credentialId: CREDENTIAL_ID, setupStatus: 'ready' });
    resolveEc2Configuration.mockResolvedValue({
      installation: INSTALLATION,
      imageId: 'ami-0123456789abcdef0',
    });
    await expect(target()).resolves.toEqual({
      ok: true,
      target: {
        provider: 'aws-ec2',
        instance: 'aws-ec2-8g',
        credentialId: CREDENTIAL_ID,
        baseImage: `aws-ec2-image:v1:${CREDENTIAL_ID}/${INSTALLATION}/ami-0123456789abcdef0`,
      },
    });
    expect(fetchAwsConnection).toHaveBeenCalledWith(
      ENV,
      { organizationId: OWNER.id },
      undefined,
      CONTEXT
    );
    expect(resolveEc2Configuration).toHaveBeenCalledWith(
      ENV,
      {
        organizationId: OWNER.id,
        credentialId: CREDENTIAL_ID,
      },
      CONTEXT
    );
  });

  it('targets the live host AMI after a stack update changed the saved connection image', async () => {
    resolveSaved.mockResolvedValue('aws-ec2-8g');
    fetchAwsConnection.mockResolvedValue({ credentialId: CREDENTIAL_ID, setupStatus: 'ready' });
    resolveEc2Configuration.mockResolvedValue({
      installation: INSTALLATION,
      imageId: 'ami-0123456789abcdef0',
    });
    resolveLiveStack.mockResolvedValue({
      installation: INSTALLATION,
      imageId: 'ami-fedcba98765432100',
    });
    await expect(target()).resolves.toEqual({
      ok: true,
      target: {
        provider: 'aws-ec2',
        instance: 'aws-ec2-8g',
        credentialId: CREDENTIAL_ID,
        baseImage: `aws-ec2-image:v1:${CREDENTIAL_ID}/${INSTALLATION}/ami-fedcba98765432100`,
      },
    });
    expect(resolveLiveStack).toHaveBeenCalledTimes(1);
  });

  it('refuses the build when the live stack read is temporarily unavailable', async () => {
    resolveSaved.mockResolvedValue('aws-ec2-8g');
    fetchAwsConnection.mockResolvedValue({ credentialId: CREDENTIAL_ID, setupStatus: 'ready' });
    resolveEc2Configuration.mockResolvedValue({
      installation: INSTALLATION,
      imageId: 'ami-0123456789abcdef0',
    });
    resolveLiveStack.mockRejectedValue(new AwsRequestError(503, 'ServiceUnavailable'));
    await expect(target()).resolves.toMatchObject({
      ok: false,
      provider: 'aws-ec2',
      reason: 'AWS compute setup is not ready',
    });
  });

  it('pins the BYOC credential, account and base snapshot of a saved Vercel allocation', async () => {
    resolveSaved.mockResolvedValue('vercel-small');
    await expect(target()).resolves.toEqual({
      ok: true,
      target: {
        provider: 'vercel',
        credentialId: CREDENTIAL_ID,
        teamId: 'team-1',
        projectId: 'project-1',
        runtimeBuildId: 'runtime-1',
        baseSnapshotId: 'snap-base',
        instance: 'vercel-small',
      },
    });
  });

  it('falls back to the native builder when no saved allocation names a provider', async () => {
    resolveSaved.mockResolvedValue(undefined);
    await expect(target(['pnpm install'])).resolves.toEqual({
      ok: true,
      target: { provider: 'cloudflare-containers', instance: 'standard-4' },
    });
  });

  it('resolves saved defaults with the environment allowlist, the same way a session does', async () => {
    resolveSaved.mockResolvedValue(undefined);
    await expect(target(['pnpm install'], 'allowlist')).resolves.toMatchObject({
      ok: true,
      target: { provider: 'cloudflare-containers' },
    });
    expect(resolveSaved).toHaveBeenCalledWith(
      expect.objectContaining({ runtime: { egressMode: 'allowlist' } })
    );
  });

  it('resolves saved defaults without an egress need for an unrestricted environment', async () => {
    resolveSaved.mockResolvedValue(undefined);
    await target(['pnpm install'], 'unrestricted');
    expect(resolveSaved.mock.calls[0]?.[0]).not.toHaveProperty('runtime');
  });

  it('refuses the native builder when the runtime image is not downloaded/runtime-free', async () => {
    resolveSaved.mockResolvedValue(undefined);
    await expect(
      resolveEnvironmentBuildTarget({
        env: { ...ENV, RUNTIME_STARTUP_MODE: 'preinstalled' } as Env,
        db: {} as WorkerDb,
        reference: REFERENCE,
        repoFullName: 'acme/widgets',
        commands: ['pnpm install'],
        sandboxAllocation: null,
        egressMode: null,
      })
    ).resolves.toEqual({
      ok: false,
      provider: 'cloudflare-containers',
      reason: 'Environment snapshots require the downloaded runtime-free image and runtime release',
    });
  });

  it('refuses a Vercel allocation when BYOC is not enabled', async () => {
    resolveSaved.mockResolvedValue('vercel-small');
    enrolledOwner.mockReturnValue(undefined);
    await expect(target()).resolves.toEqual({
      ok: false,
      provider: 'vercel',
      reason: 'Vercel BYOC is not enabled for this owner',
    });
  });

  it('refuses Vercel before setup is ready', async () => {
    resolveSaved.mockResolvedValue('vercel-small');
    fetchCredential.mockResolvedValue({
      credentialId: CREDENTIAL_ID,
      teamId: 'team-1',
      projectId: 'project-1',
      setupStatus: 'building',
      buildGeneration: 'generation-1',
      runtimeBuildId: null,
      runtimeSnapshotId: null,
    });
    await expect(target()).resolves.toEqual({
      ok: false,
      provider: 'vercel',
      reason: 'Vercel compute setup is not ready',
    });
  });

  it('refuses a deleted Vercel credential as an unsupported provider', async () => {
    resolveSaved.mockResolvedValue('vercel-small');
    fetchEnrollment.mockRejectedValue(new ByocCredentialMissingError(CREDENTIAL_ID));
    await expect(target()).resolves.toEqual({
      ok: false,
      provider: 'vercel',
      reason: 'Vercel credentials are unavailable',
    });
  });

  it('surfaces a transient credential lookup failure instead of calling it unsupported', async () => {
    resolveSaved.mockResolvedValue('vercel-small');
    fetchCredential.mockRejectedValue(new ByocCredentialResolverError());
    await expect(target()).rejects.toBeInstanceOf(ByocCredentialResolverError);
  });
});
