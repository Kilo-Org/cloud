import { SESSION_TITLE_MAX_CHARS } from '@kilocode/session-ingest-contracts';
import { SELF, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import type { Env } from '../../src/env';
import { notifications } from '../../src/notifications/routes';
import * as secrets from '../../src/secrets';
import { sessionSyncTestSecrets } from '../sts-secrets';

import {
  getSessionNotificationsDOStub,
  SessionNotificationsDO,
} from '../../src/dos/SessionNotificationsDO';
import { session, sessionStatus } from '../../src/db/sqlite-schema';
import { getSessionSyncDOStub, RETENTION_MS } from '../../src/dos/SessionSyncDO';
import { mintTicket } from '../../src/live/ticket';
import { snapshot } from '../../src/dos/session-sync/notifications';
import { TITLE_CACHE_TTL_MS, TitleCache, type Meta } from '../../src/dos/session-sync/session';
import {
  sessionNotificationSchema,
  type SessionNotification,
} from '../../src/notifications/protocol';
import type { Principal } from '../../src/protocol';
import { batch, client, grant, member, newSessionID, personal, sha256, testEnv } from '../helpers';

const sockets = new Map<WebSocket, Promise<CloseEvent>>();
afterEach(async () => {
  for (const ws of sockets.keys()) ws.close(1000, 'Test completed');
  await Promise.all(sockets.values());
  sockets.clear();
});

async function connect(principal: Principal) {
  const ticketResponse = await client(principal).send('POST', '/v1/notifications/ticket');
  expect(ticketResponse.status).toBe(200);
  const { ticket } = z.object({ ticket: z.string() }).parse(await ticketResponse.json());
  const protocol = `kilo-session-ticket.${ticket}`;
  const response = await SELF.fetch('https://session-sync.test/v1/notifications', {
    headers: { upgrade: 'websocket', 'sec-websocket-protocol': protocol },
  });
  expect(response.status).toBe(101);
  expect(response.headers.get('sec-websocket-protocol')).toBe(protocol);
  const ws = response.webSocket;
  if (!ws) throw new Error('Missing notification WebSocket');
  const closed = Promise.withResolvers<CloseEvent>();
  ws.addEventListener('close', closed.resolve, { once: true });
  sockets.set(ws, closed.promise);
  const events: SessionNotification[] = [];
  const controls: Array<{ type: string; body: unknown }> = [];
  const waiters: Array<{ type: string; resolve(value: unknown): void }> = [];
  const queued: Array<{ type: string }> = [];
  ws.addEventListener('message', event => {
    const value: unknown = JSON.parse(String(event.data));
    const notification = sessionNotificationSchema.safeParse(value);
    const frame = notification.success
      ? notification.data
      : z.object({ type: z.string(), body: z.unknown() }).parse(value);
    if (notification.success) events.push(notification.data);
    else controls.push(z.object({ type: z.string(), body: z.unknown() }).parse(value));
    const index = waiters.findIndex(waiter => waiter.type === frame.type);
    if (index >= 0) waiters.splice(index, 1)[0]?.resolve(frame);
    else queued.push(frame);
  });
  ws.accept();
  const next = (type: string): Promise<unknown> => {
    const index = queued.findIndex(frame => frame.type === type);
    if (index >= 0) return Promise.resolve(queued.splice(index, 1)[0]);
    return new Promise(resolve => waiters.push({ type, resolve }));
  };
  await next('hello');
  const barrier = async () => {
    const previous = controls.filter(frame => frame.type === 'pong').length;
    const pending = new Promise<void>(resolve =>
      waiters.push({ type: 'pong', resolve: () => resolve() })
    );
    ws.send(JSON.stringify({ type: 'ping' }));
    await pending;
    expect(controls.filter(frame => frame.type === 'pong')).toHaveLength(previous + 1);
  };
  return { ws, events, controls, next, barrier, ticket, closed: closed.promise };
}

// This pool has no eviction API. Re-run the real constructor with the actual
// storage and accepted sockets, then invoke the reconstructed event handlers.
async function reconstruct(
  stub: DurableObjectStub<SessionNotificationsDO>,
  callback: (instance: SessionNotificationsDO, state: DurableObjectState) => Promise<void>
): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    const initialize = vi.spyOn(state, 'blockConcurrencyWhile');
    let restored: SessionNotificationsDO;
    try {
      restored = new SessionNotificationsDO(state, testEnv);
      const initialization = initialize.mock.results.at(-1);
      if (initialization?.type !== 'return')
        throw new Error('Constructor initialization was not captured');
      await initialization.value;
    } finally {
      initialize.mockRestore();
    }
    await callback(restored, state);
  });
}

function ticketRequest(token?: string): Request {
  return new Request('https://session-sync.test/notifications/ticket', {
    method: 'POST',
    ...(token === undefined ? {} : { headers: { authorization: `Bearer ${token}` } }),
  });
}

function ticketEnv(overrides: Partial<Env> = {}): Env {
  return {
    ...testEnv,
    SESSION_SYNC_LOCAL_SECRET_BINDINGS: 'true',
    SESSION_SYNC_SECRET: sessionSyncTestSecrets.SESSION_SYNC_SECRET,
    ...overrides,
  };
}

async function signedGrant(
  principal: Principal,
  options: {
    payload?: Record<string, unknown>;
    iat?: number;
    exp?: number;
    issuer?: string;
    audience?: string;
  } = {}
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    version: 1,
    tenant: principal.tenant,
    env: testEnv.ENVIRONMENT,
    ...(options.payload ?? {}),
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(options.issuer ?? 'session-sync')
    .setAudience(options.audience ?? 'session-sync')
    .setSubject(principal.userID)
    .setIssuedAt(options.iat ?? now)
    .setExpirationTime(options.exp ?? now + 60)
    .sign(new TextEncoder().encode(sessionSyncTestSecrets.SESSION_SYNC_SECRET));
}

