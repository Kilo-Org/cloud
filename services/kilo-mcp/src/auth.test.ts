import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearKiloSessionTokenCache,
  forwardedAuthFromProps,
  ORGANIZATION_ID_HEADER,
  verifyKiloSessionToken,
} from './auth';
import type { GrantProps } from './types';

describe('auth (props-derived identity)', () => {
  it('names the organization header apps/web reads', () => {
    expect(ORGANIZATION_ID_HEADER).toBe('x-kilocode-organizationid');
  });

  it('forwards the grant Kilo token and organization as a bearer + org header value', () => {
    const auth = forwardedAuthFromProps({
      kiloUserId: 'user-1',
      organizationId: 'org-uuid-1',
      kiloToken: 'kilo-tok',
      clientId: 'client-1',
    });
    expect(auth).toEqual({
      authorization: 'Bearer kilo-tok',
      organizationId: 'org-uuid-1',
      kiloUserId: 'user-1',
      clientId: 'client-1',
      adminEnabled: false,
      adminEligible: false,
    });
  });

  it('omits the organization for a personal grant (a caller header is never consulted)', () => {
    const auth = forwardedAuthFromProps({
      kiloUserId: 'user-1',
      organizationId: null,
      kiloToken: 'kilo-tok',
      clientId: 'client-1',
    });
    expect(auth.organizationId).toBeUndefined();
    expect(auth.authorization).toBe('Bearer kilo-tok');
  });

  it('forwards the admin opt-in when the grant props carry it', () => {
    const auth = forwardedAuthFromProps({
      kiloUserId: 'user-1',
      organizationId: null,
      kiloToken: 'kilo-tok',
      clientId: 'client-1',
      adminEnabled: true,
    });
    expect(auth.adminEnabled).toBe(true);
  });

  it('fails closed for a grant issued before the admin opt-in existed', () => {
    const auth = forwardedAuthFromProps({
      kiloUserId: 'user-1',
      organizationId: null,
      kiloToken: 'kilo-tok',
      clientId: 'client-1',
    });
    expect(auth.adminEnabled).toBe(false);
  });

  it('fails closed when the grant opted out', () => {
    const auth = forwardedAuthFromProps({
      kiloUserId: 'user-1',
      organizationId: null,
      kiloToken: 'kilo-tok',
      clientId: 'client-1',
      adminEnabled: false,
    });
    expect(auth.adminEnabled).toBe(false);
  });

  it('forwards the admin eligibility the grant carries', () => {
    const auth = forwardedAuthFromProps({
      kiloUserId: 'user-1',
      organizationId: null,
      kiloToken: 'kilo-tok',
      clientId: 'client-1',
      adminEligible: true,
    });
    expect(auth.adminEligible).toBe(true);
  });

  it('fails closed for admin eligibility: absent and non-true stay false', () => {
    for (const props of [
      { adminEligible: undefined },
      { adminEligible: false },
      // A pre-feature grant carries no adminEligible key at all.
      {},
    ] as Array<Pick<GrantProps, 'adminEligible'>>) {
      const auth = forwardedAuthFromProps({
        kiloUserId: 'user-1',
        organizationId: null,
        kiloToken: 'kilo-tok',
        clientId: 'client-1',
        ...props,
      });
      expect(auth.adminEligible).toBe(false);
    }
  });

  it('forwards the grant connection id the protected tools bind a request to', () => {
    const auth = forwardedAuthFromProps({
      kiloUserId: 'user-1',
      organizationId: null,
      kiloToken: 'kilo-tok',
      clientId: 'client-1',
      sessionId: 'sess-1',
    });
    expect(auth.sessionId).toBe('sess-1');
  });

  it('omits the connection id when the grant carries none or an empty one', () => {
    for (const sessionId of [undefined, '']) {
      const auth = forwardedAuthFromProps({
        kiloUserId: 'user-1',
        organizationId: null,
        kiloToken: 'kilo-tok',
        clientId: 'client-1',
        sessionId,
      });
      expect(auth.sessionId).toBeUndefined();
      expect('sessionId' in auth).toBe(false);
    }
  });
});

