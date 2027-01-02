import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EnvironmentReference } from '@kilocode/cloud-agent-profile';
import type * as awsCredentialResolver from '../byoc/aws-credential-resolver.js';
import { ByocAwsProviderError } from '../byoc/aws-errors.js';
import { invalidateAwsKiloRoleCache } from '../byoc/aws-account-access.js';
import type { Env } from '../types.js';
import { EC2_TEST_CONFIG } from '../../test/fixtures/aws-ec2.js';

const fetchConnection = vi.hoisted(() => vi.fn());
const decryptConnection = vi.hoisted(() => vi.fn());

vi.mock('../byoc/aws-credential-resolver.js', async importOriginal => ({
  ...(await importOriginal<typeof awsCredentialResolver>()),
  fetchAwsByocConnection: fetchConnection,
  decryptAwsEc2ByocConfiguration: decryptConnection,
}));

import {
  awsEc2BuildTargetSchema,
  CONNECTION_CACHE_TTL_MS,
  invalidateAwsEc2BuildTargetRuntimeCache,
  MAX_CONNECTION_CACHE_ENTRIES,
  MAX_RUNTIME_ACCESS_CACHE_ENTRIES,
  resolveAwsEc2EnvironmentBuildTarget,
  RUNTIME_ACCESS_CACHE_TTL_MS,
} from './aws-ec2-build-target.js';
import { createAwsByocConfigurationCache } from './aws-build.js';

const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_OWNER_ID = '11111111-1111-4111-8111-111111111112';
const CREDENTIAL_ID = '44444444-4444-4444-8444-444444444444';
const OTHER_CREDENTIAL_ID = '44444444-4444-4444-8444-444444444445';
const AMI = 'ami-0123456789abcdef0';
const INSTALLATION = EC2_TEST_CONFIG.installation;

const REFERENCE: EnvironmentReference = {
  environmentId: 'environment-1',
  owner: { type: 'organization', id: OWNER_ID },
  configurationRevision: 1,
  repository: { platform: 'github', repoFullName: 'acme/widgets' },
};
const OTHER_OWNER_REFERENCE: EnvironmentReference = {
  ...REFERENCE,
  owner: { type: 'organization', id: OTHER_OWNER_ID },
};
const CONTEXT = { waitUntil: vi.fn() };

type Bundle = {
  secrets: Record<string, { value: string; version: number }>;
  stale?: boolean;
  fetchedAt?: string;
};

const DEFAULT_BUNDLE: Bundle = {
  secrets: {
    AWS_BYOC_CREDENTIALS: {
      value: JSON.stringify({
        accessKeyId: 'AKIABOOT0000000000',
        secretAccessKey: 'bootstrap',
      }),
      version: 1,
    },
    AWS_BYOC_KILO_ROLE_ARN: {
      value: 'arn:aws:iam::999999999999:role/kilo',
      version: 1,
    },
    AWS_EC2_HOST_AMI_IDS: { value: AMI, version: 1 },
  },
};

function bundleResponse(bundle: Bundle) {
  return {
    status: 'ok' as const,
    workload: 'cloud-agent-next',
    environment: 'production' as const,
    etag: '"0123456789abcdef"',
    stale: bundle.stale ?? false,
    fetchedAt: bundle.fetchedAt ?? '2026-12-04T00:00:00.000Z',
    secrets: bundle.secrets,
    missing: [],
  };
}

function bundleEnv(options: { bundle?: Bundle; byocIds?: string } = {}): {
  env: Env;
  reads: () => number;
} {
  const bundle = options.bundle ?? DEFAULT_BUNDLE;
  let reads = 0;
  const env = {
    BYOC_AWS_IDS: options.byocIds ?? `${OWNER_ID},${OTHER_OWNER_ID}`,
    ENVIRONMENT: 'production',
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    STS: {
      getBundle: async () => {
        reads++;
        return bundleResponse(bundle);
      },
    },
  };
  return { env: env as unknown as Env, reads: () => reads };
}

function connectionFor(
  credentialId = CREDENTIAL_ID,
  organizationId = OWNER_ID,
  setupStatus: 'pending' | 'building' | 'ready' | 'failed' = 'ready'
) {
  return {
    organizationId,
    credentialId,
    setupStatus,
    credentialsEncrypted: {},
  };
}

function output(key: string, value: string) {
  return `<member><OutputKey>${key}</OutputKey><OutputValue>${value}</OutputValue></member>`;
}

