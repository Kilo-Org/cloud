import { env, reset, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  STREAM_TICKET_NONCE_ALARM_GRACE_MS,
  STREAM_TICKET_NONCE_LEGACY_ROLLOUT_WINDOW_MS,
  type StreamTicketNonceDO,
  streamTicketNonceShardName,
} from '../../src/persistence/StreamTicketNonceDO.js';

type Namespace = DurableObjectNamespace<StreamTicketNonceDO>;
const namespace = (env as unknown as { STREAM_TICKET_NONCE_DO: Namespace }).STREAM_TICKET_NONCE_DO;

function stubFor(nonce: string) {
  return namespace.get(namespace.idFromName(streamTicketNonceShardName(nonce)));
}

function rows(storage: DurableObjectStorage, nonce?: string): Record<string, unknown>[] {
  const cursor =
    nonce === undefined
      ? storage.sql.exec<Record<string, unknown>>(
          'SELECT nonce, purge_at_ms FROM stream_ticket_nonces'
        )
      : storage.sql.exec<Record<string, unknown>>(
          'SELECT nonce, purge_at_ms FROM stream_ticket_nonces WHERE nonce = ?',
          nonce
        );
  return [...cursor].map(row => ({ ...row }));
}

describe('StreamTicketNonceDO SQLite shards', () => {
  beforeEach(async () => {
    await reset();
  });

  it('consumes a nonce once and rejects replays', async () => {
    const nonce = crypto.randomUUID();
    const expiresAt = Date.now() + 60_000;
    const stub = stubFor(nonce);
    const result = await stub.consume(nonce, expiresAt);

    expect(result.consumed).toBe(true);
    expect(result.legacyRolloutDeadlineMs).toBeGreaterThan(
      Date.now() + STREAM_TICKET_NONCE_LEGACY_ROLLOUT_WINDOW_MS
    );
    expect((await stub.consume(nonce, expiresAt)).consumed).toBe(false);

    await runInDurableObject(stub, async (_instance, state) => {
      expect(rows(state.storage, nonce)).toEqual([
        { nonce, purge_at_ms: expiresAt + STREAM_TICKET_NONCE_ALARM_GRACE_MS },
      ]);
      expect(await state.storage.get('used')).toBeUndefined();
    });
  });

  it('keeps nonces on the same shard independent', async () => {
    const first = 'nonce-first';
    let second: string | undefined;
    for (let index = 0; index < 10_000; index += 1) {
      const candidate = `nonce-${index}`;
      if (streamTicketNonceShardName(candidate) === streamTicketNonceShardName(first)) {
        second = candidate;
        break;
      }
    }
    expect(second).toBeDefined();
    const expiresAt = Date.now() + 60_000;
    const stub = stubFor(first);

    expect((await stub.consume(first, expiresAt)).consumed).toBe(true);
    expect((await stub.consume(second!, expiresAt)).consumed).toBe(true);
    expect((await stub.consume(first, expiresAt)).consumed).toBe(false);
    expect((await stub.consume(second!, expiresAt)).consumed).toBe(false);
  });

  it('sweeps expired rows on alarm and clears the alarm when empty', async () => {
    const nonce = crypto.randomUUID();
    const expiresAt = Date.now() + 60_000;
    const stub = stubFor(nonce);

    expect((await stub.consume(nonce, expiresAt)).consumed).toBe(true);
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.getAlarm()).toBe(expiresAt + STREAM_TICKET_NONCE_ALARM_GRACE_MS);
      state.storage.sql.exec(
        'UPDATE stream_ticket_nonces SET purge_at_ms = ? WHERE nonce = ?',
        Date.now() - 1,
        nonce
      );
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    await runInDurableObject(stub, async (_instance, state) => {
      expect(rows(state.storage)).toEqual([]);
      expect(await state.storage.getAlarm()).toBeNull();
      // The migrated schema survives a warm sweep.
      const tables = [
        ...state.storage.sql.exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'stream_ticket_nonces'"
        ),
      ];
      expect(tables).toHaveLength(1);
    });
  });

  it('claims and erases legacy per-nonce KV state without creating SQLite tables', async () => {
    const nonce = crypto.randomUUID();
    const stub = namespace.get(namespace.idFromName(nonce));
    const legacyStub = stub as unknown as {
      consume(expiresAtMs: number): Promise<boolean>;
    };
    const expiresAt = Date.now() + 60_000;

    expect(await legacyStub.consume(expiresAt)).toBe(true);
    expect(await legacyStub.consume(expiresAt)).toBe(false);
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.get('used')).toBeDefined();
      expect(await state.storage.getAlarm()).toBe(expiresAt + STREAM_TICKET_NONCE_ALARM_GRACE_MS);
      const tables = [
        ...state.storage.sql.exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'stream_ticket_nonces'"
        ),
      ];
      expect(tables).toHaveLength(0);
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.get('used')).toBeUndefined();
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });
});
