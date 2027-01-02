import { describe, expect, it } from 'vitest';
import { bounded } from './http.js';
import { assertAllowedResolvedDestination, loopbackOriginOf } from './url.js';
import {
  abortableReply,
  abortSource,
  attempt,
  expireLater,
  pinnedAbortableReply,
  pinnedReply,
} from './destination-fixture.js';

const localhostName = ['local', 'host'].join('');
const addressOf = (octets: readonly number[]): string => octets.join('.');
const publicAddress = addressOf([198, 51, 96, 10]);
const publicIpv6 = ['2001', 'db9', '0', '0', '0', '0', '0', '1'].join(':');
const rejectedResolutions: readonly (readonly [string, readonly string[]])[] = [
  ['loopback', ['127.0.0.1']],
  ['link-local', ['169.254.169.254']],
  ['private', ['10.0.0.5']],
  ['mixed public and private', [publicAddress, '10.0.0.5']],
  ['mapped loopback', ['::ffff:127.0.0.1']],
  ['mapped IPv4', [`::ffff:${publicAddress}`]],
  ['reserved IPv4', [addressOf([192, 31, 196, 1])]],
  ['reserved IPv6', ['2001:100::1']],
  ['empty', []],
];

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

  it('keeps the exemption on the exact configured origin', async () => {
    const configured = 'http://127.0.0.2:4010/mcp';
    const results = await Promise.all(
      ['http://127.0.0.2:4011/mcp', `http://${localhostName}:4010/mcp`].map(candidate =>
        attempt(candidate, { serverUrl: configured })
      )
    );
    for (const result of results) {
      expect(result.allowed).toBeFalsy();
      expect(result.called).toBe(0);
    }
  });

  it('does not exempt non-loopback hosts that resemble one', async () => {
    const configured = 'http://127.0.0.2:4010/mcp';
    const result = await attempt('http://127.0.0.1:4010/mcp', { serverUrl: configured });
    expect(result.allowed).toBeFalsy();
    expect(result.called).toBe(0);
  });
});

describe('resolved destination addresses', () => {
  it('allows a host when every resolved address is public and pins them', async () => {
    const resolved: string[] = [];
    const result = await attempt('https://example.test/mcp', {
      resolveHostAddresses: async hostname => {
        resolved.push(hostname);
        return [publicAddress, publicIpv6];
      },
      fetchPinned: pinnedReply,
    });
    expect(result.allowed).toBe(true);
    expect(result.called).toBe(0);
    expect(result.pinnedCalled).toBe(1);
    expect(result.seenUrl).toBe('https://example.test/mcp');
    expect(result.seenAddresses).toEqual([publicAddress, publicIpv6]);
    expect(resolved).toEqual(['example.test']);
  });

  it('refuses a resolved host when the host has no pinned fetch', async () => {
    const result = await attempt('https://example.test/mcp', {
      resolveHostAddresses: async () => [publicAddress],
    });
    expect(result.allowed).toBeFalsy();
    expect(result.called).toBe(0);
    expect(result.pinnedCalled).toBe(0);
    expect(String(result.error)).toMatch(/pinned fetch/iu);
  });

  it('pins a snapshot of the validated addresses', async () => {
    const resolved = [publicAddress];
    const deadline = expireLater();
    try {
      const addresses = await assertAllowedResolvedDestination(
        new URL('https://example.test/mcp'),
        {
          loopbackOrigin: undefined,
          resolveHostAddresses: async () => resolved,
          signal: deadline.signal,
        }
      );
      resolved.push(publicIpv6);
      expect(addresses).toEqual([publicAddress]);
    } finally {
      deadline.stop();
    }
  });
});

describe('resolved destinations that are refused', () => {
  it.each(rejectedResolutions)(
    'rejects a host resolving to %s before fetch',
    async (_label, addresses) => {
      const result = await attempt('https://example.test/mcp', {
        resolveHostAddresses: async () => addresses,
        fetchPinned: pinnedReply,
      });
      expect(result.allowed).toBeFalsy();
      expect(result.called).toBe(0);
      expect(result.pinnedCalled).toBe(0);
      expect(String(result.error)).toMatch(/not public/iu);
    }
  );

  it('rejects a host whose resolution fails before fetch', async () => {
    const result = await attempt('https://example.test/mcp', {
      resolveHostAddresses: async () => {
        throw new Error('name lookup failed');
      },
      fetchPinned: pinnedReply,
    });
    expect(result.allowed).toBeFalsy();
    expect(result.called).toBe(0);
    expect(result.pinnedCalled).toBe(0);
  });

  it('refuses a redirected reply from the pinned fetch', async () => {
    const result = await attempt('https://example.test/mcp', {
      resolveHostAddresses: async () => [publicAddress],
      fetchPinned: async () => new Response('{}', { status: 302 }),
    });
    expect(result.allowed).toBeFalsy();
    expect(result.pinnedCalled).toBe(1);
    expect(String(result.error)).toMatch(/redirected/iu);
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
    const loopbackUrl = 'http://127.0.0.2:4010/mcp';
    const loopback = await attempt(loopbackUrl, {
      serverUrl: loopbackUrl,
      resolveHostAddresses: resolver,
    });
    expect(loopback.allowed).toBe(true);
    expect(resolved).toBe(0);
  });
});

describe('receiver of host methods', () => {
  it('calls the resolver and pinned fetch with their host as receiver', async () => {
    const deadline = expireLater();
    const receivers: unknown[] = [];
    const host = {
      fetch: pinnedReply,
      resolveHostAddresses(this: unknown, _hostname: string) {
        receivers.push(this);
        return Promise.resolve([publicAddress]);
      },
      fetchPinned(this: unknown, _url: string | URL, _addresses: readonly string[]) {
        receivers.push(this);
        return pinnedReply();
      },
    };
    try {
      await bounded(host, deadline)('https://example.test/mcp');
    } finally {
      deadline.stop();
    }
    expect(receivers).toEqual([host, host]);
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
          fetch: abortableReply,
          resolveHostAddresses: async (_hostname, signal) => {
            if (abortInside) {
              source.abort();
            }
            seenAborted = signal.aborted;
            return [publicAddress];
          },
          fetchPinned: pinnedAbortableReply,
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

  it('cancels resolution when the request signal aborts while resolving', async () => {
    const result = await resolveWithAbort(abortSource(), true);
    expect(result.seenAborted).toBe(true);
    expect(result.rejected).toBe(true);
  });

  it('cancels resolution when the request signal is already aborted', async () => {
    const result = await resolveWithAbort(abortSource(), false);
    expect(result.seenAborted).toBe(true);
    expect(result.rejected).toBe(true);
  });
});
