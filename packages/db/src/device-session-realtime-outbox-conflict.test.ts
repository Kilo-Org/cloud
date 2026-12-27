/**
 * DB-less unit coverage for unique-conflict handling when a newer pending close
 * exists for the same `(receiver, kilo_user_id, coalesce(device_session_id))`
 * tuple. The partial unique index only covers pending rows, so retry and stale
 * reclaim must resolve conflicts instead of surfacing PostgreSQL 23505.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import type { LedgerDatabase } from './operation-ledger';
import {
  DEVICE_SESSION_REALTIME_CLOSE_STALE_SENDING_WINDOW_MS,
  markDeviceSessionRealtimeCloseRetryOrFailed,
  reclaimStaleDeviceSessionRealtimeCloses,
} from './device-session-realtime-outbox';
import type { DeviceSessionRealtimeCloseRow } from './schema';

type Operation = 'update' | 'delete';
type Call = { operation: Operation; where?: SQL; values?: unknown };
type Handler = (call: Call) => DeviceSessionRealtimeCloseRow[] | Error;

function createFakeDatabase(handlers: { update: Handler[]; delete?: Handler[] }) {
  const calls: Call[] = [];
  const counts: Record<Operation, number> = { update: 0, delete: 0 };
  const dialect = new PgDialect();

  const run = (operation: Operation, call: Call) => {
    const list = handlers[operation] ?? [];
    const handler = list[Math.min(counts[operation], list.length - 1)];
    counts[operation] += 1;
    calls.push(call);
    const result = handler?.(call) ?? [];
    return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
  };

  const makeChain = (operation: Operation) => {
    const call: Call = { operation };
    const chain = {
      set(values: unknown) {
        call.values = values;
        return chain;
      },
      where(where: SQL) {
        call.where = where;
        return chain;
      },
      returning() {
        return run(operation, call);
      },
    };
    return chain;
  };

  const db = {
    update: () => makeChain('update'),
    delete: () => makeChain('delete'),
  };

  return {
    db: db as unknown as LedgerDatabase,
    calls,
    sqlOf(call: Call) {
      if (!call.where) throw new Error('missing where clause');
      return dialect.sqlToQuery(call.where);
    },
  };
}

function uniqueViolation() {
  return new Error('duplicate key value violates unique constraint', {
    cause: Object.assign(new Error('duplicate key'), { code: '23505' }),
  });
}

function makeRow(
  overrides: Partial<DeviceSessionRealtimeCloseRow> = {}
): DeviceSessionRealtimeCloseRow {
  return {
    id: crypto.randomUUID(),
    kilo_user_id: 'test-user',
    device_session_id: null,
    receiver: 'session-ingest',
    status: 'sending',
    attempts: 0,
    next_attempt_at: null,
    claimed_at: '2026-01-01T00:00:00.000Z',
    last_error: null,
    created_at: '2026-01-01T00:00:00.000Z',
    delivered_at: null,
    ...overrides,
  };
}

describe('device-session realtime close unique conflicts', () => {
  it('deletes a superseded sending claim when retry hits a pending-row conflict', async () => {
    const row = makeRow();
    const claimedAt = row.claimed_at ?? '';
    const fake = createFakeDatabase({
      update: [() => uniqueViolation()],
      delete: [() => [row]],
    });

    const result = await markDeviceSessionRealtimeCloseRetryOrFailed(fake.db, {
      id: row.id,
      claimedAt,
      reason: 'network',
    });

    expect(result).toEqual({ outcome: 'retried', row });
    expect(fake.calls.map(call => call.operation)).toEqual(['update', 'delete']);
    const deleteQuery = fake.sqlOf(fake.calls[1]);
    expect(deleteQuery.sql).toContain('"device_session_realtime_closes"."id" = $1');
    expect(deleteQuery.sql).toContain('"device_session_realtime_closes"."status" = $2');
    expect(deleteQuery.sql).toContain('"device_session_realtime_closes"."claimed_at" = $3');
    expect(deleteQuery.params).toEqual([row.id, 'sending', claimedAt]);
  });

  it('keeps stale-claim fencing when the retry update matches nothing', async () => {
    const row = makeRow();
    const fake = createFakeDatabase({
      update: [() => []],
      delete: [() => [row]],
    });

    const result = await markDeviceSessionRealtimeCloseRetryOrFailed(fake.db, {
      id: row.id,
      claimedAt: '2000-01-01T00:00:00.000Z',
      reason: 'network',
    });

    expect(result).toBeNull();
    expect(fake.calls.map(call => call.operation)).toEqual(['update']);
  });

  it('returns null when a stale claim cannot be deleted after a conflict', async () => {
    const row = makeRow();
    const fake = createFakeDatabase({
      update: [() => uniqueViolation()],
      delete: [() => []],
    });

    const result = await markDeviceSessionRealtimeCloseRetryOrFailed(fake.db, {
      id: row.id,
      claimedAt: '2000-01-01T00:00:00.000Z',
      reason: 'network',
    });

    expect(result).toBeNull();
    expect(fake.calls.map(call => call.operation)).toEqual(['update', 'delete']);
  });

  it('retries stale reclaim on a concurrent unique conflict and prunes stale duplicates', async () => {
    const winner = makeRow({ id: crypto.randomUUID(), created_at: '2026-01-02T00:00:00.000Z' });
    const loser = makeRow({ id: crypto.randomUUID(), created_at: '2026-01-01T00:00:00.000Z' });
    const fake = createFakeDatabase({
      update: [() => uniqueViolation(), () => [winner]],
      delete: [() => [loser]],
    });

    const result = await reclaimStaleDeviceSessionRealtimeCloses(fake.db);

    expect(result).toEqual([winner]);
    expect(fake.calls.map(call => call.operation)).toEqual(['update', 'update', 'delete']);

    const updateQuery = fake.sqlOf(fake.calls[0]);
    expect(updateQuery.sql).toContain('row_number() OVER');
    expect(updateQuery.sql).toContain(
      'ORDER BY "device_session_realtime_closes"."created_at" DESC'
    );
    expect(updateQuery.sql).toContain('"device_session_realtime_closes"."id" DESC');
    expect(updateQuery.sql).toContain(`"device_session_realtime_closes"."status" = 'sending'`);
    expect(updateQuery.sql).toContain(
      `"device_session_realtime_closes"."claimed_at" <= now() - ($1 * interval '1 millisecond')`
    );
    expect(updateQuery.sql).toContain("pending.status = 'pending'");
    expect(updateQuery.params).toEqual([
      DEVICE_SESSION_REALTIME_CLOSE_STALE_SENDING_WINDOW_MS,
      DEVICE_SESSION_REALTIME_CLOSE_STALE_SENDING_WINDOW_MS,
    ]);

    const deleteQuery = fake.sqlOf(fake.calls[2]);
    expect(deleteQuery.sql).toContain('"device_session_realtime_closes"."status" = \'sending\'');
    expect(deleteQuery.sql).toContain('EXISTS');
    expect(deleteQuery.sql).toContain("pending.status = 'pending'");
  });

  it('fences the outer reclaim update to stale sending rows', async () => {
    const winner = makeRow({ id: crypto.randomUUID(), created_at: '2026-01-02T00:00:00.000Z' });
    const fake = createFakeDatabase({
      update: [() => [winner]],
      delete: [() => []],
    });

    await reclaimStaleDeviceSessionRealtimeCloses(fake.db);

    const updateQuery = fake.sqlOf(fake.calls[0]);
    const statusFences = updateQuery.sql.match(
      /"device_session_realtime_closes"\."status" = 'sending'/g
    );
    const claimedAtFences = updateQuery.sql.match(
      /"device_session_realtime_closes"\."claimed_at" <= now\(\) - \(\$\d+ \* interval '1 millisecond'\)/g
    );
    expect(statusFences).toHaveLength(2);
    expect(claimedAtFences).toHaveLength(2);
    expect(updateQuery.params).toEqual([
      DEVICE_SESSION_REALTIME_CLOSE_STALE_SENDING_WINDOW_MS,
      DEVICE_SESSION_REALTIME_CLOSE_STALE_SENDING_WINDOW_MS,
    ]);
  });

  it('prunes stale sending rows when a pending row already exists', async () => {
    const superseded = makeRow();
    const fake = createFakeDatabase({
      update: [() => []],
      delete: [() => [superseded]],
    });

    const result = await reclaimStaleDeviceSessionRealtimeCloses(fake.db);

    expect(result).toEqual([]);
    expect(fake.calls.map(call => call.operation)).toEqual(['update', 'delete']);
  });

  it('bounds stale reclaim conflict retries and rethrows non-unique errors', async () => {
    const conflicting = createFakeDatabase({
      update: [() => uniqueViolation()],
    });
    await expect(reclaimStaleDeviceSessionRealtimeCloses(conflicting.db)).rejects.toThrow(
      'duplicate key value violates unique constraint'
    );
    expect(conflicting.calls.length).toBeGreaterThan(1);
    expect(conflicting.calls.every(call => call.operation === 'update')).toBe(true);

    const broken = new Error('connection terminated');
    const nonUnique = createFakeDatabase({
      update: [() => broken],
    });
    await expect(reclaimStaleDeviceSessionRealtimeCloses(nonUnique.db)).rejects.toBe(broken);
    expect(nonUnique.calls).toHaveLength(1);
  });
});
