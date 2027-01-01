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
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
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

describe('createInstanceRole metadata caching', () => {
  function metadataFetch(
    onRequest?: (
      path: string,
      method: string,
      token: string | null,
      call: number
    ) => Response | undefined
  ) {
    const calls: Array<{ path: string; method: string; token: string | null }> = [];
    let tokenCount = 0;
    const fetcher: AwsFetch = async request => {
      const url = new URL(request.url);
      const token = request.headers.get('x-aws-ec2-metadata-token');
      calls.push({ path: url.pathname, method: request.method, token });
      const custom = onRequest?.(url.pathname, request.method, token, calls.length);
      if (custom) return custom;
      switch (url.pathname) {
        case '/latest/api/token':
          return new Response(`token-${++tokenCount}`);
        case '/latest/dynamic/instance-identity/document':
          return new Response(JSON.stringify(identity));
        case '/latest/meta-data/mac':
          return new Response('12:34:56:78:9a:bc');
        case '/latest/meta-data/network/interfaces/macs/12:34:56:78:9a:bc/interface-id':
          return new Response('eni-0123456789abcdef0');
        case '/latest/meta-data/network/interfaces/macs/12:34:56:78:9a:bc/local-ipv4s':
          return new Response('10.0.0.25');
        case '/latest/meta-data/network/interfaces/macs/12:34:56:78:9a:bc/public-ipv4s':
          return new Response('203.0.113.7');
        default:
          return new Response('missing', { status: 404 });
      }
    };
    return { fetcher, calls };
  }

  it('caches token, identity, and MAC within bounded TTL and coalesces concurrent loads', async () => {
    let currentTime = 0;
    const { fetcher, calls } = metadataFetch();
    const role = createInstanceRole(fetcher, () => currentTime);

    await expect(Promise.all([role.identity(), role.identity()])).resolves.toEqual([
      identity,
      identity,
    ]);
    await expect(Promise.all([role.networkState(), role.networkState()])).resolves.toEqual([
      {
        interfaceId: 'eni-0123456789abcdef0',
        primaryPrivateIp: '10.0.0.25',
        localIpv4s: ['10.0.0.25'],
        publicIp: '203.0.113.7',
      },
      {
        interfaceId: 'eni-0123456789abcdef0',
        primaryPrivateIp: '10.0.0.25',
        localIpv4s: ['10.0.0.25'],
        publicIp: '203.0.113.7',
      },
    ]);
    expect(calls.filter(call => call.path === '/latest/api/token')).toHaveLength(1);
    expect(
      calls.filter(call => call.path === '/latest/dynamic/instance-identity/document')
    ).toHaveLength(1);
    expect(calls.filter(call => call.path === '/latest/meta-data/mac')).toHaveLength(1);

    const beforeSteadyState = calls.length;
    await role.identity();
    await role.networkState();
    expect(calls.length - beforeSteadyState).toBe(3);
    expect(
      calls.filter(call => call.path === '/latest/dynamic/instance-identity/document')
    ).toHaveLength(1);
    expect(calls.filter(call => call.path === '/latest/meta-data/mac')).toHaveLength(1);

    currentTime = 55_000;
    await role.networkState();
    expect(calls.filter(call => call.path === '/latest/api/token')).toHaveLength(2);
    expect(
      calls.filter(call => call.path === '/latest/dynamic/instance-identity/document')
    ).toHaveLength(1);

    currentTime = 60_000;
    await role.identity();
    await role.networkState();
    expect(
      calls.filter(call => call.path === '/latest/dynamic/instance-identity/document')
    ).toHaveLength(2);
    expect(calls.filter(call => call.path === '/latest/meta-data/mac')).toHaveLength(2);
  });

  it('invalidates and retries once when IMDS rejects a cached token with 401 or 403', async () => {
    let rejectOnce = true;
    const first = metadataFetch(path => {
      if (path === '/latest/dynamic/instance-identity/document' && rejectOnce) {
        rejectOnce = false;
        return new Response(null, { status: 401 });
      }
      return undefined;
    });
    const role = createInstanceRole(first.fetcher, () => 0);

    await expect(role.identity()).resolves.toEqual(identity);
    expect(first.calls.filter(call => call.path === '/latest/api/token')).toHaveLength(2);
    const identityCalls = first.calls.filter(
      call => call.path === '/latest/dynamic/instance-identity/document'
    );
    expect(identityCalls.map(call => call.token)).toEqual(['token-1', 'token-2']);

    const second = metadataFetch(path => {
      if (path === '/latest/dynamic/instance-identity/document') {
        return new Response(null, { status: 403 });
      }
      return undefined;
    });
    const rejected = createInstanceRole(second.fetcher, () => 0);
    await expect(rejected.identity()).rejects.toThrow('EC2 metadata unavailable');
    expect(second.calls.filter(call => call.path === '/latest/api/token')).toHaveLength(2);
    expect(
      second.calls.filter(call => call.path === '/latest/dynamic/instance-identity/document')
    ).toHaveLength(2);
  });

  it('keeps an old-session MAC failure from failing a retry with a refreshed token', async () => {
    let currentTime = 0;
    let tokenCount = 0;
    let releaseOldPrefix!: () => void;
    const oldPrefixGate = new Promise<void>(resolve => {
      releaseOldPrefix = resolve;
    });
    let releaseOldMac!: () => void;
    const oldMacGate = new Promise<void>(resolve => {
      releaseOldMac = resolve;
    });
    let markOldPrefixStarted!: () => void;
    const oldPrefixStarted = new Promise<void>(resolve => {
      markOldPrefixStarted = resolve;
    });
    let markOldMacStarted!: () => void;
    const oldMacStarted = new Promise<void>(resolve => {
      markOldMacStarted = resolve;
    });
    let markToken3!: () => void;
    const token3Issued = new Promise<void>(resolve => {
      markToken3 = resolve;
    });
    let token3MacRequested = false;
    const fetcher: AwsFetch = async request => {
      const url = new URL(request.url);
      const token = request.headers.get('x-aws-ec2-metadata-token');
      if (url.pathname === '/latest/api/token') {
        const value = `token-${++tokenCount}`;
        if (tokenCount === 3) markToken3();
        return new Response(value);
      }
      if (url.pathname === '/latest/dynamic/instance-identity/document') {
        return new Response(JSON.stringify(identity));
      }
      if (url.pathname === '/latest/meta-data/mac') {
        if (token === 'token-2') {
          markOldMacStarted();
          await oldMacGate;
          return new Response(null, { status: 401 });
        }
        if (token === 'token-3') {
          token3MacRequested = true;
        }
        return new Response('12:34:56:78:9a:bc');
      }
      if (url.pathname.startsWith('/latest/meta-data/network/interfaces/macs/')) {
        if (token === 'token-2') {
          markOldPrefixStarted();
          await oldPrefixGate;
          return new Response(null, { status: 401 });
        }
        if (url.pathname.endsWith('/interface-id')) return new Response('eni-0123456789abcdef0');
        if (url.pathname.endsWith('/local-ipv4s')) return new Response('10.0.0.25');
        if (url.pathname.endsWith('/public-ipv4s')) return new Response('203.0.113.7');
      }
      return new Response('missing', { status: 404 });
    };
    const role = createInstanceRole(fetcher, () => currentTime);

    await role.networkState();
    currentTime = 55_000;
    await role.identity();
    currentTime = 59_000;
    const heldMacRequest = role.networkState();
    await oldPrefixStarted;
    currentTime = 60_000;
    const firstMacRequest = role.networkState();
    await oldMacStarted;
    releaseOldPrefix();
    await token3Issued;
    await sleep(0);
    const token3MacStartedWhileOldMacPending = token3MacRequested;
    releaseOldMac();

    await expect(heldMacRequest).resolves.toMatchObject({
      interfaceId: 'eni-0123456789abcdef0',
      publicIp: '203.0.113.7',
    });
    await expect(firstMacRequest).resolves.toMatchObject({
      interfaceId: 'eni-0123456789abcdef0',
      publicIp: '203.0.113.7',
    });
    expect(token3MacStartedWhileOldMacPending).toBe(true);
  });

  it('invalidates the cached MAC and retries once when the MAC lookup returns 404', async () => {
    let currentTime = 0;
    let failNextMac = false;
    const { fetcher, calls } = metadataFetch(path => {
      if (path === '/latest/meta-data/mac' && failNextMac) {
        failNextMac = false;
        return new Response(null, { status: 404 });
      }
      return undefined;
    });
    const role = createInstanceRole(fetcher, () => currentTime);
    await role.networkState();
    expect(calls.filter(call => call.path === '/latest/meta-data/mac')).toHaveLength(1);

    currentTime = 60_000;
    failNextMac = true;
    await expect(role.networkState()).resolves.toMatchObject({
      interfaceId: 'eni-0123456789abcdef0',
      publicIp: '203.0.113.7',
    });
    expect(calls.filter(call => call.path === '/latest/meta-data/mac')).toHaveLength(3);

    const failing = metadataFetch(path =>
      path === '/latest/meta-data/mac' ? new Response(null, { status: 404 }) : undefined
    );
    const rejected = createInstanceRole(failing.fetcher, () => 0);
    await expect(rejected.networkState()).rejects.toThrow('EC2 metadata unavailable');
    expect(failing.calls.filter(call => call.path === '/latest/meta-data/mac')).toHaveLength(2);
  });
});
