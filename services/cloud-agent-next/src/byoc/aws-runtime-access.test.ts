import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../types.js';
import type { CloudAgentNextSecretsEnv } from '../secrets.js';
import { EC2_TEST_CONFIG } from '../../test/fixtures/aws-ec2.js';
import { assumeAwsKiloRole } from './aws-account-access.js';
import { createAwsEc2RuntimeAccess } from './aws-ec2-runtime.js';
import { createAwsRoleSessionCache } from './aws-runtime-access.js';

afterEach(() => {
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
