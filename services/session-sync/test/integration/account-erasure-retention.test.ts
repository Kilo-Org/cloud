import {
  createExecutionContext,
  runDurableObjectAlarm,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { app } from '../../src/app';
import { session } from '../../src/db/sqlite-schema';
import { createdSessions, usage } from '../../src/db/tenant-sqlite-schema';
import { getSessionSyncDOStub, RETENTION_MS } from '../../src/dos/SessionSyncDO';
import { getTenantStub } from '../../src/dos/SessionSyncTenantDO';
import {
  ERASURE_PAGE_ITEMS,
  ERASURE_RPC_TIMEOUT_MS,
} from '../../src/dos/session-sync/user-erasure';
import { batch, client, grant, member, newSessionID, personal, sha256, testEnv } from '../helpers';
import type { Principal } from '../../src/protocol';
import type { Env } from '../../src/env';
import {
  eraseAuthorization,
  eraseStsConfig,
  stubEraseKeySet,
  testSigner,
  type TestSigner,
} from './sts-token-fixture';

const DAY = 24 * 60 * 60 * 1000;
const realSetTimeout = globalThis.setTimeout.bind(globalThis);
const realClearTimeout = globalThis.clearTimeout.bind(globalThis);
let signer: TestSigner;

type ErasureFault = 'ok' | 'rate_limited' | 'bad_gateway' | 'unavailable' | 'timeout' | 'crash';

type DeferredErase = {
  promise: Promise<{ ok: true }>;
  resolve: (value: { ok: true }) => void;
  reject: (error: unknown) => void;
};

function deferredErase(): DeferredErase {
  let resolve!: DeferredErase['resolve'];
  let reject!: DeferredErase['reject'];
  const promise = new Promise<{ ok: true }>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function installFakeErasureTimers() {
  const pending = new Map<number, { callback: () => void; delay: number }>();
  const delays: number[] = [];
  let nextID = -1;
  const setTimer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (delay === ERASURE_RPC_TIMEOUT_MS) {
      const id = nextID--;
      pending.set(id, { callback: () => callback(...args), delay });
      delays.push(delay);
      return id;
    }
    return realSetTimeout(callback, delay, ...args);
  }) as unknown as typeof globalThis.setTimeout);
  const clearTimer = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((id?: number) => {
    if (typeof id === 'number' && id < 0) {
      pending.delete(id);
      return;
    }
    realClearTimeout(id);
  }) as unknown as typeof globalThis.clearTimeout);
  return {
    pending,
    delays,
    fire(id: number) {
      const timer = pending.get(id);
      if (!timer) throw new Error('Missing erasure timeout timer');
      pending.delete(id);
      timer.callback();
    },
    fireAll() {
      for (const id of [...pending.keys()]) this.fire(id);
    },
    restore() {
      setTimer.mockRestore();
      clearTimer.mockRestore();
    },
  };
}

function faultingSessionNamespace(
  namespace: Env['SESSION_SYNC_DO'],
  faults: ReadonlyMap<string, ErasureFault>,
  attempted: string[],
  deferreds: DeferredErase[]
): Env['SESSION_SYNC_DO'] {
  return {
    idFromName: (name: string) => name,
    get: (name: string) => {
      const [, , sessionID] = JSON.parse(name) as [string, string, string];
      return {
        eraseForUser: (input: unknown) => {
          attempted.push(sessionID);
          const fault = faults.get(sessionID) ?? 'ok';
          if (fault === 'crash') throw new Error('Synthetic session crash');
          if (fault === 'rate_limited')
            return Promise.reject(
              Object.assign(new Error('Synthetic rate limited'), {
                name: 'RateLimitError',
                status: 429,
              })
            );
          if (fault === 'bad_gateway')
            return Promise.reject(
              Object.assign(new Error('Synthetic bad gateway'), {
                name: 'BadGatewayError',
                status: 502,
              })
            );
          if (fault === 'unavailable')
            return Promise.resolve({
              ok: false as const,
              error: { code: 'unavailable', message: 'Synthetic session unavailable' },
            });
          if (fault === 'timeout') {
            const deferred = deferredErase();
            deferreds.push(deferred);
            return deferred.promise;
          }
          return namespace.get(namespace.idFromName(name)).eraseForUser(input);
        },
      };
    },
  } as unknown as Env['SESSION_SYNC_DO'];
}

