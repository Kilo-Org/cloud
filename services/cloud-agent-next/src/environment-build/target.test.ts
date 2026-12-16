import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import type { WorkerDb } from '@kilocode/db/client';
import type { EnvironmentReference } from '@kilocode/cloud-agent-profile';
import type { EgressMode } from '@kilocode/worker-utils/egress-allowlist';
import type * as awsCredentialResolver from '../byoc/aws-credential-resolver.js';
import type { Env } from '../types.js';

const resolveSaved = vi.hoisted(() => vi.fn());
const fetchAwsConnection = vi.hoisted(() => vi.fn());
const resolveEc2Configuration = vi.hoisted(() => vi.fn());
const resolveLiveStack = vi.hoisted(() => vi.fn());

vi.mock('../session/sandbox-allocation-resolution.js', () => ({
  resolveSavedSandboxAllocation: resolveSaved,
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
});
