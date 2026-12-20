import { describe, expect, it, jest } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { getTableName } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import {
  markOutboxDeliveredBatch,
  markOutboxRetryBatch,
  OUTBOX_INITIAL_RETRY_BACKOFF_MS,
  OUTBOX_MAX_ATTEMPTS,
  OUTBOX_MAX_RETRY_BACKOFF_MS,
} from './analytics-outbox';
import type { LedgerDatabase } from './operation-ledger';
import { analytics_event_outbox, type AnalyticsEventOutboxRow } from './schema';

const dialect = new PgDialect();

type CapturedUpdate = {
  table: unknown;
  values: Record<string, unknown>;
  from?: SQL;
  where?: SQL;
  returning: boolean;
};

function makeFakeDatabase(rows: AnalyticsEventOutboxRow[]) {
  const captured: CapturedUpdate = { table: null, values: {}, returning: false };
  const update = jest.fn((table: unknown) => {
    captured.table = table;
    return {
      set(values: Record<string, unknown>) {
        captured.values = values;
        return {
          from(from: SQL) {
            captured.from = from;
            return {
              where(where: unknown) {
                captured.where = where as SQL;
                return {
                  async returning() {
                    captured.returning = true;
                    return rows;
                  },
                };
              },
            };
          },
        };
      },
    };
  });
  return { database: { update } as unknown as LedgerDatabase, update, captured };
}

function makeRow(overrides: Partial<AnalyticsEventOutboxRow> = {}): AnalyticsEventOutboxRow {
  return {
    id: 'id-1',
    event_uuid: 'uuid-1',
    event_name: 'session_create_settled',
    distinct_id: 'user@example.com',
    properties: { source: 'server' },
    status: 'sending',
    attempts: 0,
    next_attempt_at: null,
    claimed_at: '2026-01-01T00:00:00.000Z',
    created_at: '2026-01-01T00:00:00.000Z',
    delivered_at: null,
    last_error: null,
    ...overrides,
  };
}

function compile(fragment: SQL) {
  return dialect.sqlToQuery(fragment);
}

describe('analytics outbox batch marks', () => {
  it('short-circuits without issuing a query for empty delivered and retry batches', async () => {
    const delivered = makeFakeDatabase([]);
    await expect(markOutboxDeliveredBatch(delivered.database, [])).resolves.toEqual([]);
    expect(delivered.update).not.toHaveBeenCalled();

    const retry = makeFakeDatabase([]);
    await expect(markOutboxRetryBatch(retry.database, [])).resolves.toEqual([]);
    expect(retry.update).not.toHaveBeenCalled();
  });

  it('issues one claim-fenced unnest UPDATE for a delivered batch', async () => {
    const input = [
      { eventId: 'id-1', claimedAt: '2026-01-01T00:00:00.000Z' },
      { eventId: 'id-2', claimedAt: '2026-01-01T00:00:01.000Z' },
    ];
    const rows = [makeRow({ status: 'delivered' })];
    const { database, update, captured } = makeFakeDatabase(rows);

    const result = await markOutboxDeliveredBatch(database, input);

    expect(result).toBe(rows);
    expect(update).toHaveBeenCalledTimes(1);
    expect(getTableName(captured.table as typeof analytics_event_outbox)).toBe(
      'analytics_event_outbox'
    );
    expect(captured.returning).toBe(true);
    expect(captured.values).toMatchObject({
      status: 'delivered',
      next_attempt_at: null,
      claimed_at: null,
    });

    const from = compile(captured.from as SQL);
    expect(from.sql).toContain('unnest(');
    expect(from.sql).toContain('::uuid[]');
    expect(from.sql).toContain('::timestamptz[]');
    expect(from.sql).toContain('as claim(id, claimed_at)');
    expect(from.params).toEqual([
      input.map(item => item.eventId),
      input.map(item => item.claimedAt),
    ]);

    const where = compile(captured.where as SQL);
    expect(where.sql).toContain('"analytics_event_outbox"."status" = $1');
    expect(where.sql).toContain('"analytics_event_outbox"."id" = claim.id');
    expect(where.sql).toContain('"analytics_event_outbox"."claimed_at" = claim.claimed_at');
    expect(where.params).toEqual(['sending']);
  });

  it('issues one claim-fenced unnest UPDATE preserving retry backoff and terminal failure', async () => {
    const input = [
      { eventId: 'id-1', claimedAt: '2026-01-01T00:00:00.000Z', error: 'posthog 500' },
      { eventId: 'id-2', claimedAt: '2026-01-01T00:00:01.000Z' },
    ];
    const retriedRow = makeRow({ id: 'id-1', attempts: 1, status: 'pending' });
    const failedRow = makeRow({ id: 'id-2', attempts: OUTBOX_MAX_ATTEMPTS, status: 'failed' });
    const { database, update, captured } = makeFakeDatabase([failedRow, retriedRow]);

    const results = await markOutboxRetryBatch(database, input);

    expect(update).toHaveBeenCalledTimes(1);
    expect(results).toEqual([
      { outcome: 'failed', row: failedRow },
      { outcome: 'retried', row: retriedRow },
    ]);
    expect(captured.values.attempts).toBeDefined();
    expect(captured.values.claimed_at).toBeNull();

    const lastError = compile(captured.values.last_error as SQL);
    expect(lastError.sql).toBe('claim.error_message');

    const status = compile(captured.values.status as SQL);
    expect(status.sql).toContain('attempts');
    expect(status.sql).toContain("then 'failed' else 'pending'");
    expect(status.params).toContain(OUTBOX_MAX_ATTEMPTS);

    const nextAttempt = compile(captured.values.next_attempt_at as SQL);
    expect(nextAttempt.sql).toContain('pow(2.0');
    expect(nextAttempt.params).toContain(OUTBOX_INITIAL_RETRY_BACKOFF_MS);
    expect(nextAttempt.params).toContain(OUTBOX_MAX_RETRY_BACKOFF_MS);

    const from = compile(captured.from as SQL);
    expect(from.sql).toContain('unnest(');
    expect(from.sql).toContain('::uuid[]');
    expect(from.sql).toContain('::timestamptz[]');
    expect(from.sql).toContain('::text[]');
    expect(from.sql).toContain('as claim(id, claimed_at, error_message)');
    expect(from.params).toEqual([
      ['id-1', 'id-2'],
      ['2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z'],
      ['posthog 500', null],
    ]);

    const where = compile(captured.where as SQL);
    expect(where.sql).toContain('"analytics_event_outbox"."status" = $1');
    expect(where.sql).toContain('"analytics_event_outbox"."id" = claim.id');
    expect(where.sql).toContain('"analytics_event_outbox"."claimed_at" = claim.claimed_at');
    expect(where.params).toEqual(['sending']);
  });
});
