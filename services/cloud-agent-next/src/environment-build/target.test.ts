import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import type { WorkerDb } from '@kilocode/db/client';
import type * as cloudAgentProfile from '@kilocode/cloud-agent-profile';
import type { EnvironmentReference } from '@kilocode/cloud-agent-profile';
import type { EgressMode } from '@kilocode/worker-utils/egress-allowlist';
import type * as awsCredentialResolver from '../byoc/aws-credential-resolver.js';
import { ByocAwsProviderError } from '../byoc/aws-errors.js';
import type { Env } from '../types.js';

const getCandidates = vi.hoisted(() => vi.fn());
const fetchAwsConnection = vi.hoisted(() => vi.fn());
const decryptConnection = vi.hoisted(() => vi.fn());
const resolveLiveStack = vi.hoisted(() => vi.fn());

vi.mock('@kilocode/cloud-agent-profile', async importOriginal => ({
  ...(await importOriginal<typeof cloudAgentProfile>()),
  getSandboxAllocationCandidates: getCandidates,
}));
vi.mock('../byoc/aws-credential-resolver.js', async importOriginal => ({
  ...(await importOriginal<typeof awsCredentialResolver>()),
  fetchAwsByocConnection: fetchAwsConnection,
  decryptAwsEc2ByocConfiguration: decryptConnection,
}));
vi.mock('../byoc/aws-ec2-runtime.js', () => ({
  createAwsEc2RuntimeAccess: () => async () => ({ resolveStack: resolveLiveStack }),
}));

import { CLOUDFLARE_CONTAINERS_INSTANCES } from '@kilocode/worker-utils/sandbox-allocation';
import { environmentBuildTargetSchema, resolveEnvironmentBuildTarget } from './target.js';

const OWNER = { type: 'organization' as const, id: '22222222-2222-4222-8222-222222222222' };
const REFERENCE: EnvironmentReference = {
  environmentId: 'environment-1',
  owner: OWNER,
  configurationRevision: 1,
  repository: { platform: 'github', repoFullName: 'acme/widgets' },
};
const CREDENTIAL_ID = '44444444-4444-4444-8444-444444444444';
const INSTALLATION = '55555555-5555-4555-8555-555555555555';
const getBillingPolicy = vi.fn();
const ENV = {
  BYOC_AWS_IDS: OWNER.id,
  SANDBOX_CONTAINERS: {},
  CONTAINER_USAGE_METER: { getBillingPolicy },
  RUNTIME_STARTUP_MODE: 'downloaded',
  NATIVE_RUNTIME_IMAGE: 'runtime-free',
  RUNTIME_RELEASE_DESCRIPTOR: 'a'.repeat(64),
  RUNTIME_RELEASE_BUCKET: {},
} as unknown as Env;
const CONNECTION = {
  organizationId: OWNER.id,
  credentialId: CREDENTIAL_ID,
  setupStatus: 'ready' as const,
  credentialsEncrypted: {},
};

const CONTEXT = { waitUntil: vi.fn() };

type BillingAdmission = { policy: 'charged' | 'shadow'; admitted: boolean };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function nextMacrotask() {
  await new Promise<void>(resolve => setImmediate(resolve));
}

function target(
  commands: string[] = [],
  options: {
    env?: Env;
    egressMode?: EgressMode | null;
    sandboxAllocation?: string | null;
    reference?: EnvironmentReference;
    repoFullName?: string | undefined;
  } = {}
) {
  return resolveEnvironmentBuildTarget({
    env: options.env ?? ENV,
    ctx: CONTEXT,
    db: {} as WorkerDb,
    reference: options.reference ?? REFERENCE,
    repoFullName: 'repoFullName' in options ? options.repoFullName : 'acme/widgets',
    commands,
    sandboxAllocation: options.sandboxAllocation ?? null,
    egressMode: options.egressMode ?? null,
  });
}

beforeEach(() => {
  getCandidates.mockReset().mockResolvedValue({});
  fetchAwsConnection.mockReset().mockResolvedValue(CONNECTION);
  decryptConnection.mockReset().mockResolvedValue({
    installation: INSTALLATION,
    imageId: 'ami-0123456789abcdef0',
  });
  resolveLiveStack.mockReset().mockResolvedValue({
    installation: INSTALLATION,
    imageId: 'ami-0123456789abcdef0',
  });
  getBillingPolicy.mockReset().mockResolvedValue({ policy: 'charged', admitted: true });
});

