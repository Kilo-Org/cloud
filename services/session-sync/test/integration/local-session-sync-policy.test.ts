import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { SignJWT } from 'jose';
import { describe, expect, it, vi } from 'vitest';

import { app } from '../../src/app';
import { getSessionSyncDOStub } from '../../src/dos/SessionSyncDO';
import type { Env } from '../../src/env';
import { exchangeResponseSchema } from '../../src/protocol';
import {
  batch,
  blobPrefix,
  type Client,
  grant,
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

async function fixture(credential: 'exchanged grant' | 'direct UTS') {
  const { feed, mint } = await uts;
  const env = { ...testEnv, UTS_FEED: feed };
  const userID = `oauth/synthetic-${crypto.randomUUID()}`;
  const organizationA = crypto.randomUUID();
  const organizationB = crypto.randomUUID();
  const policies = new Map<string, Policy>([
    [organizationA, 'allow'],
    [organizationB, 'allow'],
  ]);
  const queries: string[] = [];

  // Real UTS signature, feed and account admission; only the SQL result rows are synthetic.
  getWorkerDb.mockReset().mockReturnValue(
    drizzle(async (sql, params) => {
      queries.push(sql);
      const org = params.find((p): p is string => typeof p === 'string' && policies.has(p));
      if (sql.includes('from "kilocode_users"')) {
        const policy = org && policies.get(org);
        const readPolicy = sql.includes('organization_local_session_sync_policy');
        const ssoColumns = sql.includes('worker_sso_policy_parent_organizations')
          ? [org ?? null, null, [], null, null, null, [], null, null, null]
          : [];
        return {
          rows: [
            [
              null,
              null,
              null,
              false,
              true,
              ...(readPolicy ? [policy === 'unavailable' ? null : policy] : []),
              ...ssoColumns,
            ],
          ],
        };
      }
      if (org && sql.includes('from "organization_local_session_sync_policy"')) {
        const policy = policies.get(org);
        return { rows: [[policy === 'unavailable' ? null : policy]] };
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
    const issued = exchangeResponseSchema.parse(await exchange.json());
    expect(issued.token).not.toBe(token);
    return bearerClient(issued.token, env);
  }

  return {
    env,
    principal: member(userID, organizationA),
    a: await api(organizationA),
    b: await api(organizationB),
    personal: await api(),
    refreshA: () => api(organizationA),
    setPolicy: (value: Policy) => policies.set(organizationA, value),
    queries,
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

describe.each(['exchanged grant', 'direct UTS'] as const)(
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
        if (credential === 'exchanged grant') getWorkerDb.mockClear();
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
        // Grant uploads verify the signed claim in memory and never touch Postgres.
        if (credential === 'exchanged grant') expect(getWorkerDb).not.toHaveBeenCalled();

        const before = await readJson(f.a.state(id));
        const entities = await readJson(f.a.entities(id));
        const update = batch(sourceID, 1, 2, [
          { op: 'put', kind: 'message', id: 'm', value: 'new' },
        ]);
        const bytes = new TextEncoder().encode('new local bytes');
        const hash = await sha256(bytes);
        f.setPolicy(policy);

        // Exchanged grants pick up the changed policy on their next exchange (bounded by grant TTL);
        // direct UTS rechecks live on the next request.
        const activeA = credential === 'exchanged grant' ? await f.refreshA() : f.a;
        if (credential === 'exchanged grant') getWorkerDb.mockClear();

        for (const response of [
          await activeA.register(fresh, sourceID),
          await activeA.apply(id, update),
          await status(activeA, id, sourceID),
          await activeA.putBlob(id, hash, bytes),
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
        if (credential === 'exchanged grant' && policy === 'deny')
          expect(getWorkerDb).not.toHaveBeenCalled();

        expect((await activeA.state(fresh)).status).toBe(404);
        expect(await readJson(activeA.state(id))).toEqual(before);
        expect(await readJson(activeA.entities(id))).toEqual(entities);
        expect((await activeA.getBlob(id, hash)).status).toBe(404);
        expect(await (await activeA.getBlob(id, oldHash)).text()).toBe('original cloud bytes');
        const prefix = `${blobPrefix(f.principal, id)}${hash}/`;
        expect((await testEnv.SESSION_SYNC_R2.list({ prefix })).objects).toHaveLength(0);
        expect((await activeA.remove(toDelete)).status).toBe(200);
        expect(await readJson(activeA.state(toDelete))).toMatchObject({ deleted: true });

        // Same user, same session and source IDs, different authenticated tenants.
        for (const other of [f.personal, f.b]) {
          expect((await other.register(fresh, sourceID)).status).toBe(201);
          expect((await other.apply(fresh, batch(sourceID, 0, 1, []))).status).toBe(200);
          expect((await status(other, fresh, sourceID)).status).toBe(200);
          expect((await other.putBlob(fresh, hash, bytes)).status).toBe(201);
        }

        // An 'unavailable' grant re-checks live on retry so repairing the policy recovers
        // without waiting for re-exchange; a 'deny' grant updates on its next exchange.
        if (credential === 'exchanged grant' && policy === 'unavailable') {
          f.setPolicy('deny');
          const repairedToDeny = await activeA.apply(id, update);
          expect(repairedToDeny.status).toBe(403);
          expect(await repairedToDeny.json()).toMatchObject({
            error: { code: 'organization_session_sync_disabled' },
          });
        }

        f.setPolicy('allow');
        const recoveredA =
          credential === 'exchanged grant' && policy === 'deny' ? await f.refreshA() : activeA;
        if (credential === 'exchanged grant' && policy === 'deny') getWorkerDb.mockClear();
        expect((await recoveredA.register(fresh, sourceID)).status).toBe(201);
        expect((await recoveredA.apply(id, update)).status).toBe(200);
        expect((await status(recoveredA, id, sourceID)).status).toBe(200);
        expect((await recoveredA.putBlob(id, hash, bytes)).status).toBe(201);
        if (credential === 'exchanged grant' && policy === 'deny')
          expect(getWorkerDb).not.toHaveBeenCalled();
        expect(await readJson(recoveredA.state(id))).toMatchObject({
          position: 2,
          status: { value: 'busy' },
        });
      }
    );
  }
);

it('reads direct organization UTS auth rows in one query', async () => {
  const f = await fixture('direct UTS');
  f.queries.length = 0;
  const response = await f.a.state(newSessionID());
  expect(response.status).toBe(404);
  expect(f.queries).toHaveLength(1);
  expect(f.queries[0]).toContain('from "kilocode_users"');
  expect(f.queries[0]).toContain('worker_sso_policy_parent_organizations');
});

it('admits a pre-rollout organization grant that omits the policy claim without hitting Postgres', async () => {
  getWorkerDb.mockReset();
  const principal = member(`oauth/synthetic-${crypto.randomUUID()}`, crypto.randomUUID());
  const legacyGrant = bearerClient(await grant(principal), testEnv);
  const id = newSessionID();
  const sourceID = crypto.randomUUID();
  expect((await legacyGrant.register(id, sourceID)).status).toBe(201);
  expect((await legacyGrant.apply(id, batch(sourceID, 0, 1, []))).status).toBe(200);
  expect(getWorkerDb).not.toHaveBeenCalled();
});

it('admits a fenced Cloud Agent upload in an organization that denies local sync', async () => {
  const f = await fixture('exchanged grant');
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