async function waitFor(check: () => boolean, message: string, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise<void>(resolve => realSetTimeout(resolve, 1));
  }
}

async function withDeadline<T>(promise: Promise<T>, timeoutMs = 2_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = realSetTimeout(
          () => reject(new Error('Timed out waiting for account erasure alarm')),
          timeoutMs
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) realClearTimeout(timer);
  }
}

function expectedFaultError(fault: ErasureFault) {
  switch (fault) {
    case 'crash':
      return { name: 'Error', message: 'Synthetic session crash' };
    case 'rate_limited':
      return { name: 'RateLimitError', message: 'Synthetic rate limited' };
    case 'bad_gateway':
      return { name: 'BadGatewayError', message: 'Synthetic bad gateway' };
    case 'unavailable':
      return { name: 'Error', message: 'Session account erasure unavailable' };
    case 'timeout':
      return { name: 'Error', message: 'Session account erasure timed out' };
    default:
      throw new Error('Expected a failing fault');
  }
}

beforeAll(async () => {
  signer = await testSigner();
});
beforeEach(() => stubEraseKeySet(signer));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function eraseWith(userID: string, headers: Record<string, string>) {
  const ctx = createExecutionContext();
  const response = await app.request(
    `${eraseStsConfig.STS_RESOURCE_ORIGIN}/internal/users/${encodeURIComponent(userID)}/erase`,
    { method: 'POST', headers },
    { ...testEnv, ...eraseStsConfig },
    ctx
  );
  await waitOnExecutionContext(ctx);
  return response;
}

async function erase(userID: string) {
  return eraseWith(userID, await eraseAuthorization(signer));
}

async function drain(userID: string) {
  const stub = getTenantStub(testEnv, personal(userID).tenant);
  for (let page = 0; page < 32; page++) {
    if (!(await runDurableObjectAlarm(stub))) return page;
  }
  throw new Error('Account erasure exceeded the fixture alarm bound');
}

async function register(principal: Principal, sourceID = crypto.randomUUID()) {
  const sessionID = newSessionID();
  const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
  expect(
    (await stub.register({ principal, sessionID, request: { version: 1, sourceID } })).ok
  ).toBe(true);
  return { sessionID, sourceID, stub };
}

it('authenticates internal erasure independently of sync grants and accepts encoded user IDs', async () => {
  const user = personal(`oauth/internal-${crypto.randomUUID()}`);
  expect((await eraseWith(user.userID, {})).status).toBe(401);
  expect(
    (await eraseWith(user.userID, { authorization: `Bearer ${await grant(user)}` })).status
  ).toBe(401);
  expect((await erase(user.userID)).status).toBe(202);
  const attemptedID = newSessionID();
  expect(
    await getSessionSyncDOStub(testEnv, { tenant: user.tenant, sessionID: attemptedID }).register({
      principal: user,
      sessionID: attemptedID,
      request: { version: 1, sourceID: crypto.randomUUID() },
    })
  ).toMatchObject({ ok: false, error: { code: 'session_deleted' } });
});

it('erases personal and organization content and quotas without deleting another creator', async () => {
  const userID = `erased-${crypto.randomUUID()}`;
  const organizationID = crypto.randomUUID();
  const own = personal(userID);
  const shared = member(userID, organizationID);
  const other = member(`other-${crypto.randomUUID()}`, organizationID);
  const local = await register(own);
  const organization = await register(shared);
  const preserved = await register(other);
  const api = client(shared);
  const bytes = new TextEncoder().encode('private synthetic content');
  const hash = await sha256(bytes);
  expect((await api.putBlob(organization.sessionID, hash, bytes)).status).toBe(201);
  expect((await erase(userID)).status).toBe(202);
  await drain(userID);
  expect(await local.stub.getState({ principal: own, sessionID: local.sessionID })).toMatchObject({
    ok: true,
    value: { deleted: true },
  });
  expect(
    await organization.stub.getState({ principal: shared, sessionID: organization.sessionID })
  ).toMatchObject({ ok: true, value: { deleted: true } });
  expect(
    await preserved.stub.getState({ principal: other, sessionID: preserved.sessionID })
  ).toMatchObject({ ok: true, value: { deleted: false } });
  expect((await api.getBlob(organization.sessionID, hash)).status).toBe(410);
  expect((await testEnv.SESSION_SYNC_R2.list()).objects).toHaveLength(0);
  for (const [tenant, expected] of [
    [own.tenant, 0],
    [shared.tenant, 1],
  ] as const) {
    await runInDurableObject(getTenantStub(testEnv, tenant), (_instance, state) => {
      expect(drizzle(state.storage).select().from(usage).get()?.sessions).toBe(expected);
    });
  }
  expect((await erase(userID)).status).toBe(202);
  expect(await drain(userID)).toBe(0);
  const attemptedID = newSessionID();
  expect(
    await getSessionSyncDOStub(testEnv, { tenant: own.tenant, sessionID: attemptedID }).register({
      principal: own,
      sessionID: attemptedID,
      request: { version: 1, sourceID: crypto.randomUUID() },
    })
  ).toMatchObject({ ok: false, error: { code: 'session_deleted' } });
});