describe('resolveEnvironmentBuildTarget', () => {
  it('keeps the EC2 builder at its current size for a new sandbox tier', async () => {
    getCandidates.mockResolvedValue({ contextAllocation: 'aws-ec2-4g' });
    await expect(target()).resolves.toMatchObject({
      ok: true,
      target: { provider: 'aws-ec2', instance: 'aws-ec2-8g' },
    });
    expect(fetchAwsConnection).toHaveBeenCalledTimes(1);
  });

  it('routes a saved EC2 allocation and pins its connection layout', async () => {
    getCandidates.mockResolvedValue({ repositoryAllocation: 'aws-ec2-8g' });
    await expect(target()).resolves.toEqual({
      ok: true,
      target: {
        provider: 'aws-ec2',
        instance: 'aws-ec2-8g',
        credentialId: CREDENTIAL_ID,
        baseImage: `aws-ec2-image:v1:${CREDENTIAL_ID}/${INSTALLATION}/ami-0123456789abcdef0`,
      },
    });
    expect(fetchAwsConnection).toHaveBeenCalledTimes(1);
    expect(fetchAwsConnection).toHaveBeenCalledWith(
      ENV,
      { organizationId: OWNER.id },
      undefined,
      CONTEXT
    );
    expect(decryptConnection).toHaveBeenCalledTimes(1);
    expect(decryptConnection).toHaveBeenCalledWith(
      ENV,
      { organizationId: OWNER.id, credentialId: CREDENTIAL_ID },
      CONNECTION
    );
  });

  it('targets the live host AMI after a stack update', async () => {
    getCandidates.mockResolvedValue({ repositoryAllocation: 'aws-ec2-8g' });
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
    getCandidates.mockResolvedValue({ repositoryAllocation: 'aws-ec2-8g' });
    resolveLiveStack.mockRejectedValue(new AwsRequestError(503, 'ServiceUnavailable'));
    await expect(target()).resolves.toMatchObject({
      ok: false,
      provider: 'aws-ec2',
      reason: 'AWS compute setup is not ready',
    });
  });

  it('falls back to the native builder when no saved allocation names a provider', async () => {
    await expect(target(['pnpm install'])).resolves.toEqual({
      ok: true,
      target: { provider: 'cloudflare-containers', instance: 'standard-4' },
    });
    expect(getCandidates).toHaveBeenCalledTimes(1);
    expect(getBillingPolicy).not.toHaveBeenCalled();
    expect(fetchAwsConnection).not.toHaveBeenCalled();
  });

  it('refuses an explicit EC2 allocation for an owner outside BYOC enrollment', async () => {
    const env = { ...ENV, BYOC_AWS_IDS: '00000000-0000-4000-8000-000000000000' } as Env;
    getCandidates.mockResolvedValue({
      repositoryAllocation: 'cloudflare-containers-standard-4',
      contextAllocation: 'aws-ec2-8g',
    });
    getBillingPolicy.mockResolvedValue({ policy: 'shadow', admitted: false });
    await expect(target([], { env, sandboxAllocation: 'aws-ec2-8g' })).resolves.toEqual({
      ok: false,
      provider: 'aws-ec2',
      reason: 'AWS compute setup is not ready',
    });
    expect(getCandidates).not.toHaveBeenCalled();
    expect(getBillingPolicy).not.toHaveBeenCalled();
    expect(fetchAwsConnection).not.toHaveBeenCalled();
  });

  it('refuses a saved EC2 allocation for an unenrolled owner instead of falling back', async () => {
    const env = { ...ENV, BYOC_AWS_IDS: '00000000-0000-4000-8000-000000000000' } as Env;
    getCandidates.mockResolvedValue({
      repositoryAllocation: 'cloudflare-containers-standard-4',
      contextAllocation: 'aws-ec2-8g',
    });
    getBillingPolicy.mockResolvedValue({ policy: 'shadow', admitted: false });
    await expect(target([], { env })).resolves.toEqual({
      ok: false,
      provider: 'aws-ec2',
      reason: 'AWS compute setup is not ready',
    });
    expect(getCandidates).toHaveBeenCalledTimes(1);
    expect(getBillingPolicy).toHaveBeenCalledTimes(1);
    expect(fetchAwsConnection).not.toHaveBeenCalled();
  });

  it('skips Postgres and billing when the environment pins EC2', async () => {
    await expect(target([], { sandboxAllocation: 'aws-ec2-16g' })).resolves.toMatchObject({
      ok: true,
      target: { provider: 'aws-ec2', instance: 'aws-ec2-8g' },
    });
    expect(getCandidates).not.toHaveBeenCalled();
    expect(getBillingPolicy).not.toHaveBeenCalled();
    expect(fetchAwsConnection).toHaveBeenCalledTimes(1);
    expect(decryptConnection).toHaveBeenCalledTimes(1);
  });

  it('skips all lookups for an exempt container environment', async () => {
    const env = { ...ENV, SANDBOX_SELECTION_IDS: OWNER.id } as Env;
    await expect(
      target([], { env, sandboxAllocation: 'cloudflare-containers-standard-4' })
    ).resolves.toMatchObject({
      ok: true,
      target: { provider: 'cloudflare-containers', instance: 'standard-3' },
    });
    expect(getCandidates).not.toHaveBeenCalled();
    expect(getBillingPolicy).not.toHaveBeenCalled();
    expect(fetchAwsConnection).not.toHaveBeenCalled();
  });

  it('skips billing when saved candidates have no EC2 allocation', async () => {
    getCandidates.mockResolvedValue({
      repositoryAllocation: 'cloudflare-containers-standard-4',
      contextAllocation: 'vercel-small',
    });
    await expect(target()).resolves.toMatchObject({
      ok: true,
      target: { provider: 'cloudflare-containers' },
    });
    expect(getCandidates).toHaveBeenCalledTimes(1);
    expect(getBillingPolicy).not.toHaveBeenCalled();
    expect(fetchAwsConnection).not.toHaveBeenCalled();
  });

  it('checks billing only for the preceding container instance', async () => {
    getCandidates.mockResolvedValue({
      repositoryAllocation: 'cloudflare-containers-standard-4',
      contextAllocation: 'aws-ec2-8g',
    });
    await expect(target()).resolves.toMatchObject({
      ok: true,
      target: { provider: 'cloudflare-containers' },
    });
    expect(getBillingPolicy).toHaveBeenCalledTimes(1);
    expect(getBillingPolicy).toHaveBeenCalledWith({
      service: 'cloud-agent-next-sandbox-containers-standard4',
      subject: { type: 'org', id: OWNER.id },
    });
    expect(fetchAwsConnection).not.toHaveBeenCalled();
  });

  it('deduplicates a preceding container instance before reaching EC2', async () => {
    getCandidates.mockResolvedValue({
      repositoryAllocation: 'cloudflare-containers-standard-3',
      contextAllocation: 'aws-ec2-8g',
    });
    getBillingPolicy.mockResolvedValue({ policy: 'shadow', admitted: false });
    await expect(
      target([], { sandboxAllocation: 'cloudflare-containers-standard-3' })
    ).resolves.toMatchObject({
      ok: true,
      target: { provider: 'aws-ec2' },
    });
    expect(getBillingPolicy).toHaveBeenCalledTimes(1);
    expect(fetchAwsConnection).toHaveBeenCalledTimes(1);
    expect(decryptConnection).toHaveBeenCalledTimes(1);
  });

  it('checks each distinct preceding container instance before reaching EC2', async () => {
    getCandidates.mockResolvedValue({
      repositoryAllocation: 'cloudflare-containers-standard-4',
      contextAllocation: 'aws-ec2-8g',
    });
    getBillingPolicy.mockResolvedValue({ policy: 'shadow', admitted: false });
    await expect(
      target([], { sandboxAllocation: 'cloudflare-containers-standard-3' })
    ).resolves.toMatchObject({
      ok: true,
      target: { provider: 'aws-ec2' },
    });
    expect(getBillingPolicy.mock.calls.map(([input]) => input.service)).toEqual([
      'cloud-agent-next-sandbox-containers-standard3',
      'cloud-agent-next-sandbox-containers-standard4',
    ]);
    expect(fetchAwsConnection).toHaveBeenCalledTimes(1);
  });

  it('starts every distinct preceding instance billing check concurrently', async () => {
    getCandidates.mockResolvedValue({
      repositoryAllocation: 'cloudflare-containers-standard-4',
      contextAllocation: 'aws-ec2-8g',
    });
    const pending = new Map<string, ReturnType<typeof deferred<BillingAdmission>>>();
    getBillingPolicy.mockImplementation((input: { service: string }) => {
      const admission = deferred<BillingAdmission>();
      pending.set(input.service, admission);
      return admission.promise;
    });

    const resolution = target([], { sandboxAllocation: 'cloudflare-containers-standard-3' });
    await nextMacrotask();

    expect([...pending.keys()]).toEqual([
      'cloud-agent-next-sandbox-containers-standard3',
      'cloud-agent-next-sandbox-containers-standard4',
    ]);
    pending
      .get('cloud-agent-next-sandbox-containers-standard3')
      ?.resolve({ policy: 'shadow', admitted: false });
    pending
      .get('cloud-agent-next-sandbox-containers-standard4')
      ?.resolve({ policy: 'shadow', admitted: false });
    await expect(resolution).resolves.toMatchObject({
      ok: true,
      target: { provider: 'aws-ec2' },
    });
    expect(getBillingPolicy).toHaveBeenCalledTimes(2);
  });

  it('uses an earlier admitted instance without waiting for later checks', async () => {
    getCandidates.mockResolvedValue({
      repositoryAllocation: 'cloudflare-containers-standard-4',
      contextAllocation: 'aws-ec2-8g',
    });
    const pending = new Map<string, ReturnType<typeof deferred<BillingAdmission>>>();
    getBillingPolicy.mockImplementation((input: { service: string }) => {
      // Reject retries immediately so the late failure does not leave a
      // pending timeout behind after the resolution has already returned.
      if (pending.has(input.service)) {
        return Promise.reject(new Error('late billing outage'));
      }
      const admission = deferred<BillingAdmission>();
      pending.set(input.service, admission);
      return admission.promise;
    });

    const resolution = target([], { sandboxAllocation: 'cloudflare-containers-standard-3' });
    await nextMacrotask();
    expect(getBillingPolicy).toHaveBeenCalledTimes(2);

    pending
      .get('cloud-agent-next-sandbox-containers-standard3')
      ?.resolve({ policy: 'charged', admitted: true });
    await expect(resolution).resolves.toMatchObject({
      ok: true,
      target: { provider: 'cloudflare-containers', instance: 'standard-3' },
    });

    pending
      .get('cloud-agent-next-sandbox-containers-standard4')
      ?.reject(new Error('late billing outage'));
    await nextMacrotask();
    expect(fetchAwsConnection).not.toHaveBeenCalled();
  });

  it('propagates a billing failure before the first admitted allocation', async () => {
    getCandidates.mockResolvedValue({
      repositoryAllocation: 'cloudflare-containers-standard-4',
      contextAllocation: 'aws-ec2-8g',
    });
    const later = deferred<BillingAdmission>();
    getBillingPolicy.mockImplementation((input: { service: string }) =>
      input.service === 'cloud-agent-next-sandbox-containers-standard3'
        ? Promise.reject(new Error('billing unavailable'))
        : later.promise
    );

    const resolution = target([], { sandboxAllocation: 'cloudflare-containers-standard-3' });
    await expect(resolution).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Could not check compute billing eligibility. Try again shortly.',
    });
    expect(getBillingPolicy).toHaveBeenCalledTimes(3);
    expect(fetchAwsConnection).not.toHaveBeenCalled();

    later.resolve({ policy: 'charged', admitted: true });
    await nextMacrotask();
  });

  it('refuses the EC2 builder when the BYOC connection lookup fails', async () => {
    getCandidates.mockResolvedValue({ repositoryAllocation: 'aws-ec2-8g' });
    fetchAwsConnection.mockRejectedValue(new ByocAwsProviderError('byoc_aws_not_ready'));
    await expect(target()).resolves.toEqual({
      ok: false,
      provider: 'aws-ec2',
      reason: 'AWS compute setup is not ready',
    });
    expect(decryptConnection).not.toHaveBeenCalled();
  });

  it('refuses the EC2 builder when the BYOC connection is not ready', async () => {
    getCandidates.mockResolvedValue({ repositoryAllocation: 'aws-ec2-8g' });
    fetchAwsConnection.mockResolvedValue({ ...CONNECTION, setupStatus: 'building' });
    await expect(target()).resolves.toEqual({
      ok: false,
      provider: 'aws-ec2',
      reason: 'AWS compute setup is not ready',
    });
    expect(decryptConnection).not.toHaveBeenCalled();
  });

  it('refuses an explicit EC2 allocation when the connection lookup fails', async () => {
    fetchAwsConnection.mockRejectedValue(new ByocAwsProviderError('byoc_aws_not_ready'));
    await expect(target([], { sandboxAllocation: 'aws-ec2-8g' })).resolves.toEqual({
      ok: false,
      provider: 'aws-ec2',
      reason: 'AWS compute setup is not ready',
    });
    expect(getCandidates).not.toHaveBeenCalled();
    expect(decryptConnection).not.toHaveBeenCalled();
  });

  it('refuses the EC2 builder when decryption fails after a ready connection', async () => {
    getCandidates.mockResolvedValue({ repositoryAllocation: 'aws-ec2-8g' });
    decryptConnection.mockRejectedValue(new ByocAwsProviderError('byoc_aws_not_ready'));
    await expect(target()).resolves.toEqual({
      ok: false,
      provider: 'aws-ec2',
      reason: 'AWS compute setup is not ready',
    });
    expect(fetchAwsConnection).toHaveBeenCalledTimes(1);
  });

  it('resolves the first repository of a multi-repository environment', async () => {
    const reference: EnvironmentReference = {
      environmentId: 'environment-1',
      owner: OWNER,
      configurationRevision: 1,
      repositories: [
        {
          identity: { platform: 'github', repoFullName: 'acme/first' },
          repoFullName: 'acme/first',
          leaf: 'first',
        },
        {
          identity: { platform: 'github', repoFullName: 'acme/second' },
          repoFullName: 'acme/second',
          leaf: 'second',
        },
      ],
    };
    await target([], { reference });
    expect(getCandidates).toHaveBeenCalledWith(
      expect.anything(),
      { type: 'organization', id: OWNER.id },
      { platform: 'github', fullName: 'acme/first' }
    );
  });

  it('maps GitLab clone URLs to a selection target and omits Bitbucket targets', async () => {
    const gitlab: EnvironmentReference = {
      ...REFERENCE,
      repository: { platform: 'gitlab', cloneUrl: 'https://gitlab.com/acme/widgets.git' },
    };
    await target([], { reference: gitlab, repoFullName: 'acme/widgets' });
    expect(getCandidates.mock.calls[0]?.[2]).toEqual({
      platform: 'gitlab',
      fullName: 'acme/widgets',
    });

    const bitbucket: EnvironmentReference = {
      ...REFERENCE,
      repository: {
        platform: 'bitbucket',
        workspaceUuid: '11111111-1111-4111-8111-111111111111',
        repositoryUuid: '22222222-2222-4222-8222-222222222222',
      },
    };
    await target([], { reference: bitbucket, repoFullName: 'acme/widgets' });
    expect(getCandidates.mock.calls[1]?.[2]).toBeUndefined();
  });

  it('refuses a build without a repository before any lookup', async () => {
    await expect(target([], { repoFullName: undefined })).resolves.toEqual({
      ok: false,
      provider: null,
      reason: 'The build has no repository',
    });
    expect(getCandidates).not.toHaveBeenCalled();
  });

  it('refuses the native builder for an unsupported runtime image', async () => {
    await expect(
      target(['pnpm install'], {
        env: { ...ENV, RUNTIME_STARTUP_MODE: 'preinstalled' } as Env,
        egressMode: 'allowlist',
      })
    ).resolves.toEqual({
      ok: false,
      provider: 'cloudflare-containers',
      reason: 'Environment snapshots require the downloaded runtime-free image and runtime release',
    });
  });
});

describe('environmentBuildTargetSchema', () => {
  it('accepts every canonical Cloudflare container instance', () => {
    for (const instance of CLOUDFLARE_CONTAINERS_INSTANCES) {
      expect(
        environmentBuildTargetSchema.safeParse({
          provider: 'cloudflare-containers',
          instance,
        }).success
      ).toBe(true);
    }
  });

  it('rejects an unknown Cloudflare container instance', () => {
    expect(
      environmentBuildTargetSchema.safeParse({
        provider: 'cloudflare-containers',
        instance: 'standard-9',
      }).success
    ).toBe(false);
  });
});
