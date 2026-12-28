import { describe, expect, it } from '@jest/globals';
import type { jest as JestGlobal } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type * as OutboxRetentionModule from './outbox-retention';

declare const jest: typeof JestGlobal;
type OutboxRetention = typeof OutboxRetentionModule;

// Give the outbox a policy cap and stale window distinct from the shared defaults, so omitting
// either constant from the call changes the generated SQL and fails these tests.
jest.mock('./outbox-retention', () => {
  const actual = jest.requireActual<OutboxRetention>('./outbox-retention');
  return {
    ...actual,
    DEFAULT_OUTBOX_MAX_ATTEMPTS: actual.DEFAULT_OUTBOX_MAX_ATTEMPTS + 1,
    DEFAULT_OUTBOX_STALE_SENDING_WINDOW_MS: actual.DEFAULT_OUTBOX_STALE_SENDING_WINDOW_MS + 1,
  };
});

import {
  BOUNCER_USAGE_EVENT_OUTBOX_INITIAL_RETRY_BACKOFF_MS,
  BOUNCER_USAGE_EVENT_OUTBOX_MAX_ATTEMPTS,
  BOUNCER_USAGE_EVENT_OUTBOX_MAX_RETRY_BACKOFF_MS,
  BOUNCER_USAGE_EVENT_OUTBOX_STALE_SENDING_WINDOW_MS,
  type BouncerUsageEventOutboxDatabase,
  markBouncerUsageEventRetry,
  reclaimStaleBouncerUsageEvents,
} from './bouncer-usage-event-outbox';

describe('markBouncerUsageEventRetry', () => {
  it('wires the exported attempt cap and backoff constants into the retry update', async () => {
    const actualDefault =
      jest.requireActual<OutboxRetention>('./outbox-retention').DEFAULT_OUTBOX_MAX_ATTEMPTS;
    expect(BOUNCER_USAGE_EVENT_OUTBOX_MAX_ATTEMPTS).not.toBe(actualDefault);
    const dialect = new PgDialect();
    const claimedAt = '2026-01-01T00:00:00.000Z';
    const row = {
      id: 'usage-outbox-1',
      status: 'failed',
      attempts: BOUNCER_USAGE_EVENT_OUTBOX_MAX_ATTEMPTS,
      claimed_at: claimedAt,
    };
    const recorded: { setValues?: Record<string, unknown>; fenceSql: string } = { fenceSql: '' };
    const db = {
      update: () => ({
        set: (values: Record<string, unknown>) => {
          recorded.setValues = values;
          return {
            where: (condition: SQL) => {
              recorded.fenceSql = dialect.sqlToQuery(condition).sql;
              return { returning: () => Promise.resolve([row]) };
            },
          };
        },
      }),
    } as unknown as BouncerUsageEventOutboxDatabase;

    const result = await markBouncerUsageEventRetry(db, { id: row.id, claimedAt });

    expect(result).toEqual({ outcome: 'failed', row });
    expect(recorded.fenceSql).toMatch(/"bouncer_usage_event_outbox"\."status" = \$\d+/);
    const setValues = recorded.setValues;
    if (!setValues) throw new Error('expected retry update values');
    expect(dialect.sqlToQuery(setValues.status as SQL).params).toContain(
      BOUNCER_USAGE_EVENT_OUTBOX_MAX_ATTEMPTS
    );
    expect(dialect.sqlToQuery(setValues.next_attempt_at as SQL).params).toEqual([
      BOUNCER_USAGE_EVENT_OUTBOX_MAX_ATTEMPTS,
      BOUNCER_USAGE_EVENT_OUTBOX_INITIAL_RETRY_BACKOFF_MS,
      BOUNCER_USAGE_EVENT_OUTBOX_MAX_RETRY_BACKOFF_MS,
    ]);
  });
});

describe('reclaimStaleBouncerUsageEvents', () => {
  it('reclaims with the database-clock stale predicate, ordering, and limit', async () => {
    const actualDefaultWindow =
      jest.requireActual<OutboxRetention>(
        './outbox-retention'
      ).DEFAULT_OUTBOX_STALE_SENDING_WINDOW_MS;
    expect(BOUNCER_USAGE_EVENT_OUTBOX_STALE_SENDING_WINDOW_MS).not.toBe(actualDefaultWindow);
    const dialect = new PgDialect();
    const limit = 7;
    const rows = [
      {
        id: 'usage-outbox-1',
        status: 'pending',
        claimed_at: null,
      },
    ];
    const recorded: {
      setValues?: Record<string, unknown>;
      whereSql?: string;
      whereParams?: unknown[];
    } = {};
    const db = {
      update: () => ({
        set: (values: Record<string, unknown>) => {
          recorded.setValues = values;
          return {
            where: (condition: SQL) => {
              const compiled = dialect.sqlToQuery(condition);
              recorded.whereSql = compiled.sql;
              recorded.whereParams = compiled.params;
              return { returning: () => Promise.resolve(rows) };
            },
          };
        },
      }),
    } as unknown as BouncerUsageEventOutboxDatabase;

    const result = await reclaimStaleBouncerUsageEvents(db, limit);

    expect(result).toEqual(rows);
    expect(recorded.setValues).toEqual({ status: 'pending', claimed_at: null });
    const whereSql = recorded.whereSql;
    const whereParams = recorded.whereParams;
    if (!whereSql || !whereParams) throw new Error('expected reclaim update predicate');
    expect(whereSql).toContain(`"bouncer_usage_event_outbox"."status" = 'sending'`);
    expect(whereSql).toContain(
      `"bouncer_usage_event_outbox"."claimed_at" <= now() - ($1 * interval '1 millisecond')`
    );
    expect(whereSql).toContain(
      `ORDER BY "bouncer_usage_event_outbox"."claimed_at" ASC, "bouncer_usage_event_outbox"."id" ASC`
    );
    expect(whereSql).toContain('LIMIT $2');
    expect(whereSql).toContain('FOR UPDATE SKIP LOCKED');
    expect(whereParams).toEqual([BOUNCER_USAGE_EVENT_OUTBOX_STALE_SENDING_WINDOW_MS, limit]);
    expect(whereParams.some(param => param instanceof Date)).toBe(false);
    expect(
      whereParams.some(
        param => typeof param === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(param)
      )
    ).toBe(false);
  });
});