it('resumes a large creator index across bounded alarm pages', async () => {
  const principal = personal(`pages-${crypto.randomUUID()}`);
  const fixtures = [];
  for (let index = 0; index < ERASURE_PAGE_ITEMS * 2 + 3; index++)
    fixtures.push(await register(principal));
  const owner = getTenantStub(testEnv, principal.tenant);
  expect((await erase(principal.userID)).status).toBe(202);
  expect(await runDurableObjectAlarm(owner)).toBe(true);
  await runInDurableObject(owner, (_instance, state) => {
    expect(drizzle(state.storage).select().from(createdSessions).all()).toHaveLength(
      fixtures.length - ERASURE_PAGE_ITEMS
    );
  });
  await expect(
    runInDurableObject(owner, (_instance, state) => state.abort('Synthetic erasure restart'))
  ).rejects.toThrow();
  expect(await drain(principal.userID)).toBeGreaterThan(1);
  for (const fixture of fixtures)
    expect(await fixture.stub.getState({ principal, sessionID: fixture.sessionID })).toMatchObject({
      ok: true,
      value: { deleted: true },
    });
}, 15_000);

it('expires an idle session at the retention deadline and releases tenant admission', async () => {
  const principal = personal(`retention-${crypto.randomUUID()}`);
  const fixture = await register(principal);
  await runInDurableObject(fixture.stub, async (instance, state) => {
    const db = drizzle(state.storage);
    const meta = db.select().from(session).get();
    if (!meta) throw new Error('Missing session');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(meta.last_write_at + RETENTION_MS);
    try {
      await instance.alarm();
    } finally {
      clock.mockRestore();
    }
    expect(db.select().from(session).get()?.deleted_at).not.toBeNull();
  });
  await runInDurableObject(getTenantStub(testEnv, principal.tenant), (_instance, state) => {
    expect(drizzle(state.storage).select().from(usage).get()).toMatchObject({
      sessions: 0,
      bytes: 0,
    });
  });
});

it('extends retention with a day-before-expiry batch but not a read or upload reservation', async () => {
  const principal = personal(`extended-${crypto.randomUUID()}`);
  const fixture = await register(principal);
  await runInDurableObject(fixture.stub, async (instance, state) => {
    const db = drizzle(state.storage);
    const meta = db.select().from(session).get();
    if (!meta) throw new Error('Missing session');
    const wroteAt = meta.last_write_at + 89 * DAY;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(wroteAt);
    try {
      expect(
        (
          await instance.applyBatch({
            principal,
            sessionID: fixture.sessionID,
            body: JSON.stringify(
              batch(fixture.sourceID, 0, 1, [
                { op: 'put', kind: 'message', id: 'm', value: 'updated' },
              ])
            ),
          })
        ).ok
      ).toBe(true);
      expect(db.select().from(session).get()?.last_write_at).toBe(wroteAt);
      clock.mockReturnValue(meta.last_write_at + RETENTION_MS);
      await instance.alarm();
      expect(db.select().from(session).get()?.deleted_at).toBeNull();
      expect((await instance.getState({ principal, sessionID: fixture.sessionID })).ok).toBe(true);
      expect(
        (
          await instance.beginBlob({
            principal,
            sessionID: fixture.sessionID,
            blob: { hash: 'a'.repeat(64), bytes: 1 },
          })
        ).ok
      ).toBe(true);
      expect(db.select().from(session).get()?.last_write_at).toBe(wroteAt);
      clock.mockReturnValue(wroteAt + RETENTION_MS);
      await instance.alarm();
      expect(db.select().from(session).where(eq(session.key, 1)).get()?.deleted_at).not.toBeNull();
    } finally {
      clock.mockRestore();
    }
  });
});

