import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AWS_EC2_TAGS,
  type AwsEc2ByocConfiguration,
  type AwsEc2InstanceType,
} from '@kilocode/worker-utils/aws-ec2';
import type { AwsEc2Image } from '@kilocode/worker-utils/aws-ec2-client';
import type { SnapshotRestoreRequest } from '../sandbox-control/snapshots.js';
import {
  createByocAwsEc2ProviderAdapter,
  awsEc2FilesystemBase,
  parseAwsEc2FilesystemBase,
} from './aws-ec2-provider.js';
import type { Env } from '../types.js';
import { EC2_TEST_CONFIG } from '../../test/fixtures/aws-ec2.js';

const SANDBOX_ID = 'sbx-test';
const SOURCE = { userId: 'user-1', credentialId: '22222222-2222-4222-8222-222222222222' };
const SNAPSHOT_ID = 'ami-0123456789abcdef0';
const LIVE_IMAGE_ID = 'ami-0fedcba9876543210';

const mocks = vi.hoisted(() => ({
  resolveConfiguration: vi.fn(),
  createRuntimeAccess: vi.fn(),
  createLifecycle: vi.fn(),
  awsStackProxyEgress: vi.fn(() => ({ audit: false })),
  isApprovedAwsEc2Image: vi.fn(() => true),
}));

vi.mock('./aws-credential-resolver.js', () => ({
  resolveAwsEc2ByocConfiguration: mocks.resolveConfiguration,
}));
vi.mock('./aws-ec2-runtime.js', () => ({
  createAwsEc2RuntimeAccess: mocks.createRuntimeAccess,
}));
vi.mock('../sandbox-control/aws-ec2-lifecycle.js', () => ({
  awsEc2Ref: vi.fn(),
  createAwsEc2Lifecycle: mocks.createLifecycle,
}));
vi.mock('../aws-stack-proxy/egress-grants.js', () => ({
  awsStackProxyEgress: mocks.awsStackProxyEgress,
}));
vi.mock('./aws-ec2-stack.js', () => ({
  isApprovedAwsEc2Image: mocks.isApprovedAwsEc2Image,
}));

function adapter(instanceType?: AwsEc2InstanceType) {
  return createByocAwsEc2ProviderAdapter({
    env: {} as Env,
    source: SOURCE,
    sandboxId: SANDBOX_ID,
    ...(instanceType === undefined ? {} : { instanceType }),
    storage: { get: async () => undefined, put: async () => {}, delete: async () => {} },
    egress: { audit: false },
  });
}

function ref(allocationId: string, sandboxId = SANDBOX_ID) {
  return `aws-ec2/${sandboxId}/${crypto.randomUUID()}/${allocationId}`;
}

function image(): AwsEc2Image {
  return {
    id: SNAPSHOT_ID,
    accountId: '123456789012',
    state: 'available',
    rootDevice: '/dev/xvda',
    snapshots: [{ id: 'snap-0123456789abcdef0', encrypted: true }],
    tags: new Map([
      [AWS_EC2_TAGS.installation, EC2_TEST_CONFIG.installation],
      [AWS_EC2_TAGS.generation, crypto.randomUUID()],
      [AWS_EC2_TAGS.capture, crypto.randomUUID()],
    ]),
  };
}

function fixture(
  options: {
    verifyLaunch?: () => Promise<{ config: AwsEc2ByocConfiguration; approvedImages?: string }>;
    read?: () => Promise<unknown>;
    findImage?: (
      config: AwsEc2ByocConfiguration,
      lookup: { id: string }
    ) => Promise<AwsEc2Image | null>;
  } = {}
) {
  const stored = EC2_TEST_CONFIG;
  const live = { ...stored, imageId: LIVE_IMAGE_ID };
  const runtimeCalls: AwsEc2ByocConfiguration[] = [];
  const verifyLaunch = vi.fn(
    options.verifyLaunch ?? (async () => ({ config: live, approvedImages: live.imageId }))
  );
  const findImage = vi.fn(options.findImage ?? (async () => image()));
  const read = vi.fn(options.read ?? (async () => undefined));
  const reserve = vi.fn(async () => 'aws-ref');
  mocks.resolveConfiguration.mockResolvedValue(stored);
  mocks.createRuntimeAccess.mockReturnValue(async (config: AwsEc2ByocConfiguration) => {
    runtimeCalls.push(config);
    return { ec2: { findImage }, verifyLaunch, resolveStack: vi.fn() };
  });
  mocks.createLifecycle.mockReturnValue({ read, reserve });
  mocks.isApprovedAwsEc2Image.mockReturnValue(true);
  return { adapter: adapter(), stored, live, runtimeCalls, verifyLaunch, findImage, read, reserve };
}

function environmentSnapshot(baseImage: string): SnapshotRestoreRequest {
  return {
    provider: 'aws-ec2',
    kind: 'environment',
    snapshotId: SNAPSHOT_ID,
    baseImage,
    buildId: 'build-1',
  };
}

