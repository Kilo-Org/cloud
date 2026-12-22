import { describe, expect, it, vi } from 'vitest';
import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import { AWS_EC2_TAGS } from '@kilocode/worker-utils/aws-ec2';
import type { AwsEc2Image, AwsEc2Instance } from '@kilocode/worker-utils/aws-ec2-client';
import type { BundleBinding, SecretsExecutionContext } from '@kilocode/secrets-client';
import { SecretUnavailableError } from '@kilocode/secrets-client';
import { awsEc2FilesystemBase } from '../byoc/aws-ec2-provider.js';
import type { AwsEc2Workspace } from '../sandbox-control/aws-ec2-lifecycle.js';
import type { Env } from '../types.js';
import type * as AwsEc2BuildTarget from './aws-ec2-build-target.js';
import { createAwsEc2BuilderLifecycle } from './aws-ec2-builder.js';
import {
  BuilderRetryableError,
  BuilderStateInvalidError,
  BuilderTargetMismatchError,
} from './builder-errors.js';
import type { BuilderLaunch } from './builder-provider.js';
import { createBuilderLifecycleState } from './builder-state.js';
import { mintRunnerCredential } from './runner-credential.js';

const runtime = vi.hoisted(() => vi.fn());
vi.mock('../byoc/aws-ec2-runtime.js', () => ({
  createAwsEc2RuntimeAccess: () => runtime,
}));

const target = vi.hoisted(() => ({ configuration: vi.fn() }));
vi.mock('./aws-ec2-build-target.js', async () => {
  const actual = await vi.importActual<typeof AwsEc2BuildTarget>('./aws-ec2-build-target.js');
  return { ...actual, resolveAwsEc2BuildConfiguration: target.configuration };
});

const startup = vi.hoisted(() => ({
  downloadedStartup: vi.fn<(input: { ctx?: unknown }) => Promise<{ argv: string[] }>>(async () => ({
    argv: ['echo'],
  })),
}));
vi.mock('../sandbox-control/downloaded-startup.js', () => ({
  downloadedStartup: startup.downloadedStartup,
}));

const ETAG = '"0123456789abcdef"';

function stsBinding(secret: string): BundleBinding {
  return {
    getBundle: async () => ({
      status: 'ok',
      workload: 'cloud-agent-next',
      environment: 'production',
      etag: ETAG,
      stale: false,
      fetchedAt: '2026-11-27T00:00:00.000Z',
      secrets: { NEXTAUTH_SECRET: { value: secret, version: 1 } },
      missing: [],
    }),
  };
}