/**
 * The session-token verifier: apps/web's `GET /api/user` is the only trust
 * anchor. The fake fetch records the outgoing request; no live network runs.
 */
describe('verifyKiloSessionToken (apps/web is the trust anchor)', () => {
  afterEach(() => {
    clearKiloSessionTokenCache();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function fetchStub(handler: (url: string, init: RequestInit) => Promise<Response>) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const request: RequestInit = init ?? {};
      calls.push({ url: String(url), init: request });
      return handler(String(url), request);
    });
    return { calls, fetchImpl: fetchImpl as unknown as typeof fetch };
  }

  it('a 200 /api/user yields the identity and the request carried the bearer', async () => {
    const { calls, fetchImpl } = fetchStub(async () =>
      Response.json({ id: 'user-7', email: 'someone@example.com' })
    );
    const identity = await verifyKiloSessionToken({
      webBaseUrl: 'https://app.kilo.ai',
      token: 'kilo-session-token',
      fetchImpl,
    });

    expect(identity).toEqual({ kiloUserId: 'user-7' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://app.kilo.ai/api/user');
    expect(calls[0]!.init.method).toBe('GET');
    expect(calls[0]!.init.redirect).toBe('manual');
    expect((calls[0]!.init.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer kilo-session-token'
    );
  });

  it('forwards validated W3C trace headers to /api/user and omits them when absent', async () => {
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const tracestate = 'vendor=value';
    const baggage = 'tenant=abc';
    const { calls, fetchImpl } = fetchStub(async () => Response.json({ id: 'user-7' }));

    await verifyKiloSessionToken({
      webBaseUrl: 'https://app.kilo.ai',
      token: 'traced-token',
      fetchImpl,
      trace: {
        traceparent,
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: '00f067aa0ba902b7',
        tracestate,
        baggage,
      },
    });
    const tracedHeaders = calls[0]!.init.headers as Record<string, string>;
    expect(tracedHeaders['traceparent']).toBe(traceparent);
    expect(tracedHeaders['tracestate']).toBe(tracestate);
    expect(tracedHeaders['baggage']).toBe(baggage);

    await verifyKiloSessionToken({
      webBaseUrl: 'https://app.kilo.ai',
      token: 'untraced-token',
      fetchImpl,
    });
    const untracedHeaders = calls[1]!.init.headers as Record<string, string>;
    expect(untracedHeaders).not.toHaveProperty('traceparent');
    expect(untracedHeaders).not.toHaveProperty('tracestate');
    expect(untracedHeaders).not.toHaveProperty('baggage');
  });

  it('does not include trace context in the verification cache key', async () => {
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const { calls, fetchImpl } = fetchStub(async () => Response.json({ id: 'user-7' }));
    const base = { webBaseUrl: 'https://app.kilo.ai', token: 'cache-trace-token', fetchImpl };
    await verifyKiloSessionToken({
      ...base,
      trace: {
        traceparent,
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: '00f067aa0ba902b7',
      },
    });
    await verifyKiloSessionToken(base);
    expect(calls).toHaveLength(1);
  });
  it('reuses a positive verification for the same base URL and token', async () => {
    const { calls, fetchImpl } = fetchStub(async () => Response.json({ id: 'user-7' }));
    const options = {
      webBaseUrl: 'https://app.kilo.ai',
      token: 'cache-token',
      fetchImpl,
    };
    const first = await verifyKiloSessionToken(options);
    const second = await verifyKiloSessionToken(options);
    expect(first).toEqual({ kiloUserId: 'user-7' });
    expect(second).toEqual({ kiloUserId: 'user-7' });
    expect(calls).toHaveLength(1);
  });

  it('does not cache failures and revalidates on the next call', async () => {
    const responses = [
      new Response('unauthorized', { status: 401 }),
      Response.json({ id: 'user-7' }),
    ];
    const { calls, fetchImpl } = fetchStub(async () => responses.shift()!);
    const options = { webBaseUrl: 'https://app.kilo.ai', token: 'retry-token', fetchImpl };
    expect(await verifyKiloSessionToken(options)).toBeNull();
    expect(await verifyKiloSessionToken(options)).toEqual({ kiloUserId: 'user-7' });
    expect(calls).toHaveLength(2);
  });

  it('reuses within the 5s TTL and refreshes right after it expires', async () => {
    let nowMs = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    const { calls, fetchImpl } = fetchStub(async () => Response.json({ id: 'user-7' }));
    const options = { webBaseUrl: 'https://app.kilo.ai', token: 'ttl-token', fetchImpl };
    await verifyKiloSessionToken(options);
    nowMs += 4_999;
    expect(await verifyKiloSessionToken(options)).toEqual({ kiloUserId: 'user-7' });
    expect(calls).toHaveLength(1);
    nowMs += 2;
    expect(await verifyKiloSessionToken(options)).toEqual({ kiloUserId: 'user-7' });
    expect(calls).toHaveLength(2);
  });

  it('clamps the cache lifetime to cloudAgentAuthority.expiresAt', async () => {
    let nowMs = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    const authority = {
      version: 1 as const,
      ownerId: 'user-7',
      parentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
      organizationId: null,
      authorizationId: '22222222-2222-4222-8222-222222222222',
      expiresAt: Math.floor(nowMs / 1000) + 2,
    };
    const { calls, fetchImpl } = fetchStub(async () =>
      Response.json({ id: 'user-7', cloudAgentAuthority: authority })
    );
    const options = { webBaseUrl: 'https://app.kilo.ai', token: 'authority-token', fetchImpl };
    expect(await verifyKiloSessionToken(options)).toEqual({
      kiloUserId: 'user-7',
      cloudAgentAuthority: authority,
    });
    nowMs = authority.expiresAt * 1000;
    expect(await verifyKiloSessionToken(options)).toBeNull();
    expect(calls).toHaveLength(2);
  });

  it('bounds the cache with LRU eviction', async () => {
    const { calls, fetchImpl } = fetchStub(async () => Response.json({ id: 'user-7' }));
    for (let index = 0; index < 300; index++) {
      await verifyKiloSessionToken({
        webBaseUrl: 'https://app.kilo.ai',
        token: `lru-${index}`,
        fetchImpl,
      });
    }
    expect(calls).toHaveLength(300);
    await verifyKiloSessionToken({
      webBaseUrl: 'https://app.kilo.ai',
      token: 'lru-299',
      fetchImpl,
    });
    expect(calls).toHaveLength(300);
    await verifyKiloSessionToken({
      webBaseUrl: 'https://app.kilo.ai',
      token: 'lru-0',
      fetchImpl,
    });
    expect(calls).toHaveLength(301);
  });

  it('supports explicit clearing', async () => {
    const { calls, fetchImpl } = fetchStub(async () => Response.json({ id: 'user-7' }));
    const options = { webBaseUrl: 'https://app.kilo.ai', token: 'clear-token', fetchImpl };
    await verifyKiloSessionToken(options);
    clearKiloSessionTokenCache();
    await verifyKiloSessionToken(options);
    expect(calls).toHaveLength(2);
  });

  it('a non-2xx response yields null', async () => {
    const { fetchImpl } = fetchStub(async () => new Response('unauthorized', { status: 401 }));
    expect(
      await verifyKiloSessionToken({
        webBaseUrl: 'https://app.kilo.ai',
        token: 'bad-token',
        fetchImpl,
      })
    ).toBeNull();
  });

  it('a rejected fetch yields null (transport error or timeout)', async () => {
    const network = fetchStub(async () => {
      throw new Error('network down');
    });
    expect(
      await verifyKiloSessionToken({
        webBaseUrl: 'https://app.kilo.ai',
        token: 'kilo-session-token',
        fetchImpl: network.fetchImpl,
      })
    ).toBeNull();

    const timedOut = fetchStub(async () => {
      throw new DOMException('The operation was aborted', 'AbortError');
    });
    expect(
      await verifyKiloSessionToken({
        webBaseUrl: 'https://app.kilo.ai',
        token: 'kilo-session-token',
        fetchImpl: timedOut.fetchImpl,
      })
    ).toBeNull();
  });

  it('a malformed or id-less body yields null', async () => {
    const bodies = [
      new Response('not json', { status: 200 }),
      Response.json({}),
      Response.json({ id: '' }),
      Response.json({ id: 42 }),
      Response.json([{ id: 'user-1' }]),
    ];
    for (const response of bodies) {
      const { fetchImpl } = fetchStub(async () => response);
      expect(
        await verifyKiloSessionToken({
          webBaseUrl: 'https://app.kilo.ai',
          token: 'kilo-session-token',
          fetchImpl,
        })
      ).toBeNull();
    }
  });

  it('never logs the token', async () => {
    const spies = ['log', 'warn', 'error'].map(level =>
      vi.spyOn(console, level as 'log').mockImplementation(() => {})
    );
    try {
      const { fetchImpl } = fetchStub(async () => Response.json({ id: 'user-7' }));
      await verifyKiloSessionToken({
        webBaseUrl: 'https://app.kilo.ai',
        token: 'kilo-session-token',
        fetchImpl,
      });
      for (const spy of spies) {
        expect(spy.mock.calls.flat().join(' ')).not.toContain('kilo-session-token');
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  function captureErrorLogs(): string[] {
    const logs: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(arg => (typeof arg === 'string' ? arg : String(arg))).join(' '));
    });
    return logs;
  }

  function parseSingleLog(logs: string[]): Record<string, unknown> {
    expect(logs).toHaveLength(1);
    return JSON.parse(logs[0]!) as Record<string, unknown>;
  }

  it('emits bounded structured diagnostics for non-OK upstream statuses', async () => {
    for (const status of [401, 503]) {
      const logs = captureErrorLogs();
      const { fetchImpl } = fetchStub(async () => new Response('secret-body', { status }));
      expect(
        await verifyKiloSessionToken({
          webBaseUrl: 'https://app.kilo.ai',
          token: 'kilo-session-token',
          fetchImpl,
        })
      ).toBeNull();
      expect(parseSingleLog(logs)).toEqual({
        event: 'kilo_mcp.session_token_verify.failed',
        reason: 'http_error',
        status,
      });
      expect(logs[0]).not.toContain('kilo-session-token');
      expect(logs[0]).not.toContain('https://app.kilo.ai');
      expect(logs[0]).not.toContain('secret-body');
      vi.restoreAllMocks();
    }
  });

  it('logs only bounded metadata for transport failures', async () => {
    const logs = captureErrorLogs();
    const network = fetchStub(async () => {
      const error = Object.assign(
        new TypeError('failed https://app.kilo.ai Bearer kilo-session-token'),
        { cause: { code: 'ECONNREFUSED' } }
      );
      throw error;
    });
    expect(
      await verifyKiloSessionToken({
        webBaseUrl: 'https://app.kilo.ai',
        token: 'kilo-session-token',
        fetchImpl: network.fetchImpl,
      })
    ).toBeNull();
    expect(parseSingleLog(logs)).toEqual({
      event: 'kilo_mcp.session_token_verify.failed',
      reason: 'fetch_error',
      errorName: 'TypeError',
      errorCode: 'ECONNREFUSED',
    });
    expect(logs[0]).not.toContain('kilo-session-token');
    expect(logs[0]).not.toContain('https://app.kilo.ai');
    vi.restoreAllMocks();

    const nonErrorLogs = captureErrorLogs();
    const thrown = fetchStub(async () => {
      throw { name: 'Unsafe Name', code: 'bad code and token kilo-session-token' };
    });
    expect(
      await verifyKiloSessionToken({
        webBaseUrl: 'https://app.kilo.ai',
        token: 'kilo-session-token',
        fetchImpl: thrown.fetchImpl,
      })
    ).toBeNull();
    expect(parseSingleLog(nonErrorLogs)).toEqual({
      event: 'kilo_mcp.session_token_verify.failed',
      reason: 'fetch_error',
      errorName: 'NonError',
    });
  });

  it('classifies timeouts and malformed JSON responses', async () => {
    for (const name of ['AbortError', 'TimeoutError']) {
      const logs = captureErrorLogs();
      const timedOut = fetchStub(async () => {
        throw new DOMException('timed out with kilo-session-token', name);
      });
      expect(
        await verifyKiloSessionToken({
          webBaseUrl: 'https://app.kilo.ai',
          token: 'kilo-session-token',
          fetchImpl: timedOut.fetchImpl,
        })
      ).toBeNull();
      expect(parseSingleLog(logs)).toEqual({
        event: 'kilo_mcp.session_token_verify.failed',
        reason: 'timeout',
        errorName: name,
      });
      expect(logs[0]).not.toContain('kilo-session-token');
      vi.restoreAllMocks();
    }

    for (const [thrown, expectedName] of [
      [new DOMException('timed out', 'Timeout Error kilo-session-token'), 'NonError'],
      [{ name: 'TimeoutError' }, 'NonError'],
    ] as const) {
      const logs = captureErrorLogs();
      const { fetchImpl } = fetchStub(async () => {
        throw thrown;
      });
      expect(
        await verifyKiloSessionToken({
          webBaseUrl: 'https://app.kilo.ai',
          token: 'kilo-session-token',
          fetchImpl,
        })
      ).toBeNull();
      expect(parseSingleLog(logs)).toEqual({
        event: 'kilo_mcp.session_token_verify.failed',
        reason: 'fetch_error',
        errorName: expectedName,
      });
      expect(logs[0]).not.toContain('kilo-session-token');
      vi.restoreAllMocks();
    }

    const malformedLogs = captureErrorLogs();
    const malformed = fetchStub(
      async () => new Response('not json kilo-session-token', { status: 200 })
    );
    expect(
      await verifyKiloSessionToken({
        webBaseUrl: 'https://app.kilo.ai',
        token: 'kilo-session-token',
        fetchImpl: malformed.fetchImpl,
      })
    ).toBeNull();
    expect(parseSingleLog(malformedLogs)).toEqual({
      event: 'kilo_mcp.session_token_verify.failed',
      reason: 'invalid_json',
      errorName: 'SyntaxError',
    });
    expect(malformedLogs[0]).not.toContain('kilo-session-token');
  });

  it('classifies timeouts from a DOMException that is not an Error instance', async () => {
    // Some runtimes (for example Workers) do not make DOMException inherit
    // from Error, unlike Node; simulate that shape so the DOMException check
    // cannot be dropped without failing this test.
    class NonErrorDOMException {
      constructor(readonly name: string) {}
    }
    vi.stubGlobal('DOMException', NonErrorDOMException);

    for (const name of ['AbortError', 'TimeoutError']) {
      const logs = captureErrorLogs();
      const timedOut = fetchStub(async () => {
        throw new NonErrorDOMException(name);
      });
      expect(
        await verifyKiloSessionToken({
          webBaseUrl: 'https://app.kilo.ai',
          token: 'kilo-session-token',
          fetchImpl: timedOut.fetchImpl,
        })
      ).toBeNull();
      expect(parseSingleLog(logs)).toEqual({
        event: 'kilo_mcp.session_token_verify.failed',
        reason: 'timeout',
        errorName: name,
      });
      expect(logs[0]).not.toContain('kilo-session-token');
      vi.restoreAllMocks();
    }
  });

  it('classifies invalid bodies, invalid authorities, and missing authority claims', async () => {
    for (const response of [Response.json({}), Response.json([{ id: 'user-1' }])]) {
      const logs = captureErrorLogs();
      const { fetchImpl } = fetchStub(async () => response);
      expect(
        await verifyKiloSessionToken({
          webBaseUrl: 'https://app.kilo.ai',
          token: 'kilo-session-token',
          fetchImpl,
        })
      ).toBeNull();
      expect(parseSingleLog(logs)).toEqual({
        event: 'kilo_mcp.session_token_verify.failed',
        reason: 'invalid_body',
      });
      vi.restoreAllMocks();
    }

    const authorityLogs = captureErrorLogs();
    const invalidAuthority = fetchStub(async () =>
      Response.json({
        id: 'user-1',
        cloudAgentAuthority: {
          version: 1,
          ownerId: 'user-2',
          parentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
          organizationId: null,
          authorizationId: '22222222-2222-4222-8222-222222222222',
          expiresAt: Math.floor(Date.now() / 1000) + 60,
        },
      })
    );
    expect(
      await verifyKiloSessionToken({
        webBaseUrl: 'https://app.kilo.ai',
        token: 'kilo-session-token',
        fetchImpl: invalidAuthority.fetchImpl,
      })
    ).toBeNull();
    expect(parseSingleLog(authorityLogs)).toEqual({
      event: 'kilo_mcp.session_token_verify.failed',
      reason: 'invalid_authority',
    });
    vi.restoreAllMocks();

    const missingLogs = captureErrorLogs();
    const claimToken = `header.${btoa(JSON.stringify({ cloudAgentAuthority: true }))}.signature`;
    const missingAuthority = fetchStub(async () => Response.json({ id: 'user-1' }));
    expect(
      await verifyKiloSessionToken({
        webBaseUrl: 'https://app.kilo.ai',
        token: claimToken,
        fetchImpl: missingAuthority.fetchImpl,
      })
    ).toBeNull();
    expect(parseSingleLog(missingLogs)).toEqual({
      event: 'kilo_mcp.session_token_verify.failed',
      reason: 'missing_authority',
    });
    expect(missingLogs[0]).not.toContain(claimToken);
  });

  function deferredResponse() {
    let resolve!: (response: Response) => void;
    const promise = new Promise<Response>(next => {
      resolve = next;
    });
    return { promise, resolve };
  }

  it('coalesces concurrent cold misses and isolates caller clones', async () => {
    const gate = deferredResponse();
    const { calls, fetchImpl } = fetchStub(async () => gate.promise);
    const authority = {
      version: 1 as const,
      ownerId: 'user-7',
      parentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
      organizationId: null,
      authorizationId: '22222222-2222-4222-8222-222222222222',
      expiresAt: Math.floor(Date.now() / 1000) + 60,
    };
    const options = {
      webBaseUrl: 'https://app.kilo.ai',
      token: 'coalesced-cold-token',
      fetchImpl,
    };
    const firstPromise = verifyKiloSessionToken({
      ...options,
      trace: {
        traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: '00f067aa0ba902b7',
      },
    });
    const secondPromise = verifyKiloSessionToken(options);
    expect(calls).toHaveLength(1);

    gate.resolve(Response.json({ id: 'user-7', cloudAgentAuthority: authority }));
    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(calls).toHaveLength(1);
    expect(first).toEqual({ kiloUserId: 'user-7', cloudAgentAuthority: authority });
    expect(second).toEqual(first);
    expect(first).not.toBe(second);
    expect(first!.cloudAgentAuthority).not.toBe(second!.cloudAgentAuthority);

    first!.kiloUserId = 'mutated-user';
    first!.cloudAgentAuthority!.ownerId = 'mutated-user';
    expect(second).toEqual({ kiloUserId: 'user-7', cloudAgentAuthority: authority });
    expect(await verifyKiloSessionToken(options)).toEqual({
      kiloUserId: 'user-7',
      cloudAgentAuthority: authority,
    });
    expect(calls).toHaveLength(1);
  });

  it('coalesces concurrent misses after the cache TTL expires', async () => {
    let nowMs = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    const gate = deferredResponse();
    let request = 0;
    const { calls, fetchImpl } = fetchStub(async () => {
      request++;
      return request === 1 ? Response.json({ id: 'user-7' }) : gate.promise;
    });
    const options = { webBaseUrl: 'https://app.kilo.ai', token: 'coalesced-ttl-token', fetchImpl };
    expect(await verifyKiloSessionToken(options)).toEqual({ kiloUserId: 'user-7' });

    nowMs += 5_001;
    const firstPromise = verifyKiloSessionToken(options);
    const secondPromise = verifyKiloSessionToken(options);
    expect(calls).toHaveLength(2);

    gate.resolve(Response.json({ id: 'user-8' }));
    expect(await Promise.all([firstPromise, secondPromise])).toEqual([
      { kiloUserId: 'user-8' },
      { kiloUserId: 'user-8' },
    ]);
    expect(calls).toHaveLength(2);
  });

  it('shares concurrent failures, logs once, and re-verifies afterwards', async () => {
    const logs = captureErrorLogs();
    const gate = deferredResponse();
    let request = 0;
    const { calls, fetchImpl } = fetchStub(async () => {
      request++;
      return request === 1 ? gate.promise : Response.json({ id: 'user-7' });
    });
    const options = {
      webBaseUrl: 'https://app.kilo.ai',
      token: 'coalesced-failure-token',
      fetchImpl,
    };
    const firstPromise = verifyKiloSessionToken(options);
    const secondPromise = verifyKiloSessionToken(options);
    expect(calls).toHaveLength(1);

    gate.resolve(new Response('unauthorized', { status: 401 }));
    expect(await Promise.all([firstPromise, secondPromise])).toEqual([null, null]);
    expect(calls).toHaveLength(1);
    expect(parseSingleLog(logs)).toEqual({
      event: 'kilo_mcp.session_token_verify.failed',
      reason: 'http_error',
      status: 401,
    });

    expect(await verifyKiloSessionToken(options)).toEqual({ kiloUserId: 'user-7' });
    expect(calls).toHaveLength(2);
  });

  it('fences pre-clear settlements from post-clear cache entries', async () => {
    const oldGate = deferredResponse();
    let request = 0;
    const { calls, fetchImpl } = fetchStub(async () => {
      request++;
      return request === 1 ? oldGate.promise : Response.json({ id: 'new-user' });
    });
    const options = { webBaseUrl: 'https://app.kilo.ai', token: 'clear-race-token', fetchImpl };
    const oldPromise = verifyKiloSessionToken(options);
    expect(calls).toHaveLength(1);

    clearKiloSessionTokenCache();
    expect(await verifyKiloSessionToken(options)).toEqual({ kiloUserId: 'new-user' });
    expect(calls).toHaveLength(2);
    oldGate.resolve(Response.json({ id: 'old-user' }));
    expect(await oldPromise).toEqual({ kiloUserId: 'old-user' });
    expect(await verifyKiloSessionToken(options)).toEqual({ kiloUserId: 'new-user' });
    expect(calls).toHaveLength(2);

    const logs = captureErrorLogs();
    const oldFailureGate = deferredResponse();
    let failureRequest = 0;
    const failureStub = fetchStub(async () => {
      failureRequest++;
      return failureRequest === 1 ? oldFailureGate.promise : Response.json({ id: 'new-user-2' });
    });
    const failureOptions = {
      webBaseUrl: 'https://app.kilo.ai',
      token: 'clear-failure-race-token',
      fetchImpl: failureStub.fetchImpl,
    };
    const oldFailurePromise = verifyKiloSessionToken(failureOptions);
    clearKiloSessionTokenCache();
    expect(await verifyKiloSessionToken(failureOptions)).toEqual({ kiloUserId: 'new-user-2' });
    oldFailureGate.resolve(new Response('unauthorized', { status: 401 }));
    expect(await oldFailurePromise).toBeNull();
    expect(parseSingleLog(logs)).toEqual({
      event: 'kilo_mcp.session_token_verify.failed',
      reason: 'http_error',
      status: 401,
    });
    expect(await verifyKiloSessionToken(failureOptions)).toEqual({ kiloUserId: 'new-user-2' });
    expect(failureStub.calls).toHaveLength(2);
  });

  it('keeps a post-clear in-flight attempt when a pre-clear attempt settles', async () => {
    const oldGate = deferredResponse();
    const newGate = deferredResponse();
    let request = 0;
    const { calls, fetchImpl } = fetchStub(async () => {
      request++;
      return request === 1 ? oldGate.promise : newGate.promise;
    });
    const options = {
      webBaseUrl: 'https://app.kilo.ai',
      token: 'clear-inflight-race-token',
      fetchImpl,
    };
    const oldPromise = verifyKiloSessionToken(options);
    clearKiloSessionTokenCache();
    const newPromise = verifyKiloSessionToken(options);
    const thirdPromise = verifyKiloSessionToken(options);
    expect(calls).toHaveLength(2);

    oldGate.resolve(Response.json({ id: 'old-user' }));
    expect(await oldPromise).toEqual({ kiloUserId: 'old-user' });
    const fourthPromise = verifyKiloSessionToken(options);
    expect(calls).toHaveLength(2);

    newGate.resolve(Response.json({ id: 'new-user' }));
    expect(await Promise.all([newPromise, thirdPromise, fourthPromise])).toEqual([
      { kiloUserId: 'new-user' },
      { kiloUserId: 'new-user' },
      { kiloUserId: 'new-user' },
    ]);
  });

  it('handles synchronous fetch throws without caching or leaking in-flight state', async () => {
    const logs = captureErrorLogs();
    const failingFetch = (() => {
      throw new Error('synchronous failure');
    }) as unknown as typeof fetch;
    const options = {
      webBaseUrl: 'https://app.kilo.ai',
      token: 'sync-throw-token',
      fetchImpl: failingFetch,
    };
    expect(await verifyKiloSessionToken(options)).toBeNull();
    expect(parseSingleLog(logs)).toEqual({
      event: 'kilo_mcp.session_token_verify.failed',
      reason: 'fetch_error',
      errorName: 'Error',
    });

    const { calls, fetchImpl } = fetchStub(async () => Response.json({ id: 'user-7' }));
    expect(await verifyKiloSessionToken({ ...options, fetchImpl })).toEqual({
      kiloUserId: 'user-7',
    });
    expect(calls).toHaveLength(1);
  });

  it('bounds the in-flight map with FIFO eviction', async () => {
    const resolvers: Array<(response: Response) => void> = [];
    const fetchImpl = vi.fn(
      (_url: string | URL, _init?: RequestInit) =>
        new Promise<Response>(resolve => {
          resolvers.push(resolve);
        })
    ) as unknown as typeof fetch;
    const pending: Array<ReturnType<typeof verifyKiloSessionToken>> = [];
    for (let index = 0; index < 300; index++) {
      pending.push(
        verifyKiloSessionToken({
          webBaseUrl: 'https://app.kilo.ai',
          token: `inflight-${index}`,
          fetchImpl,
        })
      );
    }
    expect(resolvers).toHaveLength(300);
    pending.push(
      verifyKiloSessionToken({
        webBaseUrl: 'https://app.kilo.ai',
        token: 'inflight-0',
        fetchImpl,
      })
    );
    expect(resolvers).toHaveLength(301);

    for (const resolve of resolvers) resolve(Response.json({ id: 'user-7' }));
    expect(await Promise.all(pending)).toHaveLength(301);
    expect(resolvers).toHaveLength(301);
  });
});
