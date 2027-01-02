import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { describe, expect, it, vi } from 'vitest';
import { connectionTicketExpiry } from '../do/connection-ticket-expiry/sqlite-schema';
import type { ConnectionTicketDO, TicketMintRequest } from '../do/connection-ticket-do';
import {
  CONNECTION_TICKET_SHARD_COUNT,
  connectionTicketShardName,
  parseConnectionTicket,
  pickConnectionTicketShard,
  signConnectionTicket,
  signConnectionTicketV2,
  verifyConnectionTicket,
} from '../ticket-mac';

const KEY_SECRET = 'test-event-service-ticket-key';
const OTHER_SECRET = 'other-event-service-ticket-key';

function ticketNamespace(): DurableObjectNamespace<ConnectionTicketDO> {
  return env.CONNECTION_TICKET_DO;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function ticketStorageKey(secret: string): Promise<string> {
  return `ticket:${await sha256Hex(secret)}`;
}

function freshShard(): DurableObjectStub<ConnectionTicketDO> {
  const namespace = ticketNamespace();
  return namespace.get(namespace.idFromName(`ticket-shard-test-${crypto.randomUUID()}`));
}

function freshUniqueTicket(): DurableObjectStub<ConnectionTicketDO> {
  const namespace = ticketNamespace();
  return namespace.get(namespace.newUniqueId());
}

async function storageSnapshot(stub: DurableObjectStub<ConnectionTicketDO>): Promise<{
  keys: string[];
  marker: unknown;
  legacy: unknown;
  alarm: number | null;
}> {
  return runInDurableObject(stub, async (_instance: ConnectionTicketDO, state) => ({
    keys: [...(await state.storage.list()).keys()].sort(),
    marker: await state.storage.get('_shard'),
    legacy: await state.storage.get('ticket'),
    alarm: await state.storage.getAlarm(),
  }));
}

async function sweepAlarm(stub: DurableObjectStub<ConnectionTicketDO>): Promise<number> {
  const alarm = (await storageSnapshot(stub)).alarm;
  if (alarm === null) throw new Error('expected a sweep alarm');
  return alarm;
}

function assertSweepAlarm(alarm: number, expiresAt: number): void {
  expect(alarm).toBeGreaterThanOrEqual(expiresAt);
  expect(alarm).toBeLessThan(expiresAt + 10_000);
}

async function probeTransactions<T>(
  stub: DurableObjectStub<ConnectionTicketDO>,
  run: (instance: ConnectionTicketDO) => Promise<T>,
  options: { failMarkerPut?: () => boolean } = {}
): Promise<{ value: T; markerReads: number; markerWrites: number }> {
  return runInDurableObject(stub, async (instance, state) => {
    let markerReads = 0;
    let markerWrites = 0;
    const transaction = state.storage.transaction.bind(state.storage);
    const spy = vi.spyOn(state.storage, 'transaction').mockImplementation(callback =>
      transaction(txn => {
        const raw = txn as unknown as {
          get(key: string): Promise<unknown>;
          put(keyOrEntries: string | Record<string, unknown>, value?: unknown): Promise<void>;
        };
        const proxied = new Proxy(txn, {
          get(target, property) {
            if (property === 'get') {
              return (key: string) => {
                if (key === '_shard') markerReads += 1;
                return raw.get(key);
              };
            }
            if (property === 'put') {
              return (keyOrEntries: string | Record<string, unknown>, value?: unknown) => {
                if (keyOrEntries === '_shard') {
                  if (options.failMarkerPut?.() === true) {
                    return Promise.reject(new Error('marker write failed'));
                  }
                  markerWrites += 1;
                  return raw.put(keyOrEntries, value);
                }
                return value === undefined ? raw.put(keyOrEntries) : raw.put(keyOrEntries, value);
              };
            }
            const member = Reflect.get(target, property, target);
            return typeof member === 'function' ? member.bind(target) : member;
          },
        });
        return callback(proxied);
      })
    );
    try {
      const value = await run(instance);
      return { value, markerReads, markerWrites };
    } finally {
      spy.mockRestore();
    }
  });
}

describe('event-service connection ticket MAC', () => {
  const objectId = 'a'.repeat(64);
  const expiresAt = Date.now() + 30_000;
  const secret = crypto.randomUUID();

  it('accepts a valid v2 ticket', async () => {
    const prefix = await signConnectionTicketV2(KEY_SECRET, objectId, expiresAt, secret);
    const parsed = parseConnectionTicket(`${prefix}.${secret}`);
    expect(parsed).not.toBeNull();
    await expect(verifyConnectionTicket(KEY_SECRET, parsed!)).resolves.toBe(true);
    await expect(verifyConnectionTicket(OTHER_SECRET, parsed!)).resolves.toBe(false);
  });

  it('rejects a forged secret paired with a valid v2 prefix', async () => {
    const prefix = await signConnectionTicketV2(KEY_SECRET, objectId, expiresAt, secret);
    const parsed = parseConnectionTicket(`${prefix}.${crypto.randomUUID()}`);
    expect(parsed).not.toBeNull();
    await expect(verifyConnectionTicket(KEY_SECRET, parsed!)).resolves.toBe(false);
  });

  it('accepts a v1 ticket as a fallback', async () => {
    const prefix = await signConnectionTicket(KEY_SECRET, objectId, expiresAt);
    const parsed = parseConnectionTicket(`${prefix}.${secret}`);
    expect(parsed).not.toBeNull();
    await expect(verifyConnectionTicket(KEY_SECRET, parsed!)).resolves.toBe(true);
    await expect(verifyConnectionTicket(OTHER_SECRET, parsed!)).resolves.toBe(false);
  });

  it('rejects tampered expiry, objectId, and version/secret mismatches', async () => {
    const prefix = await signConnectionTicketV2(KEY_SECRET, objectId, expiresAt, secret);
    const parsed = parseConnectionTicket(`${prefix}.${secret}`);
    expect(parsed).not.toBeNull();
    await expect(
      verifyConnectionTicket(KEY_SECRET, { ...parsed!, expiresAt: expiresAt + 1_000 })
    ).resolves.toBe(false);
    await expect(
      verifyConnectionTicket(KEY_SECRET, { ...parsed!, objectId: 'b'.repeat(64) })
    ).resolves.toBe(false);

    const v1Prefix = await signConnectionTicket(KEY_SECRET, objectId, expiresAt);
    expect(v1Prefix).not.toBe(prefix);
    const otherV2 = await signConnectionTicketV2(
      KEY_SECRET,
      objectId,
      expiresAt,
      crypto.randomUUID()
    );
    expect(otherV2).not.toBe(prefix);
  });
});

describe('event-service connection ticket parser', () => {
  const objectId = 'a'.repeat(64);
  const expiresAt = Date.now() + 30_000;
  const secret = crypto.randomUUID();
  const signedPrefix = () => signConnectionTicketV2(KEY_SECRET, objectId, expiresAt, secret);

  const malformedTickets: Array<[string, () => Promise<string>]> = [
    ['non-uuid secret', async () => `${await signedPrefix()}.secret`],
    [
      'uppercase uuid secret',
      async () => `${await signedPrefix()}.AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA`,
    ],
    ['subscription-marked secret', async () => `${await signedPrefix()}.subscription.${secret}`],
    ['empty secret', async () => `${await signedPrefix()}.`],
    [
      'short object id',
      async () => `${'a'.repeat(63)}_${expiresAt.toString(16)}_${'a'.repeat(64)}.${secret}`,
    ],
    ['short mac', async () => `${objectId}_${expiresAt.toString(16)}_${'a'.repeat(63)}.${secret}`],
    [
      'non-canonical expiry',
      async () => `${objectId}_0${expiresAt.toString(16)}_${'a'.repeat(64)}.${secret}`,
    ],
    ['over maximum length', async () => `${await signedPrefix()}.${secret}${'0'.repeat(256)}`],
  ];

  it.each(malformedTickets)('rejects malformed ticket %s', async (_name, build) => {
    expect(parseConnectionTicket(await build())).toBeNull();
  });

  it('rejects invalid signing inputs and non-uuid secrets', async () => {
    await expect(signConnectionTicket(KEY_SECRET, 'short', expiresAt)).rejects.toThrow(TypeError);
    await expect(signConnectionTicket(KEY_SECRET, objectId, 0)).rejects.toThrow(TypeError);
    await expect(
      signConnectionTicketV2(KEY_SECRET, objectId, expiresAt, 'not-a-uuid')
    ).rejects.toThrow(TypeError);
    await expect(
      signConnectionTicketV2(KEY_SECRET, objectId, expiresAt, `subscription.${secret}`)
    ).rejects.toThrow(TypeError);
  });
});

describe('event-service connection ticket shard selection', () => {
  it('picks a shard in 0..15 and names ticket-shard-0..15', () => {
    expect(CONNECTION_TICKET_SHARD_COUNT).toBe(16);
    const seen = new Set<number>();
    for (let index = 0; index < 512; index++) {
      const shard = pickConnectionTicketShard();
      expect(Number.isInteger(shard)).toBe(true);
      expect(shard).toBeGreaterThanOrEqual(0);
      expect(shard).toBeLessThan(CONNECTION_TICKET_SHARD_COUNT);
      seen.add(shard);
    }
    expect(seen.size).toBeGreaterThan(1);
    for (let shard = 0; shard < CONNECTION_TICKET_SHARD_COUNT; shard++) {
      expect(connectionTicketShardName(shard)).toBe(`ticket-shard-${shard}`);
    }
  });
});

describe('event-service shard connection ticket Durable Object', () => {
  it('isolates sibling tickets on one shard and burns only the consumed secret', async () => {
    const stub = freshShard();
    const now = Date.now();
    const expiresAt = now + 60_000;
    const tickets: TicketMintRequest[] = [
      {
        userId: 'shard-user-0',
        deviceSessionId: crypto.randomUUID(),
        mintedAt: now,
        secret: crypto.randomUUID(),
        expiresAt,
      },
      { userId: 'shard-user-1', secret: crypto.randomUUID(), expiresAt },
      { userId: 'shard-user-2', secret: crypto.randomUUID(), expiresAt },
    ];
    for (const ticket of tickets) await stub.mint(ticket, { sharded: true });

    const keys = await Promise.all(tickets.map(ticket => ticketStorageKey(ticket.secret)));
    let snapshot = await storageSnapshot(stub);
    expect(snapshot.marker).toBe(true);
    expect(snapshot.legacy).toBeUndefined();
    expect(snapshot.keys).toEqual(['_shard', ...keys].sort());
    assertSweepAlarm(await sweepAlarm(stub), expiresAt);

    const forged = await probeTransactions(stub, instance =>
      instance.consume(`${tickets[0]!.secret}-forged`)
    );
    expect(forged.value).toBeNull();
    expect(forged.markerReads).toBe(0);
    await expect(storageSnapshot(stub)).resolves.toEqual(snapshot);

    const consumed = await probeTransactions(stub, instance =>
      instance.consume(tickets[1]!.secret)
    );
    expect(consumed.value).toEqual({
      userId: 'shard-user-1',
    });
    expect(consumed.markerReads).toBe(0);
    snapshot = await storageSnapshot(stub);
    expect(snapshot.marker).toBe(true);
    expect(snapshot.legacy).toBeUndefined();
    expect(snapshot.keys).toEqual(['_shard', keys[0]!, keys[2]!].sort());
    expect(snapshot.alarm).not.toBeNull();

    const concurrent = await probeTransactions(stub, instance =>
      Promise.all([instance.consume(tickets[0]!.secret), instance.consume(tickets[0]!.secret)])
    );
    expect(concurrent.value.filter(result => result !== null)).toEqual([
      {
        userId: 'shard-user-0',
        deviceSessionId: tickets[0]!.deviceSessionId,
        mintedAt: now,
      },
    ]);
    expect(concurrent.value.filter(result => result === null)).toHaveLength(1);
    expect(concurrent.markerReads).toBe(0);

    snapshot = await storageSnapshot(stub);
    expect(snapshot.marker).toBe(true);
    expect(snapshot.legacy).toBeUndefined();
    expect(snapshot.keys).toEqual(['_shard', keys[2]!].sort());
    expect(snapshot.alarm).not.toBeNull();

    const last = await probeTransactions(stub, instance => instance.consume(tickets[2]!.secret));
    expect(last.value).toEqual({ userId: 'shard-user-2' });
    expect(last.markerReads).toBe(0);
    snapshot = await storageSnapshot(stub);
    expect(snapshot.marker).toBe(true);
    expect(snapshot.legacy).toBeUndefined();
    expect(snapshot.keys).toEqual(['_shard']);
    expect(snapshot.alarm).not.toBeNull();
  });

  it('persists the shard marker on the next mint after the first put rejects', async () => {
    const stub = freshShard();
    const first: TicketMintRequest = {
      userId: 'shard-put-fails-first',
      secret: crypto.randomUUID(),
      expiresAt: Date.now() + 60_000,
    };
    const second: TicketMintRequest = {
      userId: 'shard-put-succeeds-second',
      secret: crypto.randomUUID(),
      expiresAt: Date.now() + 60_000,
    };
    await runInDurableObject(stub, async (instance, state) => {
      const put = vi.spyOn(state.storage, 'put');
      put.mockRejectedValueOnce(new Error('first shard write failed'));
      try {
        await expect(instance.mint(first, { sharded: true })).rejects.toThrow(
          'first shard write failed'
        );
      } finally {
        put.mockRestore();
      }
      expect(await state.storage.get('_shard')).toBeUndefined();
      expect(await state.storage.get(await ticketStorageKey(first.secret))).toBeUndefined();

      await instance.mint(second, { sharded: true });
      expect(await state.storage.get('_shard')).toBe(true);
      expect(await state.storage.get(await ticketStorageKey(second.secret))).toEqual(second);
      expect(await state.storage.get('ticket')).toBeUndefined();
      expect(await state.storage.getAlarm()).toBeTypeOf('number');
    });
    expect(await storageSnapshot(stub)).toMatchObject({ marker: true, legacy: undefined });
    await expect(stub.consume(second.secret)).resolves.toEqual({
      userId: 'shard-put-succeeds-second',
    });
  });

  it('treats a named object as a shard and persists the marker on consume', async () => {
    const namespace = ticketNamespace();
    const stub = namespace.get(namespace.idFromName(`ticket-shard-${crypto.randomUUID()}`));
    const expiresAt = Date.now() + 60_000;
    const first: TicketMintRequest = {
      userId: 'named-shard-first',
      secret: crypto.randomUUID(),
      expiresAt,
    };
    const second: TicketMintRequest = {
      userId: 'named-shard-second',
      secret: crypto.randomUUID(),
      expiresAt,
    };
    const firstKey = await ticketStorageKey(first.secret);
    const secondKey = await ticketStorageKey(second.secret);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put(firstKey, first);
      await state.storage.put(secondKey, second);
      expect(await state.storage.get('_shard')).toBeUndefined();
    });

    const firstConsume = await probeTransactions(stub, instance => instance.consume(first.secret));
    expect(firstConsume.value).toEqual({ userId: 'named-shard-first' });
    expect(firstConsume.markerReads).toBe(1);
    expect(firstConsume.markerWrites).toBe(1);
    let snapshot = await storageSnapshot(stub);
    expect(snapshot.marker).toBe(true);
    expect(snapshot.legacy).toBeUndefined();
    expect(snapshot.keys).toEqual(['_shard', secondKey].sort());

    const secondConsume = await probeTransactions(stub, instance =>
      instance.consume(second.secret)
    );
    expect(secondConsume.value).toEqual({ userId: 'named-shard-second' });
    expect(secondConsume.markerReads).toBe(0);
    snapshot = await storageSnapshot(stub);
    expect(snapshot.marker).toBe(true);
    expect(snapshot.keys).toEqual(['_shard']);
  });

  it('retries a cold named shard marker write after a failed transaction and caches on success', async () => {
    const namespace = ticketNamespace();
    const stub = namespace.get(namespace.idFromName(`ticket-shard-${crypto.randomUUID()}`));
    const expiresAt = Date.now() + 60_000;
    const first: TicketMintRequest = {
      userId: 'named-retry-first',
      secret: crypto.randomUUID(),
      expiresAt,
    };
    const second: TicketMintRequest = {
      userId: 'named-retry-second',
      secret: crypto.randomUUID(),
      expiresAt,
    };
    const firstKey = await ticketStorageKey(first.secret);
    const secondKey = await ticketStorageKey(second.secret);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put(firstKey, first);
      await state.storage.put(secondKey, second);
      expect(await state.storage.get('_shard')).toBeUndefined();
    });

    const failed = await probeTransactions(
      stub,
      async instance => {
        await expect(instance.consume(first.secret)).rejects.toThrow('marker write failed');
      },
      { failMarkerPut: () => true }
    );
    expect(failed.markerReads).toBe(1);
    expect(failed.markerWrites).toBe(0);
    let snapshot = await storageSnapshot(stub);
    expect(snapshot.marker).toBeUndefined();
    expect(snapshot.keys).toEqual([firstKey, secondKey].sort());

    const retried = await probeTransactions(stub, instance => instance.consume(first.secret));
    expect(retried.value).toEqual({ userId: 'named-retry-first' });
    expect(retried.markerReads).toBe(1);
    expect(retried.markerWrites).toBe(1);

    const warm = await probeTransactions(stub, instance => instance.consume(second.secret));
    expect(warm.value).toEqual({ userId: 'named-retry-second' });
    expect(warm.markerReads).toBe(0);
    snapshot = await storageSnapshot(stub);
    expect(snapshot.marker).toBe(true);
    expect(snapshot.legacy).toBeUndefined();
    expect(snapshot.keys).toEqual(['_shard']);
  });

  it('reads the marker once for an unnamed shard object and reuses the cache', async () => {
    const stub = freshUniqueTicket();
    const expiresAt = Date.now() + 60_000;
    const first: TicketMintRequest = {
      userId: 'unnamed-shard-first',
      secret: crypto.randomUUID(),
      expiresAt,
    };
    const second: TicketMintRequest = {
      userId: 'unnamed-shard-second',
      secret: crypto.randomUUID(),
      expiresAt,
    };
    const firstKey = await ticketStorageKey(first.secret);
    const secondKey = await ticketStorageKey(second.secret);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('_shard', true);
      await state.storage.put(firstKey, first);
      await state.storage.put(secondKey, second);
    });

    const firstConsume = await probeTransactions(stub, instance => instance.consume(first.secret));
    expect(firstConsume.value).toEqual({ userId: 'unnamed-shard-first' });
    expect(firstConsume.markerReads).toBe(1);
    expect(firstConsume.markerWrites).toBe(0);

    const secondConsume = await probeTransactions(stub, instance =>
      instance.consume(second.secret)
    );
    expect(secondConsume.value).toEqual({ userId: 'unnamed-shard-second' });
    expect(secondConsume.markerReads).toBe(0);
    const snapshot = await storageSnapshot(stub);
    expect(snapshot.marker).toBe(true);
    expect(snapshot.legacy).toBeUndefined();
    expect(snapshot.keys).toEqual(['_shard']);
  });

  it('persists the shard marker when a named object first runs its alarm', async () => {
    const namespace = ticketNamespace();
    const stub = namespace.get(namespace.idFromName(`ticket-shard-${crypto.randomUUID()}`));
    const live: TicketMintRequest = {
      userId: 'named-shard-alarm',
      secret: crypto.randomUUID(),
      expiresAt: Date.now() + 60_000,
    };
    const key = await ticketStorageKey(live.secret);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put(key, live);
      await state.storage.setAlarm(live.expiresAt);
      expect(await state.storage.get('_shard')).toBeUndefined();
    });

    await expect(runDurableObjectAlarm(stub)).resolves.toBe(true);
    const snapshot = await storageSnapshot(stub);
    expect(snapshot.marker).toBe(true);
    expect(snapshot.legacy).toBeUndefined();
    expect(snapshot.keys).toEqual(['_shard', key].sort());
    assertSweepAlarm(await sweepAlarm(stub), live.expiresAt);
  });

  it('deletes invalid UTS tickets on a shard without touching siblings', async () => {
    const stub = freshShard();
    const nowSeconds = Math.floor(Date.now() / 1000);
    const expiresAt = Date.now() + 60_000;
    const expiredUts: TicketMintRequest = {
      userId: 'shard-uts-expired',
      secret: crypto.randomUUID(),
      expiresAt,
      utsSession: {
        sub: 'shard-uts-expired',
        sid: crypto.randomUUID(),
        issuedAt: nowSeconds - 10,
        expiresAt: nowSeconds - 1,
      },
    };
    const mismatchUts: TicketMintRequest = {
      userId: 'shard-uts-mismatch-a',
      secret: crypto.randomUUID(),
      expiresAt,
      utsSession: {
        sub: 'shard-uts-mismatch-b',
        sid: crypto.randomUUID(),
        issuedAt: nowSeconds,
        expiresAt: nowSeconds + 600,
      },
    };
    const valid: TicketMintRequest = {
      userId: 'shard-uts-valid',
      secret: crypto.randomUUID(),
      expiresAt,
      utsSession: {
        sub: 'shard-uts-valid',
        sid: crypto.randomUUID(),
        issuedAt: nowSeconds,
        expiresAt: nowSeconds + 600,
      },
    };
    for (const ticket of [expiredUts, mismatchUts, valid]) {
      await stub.mint(ticket, { sharded: true });
    }

    await expect(stub.consume(expiredUts.secret)).resolves.toBeNull();
    await expect(stub.consume(mismatchUts.secret)).resolves.toBeNull();
    await expect(stub.consume(valid.secret)).resolves.toEqual({
      userId: 'shard-uts-valid',
      utsSession: valid.utsSession,
    });
    const snapshot = await storageSnapshot(stub);
    expect(snapshot.marker).toBe(true);
    expect(snapshot.keys).toEqual(['_shard']);
  });

  it('sweeps expired and malformed shard tickets while keeping live ones consumable', async () => {
    const stub = freshShard();
    const now = Date.now();
    const expired: TicketMintRequest = {
      userId: 'shard-sweep-expired',
      secret: crypto.randomUUID(),
      expiresAt: now + 60_000,
    };
    const live: TicketMintRequest = {
      userId: 'shard-sweep-live',
      secret: crypto.randomUUID(),
      expiresAt: now + 60_000,
    };
    await stub.mint(expired, { sharded: true });
    await stub.mint(live, { sharded: true });
    const expiredKey = await ticketStorageKey(expired.secret);
    const malformedKey = `ticket:${await sha256Hex(crypto.randomUUID())}`;
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put(expiredKey, { ...expired, expiresAt: Date.now() - 1_000 });
      await state.storage.put(malformedKey, { userId: 'malformed', secret: 42 });
    });

    await expect(runDurableObjectAlarm(stub)).resolves.toBe(true);
    const liveKey = await ticketStorageKey(live.secret);
    let snapshot = await storageSnapshot(stub);
    expect(snapshot.marker).toBe(true);
    expect(snapshot.legacy).toBeUndefined();
    expect(snapshot.keys).toEqual(['_shard', liveKey].sort());
    assertSweepAlarm(await sweepAlarm(stub), live.expiresAt);

    await expect(stub.consume(live.secret)).resolves.toEqual({ userId: 'shard-sweep-live' });
    snapshot = await storageSnapshot(stub);
    expect(snapshot.marker).toBe(true);
    expect(snapshot.keys).toEqual(['_shard']);
  });

  it('keeps the shard marker and storage after a sweep with no tickets left', async () => {
    const stub = freshShard();
    const expired: TicketMintRequest = {
      userId: 'shard-sweep-only-expired',
      secret: crypto.randomUUID(),
      expiresAt: Date.now() + 60_000,
    };
    await stub.mint(expired, { sharded: true });
    const key = await ticketStorageKey(expired.secret);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put(key, { ...expired, expiresAt: Date.now() - 1_000 });
    });
    await expect(runDurableObjectAlarm(stub)).resolves.toBe(true);
    const snapshot = await storageSnapshot(stub);
    expect(snapshot.marker).toBe(true);
    expect(snapshot.legacy).toBeUndefined();
    expect(snapshot.keys).toEqual(['_shard']);
  });

  it('creates the expiry index schema and uses it for the sweep queries', async () => {
    const stub = freshShard();
    const input: TicketMintRequest = {
      userId: 'shard-expiry-schema',
      secret: crypto.randomUUID(),
      expiresAt: Date.now() + 60_000,
    };
    await stub.mint(input, { sharded: true });
    const key = await ticketStorageKey(input.secret);
    await runInDurableObject(stub, async (_instance, state) => {
      const tables = [
        ...state.storage.sql.exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'connection_ticket_expiry%' ORDER BY name"
        ),
      ].map(row => row.name);
      expect(tables).toEqual(['connection_ticket_expiry', 'connection_ticket_expiry_meta']);

      const indexes = [
        ...state.storage.sql.exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'connection_ticket_expiry'"
        ),
      ].map(row => row.name);
      expect(indexes).toContain('connection_ticket_expiry_expires_at_idx');

      const expiredPlan = [
        ...state.storage.sql.exec<{ detail: string }>(
          'EXPLAIN QUERY PLAN SELECT key FROM connection_ticket_expiry WHERE expires_at <= ? ORDER BY expires_at LIMIT ?',
          Date.now(),
          128
        ),
      ]
        .map(row => row.detail)
        .join('\n');
      expect(expiredPlan).toContain('connection_ticket_expiry_expires_at_idx');

      const nextPlan = [
        ...state.storage.sql.exec<{ detail: string }>(
          'EXPLAIN QUERY PLAN SELECT expires_at FROM connection_ticket_expiry ORDER BY expires_at LIMIT 1'
        ),
      ]
        .map(row => row.detail)
        .join('\n');
      expect(nextPlan).toContain('connection_ticket_expiry_expires_at_idx');

      const rows = [
        ...state.storage.sql.exec<{ key: string; expires_at: number }>(
          'SELECT key, expires_at FROM connection_ticket_expiry'
        ),
      ];
      expect(rows).toEqual([{ key, expires_at: input.expiresAt }]);
      expect([...(await state.storage.list()).keys()].sort()).toEqual(['_shard', key].sort());
    });
  });

  it('sweeps subsequent alarms through the SQLite index with zero KV list calls', async () => {
    const stub = freshShard();
    const now = Date.now();
    const expiring: TicketMintRequest = {
      userId: 'shard-index-sweep-expired',
      secret: crypto.randomUUID(),
      expiresAt: now + 60_000,
    };
    const live: TicketMintRequest = {
      userId: 'shard-index-sweep-live',
      secret: crypto.randomUUID(),
      expiresAt: now + 120_000,
    };
    await stub.mint(expiring, { sharded: true });
    await stub.mint(live, { sharded: true });
    const expiringKey = await ticketStorageKey(expiring.secret);
    const liveKey = await ticketStorageKey(live.secret);

    await expect(runDurableObjectAlarm(stub)).resolves.toBe(true);

    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put(expiringKey, { ...expiring, expiresAt: now - 1_000 });
      const db = drizzle(state.storage, { logger: false });
      db.update(connectionTicketExpiry)
        .set({ expires_at: now - 1_000 })
        .where(eq(connectionTicketExpiry.key, expiringKey))
        .run();
    });

    const listCalls = await runInDurableObject(stub, async (instance, state) => {
      // A fired alarm is cleared before the handler runs; mirror that for the direct call.
      await state.storage.deleteAlarm();
      const listSpy = vi.spyOn(state.storage, 'list');
      try {
        await instance.alarm();
        return listSpy.mock.calls.length;
      } finally {
        listSpy.mockRestore();
      }
    });
    expect(listCalls).toBe(0);

    const snapshot = await storageSnapshot(stub);
    expect(snapshot.marker).toBe(true);
    expect(snapshot.legacy).toBeUndefined();
    expect(snapshot.keys).toEqual(['_shard', liveKey].sort());
    assertSweepAlarm(await sweepAlarm(stub), live.expiresAt);

    await runInDurableObject(stub, async (_instance, state) => {
      const rows = [
        ...state.storage.sql.exec<{ key: string; expires_at: number }>(
          'SELECT key, expires_at FROM connection_ticket_expiry'
        ),
      ];
      expect(rows).toEqual([{ key: liveKey, expires_at: live.expiresAt }]);
    });
    await expect(stub.consume(live.secret)).resolves.toEqual({
      userId: 'shard-index-sweep-live',
    });
  });

  it('recovers stale alarms and keeps the earliest sweep bucket', async () => {
    const stub = freshShard();
    const base = Date.now();
    const first: TicketMintRequest = {
      userId: 'shard-alarm-first',
      secret: crypto.randomUUID(),
      expiresAt: base + 300_000,
    };
    await stub.mint(first, { sharded: true });
    assertSweepAlarm(await sweepAlarm(stub), first.expiresAt);

    const staleScheduled = Date.now() - 6 * 60_000;
    const staleMint: TicketMintRequest = {
      userId: 'shard-alarm-stale',
      secret: crypto.randomUUID(),
      expiresAt: base + 100_000,
    };
    await runInDurableObject(stub, async (instance, state) => {
      const getAlarm = vi.spyOn(state.storage, 'getAlarm').mockResolvedValue(staleScheduled);
      try {
        await instance.mint(staleMint, { sharded: true });
      } finally {
        getAlarm.mockRestore();
      }
    });
    const recovered = await sweepAlarm(stub);
    assertSweepAlarm(recovered, staleMint.expiresAt);
    expect(recovered).toBeGreaterThan(Date.now());

    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.setAlarm(base + 600_000);
    });
    const earlier: TicketMintRequest = {
      userId: 'shard-alarm-earlier',
      secret: crypto.randomUUID(),
      expiresAt: base + 60_000,
    };
    await stub.mint(earlier, { sharded: true });
    const pulledEarlier = await sweepAlarm(stub);
    assertSweepAlarm(pulledEarlier, earlier.expiresAt);
    expect(pulledEarlier).toBeLessThan(base + 600_000);

    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.setAlarm(base + 200_000);
    });
    const later: TicketMintRequest = {
      userId: 'shard-alarm-later',
      secret: crypto.randomUUID(),
      expiresAt: base + 400_000,
    };
    await stub.mint(later, { sharded: true });
    expect((await storageSnapshot(stub)).alarm).toBe(base + 200_000);
  });

  it('preserves a recently due alarm instead of postponing it', async () => {
    const stub = freshShard();
    const now = Date.now();
    const first: TicketMintRequest = {
      userId: 'shard-alarm-recent-first',
      secret: crypto.randomUUID(),
      expiresAt: now + 120_000,
    };
    await stub.mint(first, { sharded: true });
    const armed = await sweepAlarm(stub);
    expect(armed).toBeTypeOf('number');

    const second: TicketMintRequest = {
      userId: 'shard-alarm-recent-second',
      secret: crypto.randomUUID(),
      expiresAt: now + 300_000,
    };
    await runInDurableObject(stub, async (instance, state) => {
      const getAlarm = vi.spyOn(state.storage, 'getAlarm').mockResolvedValue(Date.now() - 1_000);
      const setAlarm = vi.spyOn(state.storage, 'setAlarm');
      try {
        await instance.mint(second, { sharded: true });
        expect(setAlarm).not.toHaveBeenCalled();
      } finally {
        setAlarm.mockRestore();
        getAlarm.mockRestore();
      }
    });
    expect(await sweepAlarm(stub)).toBe(armed);
  });

  it('coalesces concurrent cold-shard mints into one alarm read', async () => {
    const stub = freshShard();
    const expiresAt = Date.now() + 120_000;
    const tickets: TicketMintRequest[] = Array.from({ length: 8 }, (_, index) => ({
      userId: `shard-coalesce-${index}`,
      secret: crypto.randomUUID(),
      expiresAt,
    }));
    await runInDurableObject(stub, async (instance, state) => {
      const originalGetAlarm = state.storage.getAlarm.bind(state.storage);
      const originalPut = state.storage.put.bind(state.storage) as (
        key: unknown,
        value: unknown
      ) => Promise<unknown>;
      let getAlarmCalls = 0;
      let putCalls = 0;
      let markFirstReadStarted!: () => void;
      const firstReadStarted = new Promise<void>(resolve => {
        markFirstReadStarted = resolve;
      });
      let releaseFirstRead!: () => void;
      const firstReadGate = new Promise<void>(resolve => {
        releaseFirstRead = resolve;
      });
      let markAllPutsSettled!: () => void;
      const allPutsSettled = new Promise<void>(resolve => {
        markAllPutsSettled = resolve;
      });
      const getAlarm = vi.spyOn(state.storage, 'getAlarm').mockImplementation(async () => {
        getAlarmCalls += 1;
        if (getAlarmCalls === 1) {
          markFirstReadStarted();
          await firstReadGate;
        }
        return originalGetAlarm();
      });
      const put = vi.spyOn(state.storage, 'put').mockImplementation(((
        key: unknown,
        value: unknown
      ) => {
        const result = originalPut(key, value);
        putCalls += 1;
        if (putCalls === tickets.length) {
          void result.then(markAllPutsSettled, markAllPutsSettled);
        }
        return result;
      }) as unknown as typeof state.storage.put);
      try {
        const first = instance.mint(tickets[0]!, { sharded: true });
        await firstReadStarted;
        const rest = tickets.slice(1).map(ticket => instance.mint(ticket, { sharded: true }));
        await allPutsSettled;
        await new Promise(resolve => setTimeout(resolve, 0));
        releaseFirstRead();
        await Promise.all([first, ...rest]);
        expect(getAlarmCalls).toBe(1);
        expect(await originalGetAlarm()).toBeTypeOf('number');
        expect(await state.storage.get('_shard')).toBe(true);
        for (const ticket of tickets) {
          expect(await state.storage.get(await ticketStorageKey(ticket.secret))).toEqual(ticket);
        }
      } finally {
        put.mockRestore();
        getAlarm.mockRestore();
      }
    });
  });

  it('reuses a confirmed sweep alarm for covering mints and reads again for earlier or expired ones', async () => {
    const stub = freshShard();
    const base = Date.now();
    const first: TicketMintRequest = {
      userId: 'shard-cache-first',
      secret: crypto.randomUUID(),
      expiresAt: base + 120_000,
    };
    const later: TicketMintRequest = {
      userId: 'shard-cache-later',
      secret: crypto.randomUUID(),
      expiresAt: base + 300_000,
    };
    const earlier: TicketMintRequest = {
      userId: 'shard-cache-earlier',
      secret: crypto.randomUUID(),
      expiresAt: base + 30_000,
    };
    await runInDurableObject(stub, async (instance, state) => {
      const originalGetAlarm = state.storage.getAlarm.bind(state.storage);
      const originalNow = Date.now;
      let now = originalNow();
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
      const getAlarm = vi.spyOn(state.storage, 'getAlarm');
      const setAlarm = vi.spyOn(state.storage, 'setAlarm');
      try {
        await instance.mint(first, { sharded: true });
        expect(getAlarm).toHaveBeenCalledTimes(1);
        expect(setAlarm).toHaveBeenCalledTimes(1);
        const armed = await originalGetAlarm();

        await instance.mint(later, { sharded: true });
        expect(getAlarm).toHaveBeenCalledTimes(1);
        expect(setAlarm).toHaveBeenCalledTimes(1);
        expect(await originalGetAlarm()).toBe(armed);

        await instance.mint(earlier, { sharded: true });
        expect(getAlarm).toHaveBeenCalledTimes(2);
        expect(setAlarm).toHaveBeenCalledTimes(2);
        const earlierAlarm = await originalGetAlarm();
        expect(earlierAlarm).not.toBeNull();
        expect(armed).not.toBeNull();
        expect(earlierAlarm!).toBeLessThan(armed!);

        now += 10_001;
        await instance.mint(
          {
            userId: 'shard-cache-after-ttl',
            secret: crypto.randomUUID(),
            expiresAt: base + 300_000,
          },
          { sharded: true }
        );
        expect(getAlarm).toHaveBeenCalledTimes(3);
        expect(setAlarm).toHaveBeenCalledTimes(2);
        expect(await originalGetAlarm()).toBe(earlierAlarm);
      } finally {
        setAlarm.mockRestore();
        getAlarm.mockRestore();
        nowSpy.mockRestore();
      }
    });
  });

  it('rejects coalesced mints when alarm scheduling fails and retries on a later mint', async () => {
    const stub = freshShard();
    const expiresAt = Date.now() + 120_000;
    const tickets: TicketMintRequest[] = Array.from({ length: 3 }, (_, index) => ({
      userId: `shard-failure-${index}`,
      secret: crypto.randomUUID(),
      expiresAt,
    }));
    await runInDurableObject(stub, async (instance, state) => {
      const originalGetAlarm = state.storage.getAlarm.bind(state.storage);
      const originalPut = state.storage.put.bind(state.storage) as (
        key: unknown,
        value: unknown
      ) => Promise<unknown>;
      let getAlarmCalls = 0;
      let putCalls = 0;
      let markFirstReadStarted!: () => void;
      const firstReadStarted = new Promise<void>(resolve => {
        markFirstReadStarted = resolve;
      });
      let releaseFirstRead!: () => void;
      const firstReadGate = new Promise<void>(resolve => {
        releaseFirstRead = resolve;
      });
      let markAllPutsSettled!: () => void;
      const allPutsSettled = new Promise<void>(resolve => {
        markAllPutsSettled = resolve;
      });
      const getAlarm = vi.spyOn(state.storage, 'getAlarm').mockImplementation(async () => {
        getAlarmCalls += 1;
        if (getAlarmCalls === 1) {
          markFirstReadStarted();
          await firstReadGate;
          throw new Error('alarm read failed');
        }
        return originalGetAlarm();
      });
      const put = vi.spyOn(state.storage, 'put').mockImplementation(((
        key: unknown,
        value: unknown
      ) => {
        const result = originalPut(key, value);
        putCalls += 1;
        if (putCalls === 2) {
          void result.then(markAllPutsSettled, markAllPutsSettled);
        }
        return result;
      }) as unknown as typeof state.storage.put);
      try {
        const first = instance.mint(tickets[0]!, { sharded: true });
        await firstReadStarted;
        const second = instance.mint(tickets[1]!, { sharded: true });
        await allPutsSettled;
        await new Promise(resolve => setTimeout(resolve, 0));
        releaseFirstRead();
        const results = await Promise.allSettled([first, second]);
        for (const result of results) {
          expect(result.status).toBe('rejected');
          if (result.status === 'rejected') {
            expect(result.reason).toBeInstanceOf(Error);
            expect((result.reason as Error).message).toBe('alarm read failed');
          }
        }
        expect(getAlarmCalls).toBe(1);

        await instance.mint(tickets[2]!, { sharded: true });
        expect(getAlarmCalls).toBe(2);
        expect(await originalGetAlarm()).toBeTypeOf('number');
      } finally {
        put.mockRestore();
        getAlarm.mockRestore();
      }
    });
  });

  it('invalidates the confirmed sweep alarm when the alarm runs', async () => {
    const stub = freshShard();
    const base = Date.now();
    const first: TicketMintRequest = {
      userId: 'shard-alarm-entry-first',
      secret: crypto.randomUUID(),
      expiresAt: base + 120_000,
    };
    const second: TicketMintRequest = {
      userId: 'shard-alarm-entry-second',
      secret: crypto.randomUUID(),
      expiresAt: base + 300_000,
    };
    await runInDurableObject(stub, async (instance, state) => {
      const originalGetAlarm = state.storage.getAlarm.bind(state.storage);
      const getAlarm = vi.spyOn(state.storage, 'getAlarm');
      const setAlarm = vi.spyOn(state.storage, 'setAlarm');
      try {
        await instance.mint(first, { sharded: true });
        await instance.mint(second, { sharded: true });
        expect(getAlarm).toHaveBeenCalledTimes(1);
        const armed = await originalGetAlarm();

        await instance.alarm();
        expect(getAlarm).toHaveBeenCalledTimes(2);
        expect(setAlarm).toHaveBeenCalledTimes(1);

        await instance.mint(
          {
            userId: 'shard-alarm-entry-third',
            secret: crypto.randomUUID(),
            expiresAt: base + 400_000,
          },
          { sharded: true }
        );
        expect(getAlarm).toHaveBeenCalledTimes(3);
        expect(setAlarm).toHaveBeenCalledTimes(1);
        expect(await originalGetAlarm()).toBe(armed);
      } finally {
        setAlarm.mockRestore();
        getAlarm.mockRestore();
      }
    });
  });
});