function fixture(clean: boolean, secrets: { bundleSecret?: string; legacySecret?: string } = {}) {
  const buildId = crypto.randomUUID();
  const allocationId = crypto.randomUUID();
  const generation = crypto.randomUUID();
  const captureId = crypto.randomUUID();
  const credentialId = crypto.randomUUID();
  const instanceId = 'i-0123456789abcdef0';
  const config: AwsEc2Workspace['config'] = {
    region: 'us-east-1',
    roleArn: 'arn:aws:iam::123456789012:role/sandbox-controller',
    externalId: crypto.randomUUID(),
    stackId: 'arn:aws:cloudformation:us-east-1:123456789012:stack/test/12345678-abcd',
    bucket: 'sandbox-bucket',
    templateVersion: 1,
    subnetId: 'subnet-0123456789abcdef0',
    securityGroupId: 'sg-0123456789abcdef0',
    imageId: 'ami-0123456789abcdef0',
    launchTemplateId: 'lt-0123456789abcdef0',
    launchTemplateVersion: 1,
    installation: crypto.randomUUID(),
  };
  const root = { id: 'vol-0123456789abcdef1', device: '/dev/xvda', deleteOnTermination: true };
  const tags = new Map([
    [AWS_EC2_TAGS.installation, config.installation],
    [AWS_EC2_TAGS.generation, generation],
  ]);
  const instance: AwsEc2Instance = {
    id: instanceId,
    accountId: '123456789012',
    subnetId: config.subnetId,
    imageId: config.imageId,
    profileArn: undefined,
    state: 'stopped',
    type: 'm7i.large',
    rootDevice: root.device,
    privateIp: '10.84.1.30',
    volumes: [root],
    publicIp: false,
    networkInterfaces: [{ id: 'eni-0123456789abcdef0', publicIp: false, hasIpv6: false }],
    securityGroups: [config.securityGroupId],
    metadata: { endpoint: 'disabled', tokens: 'optional', hopLimit: '1', instanceTags: 'disabled' },
    tags,
  };
  const snapshotId = 'ami-0fedcba9876543210';
  let image: AwsEc2Image | null = {
    id: snapshotId,
    accountId: instance.accountId,
    state: 'pending',
    rootDevice: root.device,
    snapshots: [{ id: 'snap-0123456789abcdef0', encrypted: true }],
    tags: new Map([...tags, [AWS_EC2_TAGS.capture, captureId]]),
  };
  const ec2 = {
    describeInstance: async () => instance,
    describeVolume: async (id: string) =>
      instance.state === 'terminated'
        ? null
        : {
            id,
            state: 'in-use',
            tags,
            encrypted: true,
            attachments: [{ ...root, instanceId, state: 'attached' }],
          },
    generationVolumes: async () => [],
    terminate: vi.fn(async () => {
      instance.state = 'terminated';
    }),
    createImage: vi.fn(async () => snapshotId),
    findImage: async () => image,
    deregisterImage: vi.fn(async () => {
      image = null;
    }),
  };
  runtime.mockResolvedValue({
    ec2,
    objects: {
      deleteLaunch: async () => {},
      cleanStopExists: async () => clean,
      deleteCleanStop: async () => {},
    },
  });
  const allocation: AwsEc2BuildTarget.AwsEc2BuilderAllocation = {
    provider: 'aws-ec2',
    buildId,
    allocationId,
    environmentId: crypto.randomUUID(),
    sandboxId: 'ses-test',
    actorUserId: 'user-1',
    owner: { type: 'user', id: 'user-1' },
    target: {
      provider: 'aws-ec2',
      instance: 'aws-ec2-8g',
      credentialId,
      baseImage: awsEc2FilesystemBase(credentialId, config),
    },
  };
  const workspace: AwsEc2Workspace = {
    sandboxId: allocation.sandboxId,
    config,
    generation,
    phase: 'active',
    createdForAllocation: allocationId,
    allocation: { id: allocationId, startedAt: 10, document: 'ready', granted: true },
    instanceId,
    privateIp: '10.84.1.30',
    rootVolume: root.id,
  };
  const revoke = vi.fn(async () => 'revoked' as const);
  const env = {
    AWS_STACK_PROXY: { getByName: () => ({ revoke }) },
    RUNTIME_RELEASE_DESCRIPTOR: 'test-release',
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    ...(secrets.bundleSecret === undefined
      ? {}
      : { ENVIRONMENT: 'production', STS: stsBinding(secrets.bundleSecret) }),
    ...(secrets.legacySecret === undefined ? {} : { NEXTAUTH_SECRET: secrets.legacySecret }),
  } as unknown as Env;
  target.configuration.mockResolvedValue(config);
  let stored: unknown = { format: 1, workspace };
  let now = 1000;
  const state = createBuilderLifecycleState({
    read: () => stored,
    write: value => {
      stored = structuredClone(value);
    },
    transaction: write => write(),
  });
  return {
    allocation,
    captureId,
    config,
    state,
    ec2,
    snapshotId,
    revoke,
    restart: (ctx?: SecretsExecutionContext) => createAwsEc2BuilderLifecycle(env, () => now, ctx),
    complete() {
      if (image) image.state = 'available';
    },
    afterReconciliationWindow() {
      now += 5 * 60_000;
    },
  };
}