it('extends retention on blob commit, but not on a failed batch', async () => {
  const principal = personal(`blob-retention-${crypto.randomUUID()}`);
  const fixture = await register(principal);
  const bytes = new TextEncoder().encode('synthetic blob');
  const ref = { hash: await sha256(bytes), bytes: bytes.byteLength };
  await runInDurableObject(fixture.stub, async (instance, state) => {
    const db = drizzle(state.storage);
    const meta = db.select().from(session).get();
    if (!meta) throw new Error('Missing session');
    const wroteAt = meta.last_write_at + 89 * DAY;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(wroteAt);
    try {
      const begun = await instance.beginBlob({
        principal,
        sessionID: fixture.sessionID,
        blob: ref,
      });
      if (!begun.ok || begun.value.status !== 'upload') throw new Error('Expected an upload');
      await testEnv.SESSION_SYNC_R2.put(begun.value.key, bytes);
      expect(
        (
          await instance.commitBlob({
            principal,
            sessionID: fixture.sessionID,
            blob: ref,
            attempt: begun.value.attempt,
          })
        ).ok
      ).toBe(true);
      expect(db.select().from(session).get()?.last_write_at).toBe(wroteAt);
      clock.mockReturnValue(wroteAt + DAY);
      expect(
        await instance.commitBlob({
          principal,
          sessionID: fixture.sessionID,
          blob: ref,
          attempt: begun.value.attempt,
        })
      ).toMatchObject({ ok: true, value: { created: false } });
      expect(db.select().from(session).get()?.last_write_at).toBe(wroteAt);
      expect(
        (await instance.applyBatch({ principal, sessionID: fixture.sessionID, body: 'invalid' })).ok
      ).toBe(false);
      expect(db.select().from(session).get()?.last_write_at).toBe(wroteAt);
      await instance.alarm();
      expect(db.select().from(session).get()?.deleted_at).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });
});

it('does not extend retention when an acknowledged batch is replayed', async () => {
  const principal = personal(`replayed-${crypto.randomUUID()}`);
  const fixture = await register(principal);
  const body = JSON.stringify(
    batch(fixture.sourceID, 0, 1, [{ op: 'put', kind: 'message', id: 'm', value: 'original' }])
  );
  await runInDurableObject(fixture.stub, async (instance, state) => {
    const db = drizzle(state.storage);
    const meta = db.select().from(session).get();
    if (!meta) throw new Error('Missing session');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(meta.last_write_at);
    try {
      const original = await instance.applyBatch({ principal, sessionID: fixture.sessionID, body });
      expect(original.ok).toBe(true);
      clock.mockReturnValue(meta.last_write_at + 89 * DAY);
      expect(await instance.applyBatch({ principal, sessionID: fixture.sessionID, body })).toEqual(
        original
      );
      expect(db.select().from(session).get()?.last_write_at).toBe(meta.last_write_at);
      clock.mockReturnValue(meta.last_write_at + RETENTION_MS);
      await instance.alarm();
      expect(db.select().from(session).get()?.deleted_at).not.toBeNull();
    } finally {
      clock.mockRestore();
    }
  });
});

it('retries account erasure after a committed session deletion loses its response', async () => {
  const principal = personal(`lost-erasure-${crypto.randomUUID()}`);
  const fixtures = [await register(principal), await register(principal)];
  const owner = getTenantStub(testEnv, principal.tenant);
  await runInDurableObject(owner, instance => {
    const exposed = instance as unknown as { env: Env };
    const namespace = exposed.env.SESSION_SYNC_DO;
    let lost = false;
    exposed.env = {
      ...exposed.env,
      SESSION_SYNC_DO: {
        idFromName: namespace.idFromName.bind(namespace),
        get: (id: DurableObjectId) => ({
          eraseForUser: async (input: unknown) => {
            const result = await namespace.get(id).eraseForUser(input);
            if (!lost) {
              lost = true;
              throw new Error('Synthetic lost erasure response');
            }
            return result;
          },
        }),
      } as unknown as Env['SESSION_SYNC_DO'],
    };
  });
  expect((await erase(principal.userID)).status).toBe(202);
  await expect(runDurableObjectAlarm(owner)).rejects.toThrow('Synthetic lost erasure response');
  await runInDurableObject(owner, async (_instance, state) => {
    expect(await state.storage.getAlarm()).not.toBeNull();
  });
  await drain(principal.userID);
  for (const fixture of fixtures) {
    expect(await fixture.stub.getState({ principal, sessionID: fixture.sessionID })).toMatchObject({
      ok: true,
      value: { deleted: true },
    });
  }
});

it('isolates a hung first session erasure and retries after the RPC timeout', async () => {
  const principal = personal(`hung-erasure-${crypto.randomUUID()}`);
  const fixtures = [
    await register(principal),
    await register(principal),
    await register(principal),
  ];
  const ordered = [...fixtures].sort((left, right) =>
    left.sessionID.localeCompare(right.sessionID)
  );
  const hung = ordered[0]!;
  const owner = getTenantStub(testEnv, principal.tenant);
  expect((await erase(principal.userID)).status).toBe(202);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const unhandled: unknown[] = [];
  const onUnhandled = (event: Event & { reason: unknown }) => {
    event.preventDefault();
    unhandled.push(event.reason);
  };
  try {
    await runInDurableObject(owner, async (instance, state) => {
      const db = drizzle(state.storage);
      const exposed = instance as unknown as { env: Env };
      const originalEnv = exposed.env;
      const fake = installFakeErasureTimers();
      const deferreds: DeferredErase[] = [];
      const attempted: string[] = [];
      const alarmStartedAt = Date.now();
      globalThis.addEventListener('unhandledrejection', onUnhandled as EventListener);
      try {
        exposed.env = {
          ...originalEnv,
          SESSION_SYNC_DO: faultingSessionNamespace(
            originalEnv.SESSION_SYNC_DO,
            new Map([[hung.sessionID, 'timeout']]),
            attempted,
            deferreds
          ),
        };
        const outcome = instance.alarm().then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error })
        );
        await waitFor(
          () =>
            fake.pending.size === 1 &&
            db.select().from(createdSessions).all().length === fixtures.length - 2,
          'Healthy sessions did not complete while the first session hung'
        );
        expect(attempted).toHaveLength(fixtures.length);
        expect([...fake.pending.values()].map(timer => timer.delay)).toEqual([
          ERASURE_RPC_TIMEOUT_MS,
        ]);
        expect(
          db
            .select()
            .from(createdSessions)
            .all()
            .map(row => row.session_id)
        ).toEqual([hung.sessionID]);
        fake.fireAll();
        const result = await withDeadline(outcome);
        expect(result).toMatchObject({
          ok: false,
          error: { message: 'Session account erasure timed out' },
        });
        expect(fake.pending.size).toBe(0);
        const alarmAt = await state.storage.getAlarm();
        expect(alarmAt).not.toBeNull();
        expect(alarmAt!).toBeGreaterThanOrEqual(alarmStartedAt + 60_000);
        expect(log.mock.calls).toContainEqual([
          'session-sync account erasure failed',
          { error: 'Error' },
        ]);
        expect(JSON.stringify(log.mock.calls)).not.toContain(principal.userID);
        expect(deferreds).toHaveLength(1);
        deferreds[0]!.reject(new Error('Synthetic late erasure rejection'));
        await new Promise<void>(resolve => realSetTimeout(resolve, 5));
        expect(unhandled).toEqual([]);
        expect(
          db
            .select()
            .from(createdSessions)
            .all()
            .map(row => row.session_id)
        ).toEqual([hung.sessionID]);
      } finally {
        globalThis.removeEventListener('unhandledrejection', onUnhandled as EventListener);
        fake.restore();
        for (const deferred of deferreds) deferred.resolve({ ok: true });
        exposed.env = originalEnv;
      }
    });
  } finally {
    log.mockRestore();
  }
  await drain(principal.userID);
  for (const fixture of fixtures) {
    expect(await fixture.stub.getState({ principal, sessionID: fixture.sessionID })).toMatchObject({
      ok: true,
      value: { deleted: true },
    });
  }
});

