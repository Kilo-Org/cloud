import type { AwsFetch } from '@kilocode/worker-utils/aws-client';
import type { AwsNetworkSecretRef } from '@kilocode/worker-utils/network-secrets';
import { describe, expect, it, vi } from 'vitest';
import {
  createInstanceRole,
  createProxyAws,
  createProxyControlAws,
  SecretReadError,
  type InstanceRole,
} from './proxy-aws.js';

const identity = {
  accountId: '123456789012',
  region: 'us-east-1',
  instanceId: 'i-0123456789abcdef0',
} as const;
const nilUuid = '00000000-0000-0000-0000-000000000000';
const installation = nilUuid;
const parameter = `/kilo/${installation}/secrets/${nilUuid}`;
const otherParameter = `/kilo/${installation}/secrets/${nilUuid.slice(0, -1)}1`;
const bucket = 'kilo-test-bucket';

function ref(version = 1, parameterName = parameter): AwsNetworkSecretRef {
  return { installation, parameter: parameterName, version };
}

function testRole(): InstanceRole {
  return {
    identity: async () => identity,
    credentials: async () => ({
      accessKeyId: 'EXAMPLEACCESSKEY1',
      secretAccessKey: 'secret-access-key-value',
      sessionToken: 'session-token-value',
    }),
    networkState: async () => ({
      interfaceId: 'eni-01234567',
      primaryPrivateIp: '10.0.0.1',
      localIpv4s: ['10.0.0.1'],
    }),
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolved, rejected) => {
    resolve = resolved;
    reject = rejected;
  });
  return { promise, resolve, reject };
}

function sleep(ms: number) {
  return new Promise<void>(resolve => setTimeout(resolve, ms));
}

function parameterResponse(value: string): Response {
  return new Response(JSON.stringify({ Parameter: { Value: value } }), {
    status: 200,
    headers: { 'content-type': 'application/x-amz-json-1.1' },
  });
}

function errorResponse(code: string): Response {
  return new Response(JSON.stringify({ __type: `com.amazonaws.ssm#${code}` }), {
    status: 400,
    headers: { 'content-type': 'application/x-amz-json-1.1' },
  });
}

async function requestName(request: Request): Promise<string> {
  const body = JSON.parse(await request.text()) as { Name: string };
  return body.Name;
}

type ParameterReader = (name: string, signal?: AbortSignal) => Promise<string | undefined>;

const parameterReaders: Array<{
  name: string;
  create: (fetch: AwsFetch) => ParameterReader;
}> = [
  {
    name: 'createProxyAws',
    create: fetch => {
      const aws = createProxyAws({ role: testRole(), identity, bucket, fetch });
      return name => aws.readParameter(name);
    },
  },
  {
    name: 'createProxyControlAws',
    create: fetch => {
      const aws = createProxyControlAws({ role: testRole(), identity, fetch });
      return (name, signal) => aws.readParameter(name, signal);
    },
  },
];