describe('event-service legacy single-ticket Durable Object', () => {
  it('never initializes the shard expiry SQLite schema', async () => {
    const stub = freshUniqueTicket();
    const input: TicketMintRequest = {
      userId: 'legacy-no-sqlite',
      secret: crypto.randomUUID(),
      expiresAt: Date.now() + 30_000,
    };
    await stub.mint(input);
    await runInDurableObject(stub, async (_instance, state) => {
      const tables = [
        ...state.storage.sql.exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'connection_ticket_expiry%'"
        ),
      ];
      expect(tables).toEqual([]);
    });
  });

  it('dual-writes the legacy slot for rollback and burns it cleanly on a wrong secret', async () => {
    const stub = freshUniqueTicket();
    const expiresAt = Date.now() + 30_000;
    const input: TicketMintRequest = {
      userId: 'legacy-wrong-secret',
      deviceSessionId: crypto.randomUUID(),
      mintedAt: Date.now(),
      secret: crypto.randomUUID(),
      expiresAt,
    };
    await stub.mint(input);
    const key = await ticketStorageKey(input.secret);

    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.get('ticket')).toEqual(input);
      expect(await state.storage.get(key)).toEqual(input);
      expect(await state.storage.get('_shard')).toBeUndefined();
      expect(await state.storage.getAlarm()).toBe(expiresAt);
      expect([...(await state.storage.list()).keys()].sort()).toEqual([key, 'ticket'].sort());
      await state.storage.put('sentinel', 'deleteAll must remove this too');
    });

    await expect(stub.consume(`${input.secret}-forged`)).resolves.toBeNull();
    await expect(storageSnapshot(stub)).resolves.toEqual({
      keys: [],
      marker: undefined,
      legacy: undefined,
      alarm: null,
    });
  });

  it('returns a consumed legacy ticket and clears every key and alarm', async () => {
    const stub = freshUniqueTicket();
    const expiresAt = Date.now() + 30_000;
    const input: TicketMintRequest = {
      userId: 'legacy-consume',
      deviceSessionId: crypto.randomUUID(),
      mintedAt: Date.now(),
      secret: crypto.randomUUID(),
      expiresAt,
    };
    await stub.mint(input);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('sentinel', 'deleteAll must remove this too');
    });

    const consumed = await probeTransactions(stub, instance => instance.consume(input.secret));
    expect(consumed.value).toEqual({
      userId: input.userId,
      deviceSessionId: input.deviceSessionId,
      mintedAt: input.mintedAt,
    });
    expect(consumed.markerReads).toBe(1);
    expect(consumed.markerWrites).toBe(0);
    await expect(storageSnapshot(stub)).resolves.toEqual({
      keys: [],
      marker: undefined,
      legacy: undefined,
      alarm: null,
    });
  });

  it('returns a legacy ticket payload to at most one concurrent consumer', async () => {
    const stub = freshUniqueTicket();
    const input: TicketMintRequest = {
      userId: 'legacy-concurrent-consume',
      secret: crypto.randomUUID(),
      expiresAt: Date.now() + 30_000,
    };
    await stub.mint(input);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('sentinel', 'deleteAll must remove this too');
    });

    const results = await Promise.all([stub.consume(input.secret), stub.consume(input.secret)]);
    expect(results.filter(result => result !== null)).toEqual([
      { userId: 'legacy-concurrent-consume' },
    ]);
    expect(results.filter(result => result === null)).toHaveLength(1);
    await expect(storageSnapshot(stub)).resolves.toEqual({
      keys: [],
      marker: undefined,
      legacy: undefined,
      alarm: null,
    });
  });

  it('falls back to a valid keyed copy when the legacy slot is malformed', async () => {
    const stub = freshUniqueTicket();
    const input: TicketMintRequest = {
      userId: 'legacy-malformed-fallback',
      secret: crypto.randomUUID(),
      expiresAt: Date.now() + 30_000,
    };
    await stub.mint(input);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('ticket', { userId: 'malformed', secret: 42 });
    });

    await expect(stub.consume(input.secret)).resolves.toEqual({
      userId: 'legacy-malformed-fallback',
    });
    await expect(storageSnapshot(stub)).resolves.toEqual({
      keys: [],
      marker: undefined,
      legacy: undefined,
      alarm: null,
    });
  });

  it('redeems a keyed legacy ticket when the legacy slot is absent', async () => {
    const stub = freshUniqueTicket();
    const input: TicketMintRequest = {
      userId: 'legacy-keyed-fallback',
      secret: crypto.randomUUID(),
      expiresAt: Date.now() + 30_000,
    };
    await stub.mint(input);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.delete('ticket');
    });

    await expect(stub.consume(input.secret)).resolves.toEqual({
      userId: 'legacy-keyed-fallback',
    });
    await expect(storageSnapshot(stub)).resolves.toEqual({
      keys: [],
      marker: undefined,
      legacy: undefined,
      alarm: null,
    });
  });

  it('deletes legacy storage when the expiry alarm runs for an expired ticket', async () => {
    const stub = freshUniqueTicket();
    const input: TicketMintRequest = {
      userId: 'legacy-alarm-expired',
      secret: crypto.randomUUID(),
      expiresAt: Date.now() + 30_000,
    };
    await stub.mint(input);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('sentinel', 'deleteAll must remove this too');
      await state.storage.put('ticket', { ...input, expiresAt: Date.now() - 1 });
    });

    await expect(runDurableObjectAlarm(stub)).resolves.toBe(true);
    await expect(storageSnapshot(stub)).resolves.toEqual({
      keys: [],
      marker: undefined,
      legacy: undefined,
      alarm: null,
    });
  });

  it('reschedules an early legacy alarm for an unexpired ticket', async () => {
    const stub = freshUniqueTicket();
    const input: TicketMintRequest = {
      userId: 'legacy-early-alarm',
      secret: crypto.randomUUID(),
      expiresAt: Date.now() + 60_000,
    };
    await stub.mint(input);

    await expect(runDurableObjectAlarm(stub)).resolves.toBe(true);
    const snapshot = await storageSnapshot(stub);
    expect(snapshot.legacy).toEqual(input);
    expect(snapshot.alarm).toBe(input.expiresAt);
  });

  it('keeps an unexpired keyed ticket alive when the legacy slot is absent at alarm time', async () => {
    const stub = freshUniqueTicket();
    const input: TicketMintRequest = {
      userId: 'legacy-alarm-keyed',
      secret: crypto.randomUUID(),
      expiresAt: Date.now() + 60_000,
    };
    await stub.mint(input);
    const key = await ticketStorageKey(input.secret);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.delete('ticket');
    });

    await expect(runDurableObjectAlarm(stub)).resolves.toBe(true);
    const snapshot = await storageSnapshot(stub);
    expect(snapshot.marker).toBeUndefined();
    expect(snapshot.legacy).toBeUndefined();
    expect(snapshot.keys).toEqual([key]);
    assertSweepAlarm(await sweepAlarm(stub), input.expiresAt);

    await expect(stub.consume(input.secret)).resolves.toEqual({
      userId: 'legacy-alarm-keyed',
    });
    await expect(storageSnapshot(stub)).resolves.toEqual({
      keys: [],
      marker: undefined,
      legacy: undefined,
      alarm: null,
    });
  });
});
