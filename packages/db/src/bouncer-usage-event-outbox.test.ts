import { describe, expect, it } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

import {
  BOUNCER_USAGE_EVENT_OUTBOX_INITIAL_RETRY_BACKOFF_MS,
  BOUNCER_USAGE_EVENT_OUTBOX_MAX_ATTEMPTS,
  BOUNCER_USAGE_EVENT_OUTBOX_MAX_RETRY_BACKOFF_MS,
  type BouncerUsageEventOutboxDatabase,
  markBouncerUsageEventRetry,
} from './bouncer-usage-event-outbox';

describe('markBouncerUsageEventRetry', () => {
  it('wires the exported attempt cap and backoff constants into the retry update', async () => {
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
