import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../types.js';
import type { CloudAgentNextSecretsEnv } from '../secrets.js';
import { EC2_TEST_CONFIG } from '../../test/fixtures/aws-ec2.js';
import {
  assumeAwsKiloRole,
  assumeAwsKiloRoleFrom,
  awsAccountAccess,
  invalidateAwsKiloRoleCache,
  KILO_ROLE_CACHE_TTL_MS,
  KILO_ROLE_REFRESH_MARGIN_MS,
  MAX_KILO_ROLE_CACHE_ENTRIES,
  readAwsBootstrapSnapshot,
  type AwsBootstrapConfiguration,
} from './aws-account-access.js';
import { createAwsEc2RuntimeAccess } from './aws-ec2-runtime.js';
import { createAwsRoleSessionCache } from './aws-runtime-access.js';

afterEach(() => {
  invalidateAwsKiloRoleCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
describe('shared AWS account transport', () => {
  it('uses Kilo then customer role credentials', async () => {
    const env = {
      AWS_BYOC_CREDENTIALS: JSON.stringify({
        accessKeyId: 'AKIABOOT0000000000',
        secretAccessKey: 'bootstrap',
      }),
      AWS_BYOC_KILO_ROLE_ARN: 'arn:aws:iam::999999999999:role/kilo',
    } as Env;
    let assumptions = 0;
    const fetcher = vi.fn(async (request: Request) => {
      if (request.url.includes('sts.')) {
        const input = new URLSearchParams(await request.text());
        assumptions++;
        expect(input.get('RoleArn')).toBe(
          assumptions === 1 ? env.AWS_BYOC_KILO_ROLE_ARN : EC2_TEST_CONFIG.roleArn
        );
        expect(input.get('ExternalId')).toBe(assumptions === 1 ? null : EC2_TEST_CONFIG.externalId);
        expect(request.headers.get('authorization')).toContain(
          assumptions === 1 ? 'AKIABOOT0000000000' : 'ASIAKILO0000000000'
        );
        return new Response(
          `<AssumeRoleResponse><Credentials><AccessKeyId>${assumptions === 1 ? 'ASIAKILO0000000000' : 'ASIACUSTOMER000000'}</AccessKeyId><SecretAccessKey>synthetic</SecretAccessKey><SessionToken>SyntheticToken</SessionToken><Expiration>${new Date(Date.now() + 3_600_000).toISOString()}</Expiration></Credentials></AssumeRoleResponse>`
        );
      }
      expect(request.headers.get('authorization')).toContain('ASIACUSTOMER000000');
      expect(request.url).toContain('customer-artifacts.s3.us-east-1.amazonaws.com/kilo/launch/');
      return new Response(null);
    });
    vi.stubGlobal('fetch', fetcher);
    const access = await createAwsEc2RuntimeAccess(env)(EC2_TEST_CONFIG);
    expect(access).not.toHaveProperty('credentials');
    await access.objects.putLaunch(
      'kilo/launch/arn:aws:ec2:us-east-1:123456789012:instance/i-0123456789abcdef0/11111111-1111-4111-8111-111111111111.json',
      '{}'
    );
    expect(assumptions).toBe(2);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it('preserves forbidden role errors without exposing AWS bodies', async () => {
    vi.stubGlobal('fetch', async () => new Response('sensitive body', { status: 403 }));
    const env = {
      AWS_BYOC_CREDENTIALS: JSON.stringify({
        accessKeyId: 'AKIABOOT0000000000',
        secretAccessKey: 'bootstrap',
      }),
      AWS_BYOC_KILO_ROLE_ARN: 'arn:aws:iam::999999999999:role/kilo',
    } as Env;
    await expect(createAwsEc2RuntimeAccess(env)(EC2_TEST_CONFIG)).rejects.toThrow(
      'byoc_aws_forbidden'
    );
  });
});
describe('AWS BYOC configuration in the STS bundle', () => {
  const bootstrap = {
    value: JSON.stringify({ accessKeyId: 'AKIABOOT0000000000', secretAccessKey: 'bootstrap' }),
    version: 1,
  };
  const roleArn = { value: 'arn:aws:iam::999999999999:role/kilo', version: 1 };

  /** One bundle version: each binding object stands for the copy an isolate fetches. */
  type Bundle = {
    secrets: Record<string, { value: string; version: number }>;
    stale?: boolean;
    fetchedAt?: string;
  };
  const bundleResponse = (bundle: Bundle) => ({
    status: 'ok' as const,
    workload: 'cloud-agent-next',
    environment: 'production' as const,
    etag: '"0123456789abcdef"',
    stale: bundle.stale ?? false,
    fetchedAt: bundle.fetchedAt ?? '2026-12-04T00:00:00.000Z',
    secrets: bundle.secrets,
    missing: [],
  });
  const binding = (bundle: Bundle | 'unreachable') => ({
    getBundle: async () => {
      if (bundle === 'unreachable') throw new Error('STS is unreachable');
      return bundleResponse(bundle);
    },
  });

  const assumeRoleResponse = (call: number) =>
    new Response(
      `<AssumeRoleResponse><Credentials><AccessKeyId>${call % 2 === 1 ? 'ASIAKILO0000000000' : 'ASIACUSTOMER000000'}</AccessKeyId><SecretAccessKey>synthetic</SecretAccessKey><SessionToken>SyntheticToken</SessionToken><Expiration>${new Date(Date.now() + 3_600_000).toISOString()}</Expiration></Credentials></AssumeRoleResponse>`
    );

  /** A production env whose current bundle version the test publishes, as a fresh isolate would. */
  const bundleEnv = (bundle: Bundle) => {
    const env: CloudAgentNextSecretsEnv = {
      ENVIRONMENT: 'production',
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
      STS: binding(bundle),
    };
    return { env, publish: (next: Bundle | 'unreachable') => void (env.STS = binding(next)) };
  };

  /** Serves the two assume-role hops and counts them. */
  const assumeFetcher = () => {
    let assumptions = 0;
    const fetcher = vi.fn(async () => {
      assumptions++;
      return assumeRoleResponse(assumptions);
    });
    return { fetcher, assumptions: () => assumptions };
  };

  const ami = { value: 'ami-0123456789abcdef0', version: 1 };

  it('assumes the Kilo role with the bundle credentials alone', async () => {
    const { env } = bundleEnv({
      secrets: { AWS_BYOC_CREDENTIALS: bootstrap, AWS_BYOC_KILO_ROLE_ARN: roleArn },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) => {
        expect(request.headers.get('authorization')).toContain('AKIABOOT0000000000');
        return new Response(
          `<AssumeRoleResponse><Credentials><AccessKeyId>ASIAKILO0000000000</AccessKeyId><SecretAccessKey>synthetic</SecretAccessKey><SessionToken>SyntheticToken</SessionToken><Expiration>${new Date(Date.now() + 3_600_000).toISOString()}</Expiration></Credentials></AssumeRoleResponse>`
        );
      })
    );

    const credentials = await assumeAwsKiloRole(env);

    expect(credentials.accessKeyId).toBe('ASIAKILO0000000000');
  });

  it('fails closed when the bundle does not grant the bootstrap principal', async () => {
    const { env } = bundleEnv({ secrets: { AWS_BYOC_KILO_ROLE_ARN: roleArn } });
    const fetcher = vi.fn(async () => new Response(null, { status: 500 }));
    await expect(assumeAwsKiloRole(env, undefined, fetcher)).rejects.toThrow('byoc_aws_not_ready');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('reports a malformed Kilo role ARN as not ready without calling AWS', async () => {
    const { env } = bundleEnv({
      secrets: {
        AWS_BYOC_CREDENTIALS: bootstrap,
        AWS_BYOC_KILO_ROLE_ARN: { value: 'arn:aws:iam::role/kilo', version: 1 },
      },
    });
    const fetcher = vi.fn(async () => new Response(null, { status: 500 }));
    await expect(assumeAwsKiloRole(env, undefined, fetcher)).rejects.toMatchObject({
      name: 'ByocAwsProviderError',
      reason: 'byoc_aws_not_ready',
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('mints a new customer session when the bootstrap principal changes, and refuses a removed one', async () => {
    const { env, publish } = bundleEnv({
      secrets: { AWS_BYOC_CREDENTIALS: bootstrap, AWS_BYOC_KILO_ROLE_ARN: roleArn },
    });
    const { fetcher, assumptions } = assumeFetcher();
    vi.stubGlobal('fetch', fetcher);
    const runtime = createAwsEc2RuntimeAccess(env as unknown as Env);

    await runtime(EC2_TEST_CONFIG);
    expect(assumptions()).toBe(2);
    await runtime(EC2_TEST_CONFIG);
    expect(assumptions()).toBe(2);

    publish({
      secrets: {
        AWS_BYOC_CREDENTIALS: {
          value: JSON.stringify({ accessKeyId: 'AKIABOOT1111111111', secretAccessKey: 'rotated' }),
          version: 1,
        },
        AWS_BYOC_KILO_ROLE_ARN: roleArn,
      },
    });
    await runtime(EC2_TEST_CONFIG);
    expect(assumptions()).toBe(4);

    publish({
      secrets: {
        AWS_BYOC_CREDENTIALS: bootstrap,
        AWS_BYOC_KILO_ROLE_ARN: { value: 'arn:aws:iam::999999999999:role/kilo-v2', version: 1 },
      },
    });
    await runtime(EC2_TEST_CONFIG);
    expect(assumptions()).toBe(6);

    publish({ secrets: { AWS_BYOC_KILO_ROLE_ARN: roleArn } });
    await expect(runtime(EC2_TEST_CONFIG)).rejects.toMatchObject({
      name: 'ByocAwsProviderError',
      reason: 'byoc_aws_not_ready',
    });
    expect(assumptions()).toBe(6);
  });

  it('fails a launch with not ready when the bundle holds no approved host images', async () => {
    const { env } = bundleEnv({
      secrets: { AWS_BYOC_CREDENTIALS: bootstrap, AWS_BYOC_KILO_ROLE_ARN: roleArn },
    });
    const { fetcher } = assumeFetcher();
    vi.stubGlobal('fetch', fetcher);

    const access = await createAwsEc2RuntimeAccess(env as unknown as Env)(EC2_TEST_CONFIG);

    await expect(access.verifyLaunch()).rejects.toMatchObject({
      name: 'ByocAwsProviderError',
      reason: 'byoc_aws_not_ready',
    });
  });

  it('mints the customer session from the exact bootstrap snapshot that keyed it', async () => {
    const roleArnV2 = { value: 'arn:aws:iam::999999999999:role/kilo-v2', version: 1 };
    const first = {
      secrets: { AWS_BYOC_CREDENTIALS: bootstrap, AWS_BYOC_KILO_ROLE_ARN: roleArn },
    };
    const second = {
      secrets: { AWS_BYOC_CREDENTIALS: bootstrap, AWS_BYOC_KILO_ROLE_ARN: roleArnV2 },
    };
    let reads = 0;
    const served = [first, second];
    const env: CloudAgentNextSecretsEnv = {
      ENVIRONMENT: 'production',
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
      // Every read is a fresh client, so the next read after the key would already answer
      // another bundle version: a second read on the miss assumes a snapshot other than the key.
      get STS() {
        const bundle = served[Math.min(reads, served.length - 1)] ?? first;
        return {
          getBundle: async () => {
            reads++;
            return bundleResponse(bundle);
          },
        };
      },
    };
    const roleArns: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) => {
        roleArns.push(new URLSearchParams(await request.text()).get('RoleArn') ?? '');
        return assumeRoleResponse(roleArns.length);
      })
    );
    const runtime = createAwsEc2RuntimeAccess(env as unknown as Env);

    await runtime(EC2_TEST_CONFIG);

    expect(reads).toBe(1);
    expect(roleArns).toEqual([roleArn.value, EC2_TEST_CONFIG.roleArn]);

    await runtime(EC2_TEST_CONFIG);

    expect(reads).toBe(2);
    expect(roleArns).toEqual([
      roleArn.value,
      EC2_TEST_CONFIG.roleArn,
      roleArnV2.value,
      EC2_TEST_CONFIG.roleArn,
    ]);
  });

  it('keeps a transient bootstrap read retryable', async () => {
    const { env, publish } = bundleEnv({
      secrets: { AWS_BYOC_CREDENTIALS: bootstrap, AWS_BYOC_KILO_ROLE_ARN: roleArn },
    });
    const { fetcher } = assumeFetcher();
    vi.stubGlobal('fetch', fetcher);
    const runtime = createAwsEc2RuntimeAccess(env as unknown as Env);
    await runtime(EC2_TEST_CONFIG);

    // A bundle past the stale limit from a fresh client answers `unavailable`: the reader must
    // leave that retryable instead of reporting a permanent not-ready.
    publish({
      secrets: { AWS_BYOC_CREDENTIALS: bootstrap, AWS_BYOC_KILO_ROLE_ARN: roleArn },
      stale: true,
      fetchedAt: '2020-01-01T00:00:00.000Z',
    });

    await expect(runtime(EC2_TEST_CONFIG)).rejects.toMatchObject({
      name: 'SecretUnavailableError',
      retryable: true,
    });
  });

  it('keeps a transient bundle outage retryable at launch', async () => {
    const { env, publish } = bundleEnv({
      secrets: { AWS_BYOC_CREDENTIALS: bootstrap, AWS_BYOC_KILO_ROLE_ARN: roleArn },
    });
    const { fetcher } = assumeFetcher();
    vi.stubGlobal('fetch', fetcher);

    const access = await createAwsEc2RuntimeAccess(env as unknown as Env)(EC2_TEST_CONFIG);
    publish({
      secrets: {
        AWS_BYOC_CREDENTIALS: bootstrap,
        AWS_BYOC_KILO_ROLE_ARN: roleArn,
        AWS_EC2_HOST_AMI_IDS: ami,
      },
      stale: true,
      fetchedAt: '2020-01-01T00:00:00.000Z',
    });

    await expect(access.verifyLaunch()).rejects.toMatchObject({
      name: 'SecretUnavailableError',
      retryable: true,
    });
  });

  it('reads the bootstrap snapshot from the active per-call env', async () => {
    const firstEnv = bundleEnv({
      secrets: { AWS_BYOC_CREDENTIALS: bootstrap, AWS_BYOC_KILO_ROLE_ARN: roleArn },
    }).env;
    const secondEnv = bundleEnv({
      secrets: {
        AWS_BYOC_CREDENTIALS: {
          value: JSON.stringify({
            accessKeyId: 'AKIABOOT1111111111',
            secretAccessKey: 'rotated',
          }),
          version: 1,
        },
        AWS_BYOC_KILO_ROLE_ARN: roleArn,
      },
    }).env;
    const { fetcher, assumptions } = assumeFetcher();
    vi.stubGlobal('fetch', fetcher);
    const runtime = createAwsEc2RuntimeAccess();

    await runtime(EC2_TEST_CONFIG, { env: firstEnv as unknown as Env });
    expect(assumptions()).toBe(2);

    await runtime(EC2_TEST_CONFIG, { env: secondEnv as unknown as Env });
    expect(assumptions()).toBe(4);
  });

  it('does not share in-flight Hop-1 assumptions between separate runtime handles', async () => {
    const { env } = bundleEnv({
      secrets: { AWS_BYOC_CREDENTIALS: bootstrap, AWS_BYOC_KILO_ROLE_ARN: roleArn },
    });
    const gate = Promise.withResolvers<void>();
    const firstStarted = Promise.withResolvers<void>();
    let holdFirst = true;
    let assumptions = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        assumptions++;
        if (holdFirst) {
          holdFirst = false;
          firstStarted.resolve();
          await gate.promise;
        }
        return assumeRoleResponse(assumptions);
      })
    );
    const first = createAwsEc2RuntimeAccess(env as unknown as Env)(EC2_TEST_CONFIG);
    await firstStarted.promise;
    const second = createAwsEc2RuntimeAccess(env as unknown as Env)(EC2_TEST_CONFIG);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        second,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('second runtime awaited the first handle in-flight I/O')),
            500
          );
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    gate.resolve();
    await first;
    expect(assumptions).toBe(4);
  });

  it('runs a cached bundle revalidation under the active per-call ctx', async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const bundle: Bundle = {
      secrets: { AWS_BYOC_CREDENTIALS: bootstrap, AWS_BYOC_KILO_ROLE_ARN: roleArn },
    };
    const revalidation = Promise.withResolvers<void>();
    let hang = false;
    const env: CloudAgentNextSecretsEnv = {
      ENVIRONMENT: 'production',
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
      STS: {
        getBundle: async () => {
          if (hang) await revalidation.promise;
          return bundleResponse(bundle);
        },
      },
    };
    const { fetcher } = assumeFetcher();
    vi.stubGlobal('fetch', fetcher);
    const runtime = createAwsEc2RuntimeAccess();
    const firstCtx = { waitUntil: vi.fn() };
    await runtime(EC2_TEST_CONFIG, { env: env as unknown as Env, ctx: firstCtx });
    expect(firstCtx.waitUntil).not.toHaveBeenCalled();

    now += 241_000;
    hang = true;
    const activeCtx = { waitUntil: vi.fn() };
    await runtime(EC2_TEST_CONFIG, { env: env as unknown as Env, ctx: activeCtx });
    expect(activeCtx.waitUntil).toHaveBeenCalledTimes(1);
    expect(firstCtx.waitUntil).not.toHaveBeenCalled();
    const kept = activeCtx.waitUntil.mock.calls[0]?.[0] as Promise<void>;
    revalidation.resolve();
    await kept;
  });
});

