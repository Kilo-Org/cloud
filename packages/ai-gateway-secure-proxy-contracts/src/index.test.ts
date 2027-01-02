import { describe, expect, it, vi } from 'vitest';
import {
  FORWARDED_UPSTREAM_HEADERS,
  INFERENCE_BODY_LIMIT,
  RETRY_HEADERS,
  SECURE_PROXY_BODY_KEY,
  SECURE_PROXY_MAX_REQUEST_BYTES,
  SecureProxyRequestBodySchema,
  UPSTREAM_STREAMING_PROTECTION_HEADERS,
  UpstreamAddressUnverifiedError,
  buildUpstreamOutputHeaders,
  familyOfIp,
  isIpAddress,
  isPublicIp,
  normalizeUpstreamHostname,
  pickSystemResolverError,
  requestedAddressFamily,
  resolveUpstreamHostWithRetry,
  selectPinnedUpstreamAddresses,
  untilAborted,
  validatePinnedUpstreamAddresses,
  validateUpstreamUrlHost,
} from './index';

describe('inference body limit', () => {
  it('shares the gateway limit and derives the secure proxy headroom from it', () => {
    expect(INFERENCE_BODY_LIMIT).toEqual({ maxBytes: 64 * 1024 * 1024, deadlineMs: 120_000 });
    expect(SECURE_PROXY_MAX_REQUEST_BYTES).toBe(65 * 1024 * 1024);
    expect(SECURE_PROXY_MAX_REQUEST_BYTES).toBe(INFERENCE_BODY_LIMIT.maxBytes + 1024 * 1024);
  });
});

describe('forwarded upstream response headers', () => {
  it('derives the allowlist from the retry headers', () => {
    expect(RETRY_HEADERS).toEqual(['retry-after', 'retry-after-ms']);
    expect(FORWARDED_UPSTREAM_HEADERS).toEqual([
      'date',
      'content-type',
      'request-id',
      'retry-after',
      'retry-after-ms',
    ]);
  });
});

