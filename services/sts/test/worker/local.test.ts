import {
  JWKS_PATH,
  LOCAL_STS_ISSUER,
  MintResultSchema,
  STS_BUNDLE_HTTP_PATH,
  STS_TOKEN_HTTP_PATH,
  STS_UTS_FACTORY_WORKFLOW_MANAGE,
  STS_UTS_FEED_REVOCATION_READ,
  STS_UTS_SANDBOX_GRANT_ISSUE,
  STS_UTS_SANDBOX_TOKEN_MINT,
  STS_UTS_WORKFLOW_GRANT_VERIFY,
  STS_UTS_WORKFLOW_TOKEN_MINT,
  type BundleResult,
} from '@kilocode/sts-contracts';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { decodeJwt } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MANAGER_JWKS_PATH, type Env } from '../../src/env';
import local, { SecretsBroker, TokenSignerDO } from '../../src/local';
import { signUnder } from './mint-support';
import { env, fixtureBrokerEnv, fixtureBrokerProof } from './test-env';

const KEY = 'k'.repeat(43);
const FACTORY_KEY = 'f'.repeat(43);
type LocalEnv = Env & { LOCAL_STS_IDENTITIES: string };

function localEnv(identities: Record<string, string>, issuer: string): LocalEnv {
  return Object.assign(Object.defineProperties({}, Object.getOwnPropertyDescriptors(env)), {
    STS_ISSUER: issuer,
    LOCAL_STS_IDENTITIES: JSON.stringify(identities),
  }) as LocalEnv;
}

async function call(
  path: string,
  init: RequestInit = {},
  identities: Record<string, string> = { o11y: KEY, factory: FACTORY_KEY },
  origin = LOCAL_STS_ISSUER,
  issuer = LOCAL_STS_ISSUER
): Promise<Response> {
  const request = new Request(`${origin}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer o11y.${KEY}` },
    ...init,
  });
  const ctx = createExecutionContext();
  const response = await local.fetch(
    request as unknown as Parameters<typeof local.fetch>[0],
    localEnv(identities, issuer),
    ctx
  );
  await waitOnExecutionContext(ctx);
  return response;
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

  it.each([MANAGER_JWKS_PATH, JWKS_PATH])(
    'serves HEAD for %s with GET status and headers and no body',
    async path => {
      const get = await call(path, { method: 'GET' });
      const head = await call(path, { method: 'HEAD' });
      expect(get.status).toBe(200);
      expect(head.status).toBe(get.status);
      expect(head.headers.get('content-type')).toBe(get.headers.get('content-type'));
      expect(head.headers.get('cache-control')).toBe(get.headers.get('cache-control'));
      expect(await head.text()).toBe('');
    }
  );

  it.each([MANAGER_JWKS_PATH, JWKS_PATH])(
    'answers 405 with Allow: GET, HEAD for unsupported methods on %s',
    async path => {
      const response = await call(path, { method: 'POST' });
      expect(response.status).toBe(405);
      expect(response.headers.get('allow')).toBe('GET, HEAD');
    }
  );

  it.each([STS_TOKEN_HTTP_PATH, STS_BUNDLE_HTTP_PATH])(
    'answers 405 with Allow: POST for unsupported methods on %s',
    async path => {
      const response = await call(path, { method: 'GET' });
      expect(response.status).toBe(405);
      expect(response.headers.get('allow')).toBe('POST');
    }
  );

  it('answers 404 for an unknown path', async () => {
    const response = await call('/not-a-route', { method: 'GET' });
    expect(response.status).toBe(404);
  });
});

