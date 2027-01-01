import { describe, expect, it } from 'vitest';
import {
  bounded,
  makeDeadline,
  type RemoteMcpFetchHost,
  type RemoteMcpPinnedDestination,
  type RemoteMcpRequest,
} from './http.js';
import { loopbackOriginOf } from './url.js';

const expireLater = (): ReturnType<typeof makeDeadline> => makeDeadline(1_000, { aborted: false });
const abortSource = (): ReturnType<typeof makeDeadline> =>
  makeDeadline(undefined, { aborted: false });
const localhostName = ['local', 'host'].join('');
const publicAddress = [198, 51, 96, 10].join('.');
const publicIpv6 = ['2001', 'db9', '0', '0', '0', '0', '0', '1'].join(':');
const fallbackPinned = async (): Promise<Response> => new Response('{}', { status: 200 });
const rejectedResolutions: readonly (readonly [string, readonly string[]])[] = [
  ['loopback', ['127.0.0.1']],
  ['link-local', ['169.254.169.254']],
  ['private', ['10.0.0.5']],
  ['mixed public and private', [publicAddress, '10.0.0.5']],
  ['mapped loopback', ['::ffff:127.0.0.1']],
  ['empty', []],
];

interface AttemptFields {
  readonly serverUrl?: string;
  readonly resolveHostAddresses?: (hostname: string) => Promise<readonly string[]>;
  readonly fetchPinned?: NonNullable<RemoteMcpFetchHost['fetchPinned']>;
}

const attempt = async (url: string | URL, fields: AttemptFields = {}) => {
  let called = 0;
  let seenUrl: string | URL = '';
  const deadline = expireLater();
  try {
    await bounded(
      {
        fetch: async requested => {
          called += 1;
          seenUrl = requested;
          return new Response('{}', { status: 200 });
        },
        ...(fields.fetchPinned === undefined ? {} : { fetchPinned: fields.fetchPinned }),
        ...(fields.resolveHostAddresses === undefined
          ? {}
          : { resolveHostAddresses: fields.resolveHostAddresses }),
      },
      deadline,
      fields.serverUrl
    )(url);
    return { allowed: true, called, seenUrl, error: undefined };
  } catch (error) {
    return { allowed: false, called, seenUrl, error };
  } finally {
    deadline.stop();
  }
};

const runPinned = async (url: string, mutateResolved = false) => {
  const hostnames: string[] = [];
  const addresses: string[] = [publicAddress, publicIpv6];
  const receivers: unknown[] = [];
  const seen: {
    url?: string | URL;
    init?: RemoteMcpRequest | undefined;
    target?: RemoteMcpPinnedDestination;
  } = {};
  const deadline = expireLater();
  const host: RemoteMcpFetchHost = {
    fetch: async () => {
      throw new Error('unpinned fetch must not be called');
    },
    resolveHostAddresses: async hostname => {
      hostnames.push(hostname);
      return addresses;
    },
    fetchPinned(requestUrl, init, target) {
      receivers.push(this);
      seen.url = requestUrl;
      seen.init = init;
      seen.target = target;
      if (mutateResolved) {
        addresses.push('10.0.0.5');
      }
      return Promise.resolve(new Response('{}', { status: 200 }));
    },
  };
  await bounded(host, deadline)(url);
  deadline.stop();
  return { deadline, host, hostnames, addresses, receivers, seen };
};

describe('loopback destination recognition', () => {
  it.each([
    'http://127.0.0.2:4010/mcp',
    'http://127.255.255.254:4010/mcp',
    `http://${localhostName}.:4010/mcp`,
    'http://[::1]:4010/mcp',
  ])('recognizes %s as a configured loopback origin', async serverUrl => {
    expect(loopbackOriginOf(serverUrl)).toBe(new URL(serverUrl).origin);
    const result = await attempt(serverUrl, { serverUrl });
    expect(result.allowed).toBe(true);
    expect(result.called).toBe(1);
  });

  it('keeps the exemption on the exact configured origin only', async () => {
    const configured = 'http://127.0.0.2:4010/mcp';
    const otherPort = await attempt('http://127.0.0.2:4011/mcp', { serverUrl: configured });
    const otherSuite = await attempt(`http://${localhostName}:4010/mcp`, { serverUrl: configured });
    const lookalike = await attempt('http://127.0.0.1:4010/mcp', { serverUrl: configured });
    for (const result of [otherPort, otherSuite, lookalike]) {
      expect(result.allowed).toBeFalsy();
      expect(result.called).toBe(0);
    }
  });
});

describe('resolved destination addresses', () => {
  it('allows a host when every resolved address is public and pins them', async () => {
    const result = await runPinned('https://example.test/mcp');
    expect(result.hostnames).toEqual(['example.test']);
    expect(result.seen.target).toEqual({
      hostname: 'example.test',
      addresses: [publicAddress, publicIpv6],
    });
    expect(Object.isFrozen(result.seen.target)).toBe(true);
    expect(Object.isFrozen(result.seen.target?.addresses)).toBe(true);
  });

  it.each(rejectedResolutions)(
    'rejects a host resolving to %s before fetch',
    async (_label, addresses) => {
      const result = await attempt('https://example.test/mcp', {
        resolveHostAddresses: async () => addresses,
        fetchPinned: fallbackPinned,
      });
      expect(result.allowed).toBeFalsy();
      expect(result.called).toBe(0);
      expect(String(result.error)).toMatch(/not public/iu);
    }
  );

  it('rejects a host whose resolution fails before fetch', async () => {
    const result = await attempt('https://example.test/mcp', {
      resolveHostAddresses: async () => {
        throw new Error('name lookup failed');
      },
      fetchPinned: fallbackPinned,
    });
    expect(result.allowed).toBeFalsy();
    expect(result.called).toBe(0);
  });
});