describe('buildUpstreamOutputHeaders', () => {
  it('forwards only allowlisted headers with streaming protection', () => {
    const source = new Response(null, {
      status: 429,
      headers: {
        date: 'Tue, 19 Dec 2026 00:00:00 GMT',
        'content-type': 'application/json',
        'request-id': 'req-1',
        'retry-after': '7',
        'retry-after-ms': '6500',
        'set-cookie': 'session=secret',
        'x-ratelimit-remaining-requests': '0',
        'cache-control': 'public, max-age=3600',
      },
    });

    const headers = buildUpstreamOutputHeaders(source);

    expect(headers.get('date')).toBe('Tue, 19 Dec 2026 00:00:00 GMT');
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('request-id')).toBe('req-1');
    expect(headers.get('retry-after')).toBe('7');
    expect(headers.get('retry-after-ms')).toBe('6500');
    expect(headers.get('set-cookie')).toBeNull();
    expect(headers.get('x-ratelimit-remaining-requests')).toBeNull();
    expect(headers.get('content-encoding')).toBe('identity');
    expect(headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(UPSTREAM_STREAMING_PROTECTION_HEADERS).toEqual({
      'Content-Encoding': 'identity',
      'Cache-Control': 'no-cache, no-transform',
    });
    expect(source.headers.get('cache-control')).toBe('public, max-age=3600');
  });

  it('omits absent allowlisted headers', () => {
    const headers = buildUpstreamOutputHeaders(new Response(null));

    expect(headers.get('date')).toBeNull();
    expect(headers.get('content-type')).toBeNull();
    expect(headers.get('request-id')).toBeNull();
    expect(headers.get('retry-after')).toBeNull();
    expect(headers.get('retry-after-ms')).toBeNull();
    expect(headers.get('content-encoding')).toBe('identity');
    expect(headers.get('cache-control')).toBe('no-cache, no-transform');
  });

  it.each([
    [401, 'www-authenticate', 'Bearer realm="example"'],
    [405, 'allow', 'GET, POST'],
    [407, 'proxy-authenticate', 'Basic realm="example"'],
  ])('forwards %s %s without mutating upstream headers', (status, headerName, value) => {
    const source = new Response(null, {
      status,
      headers: { [headerName]: value, 'set-cookie': 'session=secret' },
    });

    const headers = buildUpstreamOutputHeaders(source);

    expect(headers.get(headerName)).toBe(value);
    expect(headers.get('set-cookie')).toBeNull();
    expect(headers.get('content-encoding')).toBe('identity');
    expect(headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(source.headers.get(headerName)).toBe(value);
  });

  it('omits absent status-required headers', () => {
    expect(
      buildUpstreamOutputHeaders(new Response(null, { status: 401 })).get('www-authenticate')
    ).toBeNull();
    expect(buildUpstreamOutputHeaders(new Response(null, { status: 405 })).get('allow')).toBeNull();
    expect(
      buildUpstreamOutputHeaders(new Response(null, { status: 407 })).get('proxy-authenticate')
    ).toBeNull();
  });

  it.each([
    [200, 'www-authenticate'],
    [429, 'www-authenticate'],
    [200, 'allow'],
    [401, 'allow'],
    [405, 'www-authenticate'],
    [405, 'proxy-authenticate'],
    [407, 'allow'],
  ])('does not forward %s %s when the status does not require it', (status, headerName) => {
    const source = new Response(null, {
      status,
      headers: { [headerName]: 'should-not-leak' },
    });

    const headers = buildUpstreamOutputHeaders(source);

    expect(headers.get(headerName)).toBeNull();
  });
});

describe('SecureProxyRequestBodySchema', () => {
  it('keeps the request body next to the forward config', () => {
    const parsed = SecureProxyRequestBodySchema.parse({
      model: 'm',
      [SECURE_PROXY_BODY_KEY]: { url: 'https://llm.example.com/v1', headers: { a: 'b' } },
    });

    expect(parsed).toEqual({
      model: 'm',
      kilo_secure_proxy: { url: 'https://llm.example.com/v1', headers: { a: 'b' } },
    });
  });

  it.each([
    ['a missing config', { model: 'm' }],
    ['a non-HTTPS URL', { kilo_secure_proxy: { url: 'http://llm.example.com', headers: {} } }],
    ['missing headers', { kilo_secure_proxy: { url: 'https://llm.example.com' } }],
    [
      'non-string header values',
      { kilo_secure_proxy: { url: 'https://llm.example.com', headers: { a: 1 } } },
    ],
  ])('rejects %s', (_description, body) => {
    expect(SecureProxyRequestBodySchema.safeParse(body).success).toBe(false);
  });
});

describe('shared upstream IP and hostname policy helpers', () => {
  it('classifies public vs non-public IPv4 and IPv6 addresses', () => {
    expect(isIpAddress('104.18.2.115')).toBe(true);
    expect(isPublicIp('104.18.2.115')).toBe(true);
    expect(isPublicIp('2606:4700::6812:273')).toBe(true);
    expect(isPublicIp('127.0.0.1')).toBe(false);
    expect(isPublicIp('169.254.169.254')).toBe(false);
    expect(isPublicIp('100.64.0.1')).toBe(false);
    expect(isPublicIp('::1')).toBe(false);
    expect(isPublicIp('fd00:ec2::254')).toBe(false);
    expect(isPublicIp('2001:100::1')).toBe(false);
    expect(normalizeUpstreamHostname('LLM.Example.COM.')).toBe('llm.example.com');
  });

  it('validates public hosts and rejects local or non-public literals', () => {
    expect(validateUpstreamUrlHost('LLM.Example.COM.')).toEqual({
      allowed: true,
      hostname: 'llm.example.com',
      literalAddress: null,
    });
    const publicIpv6 = ['2606', '4700', '4700', '0', '0', '0', '0', '1111'].join(':');
    expect(validateUpstreamUrlHost(`[${publicIpv6}]`)).toEqual({
      allowed: true,
      hostname: `[${publicIpv6}]`,
      literalAddress: publicIpv6,
    });
    expect(validateUpstreamUrlHost('localhost')).toEqual({
      allowed: false,
      violation: 'non_public_host',
    });
    expect(validateUpstreamUrlHost('api.localhost')).toEqual({
      allowed: false,
      violation: 'non_public_host',
    });
    expect(validateUpstreamUrlHost('127.0.0.1')).toEqual({
      allowed: false,
      violation: 'non_public_host',
    });
  });
});

describe('upstream DNS retry policy', () => {
  it('retries a transient resolver failure once and returns the addresses', async () => {
    const resolve = vi
      .fn<(hostname: string, signal: AbortSignal) => Promise<string[]>>()
      .mockRejectedValueOnce(Object.assign(new Error('servfail'), { code: 'SERVFAIL' }))
      .mockResolvedValueOnce(['2001:db8::1']);

    await expect(
      resolveUpstreamHostWithRetry('llm.example.com', resolve, undefined)
    ).resolves.toEqual(['2001:db8::1']);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('does not retry a definitive no-records answer', async () => {
    const resolve = vi
      .fn<(hostname: string, signal: AbortSignal) => Promise<string[]>>()
      .mockRejectedValue(Object.assign(new Error('not found'), { code: 'ENOTFOUND' }));

    await expect(
      resolveUpstreamHostWithRetry('missing.example.com', resolve, undefined)
    ).resolves.toBeNull();
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('rejects immediately when the caller signal is aborted', async () => {
    const resolve = vi.fn<(hostname: string, signal: AbortSignal) => Promise<string[]>>();
    const reason = new Error('cancelled');

    await expect(
      resolveUpstreamHostWithRetry('llm.example.com', resolve, AbortSignal.abort(reason))
    ).rejects.toBe(reason);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('prioritizes a transient resolver failure over a no-records answer', () => {
    const noRecords = Object.assign(new Error('not found'), { code: 'ENODATA' });
    const transient = Object.assign(new Error('servfail'), { code: 'SERVFAIL' });

    expect(pickSystemResolverError('llm.example.com', [noRecords, transient])).toBe(transient);
    expect(pickSystemResolverError('llm.example.com', [])).toMatchObject({ code: 'ENODATA' });
  });
});

describe('shared pinned upstream address helpers', () => {
  it('identifies IP families and requested families', () => {
    expect(familyOfIp('203.0.113.10')).toBe(4);
    expect(familyOfIp('::1')).toBe(6);
    expect(requestedAddressFamily(4)).toBe(4);
    expect(requestedAddressFamily('IPv6')).toBe(6);
    expect(requestedAddressFamily(0)).toBeNull();
  });

  it('validates that pinned addresses are present and public', () => {
    expect(() =>
      validatePinnedUpstreamAddresses('llm.example.com', ['203.0.113.10'], {
        isPublicAddress: () => true,
      })
    ).not.toThrow();
    expect(() => validatePinnedUpstreamAddresses('llm.example.com', [])).toThrow(
      UpstreamAddressUnverifiedError
    );
    expect(() => validatePinnedUpstreamAddresses('llm.example.com', ['127.0.0.1'])).toThrow(
      '127.0.0.1 is not a public address'
    );
  });

  it('selects pinned addresses matching the requested family', () => {
    expect(selectPinnedUpstreamAddresses('llm.example.com', ['203.0.113.10', '::1'], 6)).toEqual([
      '::1',
    ]);
    expect(() =>
      selectPinnedUpstreamAddresses('llm.example.com', ['203.0.113.10'], 4)
    ).not.toThrow();
    expect(() => selectPinnedUpstreamAddresses('llm.example.com', ['203.0.113.10'], 6)).toThrow(
      'no verified IPv6 address'
    );
    expect(() => selectPinnedUpstreamAddresses('llm.example.com', [], null)).toThrow(
      'no verified address'
    );
  });

  it('builds the shared unverified address error shape', () => {
    const error = new UpstreamAddressUnverifiedError('llm.example.com', 'no verified addresses');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('UpstreamAddressUnverifiedError');
    expect(error.code).toBe('ERR_UPSTREAM_ADDRESS_UNVERIFIED');
    expect(error.message).toBe(
      'The upstream host llm.example.com was not verified: no verified addresses.'
    );
  });

  it('rejects with the abort reason when the signal is already aborted', async () => {
    const reason = new Error('cancelled');
    const work = Promise.withResolvers<void>();

    await expect(untilAborted(work.promise, AbortSignal.abort(reason))).rejects.toBe(reason);
  });
});