it('checkpoints healthy entries and retains seeded faults for idempotent retry', async () => {
  const principal = personal(`seeded-erasure-${crypto.randomUUID()}`);
  const fixtures = [];
  for (let index = 0; index < 12; index++) fixtures.push(await register(principal));
  const ordered = [...fixtures].sort((left, right) =>
    left.sessionID.localeCompare(right.sessionID)
  );
  const random = mulberry32(0x5eed1234);
  const categories: ErasureFault[] = [
    'ok',
    'ok',
    'ok',
    'ok',
    'ok',
    'rate_limited',
    'bad_gateway',
    'unavailable',
    'timeout',
    'timeout',
    'crash',
    'crash',
  ];
  for (let index = categories.length - 1; index > 0; index--) {
    const swap = Math.floor(random() * (index + 1));
    [categories[index], categories[swap]] = [categories[swap]!, categories[index]!];
  }
  const faults = new Map(ordered.map((fixture, index) => [fixture.sessionID, categories[index]!]));
  const faultedIDs = ordered
    .filter(fixture => faults.get(fixture.sessionID) !== 'ok')
    .map(fixture => fixture.sessionID);
  const healthy = ordered.filter(fixture => faults.get(fixture.sessionID) === 'ok');
  const faulted = ordered.filter(fixture => faults.get(fixture.sessionID) !== 'ok');
  const timeoutCount = categories.filter(category => category === 'timeout').length;
  const firstFault = faulted[0]!;
  const owner = getTenantStub(testEnv, principal.tenant);
  expect((await erase(principal.userID)).status).toBe(202);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await runInDurableObject(owner, async (instance, state) => {
      const db = drizzle(state.storage);
      const exposed = instance as unknown as { env: Env };
      const originalEnv = exposed.env;
      const fake = installFakeErasureTimers();
      const deferreds: DeferredErase[] = [];
      const attempted: string[] = [];
      const alarmStartedAt = Date.now();
      try {
        exposed.env = {
          ...originalEnv,
          SESSION_SYNC_DO: faultingSessionNamespace(
            originalEnv.SESSION_SYNC_DO,
            faults,
            attempted,
            deferreds
          ),
        };
        const outcome = instance.alarm().then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error })
        );
        await waitFor(
          () =>
            fake.pending.size === timeoutCount &&
            attempted.length === fixtures.length &&
            db.select().from(createdSessions).all().length === faulted.length,
          'Healthy and immediately failing entries did not settle'
        );
        expect(
          db
            .select()
            .from(createdSessions)
            .all()
            .map(row => row.session_id)
            .sort()
        ).toEqual([...faultedIDs].sort());
        expect(deferreds).toHaveLength(timeoutCount);
        fake.fireAll();
        const result = await withDeadline(outcome);
        expect(result).toMatchObject({
          ok: false,
          error: expectedFaultError(faults.get(firstFault.sessionID)!),
        });
        expect(fake.pending.size).toBe(0);
        const alarmAt = await state.storage.getAlarm();
        expect(alarmAt).not.toBeNull();
        expect(alarmAt!).toBeGreaterThanOrEqual(alarmStartedAt + 60_000);
        for (const deferred of deferreds) deferred.resolve({ ok: true });
        await new Promise<void>(resolve => realSetTimeout(resolve, 5));
        expect(
          db
            .select()
            .from(createdSessions)
            .all()
            .map(row => row.session_id)
            .sort()
        ).toEqual([...faultedIDs].sort());
      } finally {
        fake.restore();
        for (const deferred of deferreds) deferred.resolve({ ok: true });
        exposed.env = originalEnv;
      }
    });
  } finally {
    log.mockRestore();
  }
  for (const fixture of healthy) {
    expect(await fixture.stub.getState({ principal, sessionID: fixture.sessionID })).toMatchObject({
      ok: true,
      value: { deleted: true },
    });
  }
  for (const fixture of faulted) {
    expect(await fixture.stub.getState({ principal, sessionID: fixture.sessionID })).toMatchObject({
      ok: true,
      value: { deleted: false },
    });
  }
  await drain(principal.userID);
  for (const fixture of fixtures) {
    expect(await fixture.stub.getState({ principal, sessionID: fixture.sessionID })).toMatchObject({
      ok: true,
      value: { deleted: true },
    });
  }
});