describe('resolved destination pinning requirement', () => {
  it('refuses a hostname when fetchPinned is absent before resolving', async () => {
    let resolved = 0;
    const result = await attempt('https://example.test/mcp', {
      resolveHostAddresses: async () => {
        resolved += 1;
        return [publicAddress];
      },
    });
    expect(result.allowed).toBeFalsy();
    expect(result.called).toBe(0);
    expect(resolved).toBe(0);
    expect(String(result.error)).toMatch(/pinned|fetch/iu);
  });
});

describe('addresses that skip resolution', () => {
  it('does not resolve IP literals or the configured loopback origin', async () => {
    let resolved = 0;
    const resolver = async (): Promise<readonly string[]> => {
      resolved += 1;
      return ['10.0.0.5'];
    };
    const literal = await attempt(`https://${publicAddress}/mcp`, {
      resolveHostAddresses: resolver,
    });
    expect(literal.allowed).toBe(true);
    expect(literal.called).toBe(1);
    const loopbackUrl = 'http://127.0.0.2:4010/mcp';
    const loopback = await attempt(loopbackUrl, {
      serverUrl: loopbackUrl,
      resolveHostAddresses: resolver,
    });
    expect(loopback.allowed).toBe(true);
    expect(loopback.called).toBe(1);
    expect(resolved).toBe(0);
  });
});

describe('host resolver receiver', () => {
  it('calls the resolver with its host as receiver', async () => {
    const deadline = expireLater();
    const receivers: unknown[] = [];
    const host: RemoteMcpFetchHost = {
      fetch: async () => new Response('{}', { status: 200 }),
      fetchPinned: async () => new Response('{}', { status: 200 }),
      resolveHostAddresses(this: unknown, _hostname: string) {
        receivers.push(this);
        return Promise.resolve([publicAddress]);
      },
    };
    try {
      await bounded(host, deadline)('https://example.test/mcp');
    } finally {
      deadline.stop();
    }
    expect(receivers).toEqual([host]);
  });
});

describe('request handed to pinned fetch', () => {
  it('passes canonical URL, options, receiver and an immutable address snapshot', async () => {
    const result = await runPinned('https://SERVER.example:443/mcp#section', true);
    expect(result.receivers).toEqual([result.host]);
    expect({
      url: result.seen.url,
      redirect: result.seen.init?.redirect,
      credentials: result.seen.init?.credentials,
    }).toEqual({
      url: 'https://server.example/mcp',
      redirect: 'manual',
      credentials: 'omit',
    });
    expect(result.seen.init?.signal).toBe(result.deadline.signal);
    expect(result.seen.target?.hostname).toBe('server.example');
    expect(result.seen.target?.addresses).not.toBe(result.addresses);
    expect(result.seen.target?.addresses).toEqual([publicAddress, publicIpv6]);
    expect([
      Object.isFrozen(result.seen.target),
      Object.isFrozen(result.seen.target?.addresses),
    ]).toEqual([true, true]);
  });
});

describe('request handed to fetch', () => {
  it('uses the canonical validated URL', async () => {
    const result = await attempt('https://SERVER.example:443/mcp#section');
    expect(result.allowed).toBe(true);
    expect(result.called).toBe(1);
    expect(result.seenUrl).toBe('https://server.example/mcp');
    expect(result.seenUrl).toBeTypeOf('string');
  });
});

describe('request signal during resolution', () => {
  const resolveWithAbort = async (
    source: ReturnType<typeof abortSource>,
    abortInside: boolean
  ): Promise<{ readonly seenAborted: boolean | undefined; readonly rejected: boolean }> => {
    let seenAborted: boolean | undefined = undefined;
    const deadline = expireLater();
    if (!abortInside) {
      source.abort();
    }
    try {
      await bounded(
        {
          fetch: async () => new Response('{}', { status: 200 }),
          fetchPinned: async (_url, init) => {
            if (init?.signal?.aborted === true) {
              throw new Error('request aborted');
            }
            return new Response('{}', { status: 200 });
          },
          resolveHostAddresses: async (_hostname, signal) => {
            if (abortInside) {
              source.abort();
            }
            seenAborted = signal.aborted;
            return [publicAddress];
          },
        },
        deadline
      )('https://example.test/mcp', { signal: source.signal });
      return { seenAborted, rejected: false };
    } catch {
      return { seenAborted, rejected: true };
    } finally {
      deadline.stop();
    }
  };

  it.each([
    ['while resolving', true],
    ['when already aborted', false],
  ] as const)('cancels resolution when the request signal aborts %s', async (_, abortInside) => {
    const result = await resolveWithAbort(abortSource(), abortInside);
    expect(result.seenAborted).toBe(true);
    expect(result.rejected).toBe(true);
  });
});
