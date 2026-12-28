import { describe, expect, it, vi } from 'vitest';

// Mock cloudflare:workers before importing ConnectionTicketDO.
vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    ctx: unknown;
    env: unknown;
    constructor(state: unknown, env: unknown) {
      this.ctx = state;
      this.env = env;
    }
  },
}));

import { ConnectionTicketDO } from './connection-ticket-do';
import type { InterruptTicket } from '../types/tenant-roster';

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function ticketKey(secret: string): Promise<string> {
  return `ticket:${await sha256Hex(secret)}`;
}

async function interruptKey(secret: string): Promise<string> {
  return `interrupt:${await sha256Hex(secret)}`;
}

const SHARD_ALARM_BUCKET_MS = 10_000;

function shardAlarmTarget(expiresAt: number): number {
  return Math.ceil(expiresAt / SHARD_ALARM_BUCKET_MS) * SHARD_ALARM_BUCKET_MS;
}

function makeStorage() {
  const store = new Map<string, unknown>();
  const operations: string[] = [];
  const deleteCalls: number[] = [];
  const listCalls: unknown[] = [];
  const txnGetKeys: string[] = [];
  let alarm: number | null = null;

  const storage = {
    put: async (keyOrEntries: string | Record<string, unknown>, value?: unknown) => {
      if (typeof keyOrEntries === 'string') {
        store.set(keyOrEntries, value);
      } else {
        for (const [entryKey, entryValue] of Object.entries(keyOrEntries)) {
          store.set(entryKey, entryValue);
        }
      }
    },
    get: async <T>(key: string): Promise<T | undefined> => store.get(key) as T | undefined,
    list: async (options?: { limit?: number; startAfter?: string; prefix?: string }) => {
      listCalls.push(options);
      const sorted = [...store.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const filtered = sorted.filter(
        key =>
          (options?.prefix === undefined || key.startsWith(options.prefix)) &&
          (options?.startAfter === undefined || key > options.startAfter)
      );
      return new Map(filtered.slice(0, options?.limit ?? 1_000).map(key => [key, store.get(key)]));
    },
    getAlarm: async () => alarm,
    delete: async (key: string | string[]) => {
      const keys = Array.isArray(key) ? key : [key];
      deleteCalls.push(keys.length);
      for (const entry of keys) store.delete(entry);
    },
    setAlarm: async (at: number) => {
      alarm = at;
    },
    sync: async () => undefined,
    deleteAlarm: async () => {
      operations.push('deleteAlarm');
      alarm = null;
    },
    deleteAll: async () => {
      operations.push('deleteAll');
      store.clear();
    },
    transaction: async <T>(
      fn: (txn: {
        get: <T2>(key: string) => Promise<T2 | undefined>;
        delete: (key: string) => Promise<void>;
      }) => Promise<T>
    ): Promise<T> => {
      const txn = {
        get: async <T2>(key: string): Promise<T2 | undefined> => {
          txnGetKeys.push(key);
          return store.get(key) as T2 | undefined;
        },
        delete: async (key: string) => {
          store.delete(key);
        },
      };
      return fn(txn);
    },
  };

  return {
    store,
    storage,
    getAlarm: () => alarm,
    operations,
    deleteCalls,
    listCalls,
    txnGetKeys,
  };
}

function makeDO(name?: string) {
  const { store, storage, getAlarm, operations, deleteCalls, listCalls, txnGetKeys } =
    makeStorage();
  const waitUntil = vi.fn<(work: Promise<void>) => void>();
  const instance = new ConnectionTicketDO(
    { storage, waitUntil, id: name === undefined ? {} : { name } } as never,
    {} as never
  );
  return {
    instance,
    store,
    storage,
    getAlarm,
    operations,
    waitUntil,
    deleteCalls,
    listCalls,
    txnGetKeys,
  };
}

const SECRET = 'ticket-secret';

type TicketSessionFixture = {
  sub: string;
  sid: string;
  issuedAt: number;
  expiresAt: number;
  kid?: string;
};

function makeInterrupt(expiresAt: number): InterruptTicket {
  return {
    secret: crypto.randomUUID(),
    expiresAt,
    grant: {
      sub: 'usr_1',
      sid: crypto.randomUUID(),
      issuedAt: 1,
      expiresAt: Math.floor(expiresAt / 1000),
      organizationId: null,
    },
    target: {
      organizationId: null,
      sessionId: 'ses_12345678901234567890123456',
      worktreeId: null,
      connectionId: crypto.randomUUID(),
      fence: crypto.randomUUID(),
      command: 'interrupt',
      instanceId: crypto.randomUUID(),
    },
  };
}

describe('ConnectionTicketDO', () => {
  it('mints a ticket by storing state and arming an alarm', async () => {
    const { instance, store, getAlarm } = makeDO();
    const expiresAt = Date.now() + 60_000;

    await instance.mint({ tenant: 'account', userId: 'usr_1', expiresAt, secret: SECRET });

    expect(store.get(await ticketKey(SECRET))).toEqual({
      tenant: 'account',
      userId: 'usr_1',
      expiresAt,
      secret: SECRET,
    });
    expect(getAlarm()).toBe(expiresAt);
  });

  it('logs each completed phase even when the next storage operation is still pending', async () => {
    const { instance, storage, store, getAlarm, waitUntil } = makeDO();
    const put = storage.put;
    const setAlarm = storage.setAlarm;
    const putEntered = Promise.withResolvers<void>();
    const alarmEntered = Promise.withResolvers<void>();
    vi.spyOn(storage, 'put').mockImplementation((async (...args: Parameters<typeof put>) => {
      putEntered.resolve();
      const delay = Promise.withResolvers<void>();
      setTimeout(() => delay.resolve(), 2_500);
      await delay.promise;
      await put(...args);
    }) as typeof storage.put);
    vi.spyOn(storage, 'setAlarm').mockImplementation(async at => {
      alarmEntered.resolve();
      const delay = Promise.withResolvers<void>();
      setTimeout(() => delay.resolve(), 600);
      await delay.promise;
      await setAlarm(at);
    });
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    // Keep setImmediate real so Web Crypto digest can settle under fake timers.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const start = Date.now();
      const expiresAt = start + 60_000;
      const ticket = { tenant: 'account' as const, userId: 'user-1', expiresAt, secret: SECRET };
      const correlation = { mintId: 'mint-1', attempt: 2 };
      const checkpoint = { event: 'web_ticket_do_mint_phase', ...correlation };
      const pending = instance.mint(ticket, correlation);
      expect(info.mock.calls).toEqual([[{ ...checkpoint, phase: 'entered', atMs: start }]]);

      await putEntered.promise;
      await vi.advanceTimersByTimeAsync(2_500);
      expect([...store.values()]).toContainEqual(ticket);
      expect(getAlarm()).toBeNull();
      expect(info).toHaveBeenCalledTimes(2);
      expect(info).toHaveBeenNthCalledWith(2, {
        ...checkpoint,
        phase: 'put_complete',
        atMs: start + 2_500,
      });

      await alarmEntered.promise;
      await vi.advanceTimersByTimeAsync(600);
      await pending;
      await waitUntil.mock.calls[0][0];
      expect(getAlarm()).toBe(expiresAt);
      expect(info).toHaveBeenCalledTimes(4);
      expect(info).toHaveBeenNthCalledWith(3, {
        ...checkpoint,
        phase: 'alarm_complete',
        atMs: start + 3_100,
      });
    } finally {
      vi.useRealTimers();
      info.mockRestore();
    }
  });

  it.each(['storage_confirmed', 'confirmation_failed'] as const)(
    'observes delayed storage confirmation as %s without awaiting it in mint',
    async phase => {
      const { instance, storage, store, getAlarm, waitUntil } = makeDO();
      const confirmation = Promise.withResolvers<undefined>();
      vi.spyOn(storage, 'sync').mockReturnValue(confirmation.promise);
      const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        const start = Date.now();
        const expiresAt = start + 60_000;
        const ticket = { tenant: 'account' as const, userId: 'user-1', expiresAt, secret: SECRET };
        const correlation = { mintId: 'mint-1', attempt: 1 };
        const checkpoint = { event: 'web_ticket_do_mint_phase', ...correlation };

        await instance.mint(ticket, correlation);
        expect([...store.values()]).toContainEqual(ticket);
        expect(getAlarm()).toBe(expiresAt);
        expect(info.mock.calls).toEqual(
          ['entered', 'put_complete', 'alarm_complete'].map(phase => [
            { ...checkpoint, phase, atMs: start },
          ])
        );

        await vi.advanceTimersByTimeAsync(3_100);
        if (phase === 'confirmation_failed') confirmation.reject(new Error('test sync failure'));
        else confirmation.resolve(undefined);
        await waitUntil.mock.calls[0][0];
        expect(info).toHaveBeenCalledTimes(4);
        expect(info).toHaveBeenLastCalledWith({ ...checkpoint, phase, atMs: start + 3_100 });
      } finally {
        vi.useRealTimers();
        info.mockRestore();
      }
    }
  );

  it('consumes a device-bound ticket once and keeps device context', async () => {
    const { instance } = makeDO();
    const deviceSessionId = crypto.randomUUID();
    await instance.mint({
      tenant: 'account',
      userId: 'user-1',
      deviceSessionId,
      expiresAt: Date.now() + 60_000,
      secret: SECRET,
    });
    await expect(instance.consume(SECRET)).resolves.toEqual({
      tenant: 'account',
      userId: 'user-1',
      deviceSessionId,
    });
    await expect(instance.consume(SECRET)).resolves.toBeNull();
  });

  it('consumes a fresh ticket once and returns the userId', async () => {
    const { instance } = makeDO();
    await instance.mint({
      tenant: 'account',
      userId: 'usr_1',
      expiresAt: Date.now() + 60_000,
      secret: SECRET,
    });

    await expect(instance.consume(SECRET)).resolves.toEqual({ userId: 'usr_1', tenant: 'account' });
  });

  it('returns a verified session grant stored with the ticket', async () => {
    const { instance } = makeDO();
    const now = Math.floor(Date.now() / 1000);
    const session = {
      sub: 'usr_1',
      sid: crypto.randomUUID(),
      issuedAt: now,
      expiresAt: now + 60,
      kid: 'uts-token-00',
    };
    await instance.mint({
      tenant: 'account',
      userId: 'usr_1',
      expiresAt: Date.now() + 60_000,
      secret: SECRET,
      session,
    });

    await expect(instance.consume(SECRET)).resolves.toEqual({
      userId: 'usr_1',
      tenant: 'account',
      session,
    });
  });

  it('returns UTS grant SSO proof only when it was authenticated', async () => {
    const authenticated = makeDO();
    const now = Math.floor(Date.now() / 1000);
    const session = {
      sub: 'usr_1',
      sid: crypto.randomUUID(),
      issuedAt: now,
      expiresAt: now + 60,
    };
    await authenticated.instance.mint({
      tenant: 'account',
      userId: 'usr_1',
      expiresAt: Date.now() + 60_000,
      secret: SECRET,
      session,
      grantSsoAuthenticated: true,
      grantSsoOrganizationId: 'org_workos_match',
    });
    await expect(authenticated.instance.consume(SECRET)).resolves.toEqual({
      userId: 'usr_1',
      tenant: 'account',
      session,
      grantSsoAuthenticated: true,
      grantSsoOrganizationId: 'org_workos_match',
    });

    const unauthenticated = makeDO();
    await unauthenticated.instance.mint({
      tenant: 'account',
      userId: 'usr_1',
      expiresAt: Date.now() + 60_000,
      secret: SECRET,
      session,
      grantSsoOrganizationId: 'org_workos_match',
    });
    const stored = [...unauthenticated.store.values()][0] as Record<string, unknown>;
    expect(stored).not.toHaveProperty('grantSsoOrganizationId');
    await expect(unauthenticated.instance.consume(SECRET)).resolves.toEqual({
      userId: 'usr_1',
      tenant: 'account',
      session,
    });
  });

  it.each<[string, (base: TicketSessionFixture) => TicketSessionFixture]>([
    ['non-uuid sid', base => ({ ...base, sid: 'sid-1' })],
    ['empty sub', base => ({ ...base, sub: '' })],
    ['zero issuedAt', base => ({ ...base, issuedAt: 0 })],
    ['zero expiresAt', base => ({ ...base, expiresAt: 0 })],
    ['empty kid', base => ({ ...base, kid: '' })],
  ])('refuses a ticket with a malformed session grant: %s', async (_name, mutate) => {
    const { instance } = makeDO();
    const now = Math.floor(Date.now() / 1000);
    await instance.mint({
      tenant: 'account',
      userId: 'usr_1',
      expiresAt: Date.now() + 60_000,
      secret: SECRET,
      session: mutate({
        sub: 'usr_1',
        sid: crypto.randomUUID(),
        issuedAt: now,
        expiresAt: now + 60,
        kid: 'uts-token-00',
      }),
    });

    await expect(instance.consume(SECRET)).resolves.toBeNull();
  });

  it('honors an unexpired account ticket minted before the tenant marker was stored', async () => {
    const { instance, store } = makeDO();
    store.set('ticket', { userId: 'usr_1', expiresAt: Date.now() + 60_000, secret: SECRET });

    await expect(instance.consume(SECRET)).resolves.toEqual({ userId: 'usr_1', tenant: 'account' });
  });

  it('rejects a replay of an already-consumed ticket', async () => {
    const { instance } = makeDO();
    await instance.mint({
      tenant: 'account',
      userId: 'usr_1',
      expiresAt: Date.now() + 60_000,
      secret: SECRET,
    });

    await expect(instance.consume(SECRET)).resolves.toEqual({ userId: 'usr_1', tenant: 'account' });
    await expect(instance.consume(SECRET)).resolves.toBeNull();
  });

  it('rejects an expired ticket', async () => {
    const { instance } = makeDO();
    await instance.mint({
      tenant: 'account',
      userId: 'usr_1',
      expiresAt: Date.now() - 1,
      secret: SECRET,
    });

    await expect(instance.consume(SECRET)).resolves.toBeNull();
  });

  it('rejects a wrong secret and burns a legacy single-slot ticket', async () => {
    const { instance, store } = makeDO();
    store.set('ticket', {
      tenant: 'account',
      userId: 'usr_1',
      expiresAt: Date.now() + 60_000,
      secret: SECRET,
    });

    await expect(instance.consume('wrong-secret')).resolves.toBeNull();
    expect(store.get('ticket')).toBeUndefined();
    await expect(instance.consume(SECRET)).resolves.toBeNull();
  });

  it('does not burn a keyed ticket on a wrong secret', async () => {
    const { instance } = makeDO();
    await instance.mint({
      tenant: 'account',
      userId: 'usr_1',
      expiresAt: Date.now() + 60_000,
      secret: SECRET,
    });

    await expect(instance.consume('wrong-secret')).resolves.toBeNull();
    await expect(instance.consume(SECRET)).resolves.toEqual({
      userId: 'usr_1',
      tenant: 'account',
    });
  });

  it('rejects a stored ticket without a secret', async () => {
    const { instance, store } = makeDO();
    store.set('ticket', { tenant: 'account', userId: 'usr_1', expiresAt: Date.now() + 60_000 });

    await expect(instance.consume(SECRET)).resolves.toBeNull();
  });

  it('deletes ticket storage and alarm after a successful consume', async () => {
    const { instance, store, getAlarm } = makeDO();
    const expiresAt = Date.now() + 60_000;
    await instance.mint({ tenant: 'account', userId: 'usr_1', expiresAt, secret: SECRET });

    expect(store.get(await ticketKey(SECRET))).toEqual({
      tenant: 'account',
      userId: 'usr_1',
      expiresAt,
      secret: SECRET,
    });
    expect(getAlarm()).toBe(expiresAt);

    await expect(instance.consume(SECRET)).resolves.toEqual({ userId: 'usr_1', tenant: 'account' });

    expect(store.get(await ticketKey(SECRET))).toBeUndefined();
    expect(getAlarm()).toBeNull();
  });

  it('deletes unconsumed expired ticket storage when the alarm runs', async () => {
    const { instance, store } = makeDO();
    await instance.mint({
      tenant: 'account',
      userId: 'usr_1',
      expiresAt: Date.now() + 60_000,
      secret: SECRET,
    });

    // Simulate expiry before the alarm fires.
    store.set(await ticketKey(SECRET), {
      tenant: 'account',
      userId: 'usr_1',
      expiresAt: Date.now() - 1,
      secret: SECRET,
    });
    await instance.alarm();

    expect(store.get(await ticketKey(SECRET))).toBeUndefined();
  });

  it('drops storage and the alarm after a burned attempt leaves no ticket', async () => {
    const { instance, store, getAlarm, operations } = makeDO();
    store.set('ticket', {
      tenant: 'account',
      userId: 'usr_1',
      expiresAt: Date.now() + 60_000,
      secret: SECRET,
    });

    await expect(instance.consume('wrong-secret')).resolves.toBeNull();

    expect(store.size).toBe(0);
    expect(getAlarm()).toBeNull();
    // The alarm goes before the keys: deleting it afterwards would recreate an empty alarm row.
    expect(operations).toEqual(['deleteAlarm', 'deleteAll']);
  });

  it('drops storage and the alarm after the last interrupt is consumed', async () => {
    const { instance, store, getAlarm } = makeDO();
    const interrupt = makeInterrupt(Date.now() + 60_000);
    await instance.mintInterrupt(interrupt);

    await expect(instance.consumeInterrupt(interrupt.secret)).resolves.toEqual(interrupt);

    expect(store.size).toBe(0);
    expect(getAlarm()).toBeNull();
  });

  it('arms the alarm for the earliest remaining ticket', async () => {
    const { instance, store, getAlarm } = makeDO();
    const interruptExpiresAt = Date.now() + 30_000;
    const interrupt = makeInterrupt(interruptExpiresAt);
    await instance.mintInterrupt(interrupt);
    expect(getAlarm()).toBe(interruptExpiresAt);

    const ticketExpiresAt = Date.now() + 60_000;
    await instance.mint({
      tenant: 'account',
      userId: 'usr_1',
      expiresAt: ticketExpiresAt,
      secret: SECRET,
    });
    expect(getAlarm()).toBe(interruptExpiresAt);

    await expect(instance.consume(SECRET)).resolves.toEqual({ userId: 'usr_1', tenant: 'account' });

    // The redeemed ticket is gone but the interrupt still owns the alarm.
    expect(store.get(await ticketKey(SECRET))).toBeUndefined();
    expect(store.get(await interruptKey(interrupt.secret))).toEqual(interrupt);
    expect(getAlarm()).toBe(interruptExpiresAt);
  });

  it('sweeps an expired interrupt and stops the alarm', async () => {
    const { instance, store, getAlarm, operations } = makeDO();
    const interrupt = makeInterrupt(Date.now() + 60_000);
    await instance.mintInterrupt(interrupt);
    store.set(await interruptKey(interrupt.secret), {
      ...interrupt,
      expiresAt: Date.now() - 1,
    });
    store.set('interrupt', { ...interrupt, expiresAt: Date.now() - 1 });

    await instance.alarm();

    expect(store.size).toBe(0);
    expect(getAlarm()).toBeNull();
    expect(operations).toEqual(['deleteAlarm', 'deleteAll']);
  });

  it('keeps multiple tickets on one object without burning live tickets on a wrong secret', async () => {
    const { instance, getAlarm } = makeDO();
    const firstExpiresAt = Date.now() + 30_000;
    const secondExpiresAt = Date.now() + 60_000;
    await instance.mint({
      tenant: 'account',
      userId: 'usr_1',
      expiresAt: firstExpiresAt,
      secret: 'secret-1',
    });
    await instance.mint({
      tenant: 'account',
      userId: 'usr_2',
      expiresAt: secondExpiresAt,
      secret: 'secret-2',
    });

    await expect(instance.consume('wrong-secret')).resolves.toBeNull();
    await expect(instance.consume('secret-1')).resolves.toEqual({
      userId: 'usr_1',
      tenant: 'account',
    });
    expect(getAlarm()).toBe(secondExpiresAt);
    await expect(instance.consume('secret-1')).resolves.toBeNull();
    await expect(instance.consume('secret-2')).resolves.toEqual({
      userId: 'usr_2',
      tenant: 'account',
    });
    await expect(instance.consume('secret-2')).resolves.toBeNull();
  });

  it('keeps multiple interrupts on one object and consumes each once independently', async () => {
    const { instance } = makeDO();
    const first = makeInterrupt(Date.now() + 30_000);
    const second = makeInterrupt(Date.now() + 60_000);
    await instance.mintInterrupt(first);
    await instance.mintInterrupt(second);

    await expect(instance.consumeInterrupt('wrong-secret')).resolves.toBeNull();
    await expect(instance.consumeInterrupt(first.secret)).resolves.toEqual(first);
    await expect(instance.consumeInterrupt(first.secret)).resolves.toBeNull();
    await expect(instance.consumeInterrupt(second.secret)).resolves.toEqual(second);
  });

  it('pulls the alarm forward for an earlier expiry and leaves it for a later one', async () => {
    const { instance, getAlarm } = makeDO();
    const now = Date.now();
    await instance.mint({
      tenant: 'account',
      userId: 'usr_1',
      expiresAt: now + 60_000,
      secret: 'secret-late',
    });
    expect(getAlarm()).toBe(now + 60_000);
    await instance.mint({
      tenant: 'account',
      userId: 'usr_2',
      expiresAt: now + 20_000,
      secret: 'secret-early',
    });
    expect(getAlarm()).toBe(now + 20_000);
    await instance.mint({
      tenant: 'account',
      userId: 'usr_3',
      expiresAt: now + 45_000,
      secret: 'secret-mid',
    });
    expect(getAlarm()).toBe(now + 20_000);
  });

  it('keeps a named shard allocated after its last ticket is consumed', async () => {
    const { instance, store, getAlarm, operations, listCalls } = makeDO('ticket-shard-0');
    const expiresAt = Date.now() + 60_000;
    await instance.mint({
      tenant: 'account',
      userId: 'usr_1',
      expiresAt,
      secret: SECRET,
    });
    expect(store.get('_shard')).toBe(true);

    await expect(instance.consume(SECRET)).resolves.toEqual({
      userId: 'usr_1',
      tenant: 'account',
    });

    // Consume is O(1) on a shard: no list scan, and the armed alarm reaps later.
    expect(listCalls).toEqual([]);
    expect(operations).toEqual([]);
    expect(getAlarm()).toBe(shardAlarmTarget(expiresAt));
    expect(store.get('_shard')).toBe(true);
    expect(store.size).toBe(1);

    await instance.alarm();

    expect(getAlarm()).toBeNull();
    expect(operations).toEqual(['deleteAlarm']);
    expect(store.get('_shard')).toBe(true);
    expect(store.size).toBe(1);
  });

  it('keeps a reloaded shard (marker only, no id name) allocated without listing on consume', async () => {
    const { instance, store, getAlarm, operations, listCalls } = makeDO();
    store.set('_shard', true);
    store.set(await ticketKey(SECRET), {
      tenant: 'account',
      userId: 'usr_1',
      expiresAt: Date.now() + 60_000,
      secret: SECRET,
    });

    await expect(instance.consume(SECRET)).resolves.toEqual({
      userId: 'usr_1',
      tenant: 'account',
    });

    expect(listCalls).toEqual([]);
    expect(operations).toEqual([]);

    await instance.alarm();

    expect(getAlarm()).toBeNull();
    expect(operations).toEqual(['deleteAlarm']);
    expect(store.get('_shard')).toBe(true);
    expect(store.size).toBe(1);
  });

  it('keeps a named shard allocated when the alarm sweeps its last ticket', async () => {
    const { instance, store, getAlarm, operations } = makeDO('ticket-shard-0');
    await instance.mint({
      tenant: 'account',
      userId: 'usr_1',
      expiresAt: Date.now() + 60_000,
      secret: SECRET,
    });
    store.set(await ticketKey(SECRET), {
      tenant: 'account',
      userId: 'usr_1',
      expiresAt: Date.now() - 1,
      secret: SECRET,
    });

    await instance.alarm();

    expect(getAlarm()).toBeNull();
    expect(operations).toEqual(['deleteAlarm']);
    expect(store.get('_shard')).toBe(true);
    expect(store.size).toBe(1);
  });

  it('sweeps more than 128 expired tickets in delete batches of at most 128 keys', async () => {
    const { instance, store, getAlarm, deleteCalls } = makeDO('ticket-shard-0');
    for (let index = 0; index < 200; index++) {
      store.set(await ticketKey(`secret-${index}`), {
        tenant: 'account',
        userId: 'usr_1',
        expiresAt: Date.now() - 1,
        secret: `secret-${index}`,
      });
    }
    store.set('_shard', true);

    await instance.alarm();

    expect(store.size).toBe(1);
    expect(store.get('_shard')).toBe(true);
    expect(getAlarm()).toBeNull();
    expect(deleteCalls.length).toBeGreaterThan(1);
    expect(Math.max(...deleteCalls)).toBeLessThanOrEqual(128);
    expect(deleteCalls.reduce((sum, size) => sum + size, 0)).toBe(200);
  });

  it('sweeps expired keys past the 1000-entry list page and keeps the live ticket after them', async () => {
    const { instance, store, getAlarm, deleteCalls, listCalls } = makeDO('ticket-shard-0');
    const now = Date.now();
    store.set('_shard', true);
    for (let index = 0; index < 1_050; index++) {
      store.set(`ticket:${index.toString(16).padStart(64, '0')}`, {
        tenant: 'account',
        userId: 'usr_1',
        expiresAt: now - 1,
        secret: `expired-${index}`,
      });
    }
    const liveExpiresAt = now + 60_000;
    const liveKey = `ticket:${'f'.repeat(64)}`;
    store.set(liveKey, {
      tenant: 'account',
      userId: 'usr_live',
      expiresAt: liveExpiresAt,
      secret: 'live-secret',
    });

    await instance.alarm();

    expect(listCalls.length).toBeGreaterThan(1);
    // Page 1 holds '_shard' plus expired tickets 0..998 in sorted order.
    expect(listCalls[1]).toEqual({
      limit: 1_000,
      startAfter: `ticket:${(998).toString(16).padStart(64, '0')}`,
    });
    expect(store.get(liveKey)).toEqual({
      tenant: 'account',
      userId: 'usr_live',
      expiresAt: liveExpiresAt,
      secret: 'live-secret',
    });
    expect(store.get('_shard')).toBe(true);
    expect(store.size).toBe(2);
    expect(getAlarm()).toBe(shardAlarmTarget(liveExpiresAt));
    expect(Math.max(...deleteCalls)).toBeLessThanOrEqual(128);
    expect(deleteCalls.reduce((sum, size) => sum + size, 0)).toBe(1_050);
  });

  it('advances past a full page of live tickets to sweep an expired key after them', async () => {
    const { instance, store, getAlarm, deleteCalls, listCalls } = makeDO('ticket-shard-0');
    const now = Date.now();
    store.set('_shard', true);
    for (let index = 0; index < 1_050; index++) {
      store.set(`ticket:${index.toString(16).padStart(64, '0')}`, {
        tenant: 'account',
        userId: 'usr_1',
        expiresAt: index === 1_049 ? now + 30_000 : now + 60_000,
        secret: `live-${index}`,
      });
    }
    const expiredKey = `ticket:${'f'.repeat(64)}`;
    store.set(expiredKey, {
      tenant: 'account',
      userId: 'usr_1',
      expiresAt: now - 1,
      secret: 'expired-secret',
    });

    await instance.alarm();

    // Nothing on page 1 is deletable, so reaching page 2 proves the cursor advanced.
    expect(listCalls).toEqual([
      { limit: 1_000 },
      { limit: 1_000, startAfter: `ticket:${(998).toString(16).padStart(64, '0')}` },
    ]);
    expect(store.get(expiredKey)).toBeUndefined();
    expect(store.size).toBe(1_051);
    expect(deleteCalls).toEqual([1]);
    expect(getAlarm()).toBe(shardAlarmTarget(now + 30_000));
  });

  it('replaces a stale past alarm on a named shard and keeps a recent one', async () => {
    const stale = makeDO('ticket-shard-0');
    const staleDue = Date.now() - 6 * 60_000;
    await stale.storage.setAlarm(staleDue);
    const staleExpiresAt = Date.now() + 60_000;
    await stale.instance.mint({
      tenant: 'account',
      userId: 'usr_1',
      expiresAt: staleExpiresAt,
      secret: SECRET,
    });
    expect(stale.getAlarm()).toBe(shardAlarmTarget(staleExpiresAt));

    const recent = makeDO('ticket-shard-0');
    const recentDue = Date.now() - 5_000;
    await recent.storage.setAlarm(recentDue);
    await recent.instance.mint({
      tenant: 'account',
      userId: 'usr_1',
      expiresAt: Date.now() + 60_000,
      secret: SECRET,
    });
    expect(recent.getAlarm()).toBe(recentDue);
  });

  it('coalesces a burst of shard mints into one 10s-bucketed alarm', async () => {
    const { instance, storage, getAlarm } = makeDO('ticket-shard-0');
    const setAlarm = vi.spyOn(storage, 'setAlarm');
    const base = Math.floor(Date.now() / SHARD_ALARM_BUCKET_MS) * SHARD_ALARM_BUCKET_MS;
    const target = base + 20_000;

    for (const offset of [11_000, 13_000, 17_000]) {
      await instance.mint({
        tenant: 'account',
        userId: `usr_${offset}`,
        expiresAt: base + offset,
        secret: `secret-${offset}`,
      });
    }

    expect(setAlarm).toHaveBeenCalledTimes(1);
    expect(setAlarm).toHaveBeenCalledWith(target);
    expect(getAlarm()).toBe(target);
  });

  it('keeps the alarm armed by a concurrent mint when the sweep finds no live tickets', async () => {
    const { instance, storage, store, getAlarm, operations } = makeDO('ticket-shard-0');
    const listEntered = Promise.withResolvers<void>();
    const releaseList = Promise.withResolvers<void>();
    vi.spyOn(storage, 'list').mockImplementation(async () => {
      listEntered.resolve();
      await releaseList.promise;
      return new Map<string, unknown>();
    });
    const expiresAt = Date.now() + 60_000;

    const sweep = instance.alarm();
    await listEntered.promise;
    await instance.mint({
      tenant: 'account',
      userId: 'usr_1',
      expiresAt,
      secret: SECRET,
    });
    releaseList.resolve();
    await sweep;

    expect(operations).not.toContain('deleteAlarm');
    expect(operations).not.toContain('deleteAll');
    expect(getAlarm()).toBe(shardAlarmTarget(expiresAt));
    expect(store.get(await ticketKey(SECRET))).toBeDefined();
  });

  it('does not push back an earlier alarm armed by a concurrent mint during a live scan', async () => {
    const { instance, storage, getAlarm } = makeDO('ticket-shard-0');
    const now = Date.now();
    const liveExpiresAt = now + 60_000;
    const live = {
      tenant: 'account' as const,
      userId: 'usr_late',
      expiresAt: liveExpiresAt,
      secret: 'live-secret',
    };
    const listEntered = Promise.withResolvers<void>();
    const releaseList = Promise.withResolvers<void>();
    vi.spyOn(storage, 'list').mockImplementation(async () => {
      listEntered.resolve();
      await releaseList.promise;
      return new Map([[await ticketKey(live.secret), live]]);
    });

    const sweep = instance.alarm();
    await listEntered.promise;
    const earlierExpiresAt = now + 10_000;
    await instance.mint({
      tenant: 'account',
      userId: 'usr_early',
      expiresAt: earlierExpiresAt,
      secret: 'early-secret',
    });
    releaseList.resolve();
    await sweep;

    expect(getAlarm()).toBe(shardAlarmTarget(earlierExpiresAt));
  });

  it('never reads legacy ticket or interrupt slots on a named shard', async () => {
    const { instance, txnGetKeys } = makeDO('ticket-shard-0');
    const expiresAt = Date.now() + 60_000;
    await instance.mint({ tenant: 'account', userId: 'usr_1', expiresAt, secret: SECRET });
    txnGetKeys.length = 0;

    await expect(instance.consume(SECRET)).resolves.toEqual({
      userId: 'usr_1',
      tenant: 'account',
    });
    await expect(instance.consume(SECRET)).resolves.toBeNull();
    expect(txnGetKeys.every(key => key.startsWith('ticket:'))).toBe(true);

    const interrupt = makeInterrupt(expiresAt);
    await instance.mintInterrupt(interrupt);
    txnGetKeys.length = 0;

    await expect(instance.consumeInterrupt(interrupt.secret)).resolves.toEqual(interrupt);
    await expect(instance.consumeInterrupt(crypto.randomUUID())).resolves.toBeNull();
    expect(txnGetKeys.every(key => key.startsWith('interrupt:'))).toBe(true);
  });

  it('dual-writes the legacy ticket slot on an unnamed object so rolled-back code redeems it once', async () => {
    const { instance, store, storage } = makeDO();
    const ticket = {
      tenant: 'account' as const,
      userId: 'usr_1',
      expiresAt: Date.now() + 60_000,
      secret: SECRET,
    };
    await instance.mint(ticket);

    expect(store.get('ticket')).toEqual(ticket);
    expect(store.get(await ticketKey(SECRET))).toEqual(ticket);

    // Simulate rolled-back code: read and burn the legacy slot, then clear alarm and storage.
    const redeemed = store.get('ticket');
    store.delete('ticket');
    await storage.deleteAlarm();
    await storage.deleteAll();

    expect(redeemed).toEqual(ticket);
    expect(store.size).toBe(0);
    await expect(instance.consume(SECRET)).resolves.toBeNull();
  });

  it('dual-writes the legacy interrupt slot on an unnamed object so rolled-back code redeems it once', async () => {
    const { instance, store, storage } = makeDO();
    const interrupt = makeInterrupt(Date.now() + 60_000);
    await instance.mintInterrupt(interrupt);

    expect(store.get('interrupt')).toEqual(interrupt);
    expect(store.get(await interruptKey(interrupt.secret))).toEqual(interrupt);

    const redeemed = store.get('interrupt');
    store.delete('interrupt');
    await storage.deleteAlarm();
    await storage.deleteAll();

    expect(redeemed).toEqual(interrupt);
    expect(store.size).toBe(0);
    await expect(instance.consumeInterrupt(interrupt.secret)).resolves.toBeNull();
  });

  it('deletes both the keyed and legacy ticket slots when consuming on an unnamed object', async () => {
    const { instance, store } = makeDO();
    const ticket = {
      tenant: 'account' as const,
      userId: 'usr_1',
      expiresAt: Date.now() + 60_000,
      secret: SECRET,
    };
    await instance.mint(ticket);
    // A live keyed interrupt keeps the alarm armed, so no deleteAll can mask the mirror delete.
    const interrupt = makeInterrupt(Date.now() + 60_000);
    store.set(await interruptKey(interrupt.secret), interrupt);

    await expect(instance.consume(SECRET)).resolves.toEqual({
      userId: 'usr_1',
      tenant: 'account',
    });

    expect(store.get(await ticketKey(SECRET))).toBeUndefined();
    expect(store.get('ticket')).toBeUndefined();
    expect(store.get(await interruptKey(interrupt.secret))).toEqual(interrupt);
  });

  it('deletes both the keyed and legacy interrupt slots when consuming on an unnamed object', async () => {
    const { instance, store } = makeDO();
    const interrupt = makeInterrupt(Date.now() + 60_000);
    await instance.mintInterrupt(interrupt);
    const ticket = {
      tenant: 'account' as const,
      userId: 'usr_1',
      expiresAt: Date.now() + 60_000,
      secret: SECRET,
    };
    store.set(await ticketKey(SECRET), ticket);

    await expect(instance.consumeInterrupt(interrupt.secret)).resolves.toEqual(interrupt);

    expect(store.get(await interruptKey(interrupt.secret))).toBeUndefined();
    expect(store.get('interrupt')).toBeUndefined();
    expect(store.get(await ticketKey(SECRET))).toEqual(ticket);
  });

  it('keeps the newer legacy ticket mirror when consuming the older keyed ticket', async () => {
    const { instance, store } = makeDO();
    const older = {
      tenant: 'account' as const,
      userId: 'usr_older',
      expiresAt: Date.now() + 60_000,
      secret: 'older-secret',
    };
    const newer = {
      tenant: 'account' as const,
      userId: 'usr_newer',
      expiresAt: Date.now() + 60_000,
      secret: 'newer-secret',
    };
    await instance.mint(older);
    await instance.mint(newer);

    await expect(instance.consume('older-secret')).resolves.toEqual({
      userId: 'usr_older',
      tenant: 'account',
    });

    expect(store.get(await ticketKey('older-secret'))).toBeUndefined();
    expect(store.get('ticket')).toEqual(newer);
    expect(store.get(await ticketKey('newer-secret'))).toEqual(newer);
  });

  it('keeps the newer legacy interrupt mirror when consuming the older keyed interrupt', async () => {
    const { instance, store } = makeDO();
    const older = makeInterrupt(Date.now() + 60_000);
    const newer = makeInterrupt(Date.now() + 60_000);
    await instance.mintInterrupt(older);
    await instance.mintInterrupt(newer);

    await expect(instance.consumeInterrupt(older.secret)).resolves.toEqual(older);

    expect(store.get(await interruptKey(older.secret))).toBeUndefined();
    expect(store.get('interrupt')).toEqual(newer);
    expect(store.get(await interruptKey(newer.secret))).toEqual(newer);
  });

  it('writes only the keyed slot when minting on a marker-only reloaded shard', async () => {
    const { instance, store } = makeDO();
    store.set('_shard', true);
    const ticket = {
      tenant: 'account' as const,
      userId: 'usr_1',
      expiresAt: Date.now() + 60_000,
      secret: SECRET,
    };

    await instance.mint(ticket);

    expect(store.get(await ticketKey(SECRET))).toEqual(ticket);
    expect(store.get('ticket')).toBeUndefined();
  });

  it('writes only the keyed slot when minting an interrupt on a marker-only reloaded shard', async () => {
    const { instance, store } = makeDO();
    store.set('_shard', true);
    const interrupt = makeInterrupt(Date.now() + 60_000);

    await instance.mintInterrupt(interrupt);

    expect(store.get(await interruptKey(interrupt.secret))).toEqual(interrupt);
    expect(store.get('interrupt')).toBeUndefined();
  });

  it('writes no legacy slots on a named shard', async () => {
    const { instance, store } = makeDO('ticket-shard-0');
    const interrupt = makeInterrupt(Date.now() + 60_000);
    await instance.mint({
      tenant: 'account',
      userId: 'usr_1',
      expiresAt: Date.now() + 60_000,
      secret: SECRET,
    });
    await instance.mintInterrupt(interrupt);

    expect(store.get('_shard')).toBe(true);
    expect(store.get('ticket')).toBeUndefined();
    expect(store.get('interrupt')).toBeUndefined();
    expect(store.get(await ticketKey(SECRET))).toBeDefined();
    expect(store.get(await interruptKey(interrupt.secret))).toEqual(interrupt);
  });
});