describe('local Factory workload', () => {
  const factoryHeaders = { authorization: `Bearer factory.${FACTORY_KEY}` };
  const mintBody = JSON.stringify({ tokens: [STS_UTS_WORKFLOW_TOKEN_MINT] });

  it('issues exactly the Factory mint token for UTS', async () => {
    signUnder({ policies: TokenSignerDO.policies, scopes: TokenSignerDO.scopes });
    const response = await call(STS_TOKEN_HTTP_PATH, { headers: factoryHeaders, body: mintBody });
    expect(response.status).toBe(200);
    const result = MintResultSchema.parse(await response.json());
    expect(result.status).toBe('ok');
    const tokens = result.status === 'ok' ? result.tokens : [];
    expect(tokens).toHaveLength(1);
    const token = tokens[0];
    if (token?.status !== 'issued') throw new Error('Expected a Factory STS token');
    expect(token).toMatchObject(STS_UTS_WORKFLOW_TOKEN_MINT);
    expect(decodeJwt(token.token)).toMatchObject({
      sub: 'service:factory',
      client_id: 'factory',
      aud: 'uts',
      env: 'development',
      scope: STS_UTS_WORKFLOW_TOKEN_MINT.scope,
    });
  });

  it.each([
    STS_UTS_FEED_REVOCATION_READ,
    STS_UTS_WORKFLOW_GRANT_VERIFY,
    STS_UTS_FACTORY_WORKFLOW_MANAGE,
    STS_UTS_SANDBOX_GRANT_ISSUE,
    STS_UTS_SANDBOX_TOKEN_MINT,
  ])('refuses $scope even though the request returns HTTP 200', async entry => {
    const response = await call(STS_TOKEN_HTTP_PATH, {
      headers: factoryHeaders,
      body: JSON.stringify({ tokens: [entry] }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: 'ok',
      tokens: [
        {
          ...entry,
          status: 'denied',
          reason: entry.audience === 'uts' ? 'scope_not_allowed' : 'audience_not_allowed',
        },
      ],
    });
  });

  it('refuses an unrelated registered workload without mint permission', async () => {
    const response = await call(STS_TOKEN_HTTP_PATH, { body: mintBody });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'ok', tokens: [{ status: 'denied' }] });
  });

  it.each([
    ['wrong destination', 'http://127.0.0.1:8825', LOCAL_STS_ISSUER],
    ['wrong issuer', LOCAL_STS_ISSUER, 'https://sts.example.test'],
  ])('refuses a valid Factory identity at the %s', async (_label, origin, issuer) => {
    const response = await call(
      STS_TOKEN_HTTP_PATH,
      { headers: factoryHeaders, body: mintBody },
      undefined,
      origin,
      issuer
    );
    expect(response.status).toBe(403);
  });

  it.each<{ label: string; identities: Record<string, string> }>([
    { label: 'unregistered Factory', identities: { o11y: KEY } },
    { label: 'rotated proof', identities: { o11y: KEY, factory: 'r'.repeat(43) } },
  ])('refuses $label', async ({ identities }) => {
    const response = await call(
      STS_TOKEN_HTTP_PATH,
      { headers: factoryHeaders, body: mintBody },
      identities
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ status: 'identity_rejected' });
  });

  it.each([
    ['tab separator', `Bearer\to11y.${KEY}`],
    ['non-b64token character', `Bearer o11y.${KEY}!`],
    ['empty token', 'Bearer '],
    ['uppercase workload name', `Bearer O11Y.${KEY}`],
  ])('rejects malformed local credential (%s)', async (_label, authorization) => {
    const response = await call(STS_TOKEN_HTTP_PATH, {
      headers: { authorization },
      body: JSON.stringify({ tokens: [STS_UTS_WORKFLOW_TOKEN_MINT] }),
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ status: 'identity_rejected' });
  });

  it('will not accept the Factory proof under another workload name', async () => {
    const response = await call(STS_TOKEN_HTTP_PATH, {
      headers: { authorization: `Bearer o11y.${FACTORY_KEY}` },
      body: mintBody,
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ status: 'identity_rejected' });
  });

  it('does not serve Factory a bundle', async () => {
    const response = await call(STS_BUNDLE_HTTP_PATH, { headers: factoryHeaders });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ status: 'denied', reason: 'identity_rejected' });
  });

  it('refuses Factory bundle requests even with a valid local Worker binding proof', async () => {
    const ctx: Pick<ExecutionContext, 'props' | 'waitUntil' | 'passThroughOnException'> = {
      props: { caller: 'factory' },
      waitUntil: () => undefined,
      passThroughOnException: () => undefined,
    };
    const brokerEnv = fixtureBrokerEnv('factory');
    const getBundle = vi.spyOn(brokerEnv.STS_BUNDLE_DO, 'getByName');
    const broker = new SecretsBroker(ctx as ExecutionContext, brokerEnv);
    const result = await broker.getBundle({}, await fixtureBrokerProof('getBundle', 'factory'));
    expect(result).toEqual({ status: 'denied', reason: 'identity_rejected' });
    expect(getBundle).not.toHaveBeenCalled();
  });
});