describe('createProxyAws readSecret', () => {
  it('shares one SSM read across concurrent cold cache misses and serves warm hits from cache', async () => {
    let calls = 0;
    const started = deferred();
    const release = deferred();
    const fetch: AwsFetch = async request => {
      calls += 1;
      await requestName(request);
      started.resolve();
      await release.promise;
      return parameterResponse('secret-value');
    };
    const aws = createProxyAws({ role: testRole(), identity, bucket, fetch });

    const first = aws.readSecret(ref(), new AbortController().signal);
    const second = aws.readSecret(ref(), new AbortController().signal);
    const third = aws.readSecret(ref(), new AbortController().signal);
    await started.promise;
    await sleep(50);

    expect(calls).toBe(1);
    release.resolve();
    await expect(Promise.all([first, second, third])).resolves.toEqual([
      'secret-value',
      'secret-value',
      'secret-value',
    ]);
    expect(calls).toBe(1);

    await expect(aws.readSecret(ref(), new AbortController().signal)).resolves.toBe('secret-value');
    expect(calls).toBe(1);
  });

  it('shares one SSM read across concurrent expired cache misses', async () => {
    let current = 1_000_000;
    let calls = 0;
    let release = deferred();
    const fetch: AwsFetch = async request => {
      calls += 1;
      await requestName(request);
      await release.promise;
      return parameterResponse(`value-${calls}`);
    };
    const aws = createProxyAws({ role: testRole(), identity, bucket, fetch, now: () => current });

    const first = aws.readSecret(ref(), new AbortController().signal);
    await vi.waitFor(() => expect(calls).toBe(1));
    release.resolve();
    await expect(first).resolves.toBe('value-1');

    current += 60_001;
    const nextRelease = deferred();
    release = nextRelease;
    const second = aws.readSecret(ref(), new AbortController().signal);
    const third = aws.readSecret(ref(), new AbortController().signal);
    await vi.waitFor(() => expect(calls).toBe(2));
    nextRelease.resolve();
    await expect(Promise.all([second, third])).resolves.toEqual(['value-2', 'value-2']);
    expect(calls).toBe(2);
  });

  it('rejects only the aborted caller and keeps the shared read alive', async () => {
    let calls = 0;
    const started = deferred();
    const release = deferred();
    let upstreamSignal: AbortSignal | undefined;
    const fetch: AwsFetch = async request => {
      calls += 1;
      upstreamSignal = request.signal;
      await requestName(request);
      started.resolve();
      await release.promise;
      return parameterResponse('shared');
    };
    const aws = createProxyAws({ role: testRole(), identity, bucket, fetch });

    const firstController = new AbortController();
    const first = aws.readSecret(ref(), firstController.signal);
    const second = aws.readSecret(ref(), new AbortController().signal);
    await started.promise;
    expect(calls).toBe(1);

    firstController.abort();
    const error = await first.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SecretReadError);
    expect(error).toMatchObject({ retryable: true });
    expect(upstreamSignal?.aborted).toBe(false);

    release.resolve();
    await expect(second).resolves.toBe('shared');
    expect(calls).toBe(1);
  });

  it('aborts the shared request and clears the entry when every caller aborts', async () => {
    let calls = 0;
    const started = deferred();
    let firstSignal: AbortSignal | undefined;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const fetch: AwsFetch = async request => {
        calls += 1;
        const name = await requestName(request);
        if (calls === 1) {
          firstSignal = request.signal;
          started.resolve();
          await new Promise<never>((_, reject) => {
            request.signal.addEventListener('abort', () => reject(new Error('aborted')), {
              once: true,
            });
          });
        }
        return parameterResponse(`fresh:${name}`);
      };
      const aws = createProxyAws({ role: testRole(), identity, bucket, fetch });

      const firstController = new AbortController();
      const secondController = new AbortController();
      const first = aws.readSecret(ref(), firstController.signal);
      const second = aws.readSecret(ref(), secondController.signal);
      await started.promise;
      expect(calls).toBe(1);

      firstController.abort();
      secondController.abort();
      const next = aws.readSecret(ref(), new AbortController().signal);
      const results = await Promise.allSettled([first, second]);
      for (const result of results) {
        expect(result.status).toBe('rejected');
        if (result.status === 'rejected') {
          expect(result.reason).toBeInstanceOf(SecretReadError);
          expect(result.reason).toMatchObject({ retryable: true });
        }
      }
      expect(firstSignal?.aborted).toBe(true);
      await expect(next).resolves.toBe(`fresh:${parameter}:1`);
      expect(calls).toBe(2);
      await sleep(50);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('rejects every waiter on failure without caching and retries with fresh flags', async () => {
    let calls = 0;
    let respond = deferred<Response>();
    const fetch: AwsFetch = async request => {
      calls += 1;
      await requestName(request);
      return respond.promise;
    };
    const aws = createProxyAws({ role: testRole(), identity, bucket, fetch });
    const readPair = () =>
      [
        aws.readSecret(ref(), new AbortController().signal),
        aws.readSecret(ref(), new AbortController().signal),
      ] as const;
    const expectRejectedPair = async (
      pair: readonly [Promise<string>, Promise<string>],
      retryable: boolean
    ) => {
      for (const result of await Promise.allSettled(pair)) {
        expect(result.status).toBe('rejected');
        if (result.status === 'rejected') {
          expect(result.reason).toBeInstanceOf(SecretReadError);
          expect(result.reason).toMatchObject({ retryable });
        }
      }
    };

    const retryablePair = readPair();
    await vi.waitFor(() => expect(calls).toBe(1));
    respond.resolve(errorResponse('ThrottlingException'));
    await expectRejectedPair(retryablePair, true);

    respond = deferred<Response>();
    const finalPair = readPair();
    await vi.waitFor(() => expect(calls).toBe(2));
    respond.resolve(errorResponse('ParameterNotFound'));
    await expectRejectedPair(finalPair, false);

    respond = deferred<Response>();
    const invalidPair = readPair();
    await vi.waitFor(() => expect(calls).toBe(3));
    respond.resolve(parameterResponse(''));
    await expectRejectedPair(invalidPair, false);

    respond = deferred<Response>();
    const retry = aws.readSecret(ref(), new AbortController().signal);
    await vi.waitFor(() => expect(calls).toBe(4));
    respond.resolve(parameterResponse('recovered'));
    await expect(retry).resolves.toBe('recovered');
  });

  it('keeps reads for different parameters and versions independent', async () => {
    const release = deferred();
    const names: string[] = [];
    const fetch: AwsFetch = async request => {
      const name = await requestName(request);
      names.push(name);
      await release.promise;
      return parameterResponse(`value:${name}`);
    };
    const aws = createProxyAws({ role: testRole(), identity, bucket, fetch });

    const refs = [ref(1), ref(2), ref(1, otherParameter)];
    const reads = refs.map(target => aws.readSecret(target, new AbortController().signal));
    try {
      await vi.waitFor(() => expect(names).toHaveLength(3));
      expect(new Set(names)).toEqual(
        new Set(refs.map(target => `${target.parameter}:${target.version}`))
      );
    } finally {
      release.resolve();
    }
    await expect(Promise.all(reads)).resolves.toEqual(
      refs.map(target => `value:${target.parameter}:${target.version}`)
    );
  });

  it('bounds shared in-flight reads to 256 entries and falls back to unshared reads', async () => {
    const release = deferred();
    let calls = 0;
    const fetch: AwsFetch = async request => {
      const name = await requestName(request);
      calls += 1;
      await release.promise;
      return parameterResponse(`value:${name}`);
    };
    const aws = createProxyAws({ role: testRole(), identity, bucket, fetch });

    const shared = Array.from({ length: 256 }, (_, index) =>
      aws.readSecret(ref(index + 1), new AbortController().signal)
    );
    const overflowFirst = aws.readSecret(ref(257), new AbortController().signal);
    const overflowSecond = aws.readSecret(ref(257), new AbortController().signal);
    try {
      await vi.waitFor(() => expect(calls).toBe(258), { timeout: 5_000 });
    } finally {
      release.resolve();
    }
    await expect(Promise.all([...shared, overflowFirst, overflowSecond])).resolves.toHaveLength(
      258
    );
  });
});

describe.each(parameterReaders)('$name readParameter', ({ create }) => {
  it('sends a GetParameter request and returns the value', async () => {
    let request: Request | undefined;
    const fetch: AwsFetch = async input => {
      request = input;
      return parameterResponse('parameter-value');
    };
    const readParameter = create(fetch);

    await expect(readParameter(parameter)).resolves.toBe('parameter-value');
    expect(request?.url).toBe(`https://ssm.${identity.region}.amazonaws.com/`);
    expect(request?.method).toBe('POST');
    expect(request?.headers.get('content-type')).toBe('application/x-amz-json-1.1');
    expect(request?.headers.get('x-amz-target')).toBe('AmazonSSM.GetParameter');
    await expect(request?.json()).resolves.toEqual({ Name: parameter, WithDecryption: true });
  });

  it('returns undefined only for ParameterNotFound and rethrows other errors', async () => {
    const responses = [errorResponse('ParameterNotFound'), errorResponse('ThrottlingException')];
    const readParameter = create(async () => responses.shift() ?? errorResponse('Unexpected'));

    await expect(readParameter(parameter)).resolves.toBeUndefined();
    await expect(readParameter(parameter)).rejects.toMatchObject({
      name: 'AwsRequestError',
      code: 'ThrottlingException',
    });
  });

  it('rejects responses that do not contain a parameter value', async () => {
    const readParameter = create(
      async () =>
        new Response(JSON.stringify({ Parameter: { Value: 42 } }), {
          status: 200,
          headers: { 'content-type': 'application/x-amz-json-1.1' },
        })
    );

    await expect(readParameter(parameter)).rejects.toThrow();
  });
});

describe('createProxyControlAws readParameter', () => {
  it('forwards the AbortSignal to the request', async () => {
    let requestSignal: AbortSignal | undefined;
    const started = deferred();
    const release = deferred();
    const fetch: AwsFetch = async request => {
      requestSignal = request.signal;
      started.resolve();
      await release.promise;
      return parameterResponse('value');
    };
    const control = createProxyControlAws({ role: testRole(), identity, fetch });
    const controller = new AbortController();

    const read = control.readParameter(parameter, controller.signal);
    await started.promise;
    controller.abort();
    expect(requestSignal?.aborted).toBe(true);
    release.resolve();
    await expect(read).resolves.toBe('value');
  });
});

function createImdsFixture(
  options: {
    mac?: () => string;
    interfaceId?: (mac: string) => string;
    localIpv4s?: (mac: string) => Response;
    authorization?: (token: string) => 'ok' | 'unauthorized';
  } = {}
) {
  let now = 0;
  const counts = {
    token: 0,
    identity: 0,
    credentials: 0,
    mac: 0,
    interfaceId: 0,
    localIpv4s: 0,
    publicIpv4s: 0,
  };
  const tokenTtls: string[] = [];
  const defaultMac = '0a:1b:2c:3d:4e:5f';
  const defaultInterfaceId = 'eni-0123456789abcdef0';
  const fetch: AwsFetch = async request => {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === 'PUT' && path === '/latest/api/token') {
      counts.token += 1;
      tokenTtls.push(request.headers.get('x-aws-ec2-metadata-token-ttl-seconds') ?? '');
      return new Response(`token-${counts.token}`, { status: 200 });
    }
    const requestToken = request.headers.get('x-aws-ec2-metadata-token');
    if (requestToken && options.authorization?.(requestToken) === 'unauthorized') {
      return new Response('unauthorized', { status: 401 });
    }
    if (path === '/latest/dynamic/instance-identity/document') {
      counts.identity += 1;
      return new Response(
        JSON.stringify({
          accountId: '123456789012',
          region: 'us-east-1',
          instanceId: 'i-0123456789abcdef0',
        }),
        { status: 200 }
      );
    }
    if (path === '/latest/meta-data/mac') {
      counts.mac += 1;
      return new Response(options.mac?.() ?? defaultMac, { status: 200 });
    }
    if (path === '/latest/meta-data/iam/security-credentials/') {
      return new Response('proxy-role\n', { status: 200 });
    }
    if (path === '/latest/meta-data/iam/security-credentials/proxy-role') {
      counts.credentials += 1;
      return new Response(
        JSON.stringify({
          Code: 'Success',
          AccessKeyId: 'EXAMPLEACCESSKEY1',
          SecretAccessKey: 'secret',
          Token: 'session-token',
          Expiration: new Date(6 * 60 * 60_000).toISOString(),
        }),
        { status: 200 }
      );
    }
    const macMatch = /\/network\/interfaces\/macs\/([^/]+)\//.exec(path);
    if (macMatch) {
      const mac = macMatch[1]!;
      if (path.endsWith('/interface-id')) {
        counts.interfaceId += 1;
        return new Response(options.interfaceId?.(mac) ?? defaultInterfaceId, { status: 200 });
      }
      if (path.endsWith('/local-ipv4s')) {
        counts.localIpv4s += 1;
        return options.localIpv4s?.(mac) ?? new Response('10.84.0.25\n', { status: 200 });
      }
      if (path.endsWith('/public-ipv4s')) {
        counts.publicIpv4s += 1;
        return new Response('198.51.100.42\n', { status: 200 });
      }
    }
    return new Response('missing', { status: 404 });
  };
  const role = createInstanceRole(fetch, () => now);
  return {
    role,
    counts,
    tokenTtls,
    setNow(value: number) {
      now = value;
    },
  };
}

