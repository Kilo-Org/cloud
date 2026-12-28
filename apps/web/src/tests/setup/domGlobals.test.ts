import { describe, expect, it, jest } from '@jest/globals';

import { installLoopbackFetchGuard, isAllowedFetchHostname } from './domGlobals';

function makeTarget() {
  const calls: Array<{ input: unknown; init: unknown; self: unknown }> = [];
  const original = function (
    this: unknown,
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> {
    calls.push({ input, init, self: this });
    return Promise.resolve(new Response('ok', { status: 200 }));
  } as typeof fetch;
  return { target: { fetch: original }, original, calls };
}

describe('loopback-only fetch guard', () => {
  it.each([
    'localhost',
    'LOCALHOST.',
    '127.0.0.1',
    '::1',
    '[::1]',
    'api.test',
    'anything.invalid',
    'service.example.test',
  ])('allows loopback and reserved test host %s', host => {
    expect(isAllowedFetchHostname(host)).toBe(true);
  });

  it.each([
    'api.anthropic.com',
    'example.com',
    'attacker.com',
    'api.test.attacker.com',
    'notlocalhost',
    '127.0.0.2',
  ])('rejects public host %s', host => {
    expect(isAllowedFetchHostname(host)).toBe(false);
  });

  it('wraps fetch under CI=true and throws synchronously for non-loopback hosts', () => {
    const { target, original, calls } = makeTarget();
    installLoopbackFetchGuard(target, { CI: 'true' });

    expect(target.fetch).not.toBe(original);
    expect(() => target.fetch!('https://api.anthropic.com/v1/messages')).toThrow(
      /Blocked external fetch to https:\/\/api\.anthropic\.com.*KILO_ALLOW_EXTERNAL_EGRESS=1/
    );
    expect(() => target.fetch!(new Request('https://example.com/path'))).toThrow(
      /Blocked external fetch/
    );
    expect(() => target.fetch!(new URL('https://api.openai.com/v1'))).toThrow(
      /Blocked external fetch/
    );
    expect(calls).toHaveLength(0);
  });

  it('rejects scheme-relative URLs, unrecognized objects, and redacts credentials and queries', () => {
    const { target, calls } = makeTarget();
    installLoopbackFetchGuard(target, { CI: 'true' });

    let schemeRelativeMessage = '';
    try {
      void target.fetch!('//evil.com/path?token=secret');
    } catch (error) {
      schemeRelativeMessage = (error as Error).message;
    }
    expect(schemeRelativeMessage).toContain('Blocked external fetch to https://evil.com');
    expect(schemeRelativeMessage).not.toContain('/path');
    expect(schemeRelativeMessage).not.toContain('secret');

    const unrecognized = { notAUrl: true } as unknown as RequestInfo;
    expect(() => target.fetch!(unrecognized)).toThrow(/Blocked external fetch/);
    const badUrlObject = { url: 123 } as unknown as RequestInfo;
    expect(() => target.fetch!(badUrlObject)).toThrow(/Blocked external fetch/);

    let redactedMessage = '';
    try {
      const credUrl = [
        'https://',
        'alice',
        ':',
        'demo-pw',
        '@',
        'api.example.com/v1?token=demo-tok#fragment',
      ].join('');
      void target.fetch!(credUrl);
    } catch (error) {
      redactedMessage = (error as Error).message;
    }
    expect(redactedMessage).toContain('https://api.example.com');
    expect(redactedMessage).not.toContain('/v1');
    expect(redactedMessage).not.toContain('alice');
    expect(redactedMessage).not.toContain('demo-pw');
    expect(redactedMessage).not.toContain('demo-tok');
    expect(redactedMessage).not.toContain('fragment');
    expect(calls).toHaveLength(0);
  });

  it('delegates allowed loopback, reserved test, relative, and Request inputs', async () => {
    const { target, calls } = makeTarget();
    installLoopbackFetchGuard(target, { CI: 'true' });

    const init = { method: 'POST' };
    await target.fetch!('http://127.0.0.1:8080/health', init);
    await target.fetch!('http://localhost:3000/api');
    await target.fetch!('http://[::1]:3000/api');
    await target.fetch!('https://kms.test/decrypt');
    await target.fetch!('https://service.invalid/usage');
    await target.fetch!('/api/auth/step-up');
    await target.fetch!(new Request('https://kms.test/decrypt'));

    expect(calls).toHaveLength(7);
    expect(calls[0]).toEqual({
      input: 'http://127.0.0.1:8080/health',
      init: { ...init, redirect: 'manual' },
      self: target,
    });
    expect(calls[1].input).toBe('http://localhost:3000/api');
    expect(calls[2].input).toBe('http://[::1]:3000/api');
    expect(calls[3].input).toBe('https://kms.test/decrypt');
    expect(calls[4].input).toBe('https://service.invalid/usage');
    expect(calls[5].input).toBe('/api/auth/step-up');
    expect((calls[6].input as Request).url).toBe('https://kms.test/decrypt');
  });

  it('does nothing outside CI or when KILO_ALLOW_EXTERNAL_EGRESS=1', () => {
    for (const env of [{}, { CI: 'false' }, { CI: 'true', KILO_ALLOW_EXTERNAL_EGRESS: '1' }]) {
      const { target, original } = makeTarget();
      installLoopbackFetchGuard(target, env);
      expect(target.fetch).toBe(original);
    }
  });

  it('is idempotent and preserves later jest.spyOn and reassignment', () => {
    const { target } = makeTarget();
    installLoopbackFetchGuard(target, { CI: 'true' });
    const wrapped = target.fetch;
    installLoopbackFetchGuard(target, { CI: 'true' });
    expect(target.fetch).toBe(wrapped);

    const mock = jest.fn(async () => new Response('mocked', { status: 200 }));
    target.fetch = mock as unknown as typeof fetch;
    expect(target.fetch).toBe(mock);
    return expect(target.fetch('https://api.anthropic.com/v1/messages')).resolves.toBeInstanceOf(
      Response
    );
  });

  it('blocks a loopback 302 redirect to a public host before following it', async () => {
    const calls: string[] = [];
    const target: { fetch?: typeof fetch } = {
      fetch: async (input, init) => {
        calls.push(String(input));
        expect(init?.redirect).toBe('manual');
        return new Response(null, {
          status: 302,
          headers: { location: 'https://example.com/private/secret?token=abc' },
        });
      },
    };
    installLoopbackFetchGuard(target, { CI: 'true' });

    await expect(target.fetch!('http://127.0.0.1:3000/start')).rejects.toThrow(
      'Blocked external fetch to https://example.com'
    );
    expect(calls).toEqual(['http://127.0.0.1:3000/start']);
  });

  it('threads method downgrade and Request headers across multi-hop loopback redirects', async () => {
    const seen: Array<{
      url: string;
      method?: string;
      cookie: string | null;
      body?: BodyInit | null;
    }> = [];
    const target: { fetch?: typeof fetch } = {
      fetch: async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        const method = init?.method ?? (input instanceof Request ? input.method : undefined);
        const headers = new Headers(
          init?.headers ?? (input instanceof Request ? input.headers : undefined)
        );
        seen.push({ url, method, cookie: headers.get('cookie'), body: init?.body });
        if (url.endsWith('/submit')) {
          return new Response(null, { status: 303, headers: { location: '/hop2' } });
        }
        if (url.endsWith('/hop2')) {
          return new Response(null, { status: 307, headers: { location: '/done' } });
        }
        return new Response('ok', { status: 200 });
      },
    };
    installLoopbackFetchGuard(target, { CI: 'true' });

    const req = new Request('http://127.0.0.1:3000/submit', {
      method: 'POST',
      headers: { cookie: 'sid=1' },
    });
    const res = await target.fetch!(req, { method: 'post', body: 'payload' });
    expect(res.status).toBe(200);
    expect(seen).toEqual([
      { url: 'http://127.0.0.1:3000/submit', method: 'post', cookie: 'sid=1', body: 'payload' },
      { url: 'http://127.0.0.1:3000/hop2', method: 'GET', cookie: 'sid=1', body: undefined },
      { url: 'http://127.0.0.1:3000/done', method: 'GET', cookie: 'sid=1', body: undefined },
    ]);
  });
});
