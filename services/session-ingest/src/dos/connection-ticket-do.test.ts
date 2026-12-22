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

function makeStorage() {
  const store = new Map<string, unknown>();
  const operations: string[] = [];
  let alarm: number | null = null;

  const storage = {
    put: async (key: string, value: unknown) => {
      store.set(key, value);
    },
    get: async <T>(key: string): Promise<T | undefined> => store.get(key) as T | undefined,
    delete: async (key: string) => {
      store.delete(key);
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
        get: async <T2>(key: string): Promise<T2 | undefined> => store.get(key) as T2 | undefined,
        delete: async (key: string) => {
          store.delete(key);
        },
      };
      return fn(txn);
    },
  };

  return { store, storage, getAlarm: () => alarm, operations };
}

function makeDO() {
  const { store, storage, getAlarm, operations } = makeStorage();
  const waitUntil = vi.fn<(work: Promise<void>) => void>();
  const instance = new ConnectionTicketDO({ storage, waitUntil } as never, {} as never);
  return { instance, store, storage, getAlarm, operations, waitUntil };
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

    expect(store.get('ticket')).toEqual({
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
    vi.spyOn(storage, 'put').mockImplementation(async (key, value) => {
      await new Promise(resolve => setTimeout(resolve, 2_500));
      await put(key, value);
    });
    vi.spyOn(storage, 'setAlarm').mockImplementation(async at => {
      await new Promise(resolve => setTimeout(resolve, 600));
      await setAlarm(at);
    });
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.useFakeTimers();
    try {
      const start = Date.now();
      const expiresAt = start + 60_000;
      const ticket = { tenant: 'account' as const, userId: 'user-1', expiresAt, secret: SECRET };
      const correlation = { mintId: 'mint-1', attempt: 2 };
      const checkpoint = { event: 'web_ticket_do_mint_phase', ...correlation };
      const pending = instance.mint(ticket, correlation);
      expect(info.mock.calls).toEqual([[{ ...checkpoint, phase: 'entered', atMs: start }]]);

      await vi.advanceTimersByTimeAsync(2_500);
      expect(store.get('ticket')).toEqual(ticket);
      expect(getAlarm()).toBeNull();
      expect(info).toHaveBeenCalledTimes(2);
      expect(info).toHaveBeenNthCalledWith(2, {
        ...checkpoint,
        phase: 'put_complete',
        atMs: start + 2_500,
      });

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
      vi.useFakeTimers();
      try {
        const start = Date.now();
        const expiresAt = start + 60_000;
        const ticket = { tenant: 'account' as const, userId: 'user-1', expiresAt, secret: SECRET };
        const correlation = { mintId: 'mint-1', attempt: 1 };
        const checkpoint = { event: 'web_ticket_do_mint_phase', ...correlation };

        await instance.mint(ticket, correlation);
        expect(store.get('ticket')).toEqual(ticket);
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

  it('rejects a wrong secret and burns the ticket', async () => {
    const { instance, store } = makeDO();
    await instance.mint({
      tenant: 'account',
      userId: 'usr_1',
      expiresAt: Date.now() + 60_000,
      secret: SECRET,
    });

    await expect(instance.consume('wrong-secret')).resolves.toBeNull();
    expect(store.get('ticket')).toBeUndefined();
    await expect(instance.consume(SECRET)).resolves.toBeNull();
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

    expect(store.get('ticket')).toEqual({
      tenant: 'account',
      userId: 'usr_1',
      expiresAt,
      secret: SECRET,
    });
    expect(getAlarm()).toBe(expiresAt);

    await expect(instance.consume(SECRET)).resolves.toEqual({ userId: 'usr_1', tenant: 'account' });

    expect(store.get('ticket')).toBeUndefined();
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
    store.set('ticket', {
      tenant: 'account',
      userId: 'usr_1',
      expiresAt: Date.now() - 1,
      secret: SECRET,
    });
    await instance.alarm();

    expect(store.get('ticket')).toBeUndefined();
  });

  it('drops storage and the alarm after a burned attempt leaves no ticket', async () => {
    const { instance, store, getAlarm, operations } = makeDO();
    await instance.mint({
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
    expect(store.get('ticket')).toBeUndefined();
    expect(store.get('interrupt')).toEqual(interrupt);
    expect(getAlarm()).toBe(interruptExpiresAt);
  });

  it('sweeps an expired interrupt and stops the alarm', async () => {
    const { instance, store, getAlarm, operations } = makeDO();
    const interrupt = makeInterrupt(Date.now() + 60_000);
    await instance.mintInterrupt(interrupt);
    store.set('interrupt', { ...interrupt, expiresAt: Date.now() - 1 });

    await instance.alarm();

    expect(store.size).toBe(0);
    expect(getAlarm()).toBeNull();
    expect(operations).toEqual(['deleteAlarm', 'deleteAll']);
  });
});