describe('EC2 environment builder snapshot lifecycle', () => {
  it('publishes an available image and retains it after deleting the builder', async () => {
    const f = fixture(true);
    const { allocation, captureId, snapshotId, state } = f;
    expect(await f.restart().capture(allocation, captureId, state)).toEqual({
      status: 'in_progress',
    });
    // The builder's address leaves the proxy before AWS captures its disk.
    expect(f.revoke).toHaveBeenCalledExactlyOnceWith('10.84.1.30', allocation.allocationId);
    f.complete();
    expect(await f.restart().capture(allocation, captureId, state)).toMatchObject({
      status: 'stored',
      snapshotId,
      baseImage: allocation.target.baseImage,
    });
    expect(f.ec2.createImage).toHaveBeenCalledTimes(1);
    expect(await f.restart().stop(allocation, state, true)).toBe('retryable');
    expect(await f.restart().stop(allocation, state, true)).toBe('terminal');
    expect(f.ec2.deregisterImage).not.toHaveBeenCalled();
    expect(await f.restart().releaseSnapshot(allocation, state, snapshotId)).toBe('pending');
    f.afterReconciliationWindow();
    expect(await f.restart().releaseSnapshot(allocation, state, snapshotId)).toBe('done');
    expect(f.ec2.deregisterImage).toHaveBeenCalledExactlyOnceWith(snapshotId);
  });

  it('rejects capture when AWS stopped the builder without a host clean-stop marker', async () => {
    const f = fixture(false);
    expect(await f.restart().capture(f.allocation, f.captureId, f.state)).toEqual({
      status: 'failed',
      reason: 'snapshot_failed',
    });
    expect(f.ec2.createImage).not.toHaveBeenCalled();
  });

  it('reissues CreateImage on the next capture tick after a retryable AWS rejection', async () => {
    const f = fixture(true);
    const rejection = new AwsRequestError(429, 'RequestLimitExceeded');
    f.ec2.createImage.mockRejectedValueOnce(rejection);
    await expect(f.restart().capture(f.allocation, f.captureId, f.state)).rejects.toBe(rejection);
    expect(f.ec2.createImage).toHaveBeenCalledTimes(1);
    expect(await f.restart().capture(f.allocation, f.captureId, f.state)).toEqual({
      status: 'in_progress',
    });
    expect(f.ec2.createImage).toHaveBeenCalledTimes(2);
    f.complete();
    expect(await f.restart().capture(f.allocation, f.captureId, f.state)).toMatchObject({
      status: 'stored',
      snapshotId: f.snapshotId,
    });
  });

  it('destroys the builder without waiting to reconcile an image after a retryable capture rejection', async () => {
    const f = fixture(true);
    f.ec2.findImage = vi.fn(async () => null);
    f.ec2.createImage.mockRejectedValueOnce(new AwsRequestError(429, 'RequestLimitExceeded'));
    await expect(f.restart().capture(f.allocation, f.captureId, f.state)).rejects.toMatchObject({
      status: 429,
    });
    // The first stop tick only awaits VM termination; the capture reservation is already gone.
    expect(await f.restart().stop(f.allocation, f.state, false)).toBe('retryable');
    expect(await f.restart().stop(f.allocation, f.state, false)).toBe('terminal');
    expect(f.ec2.findImage).not.toHaveBeenCalled();
  });

  it('does not reissue CreateImage on the next capture tick after a permanent AWS rejection', async () => {
    const f = fixture(true);
    f.ec2.findImage = vi.fn(async () => null);
    const rejection = new AwsRequestError(403, 'UnauthorizedOperation');
    f.ec2.createImage.mockRejectedValueOnce(rejection);
    await expect(f.restart().capture(f.allocation, f.captureId, f.state)).rejects.toBe(rejection);
    expect(await f.restart().capture(f.allocation, f.captureId, f.state)).toEqual({
      status: 'in_progress',
    });
    f.afterReconciliationWindow();
    expect(await f.restart().capture(f.allocation, f.captureId, f.state)).toEqual({
      status: 'failed',
      reason: 'uncertain',
    });
    expect(f.ec2.createImage).toHaveBeenCalledTimes(1);
  });
});

