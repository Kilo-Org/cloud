import { describe, expect, it, vi } from 'vitest';
import { createUtsTokenExchange } from './exchange';

const request = { subjectToken: 'subject', signal: new AbortController().signal };

const issued = {
  access_token: 'delegated',
  issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
  token_type: 'Bearer',
  expires_in: 300,
  scope: 'kilo-api:mcp.read',
};

function exchangeWith(fetchImpl: typeof fetch) {
  return createUtsTokenExchange({
    environment: 'development',
    callerToken: async () => ({ status: 'ok', token: 'service-token' }),
    fetch: fetchImpl,
  });
}

function brokenStream(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.error(new Error('stream interrupted'));
    },
  });
}

describe('UTS token exchange response contract', () => {
  it('issues a valid token answer', async () => {
    const exchange = exchangeWith(async () => Response.json(issued));
    await expect(exchange(request)).resolves.toEqual({
      status: 'issued',
      accessToken: 'delegated',
      expiresInSeconds: 300,
    });
  });

  it('maps a broken response stream to the default unavailable fallback instead of rejecting', async () => {
    const exchange = exchangeWith(async () => new Response(brokenStream(), { status: 200 }));
    await expect(exchange(request)).resolves.toEqual({
      status: 'unavailable',
      retryAfterSeconds: 5,
    });
  });

  it('rejects a declared oversized response without reading its body', async () => {
    const cancel = vi.fn(async () => {});
    let pulls = 0;
    const pull = () => {
      pulls += 1;
    };
    const exchange = exchangeWith(async () => {
      return new Response(new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 }), {
        headers: { 'content-length': '16385' },
      });
    });
    await expect(exchange(request)).resolves.toEqual({ status: 'failed' });
    expect(cancel).toHaveBeenCalledOnce();
    expect(pulls).toBe(0);
  });

  it('fails oversized streamed bodies and non-byte chunks', async () => {
    const oversized = exchangeWith(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(16_384));
              controller.enqueue(new Uint8Array([1]));
              controller.close();
            },
          })
        )
    );
    await expect(oversized(request)).resolves.toEqual({ status: 'failed' });

    const nonByte = exchangeWith(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue('not-bytes' as unknown as Uint8Array);
              controller.close();
            },
          })
        )
    );
    await expect(nonByte(request)).resolves.toEqual({ status: 'failed' });
  });

  it('caps a 503 Retry-After and defaults invalid headers', async () => {
    for (const [header, expected] of [
      ['999999999', 3_600],
      ['soon', 5],
      ['0', 1],
    ] as const) {
      const exchange = exchangeWith(
        async () => new Response(null, { status: 503, headers: { 'retry-after': header } })
      );
      await expect(exchange(request)).resolves.toEqual({
        status: 'unavailable',
        retryAfterSeconds: expected,
      });
    }
  });

  it('accepts a slow_down only with a valid limit and a 1..60 Retry-After', async () => {
    const limited = exchangeWith(async () =>
      Response.json(
        { error: 'slow_down', limit: 'subject' },
        { status: 429, headers: { 'retry-after': '60' } }
      )
    );
    await expect(limited(request)).resolves.toEqual({
      status: 'throttled',
      retryAfterSeconds: 60,
    });

    for (const [header, body] of [
      ['61', { error: 'slow_down', limit: 'subject' }],
      ['0', { error: 'slow_down', limit: 'subject' }],
      [null, { error: 'slow_down', limit: 'subject' }],
      ['7', { error: 'slow_down', limit: 'isolate' }],
      ['7', { error: 'temporarily_unavailable' }],
    ] as const) {
      const exchange = exchangeWith(
        async () =>
          new Response(JSON.stringify(body), {
            status: 429,
            headers: header === null ? undefined : { 'retry-after': header },
          })
      );
      await expect(exchange(request)).resolves.toEqual({ status: 'failed' });
    }
  });

  it('keeps the 400 invalid_grant and invalid_scope mappings', async () => {
    const grant = exchangeWith(async () =>
      Response.json({ error: 'invalid_grant' }, { status: 400 })
    );
    await expect(grant(request)).resolves.toEqual({ status: 'invalid_grant' });

    const scope = exchangeWith(async () =>
      Response.json({ error: 'invalid_scope' }, { status: 400 })
    );
    await expect(scope(request)).resolves.toEqual({ status: 'insufficient_scope' });
  });

  it('logs only a recognized error code or other, never the body or description', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const recognized = exchangeWith(async () =>
        Response.json(
          {
            error: 'invalid_client',
            error_description: 'private-description',
            access_token: 'secret',
          },
          { status: 400 }
        )
      );
      await expect(recognized(request)).resolves.toEqual({ status: 'failed' });
      const recognizedLog = String(log.mock.calls[0]?.[0]);
      expect(recognizedLog).toContain('invalid_client');
      expect(recognizedLog).not.toContain('private-description');
      expect(recognizedLog).not.toContain('secret');

      const other = exchangeWith(async () =>
        Response.json({ error: 'not_a_contract_code' }, { status: 500 })
      );
      await expect(other(request)).resolves.toEqual({ status: 'failed' });
      expect(String(log.mock.calls[1]?.[0])).toContain('"error":"other"');
    } finally {
      log.mockRestore();
    }
  });
});