describe('owner-local AWS role session cache', () => {
  const current = async (config: { role: string }) => ({
    cacheKey: config.role,
    key: config.role,
  });

  it('reuses concurrent and valid access only for the same key', async () => {
    const gate = Promise.withResolvers<void>();
    let now = 0;
    let sequence = 0;
    const resolve = vi.fn(async (_config: { role: string }, key: string) => {
      sequence++;
      await gate.promise;
      return { key, expiresAt: now + 3_600_000, sequence };
    });
    const access = createAwsRoleSessionCache(current, resolve, () => now);
    const first = access({ role: 'one' });
    const replay = access({ role: 'one' });
    gate.resolve();
    expect(await replay).toBe(await first);
    expect(await access({ role: 'one' })).toBe(await first);
    expect(resolve).toHaveBeenCalledTimes(1);
    await access({ role: 'two' });
    expect(resolve).toHaveBeenCalledTimes(2);
    now = 3_000_000;
    await access({ role: 'two' });
    expect(resolve).toHaveBeenCalledTimes(3);
  });
  it('does not coalesce in-flight role assumptions when coalescing is disabled', async () => {
    const gate = Promise.withResolvers<void>();
    let sequence = 0;
    const resolve = vi.fn(async (_config: { role: string }, key: string) => {
      sequence++;
      await gate.promise;
      return { key, expiresAt: 3_600_000, sequence };
    });
    const access = createAwsRoleSessionCache(current, resolve, () => 0, {
      coalesceInFlight: false,
    });
    const first = access({ role: 'one' });
    const second = access({ role: 'one' });
    gate.resolve();
    await Promise.all([first, second]);
    expect(resolve).toHaveBeenCalledTimes(2);
    await access({ role: 'one' });
    expect(resolve).toHaveBeenCalledTimes(2);
  });
  it('does not retain failed role assumptions or share sessions across owners', async () => {
    const resolve = vi.fn(async (_config: { role: string }, key: string) => ({
      key,
      expiresAt: 3_600_000,
    }));
    resolve.mockRejectedValueOnce(new Error('transient'));
    const firstOwner = createAwsRoleSessionCache(current, resolve, () => 0);
    await expect(firstOwner({ role: 'one' })).rejects.toThrow('transient');
    await firstOwner({ role: 'one' });
    await createAwsRoleSessionCache(current, resolve, () => 0)({ role: 'one' });
    expect(resolve).toHaveBeenCalledTimes(3);
  });
  it('mints a session from the exact key it admitted', async () => {
    const resolve = vi.fn(async (_config: { role: string }, key: string) => ({
      key,
      expiresAt: 3_600_000,
    }));
    const access = createAwsRoleSessionCache(
      async (config: { role: string }) => ({
        cacheKey: config.role,
        key: `snapshot:${config.role}`,
      }),
      resolve,
      () => 0
    );
    await access({ role: 'one' });
    expect(resolve).toHaveBeenCalledWith({ role: 'one' }, 'snapshot:one');
  });
});