const BUNDLE_SECRET = 'bundle-signing-secret';
const LEGACY_SECRET = 'legacy-signing-secret';

function launchCredential(secret: string, allocation: AwsEc2BuildTarget.AwsEc2BuilderAllocation) {
  return mintRunnerCredential(
    {
      environmentId: allocation.environmentId,
      buildId: allocation.buildId,
      allocationId: allocation.allocationId,
      credential: 'a'.repeat(64),
    },
    secret
  );
}

function launch(credential: string): BuilderLaunch {
  return { deadlineAt: 10 * 60_000, runner: { url: 'https://builder.example/', credential } };
}

function failingVerifyLaunch() {
  return vi.fn(async () => {
    throw new AwsRequestError(503, 'ServiceUnavailable');
  });
}

const BARE_SECRET_CASES = [
  { label: 'is absent', legacy: undefined },
  { label: 'holds a different legacy value', legacy: LEGACY_SECRET },
];

describe('EC2 environment builder launch signing secret', () => {
  it.each(BARE_SECRET_CASES)(
    'reads the bundle when the bare NEXTAUTH_SECRET $label',
    async ({ legacy }) => {
      const f = fixture(true, {
        bundleSecret: BUNDLE_SECRET,
        ...(legacy === undefined ? {} : { legacySecret: legacy }),
      });
      const verifyLaunch = failingVerifyLaunch();
      runtime.mockResolvedValueOnce({ verifyLaunch });

      await expect(
        f
          .restart()
          .launch(
            f.allocation,
            launch(launchCredential(BUNDLE_SECRET, f.allocation)),
            f.state,
            () => {},
            { audit: false }
          )
      ).rejects.toBeInstanceOf(BuilderRetryableError);
      expect(verifyLaunch).toHaveBeenCalledOnce();
    }
  );

  it.each(BARE_SECRET_CASES)(
    'rejects a credential signed only with the bare legacy key when it $label',
    async ({ legacy }) => {
      const f = fixture(true, {
        bundleSecret: BUNDLE_SECRET,
        ...(legacy === undefined ? {} : { legacySecret: legacy }),
      });
      runtime.mockClear();
      target.configuration.mockClear();
      startup.downloadedStartup.mockClear();

      await expect(
        f
          .restart()
          .launch(
            f.allocation,
            launch(launchCredential(LEGACY_SECRET, f.allocation)),
            f.state,
            () => {},
            { audit: false }
          )
      ).rejects.toBeInstanceOf(BuilderStateInvalidError);
      expect(runtime).not.toHaveBeenCalled();
      expect(target.configuration).not.toHaveBeenCalled();
      expect(startup.downloadedStartup).not.toHaveBeenCalled();
    }
  );

  it('retries a launch while the bootstrap bundle cannot be read', async () => {
    const f = fixture(true, { bundleSecret: BUNDLE_SECRET });
    runtime.mockReset();
    runtime.mockRejectedValueOnce(new SecretUnavailableError('unavailable'));

    await expect(
      f
        .restart()
        .launch(
          f.allocation,
          launch(launchCredential(BUNDLE_SECRET, f.allocation)),
          f.state,
          () => {},
          { audit: false }
        )
    ).rejects.toBeInstanceOf(BuilderRetryableError);
  });

  it('refuses a launch when the live host AMI changed since the build target was pinned', async () => {
    const f = fixture(true, { bundleSecret: BUNDLE_SECRET });
    runtime.mockReset();
    runtime.mockResolvedValueOnce({
      verifyLaunch: vi.fn(async () => ({
        config: { ...f.config, imageId: 'ami-fedcba98765432100' },
        approvedImages: 'ami-fedcba98765432100',
      })),
    });

    await expect(
      f
        .restart()
        .launch(
          f.allocation,
          launch(launchCredential(BUNDLE_SECRET, f.allocation)),
          f.state,
          () => {},
          { audit: false }
        )
    ).rejects.toBeInstanceOf(BuilderTargetMismatchError);
  });

  it('retries a launch while the secret broker cannot serve a bundle', async () => {
    const f = fixture(true, { bundleSecret: BUNDLE_SECRET });
    // Earlier cases queue a verifyLaunch they never reach; start from this test's own answer.
    runtime.mockReset();
    runtime.mockResolvedValueOnce({
      verifyLaunch: vi.fn(async () => {
        throw new SecretUnavailableError('unavailable');
      }),
    });

    await expect(
      f
        .restart()
        .launch(
          f.allocation,
          launch(launchCredential(BUNDLE_SECRET, f.allocation)),
          f.state,
          () => {},
          { audit: false }
        )
    ).rejects.toBeInstanceOf(BuilderRetryableError);
  });

  it('overlaps runtime startup preparation with BYOC launch verification and forwards ctx', async () => {
    const f = fixture(true, { bundleSecret: BUNDLE_SECRET });
    startup.downloadedStartup.mockClear();
    const ctx: SecretsExecutionContext = { waitUntil: vi.fn() };
    let startupStarted = false;
    let startupInput: { ctx?: unknown } | undefined;
    startup.downloadedStartup.mockImplementationOnce(async input => {
      startupStarted = true;
      startupInput = input;
      throw new Error('startup preparation failed');
    });
    target.configuration.mockImplementationOnce(async () => {
      if (!startupStarted) throw new Error('startup did not overlap configuration');
      return f.config;
    });
    runtime.mockReset();
    runtime.mockResolvedValueOnce({
      verifyLaunch: vi.fn(async () => {
        if (!startupStarted) throw new Error('startup did not overlap verification');
        throw new AwsRequestError(503, 'ServiceUnavailable');
      }),
    });

    await expect(
      f
        .restart(ctx)
        .launch(
          f.allocation,
          launch(launchCredential(BUNDLE_SECRET, f.allocation)),
          f.state,
          () => {},
          { audit: false }
        )
    ).rejects.toBeInstanceOf(BuilderRetryableError);
    expect(startupInput?.ctx).toBe(ctx);
    expect(startup.downloadedStartup).toHaveBeenCalledOnce();
  });

  it('keeps a host AMI mismatch error when concurrent startup preparation also fails', async () => {
    const f = fixture(true, { bundleSecret: BUNDLE_SECRET });
    startup.downloadedStartup.mockClear();
    startup.downloadedStartup.mockRejectedValueOnce(new Error('startup preparation failed'));
    runtime.mockReset();
    runtime.mockResolvedValueOnce({
      verifyLaunch: vi.fn(async () => ({
        config: { ...f.config, imageId: 'ami-fedcba98765432100' },
        approvedImages: 'ami-fedcba98765432100',
      })),
    });

    await expect(
      f
        .restart()
        .launch(
          f.allocation,
          launch(launchCredential(BUNDLE_SECRET, f.allocation)),
          f.state,
          () => {},
          { audit: false }
        )
    ).rejects.toBeInstanceOf(BuilderTargetMismatchError);
    expect(startup.downloadedStartup).toHaveBeenCalledOnce();
  });

  it('propagates startup preparation failures before reserving or launching a host', async () => {
    const f = fixture(true, { bundleSecret: BUNDLE_SECRET });
    startup.downloadedStartup.mockClear();
    startup.downloadedStartup.mockRejectedValueOnce(new AwsRequestError(503, 'ServiceUnavailable'));
    runtime.mockReset();
    runtime.mockResolvedValueOnce({
      verifyLaunch: vi.fn(async () => ({
        config: f.config,
        approvedImages: f.config.imageId,
      })),
    });
    const assertActive = vi.fn();

    await expect(
      f
        .restart()
        .launch(
          f.allocation,
          launch(launchCredential(BUNDLE_SECRET, f.allocation)),
          f.state,
          assertActive,
          { audit: false }
        )
    ).rejects.toBeInstanceOf(BuilderRetryableError);
    expect(assertActive).not.toHaveBeenCalled();
  });
});
