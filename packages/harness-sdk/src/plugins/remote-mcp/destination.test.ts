import { describe, expect, it } from 'vitest';
import { bounded, makeDeadline, type RemoteMcpAbort } from './http.js';
import { loopbackOriginOf } from './url.js';

const expireLater = (): ReturnType<typeof makeDeadline> => makeDeadline(1_000, { aborted: false });
const abortSource = (): { readonly signal: RemoteMcpAbort; readonly abort: () => void } => {
  const listeners = new Set<() => void>();
  let aborted = false;
  return {
    signal: {
      get aborted() {
        return aborted;
      },
      addEventListener(_type, listener) {
        listeners.add(listener);
      },
      removeEventListener(_type, listener) {
        listeners.delete(listener);
      },
    },
    abort: () => {
      if (aborted) {
        return;
      }
      aborted = true;
      for (const listener of listeners) {
        listener();
      }
    },
  };
};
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
  ['empty', []],
];

const attempt = async (
  url: string | URL,
  fields: {
    readonly serverUrl?: string;
    readonly resolveHostAddresses?: (hostname: string) => Promise<readonly string[]>;
  } = {}
): Promise<{
  readonly allowed: boolean;
  readonly called: number;
  readonly seenUrl: string | URL | undefined;
  readonly error: unknown;
}> => {
  let called = 0;
  let seenUrl: string | URL | undefined = undefined;
  const deadline = expireLater();
  try {
    await bounded(
      {
        fetch: async requested => {
          called += 1;
          seenUrl = requested;
          return new Response('{}', { status: 200 });
        },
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
    const otherPort = await attempt('http://127.0.0.2:4011/mcp', { serverUrl: configured });
    expect(otherPort.allowed).toBeFalsy();
    expect(otherPort.called).toBe(0);
    const otherSuite = await attempt(`http://${localhostName}:4010/mcp`, {
      serverUrl: configured,
    });
    expect(otherSuite.allowed).toBeFalsy();
    expect(otherSuite.called).toBe(0);
  });

  it('does not exempt non-loopback hosts that resemble one', async () => {
    const configured = 'http://127.0.0.2:4010/mcp';
    const result = await attempt('http://127.0.0.1:4010/mcp', { serverUrl: configured });
    expect(result.allowed).toBeFalsy();
    expect(result.called).toBe(0);
  });
});

describe('resolved destination addresses', () => {
  it('allows a host when every resolved address is public', async () => {
    const resolved: string[] = [];
    const result = await attempt('https://example.test/mcp', {
      resolveHostAddresses: async hostname => {
        resolved.push(hostname);
        return [publicAddress, publicIpv6];
      },
    });
    expect(result.allowed).toBe(true);
    expect(result.called).toBe(1);
    expect(resolved).toEqual(['example.test']);
  });

  it.each(rejectedResolutions)(
    'rejects a host resolving to %s before fetch',
    async (_label, addresses) => {
      const result = await attempt('https://example.test/mcp', {
        resolveHostAddresses: async () => addresses,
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
    });
    expect(result.allowed).toBeFalsy();
    expect(result.called).toBe(0);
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

describe('host resolver receiver', () => {
  it('calls the resolver with its host as receiver', async () => {
    const deadline = expireLater();
    const receivers: unknown[] = [];
    const host = {
      fetch: async () => new Response('{}', { status: 200 }),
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
          fetch: async (_url, init) => {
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
