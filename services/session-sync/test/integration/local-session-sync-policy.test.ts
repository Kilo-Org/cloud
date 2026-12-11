import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { SignJWT } from 'jose';
import { describe, expect, it, vi } from 'vitest';

import { app } from '../../src/app';
import { getSessionSyncDOStub } from '../../src/dos/SessionSyncDO';
import type { Env } from '../../src/env';
import { readLocalSessionSyncPolicy } from '../../src/local-session-sync-policy';
import { exchangeResponseSchema } from '../../src/protocol';
import {
  batch,
  blobPrefix,
  type Client,
  httpClient,
  member,
  newSessionID,
  sha256,
  testEnv,
} from '../helpers';

const getWorkerDb = vi.hoisted(() => vi.fn());
vi.mock('@kilocode/db/client', () => ({ getWorkerDb }));

type Policy = 'allow' | 'deny' | 'unavailable';
const uts = createUtsFixture();

function bearerClient(token: string, env: Env, originProof?: string) {
  return httpClient(async (method, path, init = {}) => {
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${token}`);
    if (originProof) headers.set('x-kilo-runtime-proxy-origin', originProof);
    if (init.body instanceof Uint8Array)
      headers.set('content-length', String(init.body.byteLength));
    return app.request(`https://session-sync.test${path}`, { ...init, method, headers }, env);
  });
}

async function fixture(credential: 'prior grant' | 'direct UTS') {
  const { feed, mint } = await uts;
  const env = { ...testEnv, UTS_FEED: feed };
  const userID = `oauth/synthetic-${crypto.randomUUID()}`;
  const organizationA = crypto.randomUUID();
  const organizationB = crypto.randomUUID();
  const policies = new Map<string, Policy>([
    [organizationA, 'allow'],
    [organizationB, 'allow'],
  ]);

  vi.mocked(readLocalSessionSyncPolicy).mockImplementation(async (_env, organizationID) => {
    const policy = policies.get(organizationID);
    if (policy !== 'deny' && policy !== 'allow') throw new Error('Policy unavailable');
    return policy;
  });

  // Real UTS signature, feed and account admission; only the SQL result rows are synthetic.
  getWorkerDb.mockReturnValue(
    drizzle(async (sql, params) => {
      const org = params.find((p): p is string => typeof p === 'string' && policies.has(p));
      if (sql.includes('from "kilocode_users"')) {
        const policy = org && policies.get(org);
        return {
          rows: [[null, null, null, false, true, policy === 'unavailable' ? null : policy]],
        };
      }
      if (org && sql.includes('worker_sso_policy_parent_organizations')) {
        return { rows: [[org, null, [], null, null, null, [], null, null, null]] };
      }
      throw new Error('Unexpected account query');
    })
  );

  async function api(organizationID?: string) {
    const token = await mint({
      aud: 'session-sync',
      scope: 'session-sync:grants.exchange',
      sub: userID,
      org: organizationID,
    });
    const direct = bearerClient(token, env);
    if (credential === 'direct UTS') return direct;
    const exchange = await direct.send('POST', '/v1/auth/exchange', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 1, organizationID }),
    });
    expect(exchange.status).toBe(200);
    const grant = exchangeResponseSchema.parse(await exchange.json());
    expect(grant.token).not.toBe(token);
    return bearerClient(grant.token, env);
  }

  return {
    principal: member(userID, organizationA),
    a: await api(organizationA),
    b: await api(organizationB),
    personal: await api(),
    setPolicy: (value: Policy) => policies.set(organizationA, value),
  };
}

function status(api: Client, id: string, sourceID: string) {
  return api.send('PUT', `/v1/sessions/${id}/status`, {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ version: 1, sourceID, after: 0, status: 'busy' }),
  });
}

async function readJson(response: Promise<Response>) {
  const result = await response;
  expect(result.status).toBe(200);
  return result.json();
}