function stackXml(imageId: string) {
  const outputs = [
    output('Provider', 'aws-ec2'),
    output('TemplateVersion', '2'),
    output('InstallationId', INSTALLATION),
    output('ControllerRoleArn', EC2_TEST_CONFIG.roleArn),
    output('ArtifactBucket', EC2_TEST_CONFIG.bucket),
    output('PrivateSubnetId', EC2_TEST_CONFIG.subnetId),
    output('HostSecurityGroupId', EC2_TEST_CONFIG.securityGroupId),
    output('HostAmiId', imageId),
    output('LaunchTemplateId', EC2_TEST_CONFIG.launchTemplateId),
    output('LaunchTemplateVersion', '1'),
  ].join('');
  return `<DescribeStacksResponse xmlns="http://cloudformation.amazonaws.com/doc/2010-05-15/"><DescribeStacksResult><Stacks><member><StackId>${EC2_TEST_CONFIG.stackId}</StackId><StackName>test</StackName><StackStatus>CREATE_COMPLETE</StackStatus><Outputs>${outputs}</Outputs></member></Stacks></DescribeStacksResult></DescribeStacksResponse>`;
}

function installAwsFetch() {
  let stsCalls = 0;
  let describeCalls = 0;
  let describeFailures = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const request = input instanceof Request ? input : new Request(input);
      if (request.url.includes('sts.')) {
        stsCalls++;
        return new Response(
          `<AssumeRoleResponse><Credentials><AccessKeyId>${stsCalls % 2 === 1 ? 'ASIAKILO0000000000' : 'ASIACUSTOMER000000'}</AccessKeyId><SecretAccessKey>synthetic</SecretAccessKey><SessionToken>SyntheticToken</SessionToken><Expiration>${new Date(Date.now() + 3_600_000).toISOString()}</Expiration></Credentials></AssumeRoleResponse>`
        );
      }
      if (request.url.includes('cloudformation.')) {
        describeCalls++;
        if (describeFailures > 0) {
          describeFailures--;
          return new Response(null, { status: 500 });
        }
        return new Response(stackXml(AMI));
      }
      throw new Error(`Unexpected fetch: ${request.url}`);
    })
  );
  return {
    stsCalls: () => stsCalls,
    describeCalls: () => describeCalls,
    failDescribeCalls: (count: number) => {
      describeFailures = count;
    },
  };
}

function credentialId(index: number) {
  return `44444444-4444-4444-8444-${index.toString(16).padStart(12, '0')}`;
}

function expectedTarget(credentialIdValue = CREDENTIAL_ID) {
  return {
    ok: true as const,
    target: {
      provider: 'aws-ec2' as const,
      instance: 'aws-ec2-8g' as const,
      credentialId: credentialIdValue,
      baseImage: `aws-ec2-image:v1:${credentialIdValue}/${INSTALLATION}/${AMI}`,
    },
  };
}

beforeEach(() => {
  invalidateAwsEc2BuildTargetRuntimeCache();
  invalidateAwsKiloRoleCache();
  fetchConnection.mockReset().mockResolvedValue(connectionFor());
  decryptConnection.mockReset().mockResolvedValue(EC2_TEST_CONFIG);
});

