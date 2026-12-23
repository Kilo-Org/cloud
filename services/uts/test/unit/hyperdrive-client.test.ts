import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { HyperdriveClient } from '../../src/rotation/hyperdrive';

/** A config origin as the API returns it. */
const RAW = {
  scheme: 'postgres',
  host: 'db.example.test',
  port: 5432,
  database: 'postgres',
  user: 'uts_app_a',
} as const;

const ORIGIN = { ...RAW, otherFields: [] };

function configResponse(user: string, extra: Record<string, unknown> = {}): Response {
  return Response.json({
    success: true,
    result: { id: 'config-1', origin: { ...RAW, ...extra, user } },
  });
}

type Seen = {
  method: string;
  url: string;
  authorization: string | null;
  body: unknown;
  redirect: string;
};

function client(answers: (() => Response | Promise<Response>)[], seen: Seen[]): HyperdriveClient {
  return new HyperdriveClient(
    { baseUrl: 'https://api.example.test', accountId: 'account-1', token: async () => 'token-1' },
    async (input, init) => {
      const request = new Request(input, init);
      seen.push({
        method: request.method,
        url: request.url,
        authorization: request.headers.get('authorization'),
        body: request.method === 'GET' ? null : await request.json(),
        redirect: request.redirect,
      });
      const next = answers.shift();
      if (next === undefined) throw new Error('unexpected request');
      return await next();
    }
  );
}

let stubServer: Server | null = null;

afterEach(async () => {
  const active = stubServer;
  stubServer = null;
  if (active === null) return;
  active.closeAllConnections();
  await new Promise<void>(resolve => active.close(() => resolve()));
});