describe.each(['prior grant', 'direct UTS'] as const)(
  'organization-local writes with %s',
  credential => {
    it.each(['deny', 'unavailable'] as const)(
      'preserves stored state during %s and accepts the same writes after recovery',
      async policy => {
        const f = await fixture(credential);
        const id = newSessionID();
        const fresh = newSessionID();
        const toDelete = newSessionID();
        const sourceID = crypto.randomUUID();
        expect((await f.a.register(id, sourceID)).status).toBe(201);
        expect((await f.a.register(toDelete, sourceID)).status).toBe(201);
        const original = new TextEncoder().encode('original cloud bytes');
        const oldHash = await sha256(original);
        expect((await f.a.putBlob(id, oldHash, original)).status).toBe(201);
        expect(
          (
            await f.a.apply(
              id,
              batch(sourceID, 0, 1, [{ op: 'put', kind: 'message', id: 'm', value: 'original' }])
            )
          ).status
        ).toBe(200);

        const before = await readJson(f.a.state(id));
        const entities = await readJson(f.a.entities(id));
        const update = batch(sourceID, 1, 2, [
          { op: 'put', kind: 'message', id: 'm', value: 'new' },
        ]);
        const bytes = new TextEncoder().encode('new local bytes');
        const hash = await sha256(bytes);
        f.setPolicy(policy);

        for (const response of [
          await f.a.register(fresh, sourceID),
          await f.a.apply(id, update),
          await status(f.a, id, sourceID),
          await f.a.putBlob(id, hash, bytes),
        ]) {
          expect(response.status).toBe(policy === 'deny' ? 403 : 503);
          expect(await response.json()).toMatchObject({
            error: {
              code:
                policy === 'deny'
                  ? 'organization_session_sync_disabled'
                  : 'organization_session_sync_policy_unavailable',
            },
          });
          if (policy === 'unavailable')
            expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
        }

        expect((await f.a.state(fresh)).status).toBe(404);
        expect(await readJson(f.a.state(id))).toEqual(before);
        expect(await readJson(f.a.entities(id))).toEqual(entities);
        expect((await f.a.getBlob(id, hash)).status).toBe(404);
        expect(await (await f.a.getBlob(id, oldHash)).text()).toBe('original cloud bytes');
        const prefix = `${blobPrefix(f.principal, id)}${hash}/`;
        expect((await testEnv.SESSION_SYNC_R2.list({ prefix })).objects).toHaveLength(0);
        expect((await f.a.remove(toDelete)).status).toBe(200);
        expect(await readJson(f.a.state(toDelete))).toMatchObject({ deleted: true });

        // Same user, same session and source IDs, different authenticated tenants.
        for (const other of [f.personal, f.b]) {
          expect((await other.register(fresh, sourceID)).status).toBe(201);
          expect((await other.apply(fresh, batch(sourceID, 0, 1, []))).status).toBe(200);
          expect((await status(other, fresh, sourceID)).status).toBe(200);
          expect((await other.putBlob(fresh, hash, bytes)).status).toBe(201);
        }

        f.setPolicy('allow');
        expect((await f.a.register(fresh, sourceID)).status).toBe(201);
        expect((await f.a.apply(id, update)).status).toBe(200);
        expect((await status(f.a, id, sourceID)).status).toBe(200);
        expect((await f.a.putBlob(id, hash, bytes)).status).toBe(201);
        expect(await readJson(f.a.state(id))).toMatchObject({
          position: 2,
          status: { value: 'busy' },
        });
      }
    );
  }
);

it('admits a fenced Cloud Agent upload in an organization that denies local sync', async () => {
  const f = await fixture('prior grant');
  f.setPolicy('deny');
  const id = newSessionID();
  const sourceID = crypto.randomUUID();
  const allocationID = crypto.randomUUID();
  const stub = getSessionSyncDOStub(testEnv, { tenant: f.principal.tenant, sessionID: id });
  expect(
    await stub.precreateHostedSession({
      sessionID: id,
      request: { version: 1, principal: f.principal, allocationID },
    })
  ).toMatchObject({ ok: true, value: { session: { producerEpoch: 1 } } });
  const handle = await new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setAudience('cloud-agent-next:runtime-credential-proxy')
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode('synthetic-cloud-agent-signing-key'));
  const hosted = bearerClient(
    handle,
    {
      ...testEnv,
      CLOUD_AGENT_SYNC_AUTH: {
        async authorizeUpload(input) {
          if (
            input.sessionID !== id ||
            input.handle !== handle ||
            input.originProof !== 'local-proof'
          )
            return null;
          return {
            userID: f.principal.userID,
            organizationID: f.principal.tenant.id,
            allocationID,
            producerEpoch: 1,
            expiresAt: Date.now() + 60_000,
          };
        },
      },
    },
    'local-proof'
  );
  expect((await hosted.register(id, sourceID)).status).toBe(200);
  expect((await hosted.apply(id, batch(sourceID, 0, 1, []))).status).toBe(200);
  expect((await status(hosted, id, sourceID)).status).toBe(200);
  const bytes = new TextEncoder().encode('hosted upload');
  expect((await hosted.putBlob(id, await sha256(bytes), bytes)).status).toBe(201);
  expect(await readJson(f.a.state(id))).toMatchObject({ position: 1, status: { value: 'busy' } });
});