it('drains entries beyond the first page while the first session keeps hanging', async () => {
  const principal = personal(`paged-hung-${crypto.randomUUID()}`);
  const fixtures = [];
  for (let index = 0; index < ERASURE_PAGE_ITEMS + 1; index++)
    fixtures.push(await register(principal));
  const ordered = [...fixtures].sort((left, right) =>
    left.sessionID.localeCompare(right.sessionID)
  );
  const hung = ordered[0]!;
  const beyondFirstPage = ordered[ERASURE_PAGE_ITEMS]!;
  const owner = getTenantStub(testEnv, principal.tenant);
  expect((await erase(principal.userID)).status).toBe(202);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await runInDurableObject(owner, async (instance, state) => {
      const db = drizzle(state.storage);
      const exposed = instance as unknown as { env: Env };
      const originalEnv = exposed.env;
      const fake = installFakeErasureTimers();
      const deferreds: DeferredErase[] = [];
      const attempted: string[] = [];
      try {
        exposed.env = {
          ...originalEnv,
          SESSION_SYNC_DO: faultingSessionNamespace(
            originalEnv.SESSION_SYNC_DO,
            new Map([[hung.sessionID, 'timeout']]),
            attempted,
            deferreds
          ),
        };
        const firstOutcome = instance.alarm().then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error })
        );
        await waitFor(
          () =>
            fake.pending.size === 1 &&
            attempted.length === ERASURE_PAGE_ITEMS &&
            db.select().from(createdSessions).all().length === 2,
          'First page did not isolate the hung session'
        );
        fake.fireAll();
        expect(await withDeadline(firstOutcome)).toMatchObject({
          ok: false,
          error: { message: 'Session account erasure timed out' },
        });
        expect(
          db
            .select()
            .from(createdSessions)
            .all()
            .map(row => row.session_id)
            .sort()
        ).toEqual([hung.sessionID, beyondFirstPage.sessionID].sort());
        const secondOutcome = instance.alarm().then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error })
        );
        await waitFor(
          () =>
            fake.pending.size === 1 &&
            attempted.length === ERASURE_PAGE_ITEMS + 2 &&
            db.select().from(createdSessions).all().length === 1,
          'Retry page did not drain entries beyond the first page'
        );
        fake.fireAll();
        expect(await withDeadline(secondOutcome)).toMatchObject({
          ok: false,
          error: { message: 'Session account erasure timed out' },
        });
        expect(fake.pending.size).toBe(0);
        expect(await state.storage.getAlarm()).not.toBeNull();
        expect(
          db
            .select()
            .from(createdSessions)
            .all()
            .map(row => row.session_id)
        ).toEqual([hung.sessionID]);
      } finally {
        fake.restore();
        for (const deferred of deferreds) deferred.resolve({ ok: true });
        exposed.env = originalEnv;
      }
    });
  } finally {
    log.mockRestore();
  }
  expect(
    await beyondFirstPage.stub.getState({
      principal,
      sessionID: beyondFirstPage.sessionID,
    })
  ).toMatchObject({ ok: true, value: { deleted: true } });
  expect(await hung.stub.getState({ principal, sessionID: hung.sessionID })).toMatchObject({
    ok: true,
    value: { deleted: false },
  });
  await drain(principal.userID);
  for (const fixture of fixtures) {
    expect(await fixture.stub.getState({ principal, sessionID: fixture.sessionID })).toMatchObject({
      ok: true,
      value: { deleted: true },
    });
  }
});