function utsAccessToken(): string {
  const header = btoa(JSON.stringify({ alg: 'EdDSA', typ: 'at+jwt' }))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
  return `${header}.e30.c2ln`;
}

async function fixture() {
  const principal = personal(`notifications-${crypto.randomUUID()}`);
  const stream = await connect(principal);
  const api = client(principal);
  const id = newSessionID();
  const sourceID = crypto.randomUUID();
  expect((await api.register(id, sourceID)).status).toBe(201);
  await stream.next('session.created');
  const status = (value: string, after = 0, source = sourceID) =>
    api.send('PUT', `/v1/sessions/${id}/status`, {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 1, sourceID: source, after, status: value }),
    });
  return { principal, stream, api, id, sourceID, status };
}

describe('session notifications', () => {
  it('broadcasts creation, committed title changes, status transitions and deletion without a CLI or subscription', async () => {
    const f = await fixture();
    const second = await connect(f.principal);
    const packet = batch(f.sourceID, 0, 1, [
      {
        op: 'put',
        kind: 'session',
        id: f.id,
        value: { title: 'First title', private: 'not broadcast' },
      },
      { op: 'put', kind: 'message', id: 'msg_private', value: { text: 'private transcript' } },
    ]);
    expect((await f.api.apply(f.id, packet)).status).toBe(200);
    expect(await second.next('session.updated')).toMatchObject({
      session: {
        sessionID: f.id,
        tenant: f.principal.tenant,
        revision: 1,
        title: 'First title',
        status: null,
      },
    });
    expect((await f.status('busy')).status).toBe(200);
    await f.stream.next('session.status.updated');
    expect((await f.status('question', 1)).status).toBe(200);
    await second.next('session.status.updated');
    await second.next('session.status.updated');
    await second.barrier();
    expect(
      second.events
        .filter(event => event.type === 'session.status.updated')
        .map(event => event.session.status?.value)
    ).toEqual(['busy', 'question']);
    expect(await (await f.api.state(f.id)).json()).toMatchObject({
      revision: 1,
      position: 1,
      status: { value: 'question', version: 2 },
    });
    expect(
      (
        await f.api.apply(
          f.id,
          batch(f.sourceID, 1, 2, [
            { op: 'put', kind: 'session', id: f.id, value: { title: 'Renamed' } },
          ])
        )
      ).status
    ).toBe(200);
    await second.next('session.updated');
    await second.barrier();
    expect(second.events.at(-1)?.session.title).toBe('Renamed');
    expect(second.events.at(-1)?.session.status).toMatchObject({ value: 'question', version: 2 });
    expect((await f.api.remove(f.id)).status).toBe(200);
    expect(await second.next('session.deleted')).toMatchObject({
      session: { sessionID: f.id, deletedAt: expect.any(Number), status: null },
    });
    expect(JSON.stringify(second.events)).not.toMatch(/private transcript|not broadcast/);
  });

  it('clips legacy over-bound stored titles and omits a title when no canonical title exists', async () => {
    const f = await fixture();
    const stub = getSessionSyncDOStub(testEnv, { tenant: f.principal.tenant, sessionID: f.id });
    const overBound = (char: string) => char.repeat(SESSION_TITLE_MAX_CHARS + 7);

    expect((await f.status('busy')).status).toBe(200);
    const withoutTitle = await f.stream.next('session.status.updated');
    expect(withoutTitle).toMatchObject({
      session: { sessionID: f.id, status: expect.objectContaining({ value: 'busy' }) },
    });
    expect(withoutTitle).not.toHaveProperty('session.title');

    // Legacy stored values bypass the write-time bound and must still be clipped on read.
    const override = overBound('o');
    await runInDurableObject(stub, (_instance, state) => {
      drizzle(state.storage)
        .update(session)
        .set({ title_override: override, generated_title: overBound('g') })
        .run();
    });
    expect((await f.status('idle', 1)).status).toBe(200);
    const overrideEvent = await f.stream.next('session.status.updated');
    expect((overrideEvent as { session: { title?: string } }).session.title).toBe(
      override.slice(0, SESSION_TITLE_MAX_CHARS)
    );

    const generated = overBound('g');
    await runInDurableObject(stub, (_instance, state) => {
      drizzle(state.storage)
        .update(session)
        .set({ title_override: null, generated_title: generated })
        .run();
    });
    expect((await f.status('busy', 2)).status).toBe(200);
    const generatedEvent = await f.stream.next('session.status.updated');
    expect((generatedEvent as { session: { title?: string } }).session.title).toBe(
      generated.slice(0, SESSION_TITLE_MAX_CHARS)
    );
  });

  it('does not publish duplicate registrations, batches, status writes or deletions, or rejected writes', async () => {
    const f = await fixture();
    const packet = batch(f.sourceID, 0, 1, []);
    expect((await f.api.register(f.id, f.sourceID)).status).toBe(200);
    expect((await f.api.apply(f.id, packet)).status).toBe(200);
    await f.stream.next('session.updated');
    expect((await f.api.apply(f.id, packet)).status).toBe(200);
    expect((await f.api.apply(f.id, batch(f.sourceID, 0, 2, []))).status).toBe(409);
    expect(
      (
        await f.api.apply(
          f.id,
          batch(f.sourceID, 1, 2, [
            { op: 'put', kind: 'session', id: f.id, value: { title: 'Rolled back' } },
            {
              op: 'put',
              kind: 'message',
              id: 'missing-blob',
              blob: { hash: 'a'.repeat(64), bytes: 1 },
            },
          ])
        )
      ).status
    ).toBe(409);
    expect((await f.status('busy')).status).toBe(200);
    await f.stream.next('session.status.updated');
    expect((await f.status('busy')).status).toBe(200);
    expect((await f.status('idle', 0)).status).toBe(409);
    expect((await f.status('question', 1, crypto.randomUUID())).status).toBe(409);
    expect((await f.status('invalid status', 1)).status).toBe(400);
    expect((await f.api.remove(f.id)).status).toBe(200);
    await f.stream.next('session.deleted');
    expect((await f.api.remove(f.id)).status).toBe(200);
    expect((await f.status('idle', 1)).status).toBe(410);
    await f.stream.barrier();
    expect(f.stream.events.map(event => event.type)).toEqual([
      'session.created',
      'session.updated',
      'session.status.updated',
      'session.deleted',
    ]);
  });

  it('does not reload session metadata to build or route batch notifications', async () => {
    const f = await fixture();
    const stub = getSessionSyncDOStub(testEnv, { tenant: f.principal.tenant, sessionID: f.id });
    const result = await runInDurableObject(stub, async (instance, state) => {
      const queries: string[] = [];
      const previous = Reflect.get(instance, 'db');
      const previousPublish = Reflect.get(instance, 'publishSummary');
      const storage = {
        sql: {
          exec(query: string, ...bindings: SqlStorageValue[]) {
            queries.push(query);
            return state.storage.sql.exec(query, ...bindings);
          },
        },
        transactionSync: <T>(fn: () => T) => state.storage.transactionSync(fn),
      };
      Reflect.set(instance, 'db', drizzle(storage as unknown as DurableObjectStorage));
      Reflect.set(instance, 'publishSummary', async () => false);
      try {
        const first = await instance.applyBatch({
          principal: f.principal,
          sessionID: f.id,
          body: JSON.stringify(batch(f.sourceID, 0, 1, [])),
        });
        const afterFirst = queries.length;
        const second = await instance.applyBatch({
          principal: f.principal,
          sessionID: f.id,
          body: JSON.stringify(batch(f.sourceID, 1, 2, [])),
        });
        return {
          first,
          second,
          firstQueries: queries.slice(0, afterFirst),
          secondQueries: queries.slice(afterFirst),
        };
      } finally {
        Reflect.set(instance, 'db', previous);
        Reflect.set(instance, 'publishSummary', previousPublish);
      }
    });
    expect(result.first).toMatchObject({ ok: true, value: { revision: 1 } });
    expect(result.second).toMatchObject({ ok: true, value: { revision: 2 } });
    for (const queries of [result.firstQueries, result.secondQueries]) {
      expect(queries.filter(query => /^select .* from "session" where/.test(query))).toHaveLength(
        3
      );
      expect(
        queries.filter(query => /^select .* from "session_status" where/.test(query))
      ).toHaveLength(1);
    }
    expect(
      result.firstQueries.filter(query => /^select .* from "entities" where/.test(query))
    ).toHaveLength(1);
    expect(
      result.secondQueries.filter(query => /^select .* from "entities" where/.test(query))
    ).toHaveLength(0);
    await f.stream.next('session.updated');
    await f.stream.next('session.updated');
    await f.stream.barrier();
    expect(f.stream.events.at(-1)).not.toHaveProperty('session.title');
  });

  it('caches undefined and null notification titles with TTL and backward clock expiry', () => {
    let reads = 0;
    const entity: { value?: string } = {};
    const db = {
      select() {
        return {
          from() {
            return {
              where() {
                return {
                  get() {
                    reads += 1;
                    return entity.value === undefined ? undefined : { value: entity.value };
                  },
                };
              },
            };
          },
        };
      },
    } as unknown as Parameters<typeof snapshot>[0];
    const meta = {
      session_id: 'ses_cache_contract',
      tenant_type: 'user',
      tenant_id: 'user_cache_contract',
      revision: 1,
      position: 0,
      created_at: 1,
      updated_at: 1,
      deleted_at: null,
      title_override: null,
      generated_title: null,
    } as unknown as Meta;
    let now = 1_000;
    const cache = new TitleCache(() => now);

    const missing = snapshot(db, 'session.updated', now, meta, null, cache);
    expect(missing.session).not.toHaveProperty('title');
    expect(reads).toBe(1);
    const missingAgain = snapshot(db, 'session.updated', now, meta, null, cache);
    expect(missingAgain.session).not.toHaveProperty('title');
    expect(reads).toBe(1);

    entity.value = JSON.stringify({ title: 'Entity title' });
    const entityMeta = { ...meta, session_id: 'ses_cache_entity' } as Meta;
    const firstEntity = snapshot(db, 'session.updated', now, entityMeta, null, cache);
    expect(firstEntity.session.title).toBe('Entity title');
    expect(reads).toBe(2);

    now += TITLE_CACHE_TTL_MS;
    const expired = snapshot(db, 'session.updated', now, entityMeta, null, cache);
    expect(expired.session.title).toBe('Entity title');
    expect(reads).toBe(3);

    now -= 1;
    const rewound = snapshot(db, 'session.updated', now, entityMeta, null, cache);
    expect(rewound.session.title).toBe('Entity title');
    expect(reads).toBe(4);

    const deletedMeta = { ...entityMeta, deleted_at: now + 10 } as Meta;
    const deleted = snapshot(db, 'session.deleted', now, deletedMeta, null, cache);
    expect(deleted.session.title).toBeNull();
    const deletedAgain = snapshot(db, 'session.deleted', now, deletedMeta, null, cache);
    expect(deletedAgain.session.title).toBeNull();
  });

  it('reuses a cached batch title and refreshes it after entity changes, expiry and clock rollback', async () => {
    const f = await fixture();
    const stub = getSessionSyncDOStub(testEnv, { tenant: f.principal.tenant, sessionID: f.id });
    const bytes = new TextEncoder().encode('blob-backed session entity');
    const hash = await sha256(bytes);
    expect((await f.api.putBlob(f.id, hash, bytes)).status).toBe(201);
    let now = Date.now();
    const steps = await runInDurableObject(stub, async (instance, state) => {
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      const queries: string[] = [];
      const events: SessionNotification[] = [];
      const previousDb = Reflect.get(instance, 'db');
      const previousNotify = Reflect.get(instance, 'notify');
      const previousPublish = Reflect.get(instance, 'publishSummary');
      const storage = {
        sql: {
          exec(query: string, ...bindings: SqlStorageValue[]) {
            queries.push(query);
            return state.storage.sql.exec(query, ...bindings);
          },
        },
        transactionSync: <T>(fn: () => T) => state.storage.transactionSync(fn),
      };
      Reflect.set(instance, 'db', drizzle(storage as unknown as DurableObjectStorage));
      Reflect.set(instance, 'publishSummary', async () => false);
      Reflect.set(instance, 'notify', (_userID: string, event: SessionNotification | undefined) => {
        if (event) events.push(event);
      });
      const apply = async (
        after: number,
        through: number,
        changes: Parameters<typeof batch>[3]
      ) => {
        const queryStart = queries.length;
        const eventStart = events.length;
        const applied = await instance.applyBatch({
          principal: f.principal,
          sessionID: f.id,
          body: JSON.stringify(batch(f.sourceID, after, through, changes)),
        });
        return {
          applied,
          title: events[eventStart]?.session.title,
          hasTitle: events[eventStart] ? 'title' in events[eventStart]!.session : false,
          entityReads: queries
            .slice(queryStart)
            .filter(query => /^select "value" from "entities" where/.test(query)).length,
        };
      };
      try {
        const results = [];
        results.push(
          await apply(0, 1, [
            { op: 'put', kind: 'session', id: f.id, value: { title: 'Entity title' } },
          ])
        );
        results.push(await apply(1, 2, [{ op: 'put', kind: 'message', id: 'm1', value: 'one' }]));
        results.push(
          await apply(2, 3, [
            { op: 'put', kind: 'session', id: f.id, value: { other: 'title cleared' } },
          ])
        );
        results.push(await apply(3, 4, [{ op: 'put', kind: 'message', id: 'm2', value: 'two' }]));
        results.push(
          await apply(4, 5, [
            {
              op: 'put',
              kind: 'session',
              id: f.id,
              blob: { hash, bytes: bytes.byteLength },
            },
          ])
        );
        results.push(await apply(5, 6, [{ op: 'put', kind: 'message', id: 'm3', value: 'three' }]));
        results.push(
          await apply(6, 7, [
            { op: 'put', kind: 'session', id: f.id, value: { title: 'Restored' } },
          ])
        );
        results.push(await apply(7, 8, [{ op: 'put', kind: 'message', id: 'm4', value: 'four' }]));
        now += TITLE_CACHE_TTL_MS;
        results.push(await apply(8, 9, [{ op: 'put', kind: 'message', id: 'm5', value: 'five' }]));
        results.push(await apply(9, 10, [{ op: 'put', kind: 'message', id: 'm6', value: 'six' }]));
        now -= 1;
        results.push(
          await apply(10, 11, [{ op: 'put', kind: 'message', id: 'm7', value: 'seven' }])
        );
        return results;
      } finally {
        Reflect.set(instance, 'db', previousDb);
        Reflect.set(instance, 'notify', previousNotify);
        Reflect.set(instance, 'publishSummary', previousPublish);
        clock.mockRestore();
      }
    });
    expect(steps.filter(step => !step.applied.ok)).toEqual([]);
    expect(steps.map(step => step.title)).toEqual([
      'Entity title',
      'Entity title',
      null,
      null,
      undefined,
      undefined,
      'Restored',
      'Restored',
      'Restored',
      'Restored',
      'Restored',
    ]);
    expect(steps[4]?.hasTitle).toBe(false);
    expect(steps[5]?.hasTitle).toBe(false);
    expect(steps.map(step => step.entityReads)).toEqual([1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1]);
  });

  it('isolates cached batch titles between session objects', async () => {
    const principal = personal(`cache-isolation-${crypto.randomUUID()}`);
    const api = client(principal);
    const alphaID = newSessionID();
    const alphaSource = crypto.randomUUID();
    const betaID = newSessionID();
    const betaSource = crypto.randomUUID();
    expect((await api.register(alphaID, alphaSource)).status).toBe(201);
    expect((await api.register(betaID, betaSource)).status).toBe(201);
    const alpha = getSessionSyncDOStub(testEnv, {
      tenant: principal.tenant,
      sessionID: alphaID,
    });
    const beta = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID: betaID });
    const run = async (
      stub: ReturnType<typeof getSessionSyncDOStub>,
      sourceID: string,
      sessionID: string,
      title: string
    ) =>
      runInDurableObject(stub, async instance => {
        const events: SessionNotification[] = [];
        const previousNotify = Reflect.get(instance, 'notify');
        Reflect.set(
          instance,
          'notify',
          (_userID: string, event: SessionNotification | undefined) => {
            if (event) events.push(event);
          }
        );
        try {
          const apply = (after: number, through: number, changes: Parameters<typeof batch>[3]) =>
            instance.applyBatch({
              principal,
              sessionID,
              body: JSON.stringify(batch(sourceID, after, through, changes)),
            });
          const titled = await apply(0, 1, [
            { op: 'put', kind: 'session', id: sessionID, value: { title } },
          ]);
          const cached = await apply(1, 2, []);
          return {
            titled,
            cached,
            title: events.at(-1)?.session.title,
          };
        } finally {
          Reflect.set(instance, 'notify', previousNotify);
        }
      });
    const alphaResult = await run(alpha, alphaSource, alphaID, 'Alpha title');
    const betaResult = await run(beta, betaSource, betaID, 'Beta title');
    expect(alphaResult).toMatchObject({
      titled: { ok: true },
      cached: { ok: true },
      title: 'Alpha title',
    });
    expect(betaResult).toMatchObject({
      titled: { ok: true },
      cached: { ok: true },
      title: 'Beta title',
    });
    await runInDurableObject(alpha, async instance => {
      const applied = await instance.applyBatch({
        principal,
        sessionID: alphaID,
        body: JSON.stringify(
          batch(alphaSource, 2, 3, [
            { op: 'put', kind: 'session', id: alphaID, value: { title: 'Alpha renamed' } },
          ])
        ),
      });
      expect(applied).toMatchObject({ ok: true });
    });
    const betaCached = await runInDurableObject(beta, async (instance, state) => {
      const events: SessionNotification[] = [];
      const queries: string[] = [];
      const previousDb = Reflect.get(instance, 'db');
      const previousNotify = Reflect.get(instance, 'notify');
      const storage = {
        sql: {
          exec(query: string, ...bindings: SqlStorageValue[]) {
            queries.push(query);
            return state.storage.sql.exec(query, ...bindings);
          },
        },
        transactionSync: <T>(fn: () => T) => state.storage.transactionSync(fn),
      };
      Reflect.set(instance, 'db', drizzle(storage as unknown as DurableObjectStorage));
      Reflect.set(instance, 'notify', (_userID: string, event: SessionNotification | undefined) => {
        if (event) events.push(event);
      });
      try {
        expect(
          await instance.applyBatch({
            principal,
            sessionID: betaID,
            body: JSON.stringify(batch(betaSource, 2, 3, [])),
          })
        ).toMatchObject({ ok: true });
        return {
          title: events.at(-1)?.session.title,
          entityReads: queries.filter(query => /^select .* from "entities" where/.test(query))
            .length,
        };
      } finally {
        Reflect.set(instance, 'db', previousDb);
        Reflect.set(instance, 'notify', previousNotify);
      }
    });
    expect(betaCached).toEqual({ title: 'Beta title', entityReads: 0 });
  });

  it('still bounds ordinary notifications when the queue is full', async () => {
    const f = await fixture();
    const stub = getSessionSyncDOStub(testEnv, { tenant: f.principal.tenant, sessionID: f.id });
    await runInDurableObject(stub, instance => {
      Reflect.set(instance, 'pendingNotifications', 64);
    });
    expect((await f.api.apply(f.id, batch(f.sourceID, 0, 1, []))).status).toBe(200);
    await f.stream.barrier();
    expect(f.stream.events.filter(event => event.type === 'session.updated')).toHaveLength(0);
    expect(await (await f.api.state(f.id)).json()).toMatchObject({ revision: 1 });
  });

  it.each([
    { value: 'invalid status', version: 1, updated_at: 1 },
    { value: 'busy', version: -1, updated_at: 1 },
    { value: 'busy', version: 1, updated_at: 1.5 },
  ])('keeps updates deliverable with invalid stored status: %j', async row => {
    const f = await fixture();
    const stub = getSessionSyncDOStub(testEnv, { tenant: f.principal.tenant, sessionID: f.id });
    await runInDurableObject(stub, (_instance, state) => {
      drizzle(state.storage)
        .insert(sessionStatus)
        .values({ key: 1, ...row })
        .run();
    });
    expect((await f.api.apply(f.id, batch(f.sourceID, 0, 1, []))).status).toBe(200);
    expect(await f.stream.next('session.updated')).toMatchObject({
      session: { revision: 1, status: null },
    });
    expect(await (await f.api.state(f.id)).json()).toMatchObject({ status: null });
  });

  it.each(['delete', 'retention', 'erase'] as const)(
    'delivers %s deletion when the notification queue is full',
    async mode => {
      const f = await fixture();
      const stub = getSessionSyncDOStub(testEnv, { tenant: f.principal.tenant, sessionID: f.id });
      await runInDurableObject(stub, (instance, state) => {
        Reflect.set(instance, 'pendingNotifications', 64);
        if (mode === 'retention') {
          drizzle(state.storage)
            .update(session)
            .set({ last_write_at: Date.now() - RETENTION_MS - 1 })
            .run();
        }
      });
      if (mode === 'delete') expect((await f.api.remove(f.id)).status).toBe(200);
      else if (mode === 'retention') await runDurableObjectAlarm(stub);
      else {
        expect(await stub.eraseForUser({ principal: f.principal, sessionID: f.id })).toEqual({
          ok: true,
          value: null,
        });
      }
      await f.stream.next('session.deleted');
      expect((await f.api.remove(f.id)).status).toBe(200);
      await f.stream.barrier();
      expect(f.stream.events.filter(event => event.type === 'session.deleted')).toHaveLength(1);
    }
  );

  it('delivers a batch of update events in order and isolates tenants', async () => {
    const userID = `batch-${crypto.randomUUID()}`;
    const organizationID = crypto.randomUUID();
    const personalStream = await connect(personal(userID));
    const orgStream = await connect(member(userID, organizationID));
    const otherOrgStream = await connect(member(userID, crypto.randomUUID()));
    const otherUserStream = await connect(personal(`other-${crypto.randomUUID()}`));
    const stub = getSessionNotificationsDOStub(testEnv, userID);
    const sessionID = newSessionID();
    const event = (tenant: Principal['tenant'], revision: number): SessionNotification => ({
      version: 1,
      type: 'session.updated',
      session: {
        sessionID,
        tenant,
        revision,
        position: revision,
        status: null,
        createdAt: 1,
        updatedAt: revision,
        deletedAt: null,
      },
      changedAt: revision,
    });
    const events = [
      event({ type: 'user', id: userID }, 1),
      event({ type: 'organization', id: organizationID }, 10),
      event({ type: 'user', id: userID }, 2),
    ];
    expect(await stub.publishBatch({ userID, events })).toEqual({ delivered: 3 });
    await personalStream.next('session.updated');
    await personalStream.next('session.updated');
    await orgStream.next('session.updated');
    await otherOrgStream.barrier();
    await otherUserStream.barrier();
    expect(personalStream.events.map(item => item.session.revision)).toEqual([1, 2]);
    expect(orgStream.events.map(item => item.session.revision)).toEqual([10]);
    expect(otherOrgStream.events).toEqual([]);
    expect(otherUserStream.events).toEqual([]);
  });

  it('isolates users and tenants, including two creators in the same organization', async () => {
    const userID = `owner-${crypto.randomUUID()}`;
    const org = crypto.randomUUID();
    const principal = member(userID, org);
    const personalStream = await connect(personal(userID));
    const orgStream = await connect(principal);
    const otherOrgStream = await connect(member(userID, crypto.randomUUID()));
    const otherMember = await connect(member(`other-${crypto.randomUUID()}`, org));
    const id = newSessionID();
    const sourceID = crypto.randomUUID();
    expect((await client(principal).register(id, sourceID)).status).toBe(201);
    await orgStream.next('session.created');
    expect(
      (
        await client(member(`foreign-${crypto.randomUUID()}`, org)).send(
          'PUT',
          `/v1/sessions/${id}/status`,
          {
            body: JSON.stringify({ version: 1, sourceID, after: 0, status: 'question' }),
          }
        )
      ).status
    ).toBe(403);
    for (const stream of [personalStream, otherOrgStream, otherMember]) {
      await stream.barrier();
      expect(stream.events).toEqual([]);
    }
  });

  it('rejects missing, wrong-audience and wrong-user tickets and query credentials', async () => {
    const f = await fixture();
    expect(
      (await SELF.fetch('https://session-sync.test/v1/notifications/ticket', { method: 'POST' }))
        .status
    ).toBe(401);
    for (const url of ['/v1/notifications', `/v1/notifications?ticket=${f.stream.ticket}`]) {
      expect(
        (await SELF.fetch(`https://session-sync.test${url}`, { headers: { upgrade: 'websocket' } }))
          .status
      ).toBe(401);
    }
    const stub = getSessionNotificationsDOStub(testEnv, `other-${crypto.randomUUID()}`);
    expect(
      (
        await stub.fetch(
          new Request('https://notifications.test/', {
            headers: { upgrade: 'websocket', authorization: `Bearer ${f.stream.ticket}` },
          })
        )
      ).status
    ).toBe(401);
    const request = new Request('https://session-sync.test/', {
      headers: { authorization: `Bearer ${await grant(f.principal)}` },
    });
    const wrong = await mintTicket(request, testEnv, f.principal, 'session-presence', 'viewer');
    expect(
      (
        await SELF.fetch('https://session-sync.test/v1/notifications', {
          headers: { upgrade: 'websocket', authorization: `Bearer ${wrong.ticket}` },
        })
      ).status
    ).toBe(401);
  });

  it('renews tickets and expires idle connections with an alarm', async () => {
    const f = await fixture();
    const request = new Request('https://session-sync.test/', {
      headers: { authorization: `Bearer ${await grant(f.principal)}` },
    });
    const fresh = await mintTicket(
      request,
      testEnv,
      f.principal,
      'session-notifications',
      'viewer'
    );
    f.stream.ws.send(JSON.stringify({ type: 'reauth', ticket: fresh.ticket }));
    await f.stream.next('reauthorized');
    const stub = getSessionNotificationsDOStub(testEnv, f.principal.userID);
    await runInDurableObject(stub, (_instance, state) => {
      for (const ws of state.getWebSockets()) {
        const attachment = z
          .object({ ticket: z.object({ exp: z.number() }).passthrough() })
          .passthrough()
          .parse(ws.deserializeAttachment());
        const exp = Math.floor(Date.now() / 1000) - 1;
        ws.serializeAttachment({
          ...attachment,
          ticket: { ...attachment.ticket, exp, iat: exp - 30 },
        });
      }
    });
    await reconstruct(stub, async (restored, state) => {
      // The runtime clears an alarm before invoking its handler.
      await state.storage.deleteAlarm();
      await restored.alarm();
      expect(await state.storage.getAlarm()).toBeNull();
    });
    expect((await f.stream.closed).code).toBe(4001);
  });

  it('deduplicates reconstructed alarm schedules and rearms live connections after an alarm', async () => {
    const principal = personal(`alarms-${crypto.randomUUID()}`);
    const streams = await Promise.all([connect(principal), connect(principal), connect(principal)]);
    const stub = getSessionNotificationsDOStub(testEnv, principal.userID);
    const base = Math.floor(Date.now() / 1000);
    const exps = [base + 300, base + 600, base + 900];
    await runInDurableObject(stub, async (_instance, state) => {
      state.getWebSockets().forEach((ws, index) => {
        const attachment = z
          .object({ ticket: z.object({ exp: z.number(), iat: z.number() }).passthrough() })
          .passthrough()
          .parse(ws.deserializeAttachment());
        const exp = exps[index]!;
        ws.serializeAttachment({
          ...attachment,
          ticket: { ...attachment.ticket, exp, iat: exp - 120 },
        });
      });
      await state.storage.setAlarm(exps[0]! * 1000);
    });
    await reconstruct(stub, async (restored, state) => {
      const sockets = state
        .getWebSockets()
        .map(ws => {
          const attachment = z
            .object({ ticket: z.object({ exp: z.number() }).passthrough() })
            .passthrough()
            .parse(ws.deserializeAttachment());
          return { ws, exp: attachment.ticket.exp };
        })
        .sort((a, b) => a.exp - b.exp);
      const [earliest, middle, latest] = sockets;
      if (!earliest || !middle || !latest)
        throw new Error('Missing reconstructed notification sockets');
      const setAlarm = vi.spyOn(state.storage, 'setAlarm');
      const deleteAlarm = vi.spyOn(state.storage, 'deleteAlarm');
      try {
        // Non-ping operation: close the latest socket; the earliest deadline is unchanged.
        await restored.webSocketMessage(latest.ws, 'x'.repeat(8193));
        expect(setAlarm).not.toHaveBeenCalled();
        expect(deleteAlarm).not.toHaveBeenCalled();
        // Removing the earliest socket changes the deadline and must write a new alarm.
        await restored.webSocketClose(earliest.ws);
        expect(setAlarm).toHaveBeenCalledTimes(1);
        expect(setAlarm).toHaveBeenLastCalledWith(middle.exp * 1000);
        // The runtime clears the alarm before invoking its handler; a live socket re-arms it.
        await state.storage.deleteAlarm();
        deleteAlarm.mockClear();
        await restored.alarm();
        expect(setAlarm).toHaveBeenCalledTimes(2);
        expect(setAlarm).toHaveBeenLastCalledWith(middle.exp * 1000);
        expect(await state.storage.getAlarm()).toBe(middle.exp * 1000);
        // Closing the final live socket removes the alarm.
        await restored.webSocketClose(middle.ws);
        expect(deleteAlarm).toHaveBeenCalledTimes(1);
        expect(await state.storage.getAlarm()).toBeNull();
      } finally {
        setAlarm.mockRestore();
        deleteAlarm.mockRestore();
      }
    });
    expect(streams).toHaveLength(3);
  });

  it('serves pings from cached attachments without alarm storage writes after reconstruction', async () => {
    const principal = personal(`cached-${crypto.randomUUID()}`);
    const stream = await connect(principal);
    const stub = getSessionNotificationsDOStub(testEnv, principal.userID);
    await reconstruct(stub, async (restored, state) => {
      const [ws] = state.getWebSockets();
      if (!ws) throw new Error('Missing reconstructed notification socket');
      const deserialize = vi.spyOn(ws, 'deserializeAttachment');
      const serialize = vi.spyOn(ws, 'serializeAttachment');
      const setAlarm = vi.spyOn(state.storage, 'setAlarm');
      const deleteAlarm = vi.spyOn(state.storage, 'deleteAlarm');
      const schedule = vi.spyOn(restored as unknown as { schedule(): Promise<void> }, 'schedule');
      try {
        await restored.webSocketMessage(ws, JSON.stringify({ type: 'ping' }));
        await restored.webSocketMessage(ws, JSON.stringify({ type: 'ping' }));
        expect(deserialize).not.toHaveBeenCalled();
        expect(serialize).toHaveBeenCalledTimes(2);
        expect(schedule).not.toHaveBeenCalled();
        expect(setAlarm).not.toHaveBeenCalled();
        expect(deleteAlarm).not.toHaveBeenCalled();
      } finally {
        deserialize.mockRestore();
        serialize.mockRestore();
        schedule.mockRestore();
        setAlarm.mockRestore();
        deleteAlarm.mockRestore();
      }
    });
    expect(await stream.next('pong')).toMatchObject({ type: 'pong', body: {} });
  });

  it('rejects reauthorization into another tenant and refuses client publishing', async () => {
    const f = await fixture();
    f.stream.ws.send(JSON.stringify({ type: 'session.updated', session: { title: 'forged' } }));
    expect(await f.stream.next('error')).toMatchObject({ body: { code: 'invalid_request' } });
    const other = member(f.principal.userID, crypto.randomUUID());
    const request = new Request('https://session-sync.test/', {
      headers: { authorization: `Bearer ${await grant(other)}` },
    });
    const foreign = await mintTicket(request, testEnv, other, 'session-notifications', 'viewer');
    f.stream.ws.send(JSON.stringify({ type: 'reauth', ticket: foreign.ticket }));
    expect((await f.stream.closed).code).toBe(1008);
  });

  it('broadcasts retention deletion from the owning session object', async () => {
    const f = await fixture();
    const stub = getSessionSyncDOStub(testEnv, { tenant: f.principal.tenant, sessionID: f.id });
    await runInDurableObject(stub, (_instance, state) => {
      drizzle(state.storage)
        .update(session)
        .set({ last_write_at: Date.now() - RETENTION_MS - 1 })
        .run();
    });
    await runDurableObjectAlarm(stub);
    await f.stream.next('session.deleted');
  });

  it('broadcasts account erasure only once', async () => {
    const f = await fixture();
    const stub = getSessionSyncDOStub(testEnv, { tenant: f.principal.tenant, sessionID: f.id });
    expect(await stub.eraseForUser({ principal: f.principal, sessionID: f.id })).toEqual({
      ok: true,
      value: null,
    });
    await f.stream.next('session.deleted');
    expect(await stub.eraseForUser({ principal: f.principal, sessionID: f.id })).toEqual({
      ok: true,
      value: null,
    });
    await f.stream.barrier();
    expect(f.stream.events.filter(event => event.type === 'session.deleted')).toHaveLength(1);
  });

  it('verifies a legacy sync grant once and reuses its signing key for the ticket', async () => {
    const principal = personal(`ticket-once-${crypto.randomUUID()}`);
    const limit = vi.fn(async () => ({ success: true }));
    const reads = vi.spyOn(secrets, 'readSessionSyncSecret');
    try {
      const response = await notifications.fetch(ticketRequest(await grant(principal)), {
        ...ticketEnv(),
        USER_REQUEST_LIMITER: { limit } as unknown as Env['USER_REQUEST_LIMITER'],
      });
      expect(response.status).toBe(200);
      const body = z
        .object({ ticket: z.string(), expiresAt: z.string() })
        .parse(await response.json());
      expect(body.ticket.split('.')).toHaveLength(3);
      expect(limit).toHaveBeenCalledExactlyOnceWith({ key: principal.userID });
      expect(reads).toHaveBeenCalledTimes(1);
    } finally {
      reads.mockRestore();
    }
  });

  it('rate-limits verified legacy grants before signing notification tickets', async () => {
    const principal = personal(`ticket-limited-${crypto.randomUUID()}`);
    const limit = vi.fn(async () => ({ success: false }));
    const reads = vi.spyOn(secrets, 'readSessionSyncSecret');
    try {
      const response = await notifications.fetch(ticketRequest(await grant(principal)), {
        ...ticketEnv(),
        USER_REQUEST_LIMITER: { limit } as unknown as Env['USER_REQUEST_LIMITER'],
      });
      expect(response.status).toBe(429);
      expect(await response.json()).toMatchObject({ error: { code: 'rate_limited' } });
      expect(limit).toHaveBeenCalledExactlyOnceWith({ key: principal.userID });
      expect(reads).toHaveBeenCalledTimes(1);
    } finally {
      reads.mockRestore();
    }
  });

  it.each([
    ['a PAT', `kilo_pat_${'A'.repeat(49)}`],
    ['a UTS access token', utsAccessToken()],
  ])('rejects %s before the feed, database, key lookup, or limiter', async (_name, token) => {
    const limit = vi.fn(async () => ({ success: true }));
    const feed = {
      head: vi.fn(async () => ({ status: 'unavailable' as const })),
      list: vi.fn(async () => ({ status: 'unavailable' as const })),
      bootstrap: vi.fn(async () => ({ status: 'unavailable' as const })),
      jwks: vi.fn(async () => ({ status: 'unavailable' as const })),
    };
    const reads = vi.spyOn(secrets, 'readSessionSyncSecret');
    try {
      const response = await notifications.fetch(ticketRequest(token), {
        ...ticketEnv(),
        USER_REQUEST_LIMITER: { limit } as unknown as Env['USER_REQUEST_LIMITER'],
        UTS_FEED: feed as unknown as Env['UTS_FEED'],
        HYPERDRIVE: {
          connectionString: 'postgresql://synthetic:synthetic@127.0.0.1:1/none',
        } as Hyperdrive,
      });
      expect(response.status).toBe(401);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({
        error: { code: 'invalid_grant', message: 'A legacy sync grant is required' },
      });
      expect(limit).not.toHaveBeenCalled();
      for (const method of Object.values(feed)) expect(method).not.toHaveBeenCalled();
      expect(reads).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
    }
  });

  it('preserves missing bearer, missing environment, and invalid grant responses', async () => {
    const principal = personal(`ticket-errors-${crypto.randomUUID()}`);
    const now = Math.floor(Date.now() / 1000);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const reads = vi.spyOn(secrets, 'readSessionSyncSecret');
    try {
      const missing = await notifications.fetch(ticketRequest(), ticketEnv());
      expect(missing.status).toBe(401);
      expect(missing.headers.get('cache-control')).toBe('no-store');
      expect(await missing.json()).toEqual({
        error: { code: 'unauthenticated', message: 'A sync grant is required' },
      });

      const unconfigured = await notifications.fetch(ticketRequest(await grant(principal)), {
        ...ticketEnv(),
        ENVIRONMENT: undefined,
      });
      expect(unconfigured.status).toBe(503);
      expect(unconfigured.headers.get('cache-control')).toBe('no-store');
      expect(await unconfigured.json()).toEqual({
        error: { code: 'auth_unavailable', message: 'Authentication is temporarily unavailable' },
      });
      expect(reads).not.toHaveBeenCalled();

      const invalidTokens = [
        'not-a-grant',
        await signedGrant(principal, { iat: now - 120, exp: now - 60 }),
        await signedGrant(principal, { iat: now + 30, exp: now + 60 }),
        await signedGrant(principal, { payload: { env: 'production' } }),
        await signedGrant(principal, { issuer: 'kilo' }),
        await signedGrant(principal, { audience: 'kilo-api' }),
      ];
      for (const token of invalidTokens) {
        const response = await notifications.fetch(ticketRequest(token), ticketEnv());
        expect(response.status).toBe(401);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(await response.json()).toEqual({
          error: { code: 'invalid_grant', message: 'The sync grant is invalid or expired' },
        });
      }
      expect(reads).toHaveBeenCalledTimes(invalidTokens.length);

      const outage = await notifications.fetch(ticketRequest(await grant(principal)), {
        ...ticketEnv(),
        SESSION_SYNC_SECRET: undefined,
      });
      expect(outage.status).toBe(503);
      expect(outage.headers.get('cache-control')).toBe('no-store');
      expect(await outage.json()).toEqual({
        error: { code: 'auth_unavailable', message: 'Authentication is temporarily unavailable' },
      });
      expect(log).toHaveBeenCalledWith('Session sync auth dependency failure', {
        operation: 'authorize',
        errorClass: 'Error',
      });
    } finally {
      reads.mockRestore();
      log.mockRestore();
    }
  });

  it('bounds incoming frames and client rates', async () => {
    const principal = personal(`bounded-${crypto.randomUUID()}`);
    const oversized = await connect(principal);
    oversized.ws.send('x'.repeat(8193));
    expect((await oversized.closed).code).toBe(1009);
    const limited = await connect(principal);
    const stub = getSessionNotificationsDOStub(testEnv, principal.userID);
    await runInDurableObject(stub, (_instance, state) => {
      for (const ws of state.getWebSockets()) {
        const attachment = z
          .object({ closed: z.boolean() })
          .passthrough()
          .parse(ws.deserializeAttachment());
        if (!attachment.closed)
          ws.serializeAttachment({ ...attachment, rateAt: Date.now(), rateCount: 120 });
      }
    });
    await reconstruct(stub, async (restored, state) => {
      const ws = state.getWebSockets().find(socket => {
        const attachment = z
          .object({ closed: z.boolean() })
          .passthrough()
          .parse(socket.deserializeAttachment());
        return !attachment.closed;
      });
      if (!ws) throw new Error('Missing reconstructed limited notification socket');
      await restored.webSocketMessage(ws, JSON.stringify({ type: 'ping' }));
    });
    expect((await limited.closed).code).toBe(1008);
  });
});
