import { describe, expect, it } from '@jest/globals';
import type { jest as JestGlobal } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type * as OutboxRetentionModule from './outbox-retention';

declare const jest: typeof JestGlobal;
type OutboxRetention = typeof OutboxRetentionModule;

// Give the outbox a policy cap distinct from the retry helper's own default fallback, so omitting
// `maxAttempts` from the call changes the generated SQL and fails this test.
jest.mock('./outbox-retention', () => {
  const actual = jest.requireActual<OutboxRetention>('./outbox-retention');
  return { ...actual, DEFAULT_OUTBOX_MAX_ATTEMPTS: actual.DEFAULT_OUTBOX_MAX_ATTEMPTS + 1 };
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
  it('reclaims stale sending rows using the database-clock interval predicate', async () => {
    const dialect = new PgDialect();
    const rows = [
      {
        id: '00000000-0000-4000-8000-000000000001',
        status: 'pending',
        claimed_at: null,
      },
    ];
    const recorded: {
      setValues?: Record<string, unknown>;
      whereSql: string;
      whereParams: unknown[];
      returningCalls: number;
    } = { whereSql: '', whereParams: [], returningCalls: 0 };
    const db = {
      update: () => ({
        set: (values: Record<string, unknown>) => {
          recorded.setValues = values;
          return {
            where: (condition: SQL) => {
              const query = dialect.sqlToQuery(condition);
              recorded.whereSql = query.sql;
              recorded.whereParams = query.params;
              return {
                returning: () => {
                  recorded.returningCalls++;
                  return Promise.resolve(rows);
                },
              };
            },
          };
        },
      }),
    } as unknown as BouncerUsageEventOutboxDatabase;

    const limit = 25;
    const result = await reclaimStaleBouncerUsageEvents(db, limit);

    expect(result).toEqual(rows);
    expect(recorded.returningCalls).toBe(1);
    expect(recorded.setValues).toEqual({ status: 'pending', claimed_at: null });
    expect(recorded.whereSql).toContain(`"bouncer_usage_event_outbox"."status" = 'sending'`);
    expect(recorded.whereSql).toMatch(
      /"bouncer_usage_event_outbox"\."claimed_at" <= now\(\) - \(\$\d+ \* interval '1 millisecond'\)/
    );
    expect(recorded.whereSql).toMatch(
      /ORDER BY "bouncer_usage_event_outbox"\."claimed_at" ASC, "bouncer_usage_event_outbox"\."id" ASC/
    );
    expect(recorded.whereSql).toMatch(/LIMIT \$\d+/);
    expect(recorded.whereSql).toContain('FOR UPDATE SKIP LOCKED');
    expect(recorded.whereParams).toEqual([
      BOUNCER_USAGE_EVENT_OUTBOX_STALE_SENDING_WINDOW_MS,
      limit,
    ]);
    expect(recorded.whereParams).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/)])
    );
  });
});