describe('STS account erasure', () => {
  it('refuses the former shared credential', async () => {
    const principal = personal(`retired-key-${crypto.randomUUID()}`);
    const response = await eraseWith(principal.userID, {
      'X-Internal-Secret': 'internal-test-secret-0123456789abcdef',
    });
    expect(response.status).toBe(401);
  });

  it('admits a correctly scoped STS token', async () => {
    const principal = personal(`sts-erase-${crypto.randomUUID()}`);
    const response = await erase(principal.userID);
    expect(response.status).toBe(202);
    const attemptedID = newSessionID();
    expect(
      await getSessionSyncDOStub(testEnv, {
        tenant: principal.tenant,
        sessionID: attemptedID,
      }).register({
        principal,
        sessionID: attemptedID,
        request: { version: 1, sourceID: crypto.randomUUID() },
      })
    ).toMatchObject({ ok: false, error: { code: 'session_deleted' } });
  });

  it('refuses a wrong-scope STS token without erasing', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const principal = personal(`wrong-scope-${crypto.randomUUID()}`);
    const fixture = await register(principal);
    const response = await eraseWith(
      principal.userID,
      await eraseAuthorization(signer, 'session-sync:internal.write')
    );
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: 'insufficient_scope' });
    expect(await fixture.stub.getState({ principal, sessionID: fixture.sessionID })).toMatchObject({
      ok: true,
      value: { deleted: false },
    });
    // A fresh session for the same user still registers: the refusal committed no erasure fence.
    const fresh = await register(principal);
    expect(await fresh.stub.getState({ principal, sessionID: fresh.sessionID })).toMatchObject({
      ok: true,
      value: { deleted: false },
    });
  });
});