describe('HyperdriveClient', () => {
  it('reads a config origin with the bearer token', async () => {
    const seen: Seen[] = [];
    expect(await client([() => configResponse('uts_app_a')], seen).read('config-1')).toEqual({
      status: 'ok',
      origin: ORIGIN,
    });
    expect(seen).toEqual([
      {
        method: 'GET',
        url: 'https://api.example.test/client/v4/accounts/account-1/hyperdrive/configs/config-1',
        authorization: 'Bearer token-1',
        body: null,
        redirect: 'manual',
      },
    ]);
  });

  it('refuses a redirect instead of forwarding the bearer token to its target', async () => {
    const seen: Seen[] = [];
    const moved = client(
      [
        () =>
          new Response(null, {
            status: 307,
            headers: { location: 'https://elsewhere.test/configs' },
          }),
      ],
      seen
    );
    expect(await moved.read('config-1')).toEqual({
      status: 'refused',
      detail: 'cloudflare GET answered 307',
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.redirect).toBe('manual');
  });

  it('refuses an oversized config answer instead of buffering it whole', async () => {
    const seen: Seen[] = [];
    const huge = client([() => new Response('x'.repeat(65 * 1024))], seen);
    expect(await huge.read('config-1')).toEqual({
      status: 'refused',
      detail: 'config response did not match',
    });
  });

  it('switches the login, keeps scheme, host, port and database, and checks it with a GET', async () => {
    const seen: Seen[] = [];
    const result = await client(
      [() => Response.json({ success: true }), () => configResponse('uts_app_b')],
      seen
    ).switchLogin('config-1', ORIGIN, 'uts_app_b', 'password-1');
    expect(result).toEqual({ status: 'switched' });
    expect(seen.map(request => request.method)).toEqual(['PATCH', 'GET']);
    expect(seen[0]?.body).toEqual({
      origin: { ...RAW, user: 'uts_app_b', password: 'password-1' },
    });
  });

  it('refuses a switch when the GET after the PATCH still names the old login', async () => {
    expect(
      await client(
        [() => Response.json({ success: true }), () => configResponse('uts_app_a')],
        []
      ).switchLogin('c', ORIGIN, 'uts_app_b', 'p')
    ).toEqual({ status: 'refused', detail: 'config did not report the new login after the PATCH' });
  });

  it('names origin fields it does not rebuild, and refuses to PATCH such a config', async () => {
    const seen: Seen[] = [];
    const hyperdrive = client(
      [() => configResponse('uts_app_a', { access_client_id: 'client-1' })],
      seen
    );
    const read = await hyperdrive.read('c');
    expect(read).toEqual({
      status: 'ok',
      origin: { ...ORIGIN, otherFields: ['access_client_id'] },
    });
    if (read.status !== 'ok') throw new Error('read failed');
    expect(await hyperdrive.switchLogin('c', read.origin, 'uts_app_b', 'p')).toEqual({
      status: 'refused',
      detail: 'config origin holds fields the switch does not rebuild: access_client_id',
    });
    expect(seen.map(request => request.method)).toEqual(['GET']);
  });

  it('treats truncated, empty, errored, and timed-out 2xx answers as unreachable', async () => {
    const failingBody = (name: string): Response => {
      const error = new Error('body failed');
      error.name = name;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(error);
          },
        }),
        { status: 200 }
      );
    };
    const cases: Array<{ label: string; answer: () => Response; detail: string }> = [
      {
        label: 'truncated JSON',
        answer: () => new Response('{"success":true,"result":', { status: 200 }),
        detail: 'config response truncated',
      },
      {
        label: 'empty body',
        answer: () => new Response('', { status: 200 }),
        detail: 'config response truncated',
      },
      {
        label: 'stream error',
        answer: () => failingBody('Error'),
        detail: 'cloudflare request failed',
      },
      {
        label: 'mid-body timeout',
        answer: () => failingBody('TimeoutError'),
        detail: 'cloudflare request timed out',
      },
    ];
    for (const fault of cases) {
      expect(await client([fault.answer], []).read('c'), fault.label).toEqual({
        status: 'unreachable',
        detail: fault.detail,
      });
    }
  });

  it('treats a truncated verdict on the GET after the PATCH as unreachable', async () => {
    expect(
      await client(
        [
          () => Response.json({ success: true }),
          () => new Response('{"success":true,"result":', { status: 200 }),
        ],
        []
      ).switchLogin('c', ORIGIN, 'uts_app_b', 'password-1')
    ).toEqual({ status: 'unreachable', detail: 'config response truncated' });
  });

  it('reports a request timeout separately from a generic transport failure', async () => {
    const timeout = () => {
      const error = new Error('The operation was aborted due to timeout');
      error.name = 'TimeoutError';
      return Promise.reject(error);
    };
    expect(await client([timeout], []).read('c')).toEqual({
      status: 'unreachable',
      detail: 'cloudflare request timed out',
    });
  });

  it('ignores body cancel failures on an error answer and after a PATCH', async () => {
    const locked = (status: number): Response => {
      const response = new Response(new ReadableStream<Uint8Array>({}), { status });
      // A locked body makes fetchWithTimeout return the response as-is and cancel() rejects.
      void response.body?.getReader();
      return response;
    };
    expect(await client([() => locked(503)], []).read('c')).toEqual({
      status: 'unreachable',
      detail: 'cloudflare GET answered 503',
    });
    expect(
      await client([() => locked(200), () => configResponse('uts_app_b')], []).switchLogin(
        'c',
        ORIGIN,
        'uts_app_b',
        'password-1'
      )
    ).toEqual({ status: 'switched' });
  });

  it('classifies concurrent faults from a local HTTP stub without refusing valid configs', async () => {
    const stub = createServer((request, response) => {
      const path = new URL(request.url ?? '/', 'http://stub.test').pathname;
      const scenario = decodeURIComponent(path.split('/').at(-1) ?? '');
      switch (scenario) {
        case '429':
          response.writeHead(429);
          response.end();
          break;
        case '502':
          response.writeHead(502);
          response.end();
          break;
        case 'truncated':
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end('{"success":true,"result":');
          break;
        case 'stalled':
          response.writeHead(200, { 'content-type': 'application/json' });
          response.write('{"success":true,');
          break;
        case 'reset':
          response.writeHead(200, { 'content-type': 'application/json' });
          response.write('{"success":true,', () => response.destroy());
          break;
        default:
          response.writeHead(404);
          response.end();
      }
    });
    stubServer = stub;
    await new Promise<void>(resolve => stub.listen(0, '127.0.0.1', resolve));
    const address = stub.address();
    if (address === null || typeof address === 'string') throw new Error('stub has no port');
    const hyperdrive = new HyperdriveClient({
      baseUrl: `http://127.0.0.1:${address.port}`,
      accountId: 'account-1',
      token: async () => 'token-1',
      // Generous enough that a cold local fetch under CI load still answers before the bound;
      // the stalled scenario holds the response open long enough to hit it.
      timeoutMs: 1_000,
    });
    const cases = [
      { id: '429', detail: 'cloudflare GET answered 429' },
      { id: '502', detail: 'cloudflare GET answered 502' },
      { id: 'truncated', detail: 'config response truncated' },
      { id: 'stalled', detail: 'cloudflare request timed out' },
      { id: 'reset', detail: 'cloudflare request failed' },
    ] as const;
    const results = await Promise.all(
      cases.map(async fault => ({
        id: fault.id,
        result: await hyperdrive.read(fault.id),
      }))
    );
    expect(Object.fromEntries(results.map(({ id, result }) => [id, result]))).toEqual(
      Object.fromEntries(
        cases.map(fault => [fault.id, { status: 'unreachable', detail: fault.detail }])
      )
    );
  });

  it('separates retryable from refused failures and keeps no body', async () => {
    const answers = [
      () => new Response('echo password-1', { status: 503 }),
      () => new Response('echo password-1', { status: 403 }),
      () => Response.json({ success: false }),
      () => Promise.reject(new Error('reset')),
    ];
    const hyperdrive = client(answers, []);
    expect(await hyperdrive.read('c')).toEqual({
      status: 'unreachable',
      detail: 'cloudflare GET answered 503',
    });
    expect(await hyperdrive.switchLogin('c', ORIGIN, 'uts_app_b', 'password-1')).toEqual({
      status: 'refused',
      detail: 'cloudflare PATCH answered 403',
    });
    expect(await hyperdrive.read('c')).toEqual({
      status: 'refused',
      detail: 'config response did not match',
    });
    expect(await hyperdrive.read('c')).toEqual({
      status: 'unreachable',
      detail: 'cloudflare request failed',
    });
  });

  it('refuses when the token cannot be read', async () => {
    const hyperdrive = new HyperdriveClient({
      baseUrl: 'https://api.example.test',
      accountId: 'a',
      token: () => Promise.reject(new Error('missing')),
    });
    expect(await hyperdrive.read('c')).toEqual({
      status: 'refused',
      detail: 'switch token unavailable',
    });
  });
});
