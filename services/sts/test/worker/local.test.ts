import {
  LOCAL_STS_ISSUER,
  STS_BUNDLE_HTTP_PATH,
  STS_TOKEN_HTTP_PATH,
  type BundleResult,
} from '@kilocode/sts-contracts';
import { createExecutionContext } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../src/env';
import local from '../../src/local';
import { env } from './test-env';

const KEY = 'k'.repeat(43);
type LocalEnv = Env & { LOCAL_STS_IDENTITIES: string };

function localEnv(): LocalEnv {
  return Object.assign(Object.defineProperties({}, Object.getOwnPropertyDescriptors(env)), {
    STS_ISSUER: LOCAL_STS_ISSUER,
    LOCAL_STS_IDENTITIES: JSON.stringify({ o11y: KEY }),
  }) as LocalEnv;
}

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const request = new Request(`${LOCAL_STS_ISSUER}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer o11y.${KEY}` },
    ...init,
  });
  return await local.fetch(
    request as unknown as Parameters<typeof local.fetch>[0],
    localEnv(),
    createExecutionContext()
  );
}

const OK_BUNDLE: BundleResult = {
  status: 'ok',
  workload: 'o11y',
  environment: 'development',
  etag: `"${'e'.repeat(43)}"`,
  stale: false,
  fetchedAt: new Date(0).toISOString(),
  secrets: {},
  missing: [],
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('local STS HTTP route contracts', () => {
  it.each([
    ['empty', ''],
    ['whitespace-only', '   \n'],
    ['malformed JSON', 'not json'],
    ['schema-invalid mint', JSON.stringify({ tokens: [] })],
  ])('POST /v1/token rejects %s bodies with the hosted 400 shape', async (_label, body) => {
    const response = await call(STS_TOKEN_HTTP_PATH, { body });
    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ status: 'invalid_request' });
  });

  it('POST /v1/token rejects a body above 4096 bytes with the hosted 413 shape', async () => {
    const response = await call(STS_TOKEN_HTTP_PATH, { body: 'x'.repeat(4097) });
    expect(response.status).toBe(413);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ status: 'invalid_request' });
  });

  it.each([
    ['empty', ''],
    ['whitespace-only', '   \n'],
  ])('POST /v1/bundle accepts an %s body as {}', async (_label, body) => {
    const parsedBodies: unknown[] = [];
    vi.spyOn(env.STS_BUNDLE_DO, 'getByName').mockImplementation(
      () =>
        ({
          getBundle: async (...args: unknown[]) => {
            parsedBodies.push(args[2]);
            return OK_BUNDLE;
          },
        }) as never
    );

    const response = await call(STS_BUNDLE_HTTP_PATH, { body });
    expect(response.status).toBe(200);
    expect(parsedBodies).toEqual([{}]);
  });

  it.each([
    ['malformed JSON', 'not json'],
    ['schema-invalid bundle', JSON.stringify({ ifNoneMatch: 'not-an-etag' })],
  ])('POST /v1/bundle rejects %s bodies with the hosted 400 shape', async (_label, body) => {
    const response = await call(STS_BUNDLE_HTTP_PATH, { body });
    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'invalid_request' });
  });

  it('POST /v1/bundle rejects a body above 4096 bytes with the hosted 413 shape', async () => {
    const response = await call(STS_BUNDLE_HTTP_PATH, { body: 'x'.repeat(4097) });
    expect(response.status).toBe(413);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'too_large' });
  });

  it('POST /v1/bundle answers a stalled body with the hosted 408 shape', async () => {
    const body = new ReadableStream<Uint8Array>({ start() {} });
    const response = await call(STS_BUNDLE_HTTP_PATH, { body });
    expect(response.status).toBe(408);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'request_timeout' });
  }, 10_000);
});
