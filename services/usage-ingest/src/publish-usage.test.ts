import { afterEach, describe, expect, it, vi } from 'vitest';
import { readBoundedJsonBody } from './publish-body';
import { handleFetch, MAX_USAGE_BYTES, type Env } from './publish-usage';
import { usage } from './usage.test-fixture';

afterEach(() => vi.restoreAllMocks());

describe('production ingress timing', () => {
  it.each([
    { duration: 10, fail: false },
    { duration: 999.5, fail: false },
    { duration: 1000, fail: false },
    { duration: 10, fail: true },
  ])('reports every send with full boundaries: $duration $fail', async ({ duration, fail }) => {
    vi.spyOn(performance, 'now')
      .mockReturnValueOnce(10)
      .mockReturnValue(10 + duration);
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const send = fail
      ? vi.fn().mockRejectedValue(new Error('secret'))
      : vi.fn().mockResolvedValue(undefined);
    const env = {
      STS_ENVIRONMENT: 'development',
      USAGE_INGEST_PUBLISH_SECRET: 'secret',
      USAGE_INGEST_QUEUE: { send },
    } as unknown as Env;
    const response = await handleFetch(
      new Request('https://test.invalid/usage', {
        method: 'POST',
        headers: { authorization: 'Bearer secret' },
        body: JSON.stringify(usage),
      }),
      env
    );
    expect(response.status).toBe(fail ? 503 : 202);
    expect(send).toHaveBeenCalledTimes(1);
    const calls = [...info.mock.calls, ...warn.mock.calls];
    expect(calls).toHaveLength(2);
    expect(JSON.parse(String(calls[0][0]))).toEqual({
      level: 'info',
      event: 'usage_ingest_enqueue_start',
      usage_id: usage.core.id,
      publisher_entry_at_ms: expect.any(Number),
      before_send_at_ms: expect.any(Number),
    });
    expect(JSON.parse(String(calls[1][0]))).toEqual({
      level: fail ? 'warn' : 'info',
      event: 'usage_ingest_enqueue',
      usage_id: usage.core.id,
      outcome: fail ? 'unavailable' : 'accepted',
      ...(fail
        ? {}
        : {
            publisher_entry_at_ms: expect.any(Number),
            before_send_at_ms: expect.any(Number),
          }),
      after_send_at_ms: expect.any(Number),
      send_duration_ms: Math.round(duration),
    });
  });

  it.each([
    { name: 'missing authorization', status: 401, authorization: undefined, body: '{}' },
    { name: 'invalid JSON', status: 400, authorization: 'Bearer secret', body: '{' },
    {
      name: 'oversized body',
      status: 413,
      authorization: 'Bearer secret',
      body: 'x'.repeat(MAX_USAGE_BYTES + 1),
    },
  ])(
    'rejects $name before emitting enqueue diagnostics',
    async ({ status, authorization, body }) => {
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const send = vi.fn().mockResolvedValue(undefined);
      const env = {
        STS_ENVIRONMENT: 'development',
        USAGE_INGEST_PUBLISH_SECRET: 'secret',
        USAGE_INGEST_QUEUE: { send },
      } as unknown as Env;
      const response = await handleFetch(
        new Request('https://test.invalid/usage', {
          method: 'POST',
          headers: authorization ? { authorization } : undefined,
          body,
        }),
        env
      );
      expect(response.status).toBe(status);
      expect(send).not.toHaveBeenCalled();
      expect(info).not.toHaveBeenCalled();
      if (status === 400) {
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          JSON.stringify({
            level: 'warn',
            event: 'usage_ingest_rejected',
            category: 'malformed_json',
          })
        );
      } else {
        expect(warn).not.toHaveBeenCalled();
      }
    }
  );

  it('skips payload serialization and UTF-8 encoding on the small non-Bouncer fast path', async () => {
    // Pre-encode the body so the assertion observes the handler, not the runtime's body reader.
    const body = new TextEncoder().encode(JSON.stringify(usage));
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const send = vi.fn().mockResolvedValue(undefined);
    const env = {
      STS_ENVIRONMENT: 'development',
      USAGE_INGEST_PUBLISH_SECRET: 'secret',
      USAGE_INGEST_QUEUE: { send },
    } as unknown as Env;
    const request = new Request('https://test.invalid/usage', {
      method: 'POST',
      headers: { authorization: 'Bearer secret' },
      body,
    });
    const stringify = vi.spyOn(JSON, 'stringify');
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    const response = await handleFetch(request, env);
    expect(response.status).toBe(202);
    expect(send).toHaveBeenCalledTimes(1);
    expect(
      stringify.mock.calls.some(
        ([value]) => value !== null && typeof value === 'object' && 'core' in value
      )
    ).toBe(false);
    expect(
      encode.mock.calls.some(([text]) => typeof text === 'string' && text.includes(usage.core.id))
    ).toBe(false);
  });

  it('still serializes small payloads that carry a Bouncer event', async () => {
    const body = JSON.stringify({
      ...usage,
      bouncer_usage_event: { request_id: 'synthetic', payload: { nested: 0 } },
    });
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const send = vi.fn().mockResolvedValue(undefined);
    const env = {
      STS_ENVIRONMENT: 'development',
      USAGE_INGEST_PUBLISH_SECRET: 'secret',
      USAGE_INGEST_QUEUE: { send },
    } as unknown as Env;
    const stringify = vi.spyOn(JSON, 'stringify');
    const response = await handleFetch(
      new Request('https://test.invalid/usage', {
        method: 'POST',
        headers: { authorization: 'Bearer secret' },
        body,
      }),
      env
    );
    expect(response.status).toBe(202);
    expect(
      stringify.mock.calls.some(
        ([value]) =>
          value !== null &&
          typeof value === 'object' &&
          'bouncer_usage_event' in value &&
          'core' in value
      )
    ).toBe(true);
  });

  it.each([false, true])('isolates a throwing log sink when failure is %s', async fail => {
    vi.spyOn(console, fail ? 'warn' : 'info').mockImplementation(() => {
      throw new Error('sink');
    });
    const send = fail
      ? vi.fn().mockRejectedValue(new Error('queue'))
      : vi.fn().mockResolvedValue(undefined);
    const env = {
      STS_ENVIRONMENT: 'development',
      USAGE_INGEST_PUBLISH_SECRET: 'secret',
      USAGE_INGEST_QUEUE: { send },
    } as unknown as Env;
    const response = await handleFetch(
      new Request('https://test.invalid/usage', {
        method: 'POST',
        headers: { authorization: 'Bearer secret' },
        body: JSON.stringify(usage),
      }),
      env
    );
    expect(response.status).toBe(fail ? 503 : 202);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('readBoundedJsonBody', () => {
  function request(body?: BodyInit) {
    return new Request('https://test.invalid/usage', { method: 'POST', body });
  }

  it('returns the parsed value and raw UTF-8 byte length', async () => {
    const bytes = new TextEncoder().encode('{"x":"é"}');
    const result = await readBoundedJsonBody(request(bytes), MAX_USAGE_BYTES, vi.fn());
    expect(result).toEqual({ ok: true, value: { x: 'é' }, byteLength: bytes.byteLength });
    expect(bytes.byteLength).toBeGreaterThan('{"x":"é"}'.length);
  });

  it.each([
    ['missing body', undefined, 'missing_body', 'TypeError'],
    ['invalid UTF-8', new Uint8Array([0xff]), 'invalid_utf8', 'TypeError'],
    ['malformed JSON', '{"x":', 'malformed_json', 'SyntaxError'],
  ])(
    'rejects %s with 400 and classifies the failure stage',
    async (_label, body, category, name) => {
      const logRejected = vi.fn();
      const result = await readBoundedJsonBody(request(body), MAX_USAGE_BYTES, logRejected);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.response.status).toBe(400);
      await expect(result.response.json()).resolves.toEqual({ error: 'Invalid JSON' });
      expect(logRejected.mock.calls).toEqual(
        category === 'missing_body' ? [[category]] : [[category, { error_name: name }]]
      );
    }
  );

  it('returns 413 without logging when the body exceeds the byte limit', async () => {
    const logRejected = vi.fn();
    const result = await readBoundedJsonBody(
      request('x'.repeat(MAX_USAGE_BYTES + 1)),
      MAX_USAGE_BYTES,
      logRejected
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.response.status).toBe(413);
    await expect(result.response.json()).resolves.toEqual({ error: 'Usage payload too large' });
    expect(logRejected).not.toHaveBeenCalled();
  });
});
