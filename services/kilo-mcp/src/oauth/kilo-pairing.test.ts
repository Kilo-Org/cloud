import { describe, expect, it, vi } from 'vitest';
import { USER_ME_QUERY_PATH, fetchUserIsAdmin } from './kilo-pairing';

const WEB = 'https://app.kilo.test';

type FetchCall = [string, RequestInit | undefined];

function fetchMock(
  impl: (url: string, init?: RequestInit) => Response | Promise<Response>
): typeof fetch & { mock: { calls: FetchCall[] } } {
  return vi.fn(async (input: string | URL, init?: RequestInit) =>
    impl(String(input), init)
  ) as unknown as typeof fetch & { mock: { calls: FetchCall[] } };
}

function forwardedHeaders(init: RequestInit | undefined): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>;
}

describe('fetchUserIsAdmin', () => {
  function meFetch(isAdmin: unknown): typeof fetch & { mock: { calls: FetchCall[] } } {
    return fetchMock(() => Response.json({ result: { data: { isAdmin } } }));
  }

  it('calls user.getMe with the Kilo bearer and reads the trusted flag', async () => {
    const fetchImpl = meFetch(true);
    await expect(fetchUserIsAdmin({ webBaseUrl: WEB, fetchImpl }, 'kilo-tok-1')).resolves.toBe(
      true
    );
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(`${WEB}/api/trpc/${USER_ME_QUERY_PATH}`);
    expect(forwardedHeaders(init).Authorization).toBe('Bearer kilo-tok-1');
    expect(init?.redirect).toBe('manual');
    await expect(
      fetchUserIsAdmin({ webBaseUrl: WEB, fetchImpl: meFetch(false) }, 'k')
    ).resolves.toBe(false);
  });

  it('forwards validated W3C trace headers when trace is provided and omits them otherwise', async () => {
    const trace = {
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      tracestate: 'kilo=1',
      baggage: 'tenant=fixture',
    };
    const traced = meFetch(true);
    await expect(
      fetchUserIsAdmin({ webBaseUrl: WEB, fetchImpl: traced, trace }, 'kilo-tok-1')
    ).resolves.toBe(true);
    const tracedHeaders = forwardedHeaders(traced.mock.calls[0]![1]);
    expect(tracedHeaders['traceparent']).toBe(trace.traceparent);
    expect(tracedHeaders['tracestate']).toBe(trace.tracestate);
    expect(tracedHeaders['baggage']).toBe(trace.baggage);

    const untraced = meFetch(true);
    await expect(
      fetchUserIsAdmin({ webBaseUrl: WEB, fetchImpl: untraced }, 'kilo-tok-1')
    ).resolves.toBe(true);
    const untracedHeaders = forwardedHeaders(untraced.mock.calls[0]![1]);
    expect(untracedHeaders['traceparent']).toBeUndefined();
    expect(untracedHeaders['tracestate']).toBeUndefined();
    expect(untracedHeaders['baggage']).toBeUndefined();
  });

  it('does not follow redirects and rejects 3xx responses with the live Kilo bearer', async () => {
    const fetchImpl = fetchMock(
      () =>
        new Response('', {
          status: 302,
          headers: { Location: 'https://attacker.example/steal' },
        })
    );
    await expect(
      fetchUserIsAdmin({ webBaseUrl: WEB, fetchImpl }, 'kilo-live-secret')
    ).rejects.toThrow('user.getMe upstream redirected (302)');
    const [, init] = fetchImpl.mock.calls[0]!;
    expect(init?.redirect).toBe('manual');
  });

  it('answers false for a missing or mistyped flag, never a sentinel', async () => {
    await expect(
      fetchUserIsAdmin({ webBaseUrl: WEB, fetchImpl: meFetch(undefined) }, 'k')
    ).resolves.toBe(false);
    await expect(
      fetchUserIsAdmin({ webBaseUrl: WEB, fetchImpl: meFetch('true') }, 'k')
    ).resolves.toBe(false);
    await expect(
      fetchUserIsAdmin(
        { webBaseUrl: WEB, fetchImpl: fetchMock(() => Response.json({ nope: 1 })) },
        'k'
      )
    ).resolves.toBe(false);
  });

  it('throws on a non-OK status so the caller can tell it apart from false', async () => {
    await expect(
      fetchUserIsAdmin(
        { webBaseUrl: WEB, fetchImpl: fetchMock(() => new Response('', { status: 500 })) },
        'k'
      )
    ).rejects.toThrow();
    await expect(
      fetchUserIsAdmin(
        { webBaseUrl: WEB, fetchImpl: fetchMock(() => new Response('', { status: 401 })) },
        'k'
      )
    ).rejects.toThrow();
  });

  it('throws on a transport failure without leaking it as false', async () => {
    await expect(
      fetchUserIsAdmin(
        { webBaseUrl: WEB, fetchImpl: fetchMock(() => Promise.reject(new Error('down'))) },
        'k'
      )
    ).rejects.toThrow();
  });
});
