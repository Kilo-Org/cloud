import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import {
  LOCAL_STS_ISSUER,
  SESSION_INGEST_PRODUCTION_ORIGIN,
  STS_ISSUERS,
  STS_SESSION_INGEST_DEVICE_SESSIONS_CLOSE,
} from '@kilocode/sts-contracts';
import type * as KiloUserPepper from './services/kilo-user-pepper';

vi.mock('cloudflare:workers', () => ({ WorkerEntrypoint: class {}, DurableObject: class {} }));
const invalidateKiloUserPepperCache = vi.hoisted(() => vi.fn());
vi.mock('./services/kilo-user-pepper', async importOriginal => ({
  ...(await importOriginal<typeof KiloUserPepper>()),
  invalidateKiloUserPepperCache,
}));

const closeDeviceSockets = vi.fn(async (_id: string) => 1);
const closeAllSockets = vi.fn(async () => 2);
const issuer = LOCAL_STS_ISSUER;
const origin = 'http://localhost:8821';
const bindings = {
  WORKER_ENV: 'development',
  STS_ENVIRONMENT: 'development',
  STS_ISSUER: issuer,
  USER_SESSION_DO: {
    idFromName: (name: string) => name,
    get: () => ({ closeDeviceSockets, closeAllSockets }),
  },
};
// The deployed shape: the wrangler config sets no STS_RESOURCE_ORIGIN.
const productionBindings = {
  WORKER_ENV: 'production',
  STS_ENVIRONMENT: 'production',
  USER_SESSION_DO: bindings.USER_SESSION_DO,
};

import { app } from './app';
import { getUserConnectionDO } from './dos/UserConnectionDO';
vi.mock('./dos/UserConnectionDO', () => ({ getUserConnectionDO: vi.fn() }));
import { serviceClaims, signToken, testSigner } from '@kilocode/sts-contracts/testing';
const call = (request: Request) => app.fetch(request, bindings);
const stub = { closeDeviceSockets, closeAllSockets };
vi.mocked(getUserConnectionDO).mockReturnValue(stub as never);

const { audience, scope } = STS_SESSION_INGEST_DEVICE_SESSIONS_CLOSE;
let signer: Awaited<ReturnType<typeof testSigner>>;

beforeAll(async () => {
  signer = await testSigner();
});
beforeEach(() => {
  closeDeviceSockets.mockClear();
  closeAllSockets.mockClear();
  invalidateKiloUserPepperCache.mockClear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json(signer.jwks))
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const credential = async (
  requestedScope = scope as string,
  workload = 'web',
  deployment = { issuer, environment: 'development' }
) => ({
  Authorization:
    'Bearer ' +
    (await signToken(
      signer,
      serviceClaims({ ...deployment, audience, scope: requestedScope, workload })
    )),
});

function close(
  headers: Record<string, string>,
  deviceSessionId?: string,
  body: object = { kiloUserId: 'user-1', deviceSessionId }
) {
  return call(
    new Request(origin + '/internal/device-session/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
  );
}

it.each<Record<string, string>>([{}, { 'X-Internal-Secret': 'synthetic-legacy-value' }])(
  'refuses an absent STS token',
  async headers => {
    expect((await close(headers)).status).toBe(401);
    expect(closeAllSockets).not.toHaveBeenCalled();
  }
);

it.each([
  ['session-ingest:session-access.invalidate', 'web'],
  [scope, 'cloud-agent-next'],
])('refuses the wrong scope or workload', async (requestedScope, workload) => {
  expect((await close(await credential(requestedScope, workload))).status).toBe(403);
  expect(closeAllSockets).not.toHaveBeenCalled();
});

it('closes only the specified device or all sockets when omitted', async () => {
  const deviceSessionId = crypto.randomUUID();
  expect((await close(await credential(), deviceSessionId)).status).toBe(204);
  expect(closeDeviceSockets).toHaveBeenCalledWith(deviceSessionId);
  expect(invalidateKiloUserPepperCache).toHaveBeenCalledWith('user-1');
  expect(closeAllSockets).not.toHaveBeenCalled();
  expect((await close(await credential())).status).toBe(204);
  expect(closeAllSockets).toHaveBeenCalledTimes(1);
  expect(invalidateKiloUserPepperCache).toHaveBeenCalledTimes(2);
});

it('closes and names its resource in the production configuration, with no STS_RESOURCE_ORIGIN', async () => {
  const deviceSessionId = crypto.randomUUID();
  const auth = await credential(scope, 'web', {
    issuer: STS_ISSUERS.production,
    environment: 'production',
  });
  const closeResponse = await app.fetch(
    new Request(`${SESSION_INGEST_PRODUCTION_ORIGIN}/internal/device-session/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify({ kiloUserId: 'user-1', deviceSessionId }),
    }),
    productionBindings
  );
  expect(closeResponse.status).toBe(204);
  expect(closeDeviceSockets).toHaveBeenCalledWith(deviceSessionId);

  const metadata = await app.fetch(
    new Request(
      `${SESSION_INGEST_PRODUCTION_ORIGIN}/.well-known/oauth-protected-resource/internal`
    ),
    productionBindings
  );
  expect(metadata.status).toBe(200);
  expect(await metadata.json()).toEqual({
    resource: `${SESSION_INGEST_PRODUCTION_ORIGIN}/internal`,
    authorization_servers: [STS_ISSUERS.production],
    bearer_methods_supported: ['header'],
    scopes_supported: [scope],
  });
});

it('reports a close failure without logging the request body', async () => {
  closeAllSockets.mockRejectedValueOnce(new Error('local fixture failure'));
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  expect((await close(await credential())).status).toBe(503);
  expect(invalidateKiloUserPepperCache).toHaveBeenCalledWith('user-1');
  expect(log).toHaveBeenCalledWith(
    JSON.stringify({
      event: 'device_session_close_failed',
      receiver: 'session-ingest',
      mode: 'all',
      errorClass: 'Error',
    })
  );
});

it('applies the same STS gate and accepts only a capped account-only batch', async () => {
  const body = { userIds: ['user-1', 'user-2'] };
  expect((await close({}, undefined, body)).status).toBe(401);
  expect(closeAllSockets).not.toHaveBeenCalled();
  const auth = await credential();
  expect((await close(auth, undefined, { userIds: Array(101).fill('user-1') })).status).toBe(400);
  expect(
    (await close(auth, undefined, { ...body, deviceSessionId: crypto.randomUUID() })).status
  ).toBe(400);
  closeAllSockets.mockRejectedValueOnce(new Error('fixture unavailable'));
  const result = await close(auth, undefined, body);
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ confirmed: 1, failed: 1, timedOut: 0, unattempted: 0 });
  expect(closeAllSockets).toHaveBeenCalledTimes(2);
  expect(closeDeviceSockets).not.toHaveBeenCalled();
  expect(invalidateKiloUserPepperCache.mock.calls).toEqual([['user-1'], ['user-2']]);
});