describe('Hop-1 Kilo role credential cache', () => {
  const bootstrap = (suffix = '0000000000'): AwsBootstrapConfiguration => ({
    credentials: { accessKeyId: `AKIABOOT${suffix}`, secretAccessKey: 'bootstrap' },
    roleArn: 'arn:aws:iam::999999999999:role/kilo',
  });

  const stsResponse = (accessKeyId = 'ASIAKILO0000000000', expiresAt = Date.now() + 3_600_000) =>
    new Response(
      `<AssumeRoleResponse><Credentials><AccessKeyId>${accessKeyId}</AccessKeyId><SecretAccessKey>synthetic</SecretAccessKey><SessionToken>SyntheticToken</SessionToken><Expiration>${new Date(expiresAt).toISOString()}</Expiration></Credentials></AssumeRoleResponse>`
    );

  const snapshotEnv = (configuration: AwsBootstrapConfiguration) =>
    ({
      ENVIRONMENT: 'production',
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
      STS: {
        getBundle: async () => ({
          status: 'ok',
          workload: 'cloud-agent-next',
          environment: 'production',
          etag: '"0123456789abcdef"',
          stale: false,
          fetchedAt: '2026-12-04T00:00:00.000Z',
          secrets: {
            AWS_BYOC_CREDENTIALS: {
              value: JSON.stringify(configuration.credentials),
              version: 1,
            },
            AWS_BYOC_KILO_ROLE_ARN: { value: configuration.roleArn, version: 1 },
          },
          missing: [],
        }),
      },
    }) as unknown as CloudAgentNextSecretsEnv;

  it('reuses the tenant-neutral Hop-1 session across customer roles', async () => {
    const roles: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const request = input instanceof Request ? input : new Request(input);
        roles.push(new URLSearchParams(await request.text()).get('RoleArn') ?? '');
        return stsResponse(`ASIA${String(roles.length).padStart(12, '0')}`);
      })
    );
    const configuration = bootstrap();
    const customerA = {
      ...EC2_TEST_CONFIG,
      roleArn: 'arn:aws:iam::123456789012:role/customer-a',
      externalId: 'external-a',
    };
    const customerB = {
      ...EC2_TEST_CONFIG,
      roleArn: 'arn:aws:iam::123456789012:role/customer-b',
      externalId: 'external-b',
    };

    const first = await awsAccountAccess({} as Env, customerA, undefined, configuration);
    const second = await awsAccountAccess({} as Env, customerB, undefined, configuration);

    expect(roles).toEqual([configuration.roleArn, customerA.roleArn, customerB.roleArn]);
    expect(first.credentials.accessKeyId).toBe('ASIA000000000002');
    expect(second.credentials.accessKeyId).toBe('ASIA000000000003');
  });

  it('misses the cache when the bootstrap principal or Kilo role rotates', async () => {
    const fetcher = vi.fn(async () => stsResponse());
    vi.stubGlobal('fetch', fetcher);
    await assumeAwsKiloRoleFrom(bootstrap('0000000001'));
    await assumeAwsKiloRoleFrom(bootstrap('0000000001'));
    expect(fetcher).toHaveBeenCalledTimes(1);
    await assumeAwsKiloRoleFrom(bootstrap('0000000002'));
    expect(fetcher).toHaveBeenCalledTimes(2);
    await assumeAwsKiloRoleFrom({
      ...bootstrap('0000000002'),
      roleArn: 'arn:aws:iam::999999999999:role/kilo-v2',
    });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('honors the refresh margin and fixed outer TTL', async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let expiresAt = now + KILO_ROLE_REFRESH_MARGIN_MS;
    const fetcher = vi.fn(async () => stsResponse('ASIAKILO0000000000', expiresAt));
    vi.stubGlobal('fetch', fetcher);
    await assumeAwsKiloRoleFrom(bootstrap());
    await assumeAwsKiloRoleFrom(bootstrap());
    expect(fetcher).toHaveBeenCalledTimes(2);

    expiresAt = now + 3_600_000;
    await assumeAwsKiloRoleFrom(bootstrap('0000000001'));
    await assumeAwsKiloRoleFrom(bootstrap('0000000001'));
    expect(fetcher).toHaveBeenCalledTimes(3);
    now += KILO_ROLE_CACHE_TTL_MS;
    await assumeAwsKiloRoleFrom(bootstrap('0000000001'));
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it('is bounded and evicts the least recently used bootstrap fingerprint', async () => {
    const fetcher = vi.fn(async () => stsResponse());
    vi.stubGlobal('fetch', fetcher);
    const credential = (index: number) => index.toString().padStart(10, '0');
    for (let index = 0; index < MAX_KILO_ROLE_CACHE_ENTRIES; index++) {
      await assumeAwsKiloRoleFrom(bootstrap(credential(index)));
    }
    expect(fetcher).toHaveBeenCalledTimes(MAX_KILO_ROLE_CACHE_ENTRIES);

    await assumeAwsKiloRoleFrom(bootstrap(credential(0)));
    expect(fetcher).toHaveBeenCalledTimes(MAX_KILO_ROLE_CACHE_ENTRIES);
    await assumeAwsKiloRoleFrom(bootstrap(credential(MAX_KILO_ROLE_CACHE_ENTRIES)));
    expect(fetcher).toHaveBeenCalledTimes(MAX_KILO_ROLE_CACHE_ENTRIES + 1);

    await assumeAwsKiloRoleFrom(bootstrap(credential(1)));
    expect(fetcher).toHaveBeenCalledTimes(MAX_KILO_ROLE_CACHE_ENTRIES + 2);
    await assumeAwsKiloRoleFrom(bootstrap(credential(0)));
    expect(fetcher).toHaveBeenCalledTimes(MAX_KILO_ROLE_CACHE_ENTRIES + 2);
  });

  it('invalidates one fingerprint or the whole cache explicitly', async () => {
    const fetcher = vi.fn(async () => stsResponse());
    vi.stubGlobal('fetch', fetcher);
    const first = bootstrap('0000000001');
    const second = bootstrap('0000000002');
    await assumeAwsKiloRoleFrom(first);
    await assumeAwsKiloRoleFrom(second);
    expect(fetcher).toHaveBeenCalledTimes(2);

    const { fingerprint } = await readAwsBootstrapSnapshot(snapshotEnv(first));
    invalidateAwsKiloRoleCache(fingerprint);
    await assumeAwsKiloRoleFrom(first);
    expect(fetcher).toHaveBeenCalledTimes(3);
    await assumeAwsKiloRoleFrom(second);
    expect(fetcher).toHaveBeenCalledTimes(3);

    invalidateAwsKiloRoleCache();
    await assumeAwsKiloRoleFrom(first);
    await assumeAwsKiloRoleFrom(second);
    expect(fetcher).toHaveBeenCalledTimes(5);
  });

  it('coalesces concurrent Hop-1 assumptions for one bootstrap fingerprint', async () => {
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const fetcher = vi.fn(async () => {
      started.resolve();
      await gate.promise;
      return stsResponse();
    });
    vi.stubGlobal('fetch', fetcher);
    const options = { coalesceInFlight: true };
    const first = assumeAwsKiloRoleFrom(bootstrap(), undefined, undefined, options);
    const second = assumeAwsKiloRoleFrom(bootstrap(), undefined, undefined, options);
    await started.promise;
    await new Promise(resolve => setTimeout(resolve, 0));
    gate.resolve();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(b);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('honors a coalesced caller abort without aborting another caller', async () => {
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const requests: Request[] = [];
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const request = input instanceof Request ? input : new Request(input);
      requests.push(request);
      started.resolve();
      await gate.promise;
      return stsResponse();
    });
    vi.stubGlobal('fetch', fetcher);
    const options = { coalesceInFlight: true };
    const joined = assumeAwsKiloRoleFrom(bootstrap(), undefined, undefined, options);
    await started.promise;
    const controller = new AbortController();
    const aborted = assumeAwsKiloRoleFrom(bootstrap(), undefined, controller.signal, options);
    await new Promise(resolve => setTimeout(resolve, 0));
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.signal.aborted).toBe(false);
    gate.resolve();
    await expect(joined).resolves.toMatchObject({ accessKeyId: 'ASIAKILO0000000000' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('does not retain failed Hop-1 assumptions', async () => {
    let fail = true;
    const fetcher = vi.fn(async () => (fail ? new Response(null, { status: 500 }) : stsResponse()));
    vi.stubGlobal('fetch', fetcher);
    await expect(assumeAwsKiloRoleFrom(bootstrap())).rejects.toMatchObject({ status: 500 });
    fail = false;
    await expect(assumeAwsKiloRoleFrom(bootstrap())).resolves.toMatchObject({
      accessKeyId: 'ASIAKILO0000000000',
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('does not retain failed coalesced Hop-1 assumptions', async () => {
    const gate = Promise.withResolvers<void>();
    let fail = true;
    const fetcher = vi.fn(async () => {
      if (fail) return new Response(null, { status: 500 });
      await gate.promise;
      return stsResponse();
    });
    vi.stubGlobal('fetch', fetcher);
    const options = { coalesceInFlight: true };
    await expect(
      assumeAwsKiloRoleFrom(bootstrap(), undefined, undefined, options)
    ).rejects.toMatchObject({ status: 500 });
    fail = false;
    const first = assumeAwsKiloRoleFrom(bootstrap(), undefined, undefined, options);
    const second = assumeAwsKiloRoleFrom(bootstrap(), undefined, undefined, options);
    gate.resolve();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(b);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('does not let partial invalidation suppress unrelated in-flight assumptions', async () => {
    const firstGate = Promise.withResolvers<void>();
    const secondGate = Promise.withResolvers<void>();
    const firstStarted = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    const first = {
      ...bootstrap('0000000001'),
      roleArn: 'arn:aws:iam::999999999999:role/kilo-a',
    };
    const second = {
      ...bootstrap('0000000002'),
      roleArn: 'arn:aws:iam::999999999999:role/kilo-b',
    };
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const request = input instanceof Request ? input : new Request(input);
      const roleArn = new URLSearchParams(await request.text()).get('RoleArn');
      if (roleArn === first.roleArn) {
        firstStarted.resolve();
        await firstGate.promise;
        return stsResponse('ASIAKILO0000000001');
      }
      secondStarted.resolve();
      await secondGate.promise;
      return stsResponse('ASIAKILO0000000002');
    });
    vi.stubGlobal('fetch', fetcher);

    const firstPromise = assumeAwsKiloRoleFrom(first);
    const secondPromise = assumeAwsKiloRoleFrom(second);
    await Promise.all([firstStarted.promise, secondStarted.promise]);
    const { fingerprint: secondFingerprint } = await readAwsBootstrapSnapshot(snapshotEnv(second));
    invalidateAwsKiloRoleCache(secondFingerprint);

    firstGate.resolve();
    await expect(firstPromise).resolves.toMatchObject({ accessKeyId: 'ASIAKILO0000000001' });
    await expect(assumeAwsKiloRoleFrom(first)).resolves.toMatchObject({
      accessKeyId: 'ASIAKILO0000000001',
    });
    expect(fetcher).toHaveBeenCalledTimes(2);

    secondGate.resolve();
    await expect(secondPromise).resolves.toMatchObject({ accessKeyId: 'ASIAKILO0000000002' });
    await expect(assumeAwsKiloRoleFrom(second)).resolves.toMatchObject({
      accessKeyId: 'ASIAKILO0000000002',
    });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('does not coalesce in-flight Hop-1 assumptions when coalescing is disabled', async () => {
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const fetcher = vi.fn(async () => {
      started.resolve();
      await gate.promise;
      return stsResponse();
    });
    vi.stubGlobal('fetch', fetcher);
    const options = { coalesceInFlight: false };
    const first = assumeAwsKiloRoleFrom(bootstrap(), undefined, undefined, options);
    const second = assumeAwsKiloRoleFrom(bootstrap(), undefined, undefined, options);
    await new Promise(resolve => setTimeout(resolve, 0));
    gate.resolve();
    await Promise.all([first, second]);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await assumeAwsKiloRoleFrom(bootstrap(), undefined, undefined, options);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('does not coalesce in-flight Hop-1 assumptions by default across request I/O contexts', async () => {
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const fetcher = vi.fn(async () => {
      started.resolve();
      await gate.promise;
      return stsResponse();
    });
    vi.stubGlobal('fetch', fetcher);
    const first = assumeAwsKiloRoleFrom(bootstrap());
    const second = assumeAwsKiloRoleFrom(bootstrap());
    await started.promise;
    await new Promise(resolve => setTimeout(resolve, 0));
    gate.resolve();
    await Promise.all([first, second]);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('evicts an aborted assumption immediately so a later caller starts a fresh one', async () => {
    const firstGate = Promise.withResolvers<void>();
    const firstStarted = Promise.withResolvers<void>();
    const secondGate = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    const requests: Request[] = [];
    let calls = 0;
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const request = input instanceof Request ? input : new Request(input);
      requests.push(request);
      calls++;
      if (calls === 1) {
        firstStarted.resolve();
        await firstGate.promise;
        return stsResponse('ASIAKILO0000000001');
      }
      secondStarted.resolve();
      await secondGate.promise;
      return stsResponse('ASIAKILO0000000002');
    });
    vi.stubGlobal('fetch', fetcher);
    const options = { coalesceInFlight: true };
    const controller = new AbortController();
    const aborted = assumeAwsKiloRoleFrom(bootstrap(), undefined, controller.signal, options);
    await firstStarted.promise;
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
    expect(requests[0]?.signal.aborted).toBe(true);

    const fresh = assumeAwsKiloRoleFrom(bootstrap(), undefined, undefined, options);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        secondStarted.promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('later caller joined an aborted assumption')),
            500
          );
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    expect(fetcher).toHaveBeenCalledTimes(2);
    secondGate.resolve();
    await expect(fresh).resolves.toMatchObject({ accessKeyId: 'ASIAKILO0000000002' });

    // Settling the abandoned request must not overwrite the fresh cached credentials.
    firstGate.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    await expect(
      assumeAwsKiloRoleFrom(bootstrap(), undefined, undefined, options)
    ).resolves.toMatchObject({ accessKeyId: 'ASIAKILO0000000002' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('isolates explicit in-flight coalescing by scope', async () => {
    const gate = Promise.withResolvers<void>();
    const fetcher = vi.fn(async () => {
      await gate.promise;
      return stsResponse();
    });
    vi.stubGlobal('fetch', fetcher);
    const first = assumeAwsKiloRoleFrom(bootstrap(), undefined, undefined, {
      coalesceInFlight: true,
      coalesceScope: {},
    });
    const second = assumeAwsKiloRoleFrom(bootstrap(), undefined, undefined, {
      coalesceInFlight: true,
      coalesceScope: {},
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    gate.resolve();
    await Promise.all([first, second]);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('bypasses the shared cache for a custom fetch transport', async () => {
    const globalFetch = vi.fn(async () => stsResponse('ASIAGLOBAL0000000'));
    vi.stubGlobal('fetch', globalFetch);
    const customFetch = vi.fn(async () => stsResponse('ASIACUSTOM0000000'));
    await assumeAwsKiloRoleFrom(bootstrap(), customFetch);
    await assumeAwsKiloRoleFrom(bootstrap(), customFetch);
    expect(customFetch).toHaveBeenCalledTimes(2);
    expect(globalFetch).not.toHaveBeenCalled();
    await assumeAwsKiloRoleFrom(bootstrap());
    expect(globalFetch).toHaveBeenCalledTimes(1);
  });

  it('rejects a pre-aborted signal before a custom fetch transport runs', async () => {
    const customFetch = vi.fn(async () => stsResponse('ASIACUSTOM0000000'));
    const controller = new AbortController();
    controller.abort();
    await expect(
      assumeAwsKiloRoleFrom(bootstrap(), customFetch, controller.signal)
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(customFetch).not.toHaveBeenCalled();
  });
});
