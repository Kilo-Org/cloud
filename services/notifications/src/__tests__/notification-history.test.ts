import { createExecutionContext } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getTableName, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import {
  NOTIFICATION_HISTORY_PRUNE_MAX_BATCHES,
  pruneNotificationHistory,
} from '../lib/notification-history-prune';
import { recordNotificationHistory } from '../lib/notification-history';
import { NotificationsService } from '../index';
import * as dbClient from '@kilocode/db/client';
import type { WorkerDb } from '@kilocode/db/client';
import type { DispatchPushInput } from '@kilocode/notifications';

/**
 * Prune fake: it answers the single statement the job issues — a bounded
 * delete that joins the oldest expired ids and reports how many ids it
 * selected alongside how many it actually removed.
 */
function fakePruneDb(pages: { selected: number; removed: number }[]) {
  const queries: SQL[] = [];
  const execute = vi.fn(async (query: SQL) => {
    const page = pages[queries.length] ?? { selected: 0, removed: 0 };
    queries.push(query);
    return { rows: [page] };
  });
  return { db: { execute } as unknown as WorkerDb, queries, execute };
}

describe('pruneNotificationHistory', () => {
  it('stops as soon as a batch selects fewer rows than the batch size', async () => {
    const { db, queries, execute } = fakePruneDb([
      { selected: 1000, removed: 1000 },
      { selected: 5, removed: 5 },
    ]);

    const result = await pruneNotificationHistory(db, Date.UTC(2026, 0, 1));

    expect(result).toEqual({ deleted: 1005, hasMore: false });
    expect(queries).toHaveLength(2);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('keeps draining when a concurrent delete removes part of a selected batch', async () => {
    const { db, queries } = fakePruneDb([
      { selected: 1000, removed: 400 },
      { selected: 10, removed: 10 },
    ]);

    const result = await pruneNotificationHistory(db, Date.UTC(2026, 0, 1));

    expect(result).toEqual({ deleted: 410, hasMore: false });
    expect(queries).toHaveLength(2);
  });

  it('reports unfinished work when the batch cap is reached', async () => {
    const fullPages = Array.from({ length: NOTIFICATION_HISTORY_PRUNE_MAX_BATCHES }, () => ({
      selected: 1000,
      removed: 1000,
    }));
    const { db, queries, execute } = fakePruneDb(fullPages);

    const result = await pruneNotificationHistory(db, Date.UTC(2026, 0, 1));

    expect(result).toEqual({
      deleted: NOTIFICATION_HISTORY_PRUNE_MAX_BATCHES * 1000,
      hasMore: true,
    });
    expect(queries).toHaveLength(NOTIFICATION_HISTORY_PRUNE_MAX_BATCHES);
    expect(execute).toHaveBeenCalledTimes(NOTIFICATION_HISTORY_PRUNE_MAX_BATCHES);
  });

  it('does nothing when no row is past the retention window', async () => {
    const { db, queries, execute } = fakePruneDb([{ selected: 0, removed: 0 }]);

    const result = await pruneNotificationHistory(db, Date.UTC(2026, 0, 1));

    expect(result).toEqual({ deleted: 0, hasMore: false });
    expect(queries).toHaveLength(1);
    // One bounded delete statement selects zero rows, then the loop stops.
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('joins the bounded batch instead of an unindexable id subquery', async () => {
    const { db, queries } = fakePruneDb([{ selected: 0, removed: 0 }]);

    await pruneNotificationHistory(db, Date.UTC(2026, 0, 1));

    const query = new PgDialect().sqlToQuery(queries[0]!);
    expect(query.sql).toContain('WITH batch AS MATERIALIZED');
    expect(query.sql).toContain(
      'ORDER BY "user_notification_history"."created_at", "user_notification_history"."id"'
    );
    expect(query.sql).toContain('DELETE FROM');
    expect(query.sql).toContain('USING batch');
    expect(query.sql).toContain('WHERE history.id = batch.id');
    expect(query.sql).not.toMatch(/IN\s*\(\s*SELECT/i);
    expect(query.params).toContain(1000);
    expect(query.params).toContain(
      new Date(Date.UTC(2026, 0, 1) - 90 * 24 * 60 * 60 * 1000).toISOString()
    );
  });
});

describe('NotificationsService.scheduled', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('prunes notification history regardless of the cron expression', async () => {
    const { db, execute } = fakePruneDb([{ selected: 0, removed: 0 }]);
    vi.spyOn(dbClient, 'getWorkerDb').mockReturnValue(db);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const service = new NotificationsService(createExecutionContext(), {
      WORKER_ENV: 'production',
      HYPERDRIVE: { connectionString: 'postgres://test' },
    } as never);

    await service.scheduled({ cron: '0 4 * * *' } as ScheduledController);

    expect(execute).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith('notification_history_prune_complete', {
      deleted: 0,
      hasMore: false,
    });
  });
});

function fakeHistoryDb(options: { throwOnInsert?: Error } = {}) {
  const inserts: { table: string; row: Record<string, unknown>; onConflict?: unknown }[] = [];
  const db = {
    insert: (table: Parameters<typeof getTableName>[0]) => ({
      values: (row: Record<string, unknown>) => ({
        onConflictDoNothing: async (conflict: unknown) => {
          if (options.throwOnInsert) throw options.throwOnInsert;
          inserts.push({ table: getTableName(table), row, onConflict: conflict });
        },
      }),
    }),
  };
  return { db: db as unknown as WorkerDb, inserts };
}

const dispatchInput = (over: Partial<DispatchPushInput> = {}): DispatchPushInput => ({
  userId: 'user-1',
  presenceContext: null,
  idempotencyKey: 'history-key',
  badge: null,
  push: {
    title: 'Fallback',
    body: 'Fallback body',
    data: { type: 'low_balance', organizationId: 'org-1' },
    i18nKey: 'balance.low',
    i18nParams: { threshold: '5' },
  },
  ...over,
});

describe('recordNotificationHistory', () => {
  it('writes the row with the category and the content the push carried', async () => {
    const { db, inserts } = fakeHistoryDb();
    const now = Date.UTC(2026, 0, 2, 3, 30);

    const result = await recordNotificationHistory(db, dispatchInput(), now);

    expect(result).toBe('recorded');
    expect(inserts).toHaveLength(1);
    expect(inserts[0]?.table).toBe('user_notification_history');
    expect(inserts[0]?.row).toEqual({
      user_id: 'user-1',
      category: 'balanceAlerts',
      push_type: 'low_balance',
      payload: { type: 'low_balance', organizationId: 'org-1' },
      i18n_key: 'balance.low',
      i18n_params: { threshold: '5' },
      fallback_title: 'Fallback',
      fallback_body: 'Fallback body',
      idempotency_key: 'history-key',
      dedupe_bucket: Math.floor(now / 3_600_000),
    });
    // The conflict target is the dispatch instance, so a retry cannot add a row.
    expect(inserts[0]?.onConflict).toBeDefined();
  });

  it('gives a later dispatch of the same key its own row identity', async () => {
    const { db, inserts } = fakeHistoryDb();
    const withinTheHour = Date.UTC(2026, 0, 2, 3, 5);
    const laterCrossing = Date.UTC(2026, 0, 2, 5, 5);

    await recordNotificationHistory(db, dispatchInput(), withinTheHour);
    await recordNotificationHistory(db, dispatchInput(), laterCrossing);

    // Same dispatch key, different acceptance hour: the unique index treats the
    // two as distinct dispatch instances, so the later crossing is not dropped.
    expect(inserts.map(insert => insert.row.dedupe_bucket)).toEqual([
      Math.floor(withinTheHour / 3_600_000),
      Math.floor(laterCrossing / 3_600_000),
    ]);
  });

  it('skips a kind with no message list without touching the database', async () => {
    const { db, inserts } = fakeHistoryDb();

    const result = await recordNotificationHistory(
      db,
      dispatchInput({
        push: {
          title: 'T',
          body: 'B',
          data: {
            type: 'active_agents_glanceable',
            status: 'running',
            running: 1,
            needsInput: 0,
            needsApproval: 0,
            idle: 0,
            updatedAt: '2026-11-16T00:00:00.000Z',
          },
        },
      })
    );

    expect(result).toBe('skipped');
    expect(inserts).toHaveLength(0);
  });

  it('reports a failed write without logging row content', async () => {
    const { db } = fakeHistoryDb({
      throwOnInsert: new Error('insert failed: Private conversation private_key'),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = await recordNotificationHistory(db, dispatchInput());

    expect(result).toBe('failed');
    expect(warn).toHaveBeenCalledTimes(1);
    const [message, context] = warn.mock.calls[0] ?? [];
    expect(message).toBe('notification_history_write_failed');
    expect(context).toEqual({ pushType: 'low_balance', errorName: 'Error' });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('Private conversation');
    warn.mockRestore();
  });
});
