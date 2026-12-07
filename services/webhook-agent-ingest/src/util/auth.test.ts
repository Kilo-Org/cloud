import { fileURLToPath } from 'node:url';
import {
  STS_ISSUERS,
  STS_WEBHOOK_AGENT_INGEST_EXECUTION_CALLBACK,
  STS_WEBHOOK_AGENT_INGEST_INTERNAL_CALL,
} from '@kilocode/sts-contracts';
import { unstable_readConfig } from 'wrangler';
import { afterEach, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { HonoContext } from '../index';
import { serviceClaims, signToken, testSigner } from '../../test/unit/sts-token-fixture';
import { DISCOVERY_SCOPES, internalApiMiddleware, internalReceiver } from './auth';

const issuer = STS_ISSUERS.production;
const resource = 'https://hooks.kilosessions.ai';
const { audience, scope } = STS_WEBHOOK_AGENT_INGEST_INTERNAL_CALL;
const trigger = '/api/triggers/user/u/t';
const checkLegacy = vi.fn(async () => 'retired-control-fixture');

function mountedApp(environment = 'production') {
  const api = new Hono<HonoContext>();
  api.use('*', internalApiMiddleware);
  api.post('/triggers/user/:userId/:triggerId', c => c.json({ reached: 'trigger' }));
  const callbacks = new Hono<HonoContext>().post('/execution', c =>
    c.json({ reached: 'callbacks' })
  );
  const app = new Hono<HonoContext>();
  app.route('/api', api);
  app.route('/api/callbacks', callbacks);

  const config = fileURLToPath(new URL('../../wrangler.jsonc', import.meta.url).href);
  const env = {
    ...unstable_readConfig({ config }).vars,
    ENVIRONMENT: environment,
    INTERNAL_API_SECRET: { get: checkLegacy },
  } as unknown as Env;
  const call = (path: string, headers?: HeadersInit) =>
    app.request(path, { method: 'POST', headers }, env, {
      waitUntil: () => {},
      passThroughOnException: () => {},
      props: {},
    });
  return { call, env };
}

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('advertises strict STS discovery and refuses unauthenticated or legacy control requests', async () => {
  const { call, env } = mountedApp();
  const metadata = internalReceiver.stsProtectedResourceMetadata(env);
  expect(metadata?.status).toBe(200);
  expect(await metadata?.json()).toEqual({
    resource,
    authorization_servers: [issuer],
    bearer_methods_supported: ['header'],
    scopes_supported: [scope],
  });
  const cases: HeadersInit[] = [{}, { 'X-Internal-API-Key': 'retired-control-fixture' }];
  for (const headers of cases) {
    const response = await call(trigger, headers);
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain(
      `${resource}/.well-known/oauth-protected-resource`
    );
  }
  expect(checkLegacy).not.toHaveBeenCalled();
});

it('advertises the callback scope beside the control scope', async () => {
  const { env } = mountedApp();
  const metadata = internalReceiver.stsProtectedResourceMetadata(env, {
    scopes: DISCOVERY_SCOPES,
  });
  expect(metadata?.status).toBe(200);
  expect(await metadata?.json()).toEqual({
    resource,
    authorization_servers: [issuer],
    bearer_methods_supported: ['header'],
    scopes_supported: [scope, STS_WEBHOOK_AGENT_INGEST_EXECUTION_CALLBACK.scope],
  });
});

it('keeps the separate development control credential', async () => {
  const { call } = mountedApp('development');
  const response = await call(trigger, { 'X-Internal-API-Key': 'retired-control-fixture' });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ reached: 'trigger' });
  expect(checkLegacy).toHaveBeenCalledOnce();
});

it('checks the control scope and workload before reaching the trigger', async () => {
  const { call } = mountedApp();
  const signer = await testSigner();
  vi.stubGlobal('fetch', async (input: string) => {
    expect(input).toBe(`${issuer}/.well-known/jwks.json`);
    return Response.json(signer.jwks);
  });
  const credential = async (workload: string) => ({
    authorization: `Bearer ${await signToken(signer, serviceClaims({ issuer, workload, audience, scope }))}`,
  });

  expect((await call(trigger, await credential('cloud-agent-next'))).status).toBe(403);
  const web = await credential('web');
  expect(
    (await call(trigger, { ...web, 'X-Internal-API-Key': 'retired-control-fixture' })).status
  ).toBe(400);
  const admitted = await call(trigger, web);
  expect(admitted.status).toBe(200);
  expect(await admitted.json()).toEqual({ reached: 'trigger' });
  expect(checkLegacy).not.toHaveBeenCalled();
});

it('leaves callback authentication to the mounted callback handler', async () => {
  const { call } = mountedApp();
  const response = await call('/api/callbacks/execution');
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ reached: 'callbacks' });
  expect(checkLegacy).not.toHaveBeenCalled();
});