describe('createInstanceRole IMDS caching', () => {
  it('reuses cached token, identity, and ENI metadata while fetching addresses fresh', async () => {
    const f = createImdsFixture();
    await expect(f.role.identity()).resolves.toEqual(identity);
    await expect(f.role.networkState()).resolves.toEqual({
      interfaceId: 'eni-0123456789abcdef0',
      primaryPrivateIp: '10.84.0.25',
      localIpv4s: ['10.84.0.25'],
      publicIp: '198.51.100.42',
    });
    expect(f.counts).toEqual({
      token: 1,
      identity: 1,
      credentials: 0,
      mac: 1,
      interfaceId: 1,
      localIpv4s: 1,
      publicIpv4s: 1,
    });

    f.setNow(15_000);
    await expect(f.role.identity()).resolves.toEqual(identity);
    await f.role.networkState();
    expect(f.counts).toEqual({
      token: 1,
      identity: 1,
      credentials: 0,
      mac: 1,
      interfaceId: 1,
      localIpv4s: 2,
      publicIpv4s: 2,
    });
  });

  it('shares single-flight metadata reads across concurrent cold callers', async () => {
    const f = createImdsFixture();
    await Promise.all([
      f.role.identity(),
      f.role.identity(),
      f.role.networkState(),
      f.role.networkState(),
    ]);
    expect(f.counts).toEqual({
      token: 1,
      identity: 1,
      credentials: 0,
      mac: 1,
      interfaceId: 1,
      localIpv4s: 2,
      publicIpv4s: 2,
    });
  });

  it('refreshes each cache on its own TTL, renewing the token 30s early', async () => {
    const f = createImdsFixture();
    await f.role.identity();
    await f.role.networkState();
    expect(f.tokenTtls).toEqual(['300']);

    f.setNow(269_999);
    await f.role.identity();
    await f.role.networkState();
    expect(f.counts.token).toBe(1);

    f.setNow(270_000);
    await f.role.identity();
    await f.role.networkState();
    expect(f.counts.token).toBe(2);
    expect(f.counts.identity).toBe(1);
    expect(f.counts.mac).toBe(1);
    expect(f.counts.interfaceId).toBe(1);

    f.setNow(300_000);
    await f.role.networkState();
    expect(f.counts.mac).toBe(2);
    expect(f.counts.interfaceId).toBe(2);
    expect(f.counts.token).toBe(2);

    f.setNow(3_600_000);
    await f.role.identity();
    expect(f.counts.identity).toBe(2);
  });

  it('invalidates the cached token and retries once on HTTP 401', async () => {
    const f = createImdsFixture({
      authorization: token => (token === 'token-1' ? 'unauthorized' : 'ok'),
    });
    await expect(f.role.identity()).resolves.toEqual(identity);
    expect(f.counts.token).toBe(2);
    expect(f.counts.identity).toBe(1);

    await expect(f.role.identity()).resolves.toEqual(identity);
    expect(f.counts.token).toBe(2);

    const rejected = createImdsFixture({ authorization: () => 'unauthorized' });
    await expect(rejected.role.identity()).rejects.toThrow('EC2 metadata unavailable');
    expect(rejected.counts.token).toBe(2);
    expect(rejected.counts.identity).toBe(0);
  });

  it('invalidates the cached token and retries credentials on HTTP 401', async () => {
    const f = createImdsFixture({
      authorization: token => (token === 'token-1' ? 'unauthorized' : 'ok'),
    });
    await expect(f.role.credentials()).resolves.toMatchObject({
      accessKeyId: 'EXAMPLEACCESSKEY1',
      sessionToken: 'session-token',
    });
    expect(f.counts.token).toBe(2);
    expect(f.counts.credentials).toBe(1);

    await expect(f.role.credentials()).resolves.toMatchObject({
      accessKeyId: 'EXAMPLEACCESSKEY1',
    });
    expect(f.counts.token).toBe(2);
    expect(f.counts.credentials).toBe(1);
  });

  it('invalidates cached ENI metadata and retries once on local-ipv4s 404', async () => {
    const macs = ['0a:1b:2c:3d:4e:5f', '0a:1b:2c:3d:4e:60'];
    let macCall = 0;
    const f = createImdsFixture({
      mac: () => macs[Math.min(macCall++, macs.length - 1)]!,
      interfaceId: mac => (mac === macs[0] ? 'eni-0123456789abcdef0' : 'eni-0123456789abcdef1'),
      localIpv4s: mac =>
        mac === macs[0]
          ? new Response('missing', { status: 404 })
          : new Response('10.84.0.25\n', { status: 200 }),
    });
    await expect(f.role.networkState()).resolves.toMatchObject({
      interfaceId: 'eni-0123456789abcdef1',
      localIpv4s: ['10.84.0.25'],
    });
    expect(f.counts.mac).toBe(2);
    expect(f.counts.interfaceId).toBe(2);
    expect(f.counts.localIpv4s).toBe(2);

    await f.role.networkState();
    expect(f.counts.mac).toBe(2);
    expect(f.counts.interfaceId).toBe(2);
    expect(f.counts.localIpv4s).toBe(3);
  });

  it('bounds IMDS work across 1,000 steady-state 15s ticks', async () => {
    const f = createImdsFixture();
    for (let tick = 0; tick < 1_000; tick += 1) {
      f.setNow(tick * 15_000);
      await f.role.identity();
      await f.role.networkState();
    }
    expect(f.counts).toEqual({
      token: 56,
      identity: 5,
      credentials: 0,
      mac: 50,
      interfaceId: 50,
      localIpv4s: 1_000,
      publicIpv4s: 1_000,
    });
  });
});