afterEach(() => {
  invalidateAwsEc2BuildTargetRuntimeCache();
  invalidateAwsKiloRoleCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('awsEc2BuildTargetSchema', () => {
  const target = {
    provider: 'aws-ec2' as const,
    instance: 'aws-ec2-8g' as const,
    credentialId: CREDENTIAL_ID,
    baseImage: `aws-ec2-image:v1:${CREDENTIAL_ID}/${INSTALLATION}/${AMI}`,
  };

  it('accepts a matching base image', () => {
    expect(awsEc2BuildTargetSchema.safeParse(target).success).toBe(true);
  });

  it.each([
    ['credential mismatch', { ...target, credentialId: OTHER_CREDENTIAL_ID }],
    ['wrong version', { ...target, baseImage: target.baseImage.replace(':v1:', ':v2:') }],
    ['extra segment', { ...target, baseImage: `${target.baseImage}/${INSTALLATION}` }],
    [
      'non-UUID installation',
      { ...target, baseImage: `aws-ec2-image:v1:${CREDENTIAL_ID}/not-a-uuid/${AMI}` },
    ],
    [
      'invalid image id',
      { ...target, baseImage: `aws-ec2-image:v1:${CREDENTIAL_ID}/${INSTALLATION}/not-an-ami` },
    ],
  ])('rejects %s', (_name, candidate) => {
    expect(awsEc2BuildTargetSchema.safeParse(candidate).success).toBe(false);
  });
});

describe('resolveAwsEc2EnvironmentBuildTarget', () => {
  it('reuses the cached STS session and settled stack snapshot across resolutions', async () => {
    const aws = installAwsFetch();
    const { env } = bundleEnv();

    const first = await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT);
    expect(first).toEqual(expectedTarget());
    expect(aws.stsCalls()).toBe(2);
    expect(aws.describeCalls()).toBe(1);

    const second = await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT);
    expect(second).toEqual(first);
    expect(fetchConnection).toHaveBeenCalledTimes(2);
    expect(decryptConnection).toHaveBeenCalledTimes(2);
    expect(aws.stsCalls()).toBe(2);
    expect(aws.describeCalls()).toBe(1);
  });

  it('reuses a settled ready connection and decrypted configuration across active-build status reads', async () => {
    const aws = installAwsFetch();
    const { env } = bundleEnv();

    const first = await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
      cacheConnection: true,
    });
    expect(first).toEqual(expectedTarget());
    expect(fetchConnection).toHaveBeenCalledTimes(1);
    expect(decryptConnection).toHaveBeenCalledTimes(1);
    expect(aws.stsCalls()).toBe(2);
    expect(aws.describeCalls()).toBe(1);

    for (let poll = 0; poll < 5; poll += 1) {
      await expect(
        resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
          cacheConnection: true,
        })
      ).resolves.toEqual(expectedTarget());
    }
    expect(fetchConnection).toHaveBeenCalledTimes(1);
    expect(decryptConnection).toHaveBeenCalledTimes(1);
    expect(aws.stsCalls()).toBe(2);
    expect(aws.describeCalls()).toBe(1);
  });

  it('keeps build admission fresh while active status reads reuse the connection', async () => {
    const aws = installAwsFetch();
    const { env } = bundleEnv();

    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
      cacheConnection: true,
    });
    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT);
    expect(fetchConnection).toHaveBeenCalledTimes(2);
    expect(decryptConnection).toHaveBeenCalledTimes(2);

    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
      cacheConnection: true,
    });
    expect(fetchConnection).toHaveBeenCalledTimes(2);
    expect(decryptConnection).toHaveBeenCalledTimes(2);
    expect(aws.stsCalls()).toBe(2);
  });

  it('expires the cached connection after its short fixed TTL', async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    installAwsFetch();
    const { env } = bundleEnv();

    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
      cacheConnection: true,
    });
    expect(fetchConnection).toHaveBeenCalledTimes(1);
    expect(decryptConnection).toHaveBeenCalledTimes(1);

    now += CONNECTION_CACHE_TTL_MS - 1;
    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
      cacheConnection: true,
    });
    expect(fetchConnection).toHaveBeenCalledTimes(1);
    expect(decryptConnection).toHaveBeenCalledTimes(1);

    now += 1;
    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
      cacheConnection: true,
    });
    expect(fetchConnection).toHaveBeenCalledTimes(2);
    expect(decryptConnection).toHaveBeenCalledTimes(2);
  });

  it('isolates cached connections by owner and backend identity', async () => {
    installAwsFetch();
    const { env } = bundleEnv({ byocIds: '*' });
    fetchConnection.mockImplementation(async (_env, owner) =>
      connectionFor(CREDENTIAL_ID, owner.organizationId)
    );

    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
      cacheConnection: true,
    });
    await resolveAwsEc2EnvironmentBuildTarget(env, OTHER_OWNER_REFERENCE, CONTEXT, undefined, {
      cacheConnection: true,
    });
    expect(fetchConnection).toHaveBeenCalledTimes(2);
    expect(decryptConnection).toHaveBeenCalledTimes(2);

    const otherBackendEnv = { ...env, KILOCODE_BACKEND_BASE_URL: 'https://other.example' } as Env;
    await resolveAwsEc2EnvironmentBuildTarget(otherBackendEnv, REFERENCE, CONTEXT, undefined, {
      cacheConnection: true,
    });
    expect(fetchConnection).toHaveBeenCalledTimes(3);
    expect(decryptConnection).toHaveBeenCalledTimes(3);

    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
      cacheConnection: true,
    });
    expect(fetchConnection).toHaveBeenCalledTimes(3);
    expect(decryptConnection).toHaveBeenCalledTimes(3);
  });

  it('boundedly evicts least recently used cached connections', async () => {
    const now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    installAwsFetch();
    const { env } = bundleEnv({ byocIds: '*' });
    fetchConnection.mockImplementation(async (_env, owner) =>
      connectionFor(CREDENTIAL_ID, owner.organizationId)
    );

    const references = Array.from(
      { length: MAX_CONNECTION_CACHE_ENTRIES },
      (_, index) =>
        ({
          ...REFERENCE,
          environmentId: `environment-${index}`,
          owner: { type: 'organization' as const, id: credentialId(index + 1000) },
        }) satisfies EnvironmentReference
    );
    for (const reference of references) {
      await expect(
        resolveAwsEc2EnvironmentBuildTarget(env, reference, CONTEXT, undefined, {
          cacheConnection: true,
        })
      ).resolves.toMatchObject({ ok: true });
    }
    expect(fetchConnection).toHaveBeenCalledTimes(MAX_CONNECTION_CACHE_ENTRIES);
    expect(decryptConnection).toHaveBeenCalledTimes(MAX_CONNECTION_CACHE_ENTRIES);

    // Touch the first entry so the second becomes the least recently used.
    await resolveAwsEc2EnvironmentBuildTarget(env, references[0]!, CONTEXT, undefined, {
      cacheConnection: true,
    });
    expect(fetchConnection).toHaveBeenCalledTimes(MAX_CONNECTION_CACHE_ENTRIES);

    const extra = {
      ...REFERENCE,
      environmentId: 'environment-extra',
      owner: { type: 'organization' as const, id: credentialId(2000) },
    } satisfies EnvironmentReference;
    await resolveAwsEc2EnvironmentBuildTarget(env, extra, CONTEXT, undefined, {
      cacheConnection: true,
    });
    expect(fetchConnection).toHaveBeenCalledTimes(MAX_CONNECTION_CACHE_ENTRIES + 1);

    // The second entry was evicted; the touched first entry remained cached.
    await resolveAwsEc2EnvironmentBuildTarget(env, references[1]!, CONTEXT, undefined, {
      cacheConnection: true,
    });
    expect(fetchConnection).toHaveBeenCalledTimes(MAX_CONNECTION_CACHE_ENTRIES + 2);
    await resolveAwsEc2EnvironmentBuildTarget(env, references[0]!, CONTEXT, undefined, {
      cacheConnection: true,
    });
    expect(fetchConnection).toHaveBeenCalledTimes(MAX_CONNECTION_CACHE_ENTRIES + 2);
    expect(decryptConnection).toHaveBeenCalledTimes(MAX_CONNECTION_CACHE_ENTRIES + 2);
  });

  it('prefers a preloaded connection over the cached value and validates it', async () => {
    installAwsFetch();
    const { env } = bundleEnv();

    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
      cacheConnection: true,
    });
    expect(fetchConnection).toHaveBeenCalledTimes(1);
    expect(decryptConnection).toHaveBeenCalledTimes(1);

    const preloaded = connectionFor(OTHER_CREDENTIAL_ID, OWNER_ID);
    decryptConnection.mockResolvedValueOnce(EC2_TEST_CONFIG);
    await expect(
      resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, preloaded, {
        cacheConnection: true,
      })
    ).resolves.toEqual(expectedTarget(OTHER_CREDENTIAL_ID));
    expect(fetchConnection).toHaveBeenCalledTimes(1);
    expect(decryptConnection).toHaveBeenCalledTimes(2);
    expect(decryptConnection).toHaveBeenLastCalledWith(
      env,
      { organizationId: OWNER_ID, credentialId: OTHER_CREDENTIAL_ID },
      preloaded
    );

    // The observed credential change invalidated the cached connection.
    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
      cacheConnection: true,
    });
    expect(fetchConnection).toHaveBeenCalledTimes(2);

    const pending = connectionFor(CREDENTIAL_ID, OWNER_ID, 'pending');
    await expect(
      resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, pending, {
        cacheConnection: true,
      })
    ).resolves.toEqual({
      ok: false,
      provider: 'aws-ec2',
      reason: 'AWS compute setup is not ready',
    });
    expect(fetchConnection).toHaveBeenCalledTimes(2);
  });

  it('invalidates a cached ready connection when a fresh lookup reports a different credential not ready', async () => {
    const aws = installAwsFetch();
    const { env } = bundleEnv();

    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
      cacheConnection: true,
    });
    expect(fetchConnection).toHaveBeenCalledTimes(1);
    expect(aws.stsCalls()).toBe(2);

    fetchConnection.mockResolvedValueOnce(connectionFor(OTHER_CREDENTIAL_ID, OWNER_ID, 'pending'));
    await expect(resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT)).resolves.toEqual({
      ok: false,
      provider: 'aws-ec2',
      reason: 'AWS compute setup is not ready',
    });

    await expect(
      resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
        cacheConnection: true,
      })
    ).resolves.toEqual(expectedTarget());
    expect(fetchConnection).toHaveBeenCalledTimes(3);
    expect(decryptConnection).toHaveBeenCalledTimes(2);
    // The Hop-1 Kilo role session is tenant-neutral and cached outside the per-owner runtime
    // access cache; only the invalidated per-credential Hop-2 assumption is repeated.
    expect(aws.stsCalls()).toBe(3);
  });

  it('does not let a superseded resolution invalidate a newer cached connection', async () => {
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    let calls = 0;
    fetchConnection.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
        return connectionFor(CREDENTIAL_ID, OWNER_ID);
      }
      return connectionFor(OTHER_CREDENTIAL_ID, OWNER_ID);
    });
    installAwsFetch();
    const { env } = bundleEnv();

    const first = resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
      cacheConnection: true,
    });
    await firstStarted.promise;
    await expect(
      resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
        cacheConnection: true,
      })
    ).resolves.toEqual(expectedTarget(OTHER_CREDENTIAL_ID));

    releaseFirst.resolve();
    await expect(first).resolves.toEqual(expectedTarget(CREDENTIAL_ID));

    await expect(
      resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
        cacheConnection: true,
      })
    ).resolves.toEqual(expectedTarget(OTHER_CREDENTIAL_ID));
    expect(fetchConnection).toHaveBeenCalledTimes(2);
    expect(decryptConnection).toHaveBeenCalledTimes(2);
  });

  it('does not share in-flight connection resolutions or cache failures', async () => {
    const gate = Promise.withResolvers<void>();
    const fetchStarted = Promise.withResolvers<void>();
    let holdFirst = true;
    fetchConnection.mockImplementation(async () => {
      if (holdFirst) {
        holdFirst = false;
        fetchStarted.resolve();
        await gate.promise;
      }
      return connectionFor();
    });
    installAwsFetch();
    const { env } = bundleEnv();

    const first = resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
      cacheConnection: true,
    });
    await fetchStarted.promise;
    const second = resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
      cacheConnection: true,
    });
    gate.resolve();
    await expect(Promise.all([first, second])).resolves.toEqual([
      expectedTarget(),
      expectedTarget(),
    ]);
    expect(fetchConnection).toHaveBeenCalledTimes(2);
    expect(decryptConnection).toHaveBeenCalledTimes(2);

    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
      cacheConnection: true,
    });
    expect(fetchConnection).toHaveBeenCalledTimes(2);
    expect(decryptConnection).toHaveBeenCalledTimes(2);

    fetchConnection.mockRejectedValueOnce(new Error('connection lookup failed'));
    invalidateAwsEc2BuildTargetRuntimeCache();
    await expect(
      resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
        cacheConnection: true,
      })
    ).rejects.toThrow('connection lookup failed');
    await expect(
      resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
        cacheConnection: true,
      })
    ).resolves.toEqual(expectedTarget());
    expect(fetchConnection).toHaveBeenCalledTimes(4);
    expect(decryptConnection).toHaveBeenCalledTimes(3);
  });

  it('does not let an older in-flight resolution repopulate an invalidated cache entry', async () => {
    const gate = Promise.withResolvers<void>();
    const fetchStarted = Promise.withResolvers<void>();
    fetchConnection.mockImplementation(async () => {
      fetchStarted.resolve();
      await gate.promise;
      return connectionFor();
    });
    installAwsFetch();
    const { env } = bundleEnv();

    const pending = resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
      cacheConnection: true,
    });
    await fetchStarted.promise;
    invalidateAwsEc2BuildTargetRuntimeCache({ owner: { organizationId: OWNER_ID } });
    gate.resolve();
    await expect(pending).resolves.toEqual(expectedTarget());
    expect(decryptConnection).toHaveBeenCalledTimes(1);

    fetchConnection.mockResolvedValue(connectionFor());
    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
      cacheConnection: true,
    });
    expect(fetchConnection).toHaveBeenCalledTimes(2);
    expect(decryptConnection).toHaveBeenCalledTimes(2);
  });

  it('does not reuse runtime access cached by a resolution that outlived its invalidation epoch', async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const gate = Promise.withResolvers<void>();
    const fetchStarted = Promise.withResolvers<void>();
    fetchConnection.mockImplementationOnce(async () => {
      fetchStarted.resolve();
      await gate.promise;
      return connectionFor();
    });
    const aws = installAwsFetch();
    const { env } = bundleEnv();

    const pending = resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
      cacheConnection: true,
    });
    await fetchStarted.promise;
    invalidateAwsEc2BuildTargetRuntimeCache({ owner: { organizationId: OWNER_ID } });
    now += 15_000;
    gate.resolve();
    await expect(pending).resolves.toEqual(expectedTarget());

    await expect(
      resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
        cacheConnection: true,
      })
    ).resolves.toEqual(expectedTarget());
    expect(aws.stsCalls()).toBe(3);
  });

  it('invalidates cached connection data on observed change and runtime failure', async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const aws = installAwsFetch();
    const { env } = bundleEnv();

    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
      cacheConnection: true,
    });
    expect(aws.describeCalls()).toBe(1);

    aws.failDescribeCalls(1);
    now += 15_001;
    await expect(
      resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
        cacheConnection: true,
      })
    ).resolves.toMatchObject({ ok: false, provider: 'aws-ec2' });
    expect(aws.describeCalls()).toBe(2);

    await expect(
      resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
        cacheConnection: true,
      })
    ).resolves.toEqual(expectedTarget());
    expect(fetchConnection).toHaveBeenCalledTimes(3);
    expect(decryptConnection).toHaveBeenCalledTimes(3);
    expect(aws.describeCalls()).toBe(3);

    fetchConnection.mockResolvedValueOnce(connectionFor(OTHER_CREDENTIAL_ID, OWNER_ID));
    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT);
    expect(fetchConnection).toHaveBeenCalledTimes(4);
    expect(decryptConnection).toHaveBeenCalledTimes(4);

    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
      cacheConnection: true,
    });
    expect(fetchConnection).toHaveBeenCalledTimes(5);
    expect(decryptConnection).toHaveBeenCalledTimes(5);
  });

  it('invalidates cached connection data when enrollment is lost', async () => {
    installAwsFetch();
    const { env } = bundleEnv();

    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
      cacheConnection: true,
    });
    expect(fetchConnection).toHaveBeenCalledTimes(1);
    expect(decryptConnection).toHaveBeenCalledTimes(1);

    const unenrolled = { ...env, BYOC_AWS_IDS: OTHER_OWNER_ID } as Env;
    await expect(
      resolveAwsEc2EnvironmentBuildTarget(unenrolled, REFERENCE, CONTEXT, undefined, {
        cacheConnection: true,
      })
    ).resolves.toEqual({
      ok: false,
      provider: 'aws-ec2',
      reason: 'AWS compute setup is not ready',
    });

    await expect(
      resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
        cacheConnection: true,
      })
    ).resolves.toEqual(expectedTarget());
    expect(fetchConnection).toHaveBeenCalledTimes(2);
    expect(decryptConnection).toHaveBeenCalledTimes(2);
  });

  it('clears cached connection and runtime access when the admission configuration cache invalidates', async () => {
    const aws = installAwsFetch();
    const { env } = bundleEnv();

    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
      cacheConnection: true,
    });
    expect(fetchConnection).toHaveBeenCalledTimes(1);
    expect(decryptConnection).toHaveBeenCalledTimes(1);
    expect(aws.stsCalls()).toBe(2);

    const cache = createAwsByocConfigurationCache({
      now: () => 0,
      resolve: async () => EC2_TEST_CONFIG,
    });
    cache.invalidate({ organizationId: OWNER_ID, credentialId: CREDENTIAL_ID });

    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
      cacheConnection: true,
    });
    expect(fetchConnection).toHaveBeenCalledTimes(2);
    expect(decryptConnection).toHaveBeenCalledTimes(2);
    expect(aws.stsCalls()).toBe(3);
  });

  it('invalidates cached connection data when a fresh decryption fails', async () => {
    installAwsFetch();
    const { env } = bundleEnv();

    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
      cacheConnection: true,
    });
    expect(fetchConnection).toHaveBeenCalledTimes(1);
    expect(decryptConnection).toHaveBeenCalledTimes(1);

    decryptConnection.mockRejectedValueOnce(new ByocAwsProviderError('byoc_aws_not_ready'));
    await expect(resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT)).resolves.toEqual({
      ok: false,
      provider: 'aws-ec2',
      reason: 'AWS compute setup is not ready',
    });
    expect(fetchConnection).toHaveBeenCalledTimes(2);
    expect(decryptConnection).toHaveBeenCalledTimes(2);

    await expect(
      resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
        cacheConnection: true,
      })
    ).resolves.toEqual(expectedTarget());
    expect(fetchConnection).toHaveBeenCalledTimes(3);
    expect(decryptConnection).toHaveBeenCalledTimes(3);
  });

  it('invalidates admission configuration when a fresh decryption fails without a cached connection', async () => {
    installAwsFetch();
    const { env } = bundleEnv();
    const configurationResolve = vi.fn(async () => EC2_TEST_CONFIG);
    const cache = createAwsByocConfigurationCache({
      now: () => 0,
      resolve: configurationResolve,
    });
    const source = { organizationId: OWNER_ID, credentialId: CREDENTIAL_ID };

    await cache.resolve(source);
    expect(configurationResolve).toHaveBeenCalledTimes(1);

    decryptConnection.mockRejectedValueOnce(new ByocAwsProviderError('byoc_aws_not_ready'));
    await expect(
      resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT, undefined, {
        cacheConnection: true,
      })
    ).resolves.toEqual({
      ok: false,
      provider: 'aws-ec2',
      reason: 'AWS compute setup is not ready',
    });

    await cache.resolve(source);
    expect(configurationResolve).toHaveBeenCalledTimes(2);
  });

  it('does not share in-flight STS or stack I/O between concurrent resolutions', async () => {
    const gate = Promise.withResolvers<void>();
    const firstStsStarted = Promise.withResolvers<void>();
    let stsCalls = 0;
    let describeCalls = 0;
    let holdFirst = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const request = input instanceof Request ? input : new Request(input);
        if (request.url.includes('sts.')) {
          stsCalls++;
          if (holdFirst) {
            holdFirst = false;
            firstStsStarted.resolve();
            await gate.promise;
          }
          return new Response(
            `<AssumeRoleResponse><Credentials><AccessKeyId>${stsCalls % 2 === 1 ? 'ASIAKILO0000000000' : 'ASIACUSTOMER000000'}</AccessKeyId><SecretAccessKey>synthetic</SecretAccessKey><SessionToken>SyntheticToken</SessionToken><Expiration>${new Date(Date.now() + 3_600_000).toISOString()}</Expiration></Credentials></AssumeRoleResponse>`
          );
        }
        if (request.url.includes('cloudformation.')) {
          describeCalls++;
          return new Response(stackXml(AMI));
        }
        throw new Error(`Unexpected fetch: ${request.url}`);
      })
    );
    const { env } = bundleEnv();
    const otherContext = { waitUntil: vi.fn() };
    const first = resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT);
    await firstStsStarted.promise;
    const second = resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, otherContext);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Requests run in isolated I/O contexts, so the second resolution must perform its own AWS
      // calls instead of awaiting the first request's in-flight STS AssumeRole promise.
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('second resolution awaited the first request in-flight I/O')),
          2_000
        );
      });
      await expect(Promise.race([second, timeout])).resolves.toEqual(expectedTarget());
    } finally {
      clearTimeout(timer);
      gate.resolve();
    }
    await expect(first).resolves.toEqual(expectedTarget());
    expect(stsCalls).toBe(4);
    expect(describeCalls).toBe(2);
  });

  it('does not share in-flight stack reads between concurrent resolutions', async () => {
    const gate = Promise.withResolvers<void>();
    const firstStackStarted = Promise.withResolvers<void>();
    let stsCalls = 0;
    let describeCalls = 0;
    let holdFirst = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const request = input instanceof Request ? input : new Request(input);
        if (request.url.includes('sts.')) {
          stsCalls++;
          return new Response(
            `<AssumeRoleResponse><Credentials><AccessKeyId>${stsCalls % 2 === 1 ? 'ASIAKILO0000000000' : 'ASIACUSTOMER000000'}</AccessKeyId><SecretAccessKey>synthetic</SecretAccessKey><SessionToken>SyntheticToken</SessionToken><Expiration>${new Date(Date.now() + 3_600_000).toISOString()}</Expiration></Credentials></AssumeRoleResponse>`
          );
        }
        if (request.url.includes('cloudformation.')) {
          describeCalls++;
          if (holdFirst) {
            holdFirst = false;
            firstStackStarted.resolve();
            await gate.promise;
          }
          return new Response(stackXml(AMI));
        }
        throw new Error(`Unexpected fetch: ${request.url}`);
      })
    );
    const { env } = bundleEnv();
    const otherContext = { waitUntil: vi.fn() };
    const first = resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT);
    await firstStackStarted.promise;
    const second = resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, otherContext);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Requests run in isolated I/O contexts, so the second resolution must perform its own
      // stack read instead of awaiting the first request's in-flight DescribeStacks promise.
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('second resolution awaited the first request stack read')),
          2_000
        );
      });
      await expect(Promise.race([second, timeout])).resolves.toEqual(expectedTarget());
    } finally {
      clearTimeout(timer);
      gate.resolve();
    }
    await expect(first).resolves.toEqual(expectedTarget());
    // The settled role session is reused; only the in-flight stack read is not shared.
    expect(stsCalls).toBe(2);
    expect(describeCalls).toBe(2);
  });

  it('refreshes the stack snapshot after its TTL while reusing the role session', async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const aws = installAwsFetch();
    const { env } = bundleEnv();

    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT);
    expect(aws.stsCalls()).toBe(2);
    expect(aws.describeCalls()).toBe(1);

    now += 15_001;
    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT);
    expect(aws.stsCalls()).toBe(2);
    expect(aws.describeCalls()).toBe(2);
  });

  it('expires the cached runtime access after its fixed outer TTL', async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const aws = installAwsFetch();
    const { env } = bundleEnv();

    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT);
    expect(aws.stsCalls()).toBe(2);
    expect(aws.describeCalls()).toBe(1);

    now += RUNTIME_ACCESS_CACHE_TTL_MS + 1;
    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT);
    expect(aws.stsCalls()).toBe(4);
    expect(aws.describeCalls()).toBe(2);
  });

  it('isolates cached runtime access by owner and credential', async () => {
    const aws = installAwsFetch();
    const { env } = bundleEnv();
    fetchConnection.mockImplementation(async (_env, owner) =>
      connectionFor(CREDENTIAL_ID, owner.organizationId)
    );

    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT);
    expect(aws.stsCalls()).toBe(2);
    expect(aws.describeCalls()).toBe(1);

    await resolveAwsEc2EnvironmentBuildTarget(env, OTHER_OWNER_REFERENCE, CONTEXT);
    // The tenant-neutral Hop-1 Kilo role session was cached by the first resolution.
    expect(aws.stsCalls()).toBe(3);
    expect(aws.describeCalls()).toBe(2);

    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT);
    await resolveAwsEc2EnvironmentBuildTarget(env, OTHER_OWNER_REFERENCE, CONTEXT);
    expect(aws.stsCalls()).toBe(3);
    expect(aws.describeCalls()).toBe(2);

    fetchConnection.mockResolvedValue(connectionFor(OTHER_CREDENTIAL_ID, OWNER_ID));
    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT);
    expect(aws.stsCalls()).toBe(4);
    expect(aws.describeCalls()).toBe(3);
  });

  it('invalidates scoped entries explicitly and boundedly evicts least recently used entries', async () => {
    const now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const aws = installAwsFetch();
    const { env } = bundleEnv();

    const ids = Array.from({ length: MAX_RUNTIME_ACCESS_CACHE_ENTRIES }, (_, index) =>
      credentialId(index)
    );
    for (const id of ids) {
      fetchConnection.mockResolvedValueOnce(connectionFor(id, OWNER_ID));
      await expect(resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT)).resolves.toEqual(
        expectedTarget(id)
      );
    }
    // One Hop-1 Kilo role assumption serves every credential; each credential adds one Hop-2.
    expect(aws.stsCalls()).toBe(MAX_RUNTIME_ACCESS_CACHE_ENTRIES + 1);
    expect(aws.describeCalls()).toBe(MAX_RUNTIME_ACCESS_CACHE_ENTRIES);

    // Touch the first entry so the second becomes the least recently used.
    fetchConnection.mockResolvedValueOnce(connectionFor(ids[0], OWNER_ID));
    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT);
    expect(aws.stsCalls()).toBe(MAX_RUNTIME_ACCESS_CACHE_ENTRIES + 1);

    fetchConnection.mockResolvedValueOnce(connectionFor(credentialId(65), OWNER_ID));
    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT);
    expect(aws.stsCalls()).toBe(MAX_RUNTIME_ACCESS_CACHE_ENTRIES + 2);
    expect(aws.describeCalls()).toBe(MAX_RUNTIME_ACCESS_CACHE_ENTRIES + 1);

    // The second entry was evicted; the touched first entry remained cached.
    fetchConnection.mockResolvedValueOnce(connectionFor(ids[1], OWNER_ID));
    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT);
    expect(aws.stsCalls()).toBe(MAX_RUNTIME_ACCESS_CACHE_ENTRIES + 3);
    expect(aws.describeCalls()).toBe(MAX_RUNTIME_ACCESS_CACHE_ENTRIES + 2);

    fetchConnection.mockResolvedValueOnce(connectionFor(ids[0], OWNER_ID));
    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT);
    expect(aws.stsCalls()).toBe(MAX_RUNTIME_ACCESS_CACHE_ENTRIES + 3);
    expect(aws.describeCalls()).toBe(MAX_RUNTIME_ACCESS_CACHE_ENTRIES + 2);

    invalidateAwsEc2BuildTargetRuntimeCache({
      owner: { organizationId: OWNER_ID },
      credentialId: ids[0],
    });
    fetchConnection.mockResolvedValueOnce(connectionFor(ids[0], OWNER_ID));
    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT);
    expect(aws.stsCalls()).toBe(MAX_RUNTIME_ACCESS_CACHE_ENTRIES + 4);
    expect(aws.describeCalls()).toBe(MAX_RUNTIME_ACCESS_CACHE_ENTRIES + 3);
  });

  it('evicts a cached runtime access when the connection lookup fails', async () => {
    const aws = installAwsFetch();
    const { env } = bundleEnv();

    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT);
    expect(aws.stsCalls()).toBe(2);
    expect(aws.describeCalls()).toBe(1);

    fetchConnection.mockRejectedValueOnce(new Error('connection revoked'));
    await expect(resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT)).rejects.toThrow(
      'connection revoked'
    );

    await expect(resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT)).resolves.toEqual(
      expectedTarget()
    );
    expect(aws.stsCalls()).toBe(3);
    expect(aws.describeCalls()).toBe(2);
  });

  it('evicts a cached runtime access when the connection is no longer ready', async () => {
    const aws = installAwsFetch();
    const { env } = bundleEnv();

    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT);
    expect(aws.stsCalls()).toBe(2);

    fetchConnection.mockResolvedValue(connectionFor(CREDENTIAL_ID, OWNER_ID, 'failed'));
    await expect(
      resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT)
    ).resolves.toMatchObject({ ok: false, provider: 'aws-ec2' });

    fetchConnection.mockResolvedValue(connectionFor(CREDENTIAL_ID, OWNER_ID));
    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT);
    expect(aws.stsCalls()).toBe(3);
    expect(aws.describeCalls()).toBe(2);
  });

  it('evicts a cached runtime access when decryption fails', async () => {
    const aws = installAwsFetch();
    const { env } = bundleEnv();

    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT);
    expect(aws.stsCalls()).toBe(2);

    decryptConnection.mockRejectedValueOnce(new ByocAwsProviderError('byoc_aws_not_ready'));
    await expect(
      resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT)
    ).resolves.toMatchObject({ ok: false, provider: 'aws-ec2' });

    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT);
    expect(aws.stsCalls()).toBe(3);
    expect(aws.describeCalls()).toBe(2);
  });

  it('evicts on a live stack read failure without caching the failure', async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const aws = installAwsFetch();
    const { env } = bundleEnv();

    await resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT);
    expect(aws.stsCalls()).toBe(2);
    expect(aws.describeCalls()).toBe(1);

    now += 15_001;
    aws.failDescribeCalls(1);
    await expect(
      resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT)
    ).resolves.toMatchObject({ ok: false, provider: 'aws-ec2' });
    expect(aws.stsCalls()).toBe(2);
    expect(aws.describeCalls()).toBe(2);

    await expect(resolveAwsEc2EnvironmentBuildTarget(env, REFERENCE, CONTEXT)).resolves.toEqual(
      expectedTarget()
    );
    expect(aws.stsCalls()).toBe(3);
    expect(aws.describeCalls()).toBe(3);
  });
});