function intent(snapshot?: SnapshotRestoreRequest) {
  return {
    intentId: 'intent-1',
    createdAt: 0,
    containment: { kilocode: true, github: true },
    ...(snapshot === undefined ? {} : { snapshot }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('AWS EC2 filesystem base', () => {
  it('round-trips through parseAwsEc2FilesystemBase', () => {
    const base = awsEc2FilesystemBase(SOURCE.credentialId, EC2_TEST_CONFIG);
    expect(parseAwsEc2FilesystemBase(base)).toEqual({
      connectionId: SOURCE.credentialId,
      installation: EC2_TEST_CONFIG.installation,
      imageId: EC2_TEST_CONFIG.imageId,
    });
  });

  it.each([
    `aws-ec2-image:v2:${SOURCE.credentialId}/${EC2_TEST_CONFIG.installation}/${SNAPSHOT_ID}`,
    `aws-ec2-image:v1:${SOURCE.credentialId}/${EC2_TEST_CONFIG.installation}/${SNAPSHOT_ID}/extra`,
    `aws-ec2-image:v1:not-a-uuid/${EC2_TEST_CONFIG.installation}/${SNAPSHOT_ID}`,
    `aws-ec2-image:v1:${SOURCE.credentialId}/not-a-uuid/${SNAPSHOT_ID}`,
    `aws-ec2-image:v1:${SOURCE.credentialId}/${EC2_TEST_CONFIG.installation}/not-an-ami`,
    `not-a-base-image`,
  ])('rejects malformed base image %s', base => {
    expect(parseAwsEc2FilesystemBase(base)).toBeUndefined();
  });
});

describe('AWS EC2 runtime description', () => {
  it('describes the pinned instance type', () => {
    const allocationId = crypto.randomUUID();
    expect(adapter('c7i.xlarge').describeRuntime?.(ref(allocationId))).toEqual({
      provider: 'aws',
      sandboxId: SANDBOX_ID,
      allocationId,
      instanceType: 'c7i.xlarge',
      region: 'us-east-1',
    });
  });

  it('describes a legacy configuration at the launch template size', () => {
    expect(adapter().describeRuntime?.(ref(crypto.randomUUID()))).toMatchObject({
      instanceType: 'm7i.large',
    });
  });

  it('refuses a ref owned by another sandbox', () => {
    expect(
      adapter('c7i.large').describeRuntime?.(ref(crypto.randomUUID(), 'sbx-other'))
    ).toBeUndefined();
  });
});

describe('AWS EC2 provider creation', () => {
  it('overlaps storage and image reads with verifyLaunch and resolves runtime once', async () => {
    const events: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let overlapped!: () => void;
    const bothStarted = new Promise<void>(resolve => {
      overlapped = resolve;
    });
    let started = 0;
    const markStarted = () => {
      started++;
      if (started === 2) overlapped();
    };
    const f = fixture({
      verifyLaunch: async () => {
        events.push('verify:start');
        await gate;
        events.push('verify:end');
        return {
          config: { ...EC2_TEST_CONFIG, imageId: LIVE_IMAGE_ID },
          approvedImages: LIVE_IMAGE_ID,
        };
      },
      read: async () => {
        events.push('read');
        markStarted();
        return undefined;
      },
      findImage: async () => {
        events.push('findImage');
        markStarted();
        return image();
      },
    });
    const pending = f.adapter.create(
      intent(environmentSnapshot(awsEc2FilesystemBase(SOURCE.credentialId, f.live)))
    );
    await bothStarted;
    const beforeRelease = [...events];
    release();
    await expect(pending).resolves.toEqual({ providerRef: 'aws-ref' });

    expect(beforeRelease).toContain('read');
    expect(beforeRelease).toContain('findImage');
    expect(beforeRelease).not.toContain('verify:end');
    expect(f.runtimeCalls).toEqual([f.stored]);
    expect(f.findImage).toHaveBeenCalledWith(f.stored, { id: SNAPSHOT_ID });
    expect(f.reserve).toHaveBeenCalledWith('intent-1', SNAPSHOT_ID, f.live);
  });

  it('keeps verifyLaunch error precedence and settles overlapped failures', async () => {
    const events: string[] = [];
    const verifyError = new Error('verify failed');
    const f = fixture({
      verifyLaunch: async () => {
        events.push('verify');
        throw verifyError;
      },
      read: async () => {
        events.push('read');
        throw new Error('read failed');
      },
      findImage: async () => {
        events.push('findImage');
        throw new Error('image failed');
      },
    });
    await expect(
      f.adapter.create(
        intent(environmentSnapshot(awsEc2FilesystemBase(SOURCE.credentialId, f.live)))
      )
    ).rejects.toBe(verifyError);
    expect(events.sort()).toEqual(['findImage', 'read', 'verify']);
    expect(f.reserve).not.toHaveBeenCalled();
  });

  it('checks snapshot baseImage compatibility against the live configuration', async () => {
    const f = fixture();
    await expect(
      f.adapter.create(
        intent(environmentSnapshot(awsEc2FilesystemBase(SOURCE.credentialId, f.stored)))
      )
    ).rejects.toMatchObject({ reason: 'image_mismatch' });
    expect(f.reserve).not.toHaveBeenCalled();

    const live = fixture();
    await expect(
      live.adapter.create(
        intent(environmentSnapshot(awsEc2FilesystemBase(SOURCE.credentialId, live.live)))
      )
    ).resolves.toEqual({ providerRef: 'aws-ref' });
    expect(live.reserve).toHaveBeenCalledWith('intent-1', SNAPSHOT_ID, live.live);
  });

  it('checks retained workspace approval before snapshot validation', async () => {
    const f = fixture({
      read: async () => ({
        phase: 'retained',
        config: { ...EC2_TEST_CONFIG, imageId: LIVE_IMAGE_ID },
      }),
    });
    mocks.isApprovedAwsEc2Image.mockReturnValue(false);
    await expect(
      f.adapter.create(
        intent(environmentSnapshot(awsEc2FilesystemBase(SOURCE.credentialId, f.stored)))
      )
    ).rejects.toThrow('byoc_aws_not_ready');
    expect(f.reserve).not.toHaveBeenCalled();
  });
});
