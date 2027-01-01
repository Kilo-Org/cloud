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
import { invalidateAwsEc2BuildTargetRuntimeCache } from './aws-ec2-build-target.js';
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

function target(
  commands: string[] = [],
  options: {
    env?: Env;
    egressMode?: EgressMode | null;
    sandboxAllocation?: string | null;
    reference?: EnvironmentReference;
    repoFullName?: string | undefined;
    cacheConnection?: boolean;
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
    cacheConnection: options.cacheConnection,
  });
}

beforeEach(() => {
  invalidateAwsEc2BuildTargetRuntimeCache();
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

  it('reuses the AWS connection only when active status resolution opts in', async () => {
    getCandidates.mockResolvedValue({ repositoryAllocation: 'aws-ec2-8g' });

    await target([], { cacheConnection: true });
    await target([], { cacheConnection: true });
    expect(fetchAwsConnection).toHaveBeenCalledTimes(1);
    expect(decryptConnection).toHaveBeenCalledTimes(1);

    await target();
    expect(fetchAwsConnection).toHaveBeenCalledTimes(2);
    expect(decryptConnection).toHaveBeenCalledTimes(2);

    await target([], { cacheConnection: true });
    expect(fetchAwsConnection).toHaveBeenCalledTimes(2);
    expect(decryptConnection).toHaveBeenCalledTimes(2);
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

  describe('concurrent preceding container admission', () => {
    type Admission = { policy: 'shadow' | 'charged'; admitted: boolean };
    type DeferredAdmission = {
      promise: Promise<Admission>;
      resolve: (value: Admission) => void;
      reject: (error: unknown) => void;
    };
    const STANDARD3 = 'cloud-agent-next-sandbox-containers-standard3';
    const STANDARD4 = 'cloud-agent-next-sandbox-containers-standard4';

    function deferredAdmission(): DeferredAdmission {
      let resolve!: (value: Admission) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<Admission>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    async function flush() {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    }

    function deferredCandidates() {
      getCandidates.mockResolvedValue({
        repositoryAllocation: 'cloudflare-containers-standard-4',
        contextAllocation: 'aws-ec2-8g',
      });
    }

    function deferAdmissions() {
      const pending = new Map<string, DeferredAdmission>();
      getBillingPolicy.mockImplementation(({ service }: { service: string }) => {
        const admission = deferredAdmission();
        pending.set(service, admission);
        return admission.promise;
      });
      return pending;
    }

    it('starts every distinct check before either settles and applies out-of-order results', async () => {
      deferredCandidates();
      const pending = deferAdmissions();
      const resolution = target([], { sandboxAllocation: 'cloudflare-containers-standard-3' });
      await flush();

      expect([...pending.keys()].sort()).toEqual([STANDARD3, STANDARD4]);

      let settled = false;
      void resolution.then(() => {
        settled = true;
      });
      pending.get(STANDARD4)?.resolve({ policy: 'shadow', admitted: false });
      await flush();
      expect(settled).toBe(false);

      pending.get(STANDARD3)?.resolve({ policy: 'shadow', admitted: false });
      await expect(resolution).resolves.toMatchObject({
        ok: true,
        target: { provider: 'aws-ec2' },
      });
      expect(fetchAwsConnection).toHaveBeenCalledTimes(1);
    });

    it('selects the native builder on earlier admission without waiting for later work', async () => {
      deferredCandidates();
      const pending = deferAdmissions();
      const resolution = target([], { sandboxAllocation: 'cloudflare-containers-standard-3' });
      await flush();
      expect(pending.size).toBe(2);

      pending.get(STANDARD3)?.resolve({ policy: 'charged', admitted: true });
      await expect(resolution).resolves.toEqual({
        ok: true,
        target: { provider: 'cloudflare-containers', instance: 'standard-3' },
      });
      expect(fetchAwsConnection).not.toHaveBeenCalled();

      pending.get(STANDARD4)?.reject(new Error('late admission failure'));
      await flush();
    });

    it('ignores a speculative rejection after an earlier admission', async () => {
      deferredCandidates();
      const pending = deferAdmissions();
      const resolution = target([], { sandboxAllocation: 'cloudflare-containers-standard-3' });
      await flush();

      pending.get(STANDARD4)?.reject(new Error('speculative failure'));
      await flush();
      pending.get(STANDARD3)?.resolve({ policy: 'charged', admitted: true });
      await expect(resolution).resolves.toMatchObject({
        ok: true,
        target: { provider: 'cloudflare-containers' },
      });
    });

    it('propagates an earlier failure even when a later check was admitted', async () => {
      deferredCandidates();
      const pending = deferAdmissions();
      const resolution = target([], { sandboxAllocation: 'cloudflare-containers-standard-3' });
      await flush();

      pending.get(STANDARD4)?.resolve({ policy: 'charged', admitted: true });
      await flush();
      const firstAttempt = pending.get(STANDARD3);
      firstAttempt?.reject(new Error('earlier admission failure'));
      await flush();
      expect(pending.get(STANDARD3)).not.toBe(firstAttempt);
      pending.get(STANDARD3)?.reject(new Error('earlier admission failure'));
      await expect(resolution).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Could not check compute billing eligibility. Try again shortly.',
        cause: { message: 'earlier admission failure' },
      });
      expect(fetchAwsConnection).not.toHaveBeenCalled();
    });

    it('does not wait for a pending later check after an earlier failure', async () => {
      deferredCandidates();
      const pending = deferAdmissions();
      const resolution = target([], { sandboxAllocation: 'cloudflare-containers-standard-3' });
      await flush();

      const firstAttempt = pending.get(STANDARD3);
      firstAttempt?.reject(new Error('first check failed'));
      await flush();
      expect(pending.get(STANDARD3)).not.toBe(firstAttempt);
      pending.get(STANDARD3)?.reject(new Error('first check failed'));
      await expect(resolution).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Could not check compute billing eligibility. Try again shortly.',
        cause: { message: 'first check failed' },
      });

      pending.get(STANDARD4)?.resolve({ policy: 'charged', admitted: true });
      await flush();
      expect(fetchAwsConnection).not.toHaveBeenCalled();
    });

    it('retries each distinct instance independently before AWS fallback', async () => {
      deferredCandidates();
      const attempts = new Map<string, number>();
      getBillingPolicy.mockImplementation(async ({ service }: { service: string }) => {
        const attempt = (attempts.get(service) ?? 0) + 1;
        attempts.set(service, attempt);
        if (attempt === 1) throw new Error('transient billing failure');
        return { policy: 'shadow', admitted: false };
      });

      await expect(
        target([], { sandboxAllocation: 'cloudflare-containers-standard-3' })
      ).resolves.toMatchObject({
        ok: true,
        target: { provider: 'aws-ec2' },
      });
      expect(attempts.get(STANDARD3)).toBe(2);
      expect(attempts.get(STANDARD4)).toBe(2);
      expect(getBillingPolicy).toHaveBeenCalledTimes(4);
      expect(getBillingPolicy).toHaveBeenCalledWith({
        service: STANDARD3,
        subject: { type: 'org', id: OWNER.id },
      });
      expect(getBillingPolicy).toHaveBeenCalledWith({
        service: STANDARD4,
        subject: { type: 'org', id: OWNER.id },
      });
      expect(fetchAwsConnection).toHaveBeenCalledTimes(1);
    });

    it('starts a single check for duplicate container instances before AWS fallback', async () => {
      getCandidates.mockResolvedValue({
        repositoryAllocation: 'cloudflare-containers-standard-3',
        contextAllocation: 'aws-ec2-8g',
      });
      const pending = deferAdmissions();
      const resolution = target([], { sandboxAllocation: 'cloudflare-containers-standard-3' });
      await flush();

      expect([...pending.keys()]).toEqual([STANDARD3]);
      pending.get(STANDARD3)?.resolve({ policy: 'shadow', admitted: false });
      await expect(resolution).resolves.toMatchObject({
        ok: true,
        target: { provider: 'aws-ec2' },
      });
      expect(getBillingPolicy).toHaveBeenCalledTimes(1);
      expect(fetchAwsConnection).toHaveBeenCalledTimes(1);
    });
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
