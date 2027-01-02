import type { SQL } from 'drizzle-orm';
import { MAX_SESSION_MODEL_ID_LENGTH, SessionMetricsParamsSchema } from '@kilocode/worker-utils';
import { SessionItemSchema, type IngestBatch } from '../types/session-sync';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { describe, expect, it, vi } from 'vitest';
import { autoTurnClose } from '../test-fixtures/session-close';

const drizzleMocks = vi.hoisted(() => ({
  db: undefined as unknown,
  migrate: vi.fn(),
}));

const dbClientMocks = vi.hoisted(() => ({
  getWorkerDb: vi.fn(),
}));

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

vi.mock('drizzle-orm/durable-sqlite', () => ({
  drizzle: vi.fn(() => drizzleMocks.db),
}));

vi.mock('drizzle-orm/durable-sqlite/migrator', () => ({
  migrate: drizzleMocks.migrate,
}));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: dbClientMocks.getWorkerDb,
}));

vi.mock('../services/session-creation-fence', () => ({
  isSessionRetired: vi.fn(async () => false),
  readCommittedSessionRetirement: vi.fn(async () => false),
}));

import { SessionIngestDO, ingestOrderCursor } from './SessionIngestDO';
import { readCommittedSessionRetirement } from '../services/session-creation-fence';
import { cli_sessions_v2, cloud_agent_worktrees } from '@kilocode/db/schema';
import { ingestItems, ingestMeta } from '../db/sqlite-schema';
import { BRIEFING_MAX_EXCERPT_SOURCE_ROWS } from '../ingest/briefing-excerpt';
import { INACTIVITY_TIMEOUT_MS, POST_CLOSE_DRAIN_MS } from './session-metrics';
import {
  RUNNING_COST_SEED_BATCH_BYTES,
  RUNNING_COST_SEED_CURSOR_META_KEY,
  RUNNING_COST_SEED_TOTAL_META_KEY,
} from './running-cost-seed';
import {
  SESSION_METRICS_WINDOW_INLINE_BODY_BYTES,
  SESSION_METRICS_WINDOW_MAX_ROW_BYTES,
  SESSION_METRICS_WINDOW_MAX_ROWS,
} from './session-metrics-window';

describe('SessionIngestDO ingest ordering', () => {
  it('uses ingested_at with id only as a tie-breaker for cursor progression', () => {
    expect(ingestOrderCursor({ ingested_at: 100, id: 7 })).toEqual({ ingestedAt: 100, id: 7 });
    expect(ingestOrderCursor({ ingested_at: null, id: 3 })).toEqual({ ingestedAt: null, id: 3 });
  });

  it('applies same-batch lifecycle markers in payload order', async () => {
    const operations: string[] = [];
    const dialect = new SQLiteSyncDialect();
    const selectQuery = {
      from: vi.fn(() => selectQuery),
      where: vi.fn(() => selectQuery),
      get: vi.fn(() => undefined),
    };
    const db = {
      select: vi.fn(() => selectQuery),
      insert: vi.fn(() => ({
        values: vi.fn((values: { key?: string; value?: string | null; item_id?: string }) => ({
          onConflictDoUpdate: vi.fn(() => ({
            run: vi.fn(() => {
              if (values.key === 'closeReason') {
                operations.push(`meta:${values.key}:${values.value}`);
              }
            }),
          })),
        })),
      })),
      delete: vi.fn(() => ({
        where: vi.fn((condition: SQL) => ({
          run: vi.fn(() => {
            if (dialect.sqlToQuery(condition).params.includes('closeReason')) {
              operations.push('delete:closeReason');
            }
          }),
          returning: vi.fn(() => ({ all: vi.fn(() => []) })),
        })),
      })),
    };
    drizzleMocks.db = db;

    const state = {
      storage: {
        setAlarm: vi.fn(async () => {
          operations.push('alarm');
        }),
        transactionSync: (fn: () => unknown) => fn(),
      },
      blockConcurrencyWhile: vi.fn((fn: () => void) => fn()),
    } as unknown as DurableObjectState;
    const env = { SESSION_INGEST_R2: { delete: vi.fn() } } as never;

    const durableObject = new SessionIngestDO(state, env);
    await durableObject.ingest(
      [
        { type: 'session_close', data: { reason: 'completed' } },
        { type: 'session_open', data: {} },
      ],
      'usr_order',
      'ses_order',
      1,
      1
    );

    expect(operations).toEqual([
      'meta:closeReason:completed',
      'alarm',
      'delete:closeReason',
      'alarm',
    ]);
  });

  it('reports a superseded handoff as a completed termination', async () => {
    const operations: string[] = [];
    const selectQuery = {
      from: vi.fn(() => selectQuery),
      where: vi.fn(() => selectQuery),
      get: vi.fn(() => undefined),
    };
    const db = {
      select: vi.fn(() => selectQuery),
      insert: vi.fn(() => ({
        values: vi.fn((values: { key?: string; value?: string | null }) => ({
          onConflictDoUpdate: vi.fn(() => ({
            run: vi.fn(() => {
              if (values.key === 'closeReason') {
                operations.push(`meta:${values.key}:${values.value}`);
              }
            }),
          })),
        })),
      })),
      delete: vi.fn(() => ({
        where: vi.fn(() => ({ run: vi.fn(), returning: vi.fn(() => ({ all: vi.fn(() => []) })) })),
      })),
    };
    drizzleMocks.db = db;

    const state = {
      storage: {
        setAlarm: vi.fn(async () => {
          operations.push('alarm');
        }),
        transactionSync: (fn: () => unknown) => fn(),
      },
      blockConcurrencyWhile: vi.fn((fn: () => void) => fn()),
    } as unknown as DurableObjectState;
    const env = { SESSION_INGEST_R2: { delete: vi.fn() } } as never;

    const durableObject = new SessionIngestDO(state, env);
    await durableObject.ingest(
      [{ type: 'session_close', data: { reason: 'superseded' } }],
      'usr_order',
      'ses_order',
      1,
      1
    );

    expect(operations).toEqual(['meta:closeReason:completed', 'alarm']);
  });

  it('returns metadata changes without a DO shadow after orphaned R2 cleanup yields', async () => {
    const operations: string[] = [];
    const metaValues = new Map<string, string | null>();
    const db = {
      select: vi.fn((columns: Record<string, unknown>) => {
        const query = {
          from: vi.fn(() => query),
          where: vi.fn(() => query),
          get: vi.fn(() =>
            'ingested_at' in columns
              ? {
                  ingested_at: 0,
                  item_data_r2_key: 'items/old',
                  cost_usd: null,
                  legacy_item_data: null,
                }
              : undefined
          ),
        };
        return query;
      }),
      insert: vi.fn(() => ({
        values: vi.fn((values: { key?: string; value?: string | null; item_id?: string }) => ({
          onConflictDoUpdate: vi.fn(() => ({
            run: vi.fn(() => {
              if (values.key !== undefined) {
                metaValues.set(values.key, values.value ?? null);
                operations.push(`meta:${values.key}:${values.value}`);
              } else if (values.item_id !== undefined) {
                operations.push(`item:${values.item_id}`);
              }
            }),
          })),
          onConflictDoNothing: vi.fn(() => ({
            run: vi.fn(),
            returning: vi.fn(() => ({ get: vi.fn() })),
          })),
        })),
      })),
      delete: vi.fn(() => ({
        where: vi.fn(() => ({
          run: vi.fn(),
          returning: vi.fn(() => ({ all: vi.fn(() => []) })),
        })),
      })),
    };
    drizzleMocks.db = db;

    const waitUntilPromises: Promise<unknown>[] = [];
    const state = {
      storage: { setAlarm: vi.fn(), transactionSync: (fn: () => unknown) => fn() },
      waitUntil: vi.fn((promise: Promise<unknown>) => {
        operations.push('waitUntil');
        waitUntilPromises.push(promise);
      }),
      blockConcurrencyWhile: vi.fn((fn: () => void) => fn()),
    } as unknown as DurableObjectState;
    const deleteObject = vi.fn(async () => {
      operations.push('r2Delete');
    });
    const env = {
      SESSION_INGEST_R2: {
        delete: deleteObject,
      },
      NOTIFICATIONS: { sendSessionReadyNotification: vi.fn(async () => ({ dispatched: true })) },
    } as never;

    const durableObject = new SessionIngestDO(state, env);
    const result = await durableObject.ingest(
      [{ type: 'session', data: { title: 'Hello' } }],
      'usr_meta',
      'ses_meta',
      1,
      1,
      { session: 'items/new' }
    );
    await Promise.all(waitUntilPromises);

    expect(result).toMatchObject({
      accepted: true,
      changes: [{ name: 'title', value: 'Hello' }],
    });
    expect(deleteObject).toHaveBeenCalledWith(['items/old']);
    expect(operations).toContain('r2Delete');
    expect(operations).not.toContain('meta:title:Hello');
    expect(metaValues.has('title')).toBe(false);
  });

  it('does not report metadata changes when lifecycle side effects fail', async () => {
    const metaWrites: string[] = [];
    const selectQuery = {
      from: vi.fn(() => selectQuery),
      where: vi.fn(() => selectQuery),
      get: vi.fn(() => undefined),
    };
    const db = {
      select: vi.fn(() => selectQuery),
      insert: vi.fn(() => ({
        values: vi.fn((values: { key?: string; value?: string | null; item_id?: string }) => ({
          onConflictDoUpdate: vi.fn(() => ({
            run: vi.fn(() => {
              if (values.key) {
                metaWrites.push(`${values.key}:${values.value}`);
              }
            }),
          })),
        })),
      })),
      delete: vi.fn(() => ({
        where: vi.fn(() => ({
          run: vi.fn(),
          returning: vi.fn(() => ({ all: vi.fn(() => []) })),
        })),
      })),
    };
    drizzleMocks.db = db;

    const state = {
      storage: {
        setAlarm: vi.fn(async () => {
          throw new Error('alarm failed');
        }),
        transactionSync: (fn: () => unknown) => fn(),
      },
      blockConcurrencyWhile: vi.fn((fn: () => void) => fn()),
    } as unknown as DurableObjectState;
    const env = { SESSION_INGEST_R2: { delete: vi.fn() } } as never;

    const durableObject = new SessionIngestDO(state, env);
    await expect(
      durableObject.ingest(
        [
          { type: 'session', data: { title: 'Hello' } },
          { type: 'session_close', data: { reason: 'completed' } },
        ],
        'usr_meta',
        'ses_meta',
        1,
        1
      )
    ).rejects.toThrow('alarm failed');

    expect(metaWrites).toContain('closeReason:completed');
    expect(metaWrites).not.toContain('title:Hello');
  });

  it('reports the whole PR-link tuple, including head evidence, atomically', async () => {
    const selectQuery = {
      from: vi.fn(() => selectQuery),
      where: vi.fn(() => selectQuery),
      get: vi.fn(() => undefined),
    };
    const db = {
      select: vi.fn(() => selectQuery),
      insert: vi.fn(() => ({
        values: vi.fn(() => ({
          onConflictDoUpdate: vi.fn(() => ({ run: vi.fn() })),
        })),
      })),
      delete: vi.fn(() => ({
        where: vi.fn(() => ({
          run: vi.fn(),
          returning: vi.fn(() => ({ all: vi.fn(() => []) })),
        })),
      })),
    };
    drizzleMocks.db = db;

    const state = {
      storage: { setAlarm: vi.fn(), transactionSync: (fn: () => unknown) => fn() },
      blockConcurrencyWhile: vi.fn((fn: () => void) => fn()),
    } as unknown as DurableObjectState;
    const env = { SESSION_INGEST_R2: { delete: vi.fn() } } as never;

    const durableObject = new SessionIngestDO(state, env);
    const result = await durableObject.ingest(
      [
        {
          type: 'session_pr_link',
          data: {
            platform: 'github',
            prUrl: 'https://github.com/acme/widgets/pull/42',
            prNumber: 42,
            headRef: 'fix/typo',
            headSha: 'abc123',
          },
        },
      ],
      'usr_pr',
      'ses_pr',
      1,
      1
    );

    expect(result).toMatchObject({
      accepted: true,
      changes: [
        { name: 'prPlatform', value: 'github' },
        { name: 'prUrl', value: 'https://github.com/acme/widgets/pull/42' },
        { name: 'prNumber', value: '42' },
        { name: 'prHeadRef', value: 'fix/typo' },
        { name: 'prHeadSha', value: 'abc123' },
      ],
    });
  });
});

describe('SessionIngestDO session-ready push', () => {
  // Stateful db mock: meta rows and item rows persist across ingest() calls so
  // once-only semantics (`sessionReadyNotified`) behave like real SQLite.
  function makeHarness() {
    const rows = new Map<string, Record<string, unknown>>();

    // eq(column, value) embeds the bound value as a Param chunk; that value is
    // the meta key or item_id being queried.
    const extractConditionKey = (condition: unknown): string | undefined => {
      const chunks = (condition as { queryChunks?: unknown[] } | undefined)?.queryChunks ?? [];
      for (const chunk of chunks) {
        const value = (chunk as { value?: unknown } | null)?.value;
        if (typeof value === 'string') return value;
      }
      return undefined;
    };

    let queriedKey: string | undefined;
    const selectQuery = {
      from: vi.fn(() => selectQuery),
      where: vi.fn((condition: unknown) => {
        queriedKey = extractConditionKey(condition);
        return selectQuery;
      }),
      get: vi.fn(() => (queriedKey === undefined ? undefined : rows.get(queriedKey))),
    };
    const db = {
      select: vi.fn(() => selectQuery),
      insert: vi.fn(() => ({
        values: vi.fn((values: { key?: string; value?: string | null; item_id?: string }) => ({
          onConflictDoUpdate: vi.fn(() => ({
            run: vi.fn(() => {
              if (values.key !== undefined) {
                rows.set(values.key, { value: values.value ?? null });
              } else if (values.item_id !== undefined) {
                rows.set(values.item_id, values);
              }
            }),
          })),
        })),
      })),
      delete: vi.fn(() => ({
        where: vi.fn(() => ({
          run: vi.fn(),
          returning: vi.fn(() => ({ all: vi.fn(() => []) })),
        })),
      })),
    };
    drizzleMocks.db = db;

    const waitUntilPromises: Promise<unknown>[] = [];
    const state = {
      storage: { setAlarm: vi.fn(), transactionSync: (fn: () => unknown) => fn() },
      waitUntil: vi.fn((promise: Promise<unknown>) => waitUntilPromises.push(promise)),
      blockConcurrencyWhile: vi.fn((fn: () => void) => fn()),
    } as unknown as DurableObjectState;
    const sendSessionReadyNotification = vi.fn(async () => ({ dispatched: true }));
    const env = {
      SESSION_INGEST_R2: { delete: vi.fn() },
      NOTIFICATIONS: { sendSessionReadyNotification },
    } as never;

    return {
      durableObject: new SessionIngestDO(state, env),
      sendSessionReadyNotification,
      rows,
      settle: () => Promise.all(waitUntilPromises),
    };
  }

  it('pushes on first claim and never again', async () => {
    const { durableObject, sendSessionReadyNotification, settle } = makeHarness();

    await durableObject.claimSessionReadyPush('usr_push', 'ses_push', 'My title');
    await settle();

    expect(sendSessionReadyNotification).toHaveBeenCalledTimes(1);
    expect(sendSessionReadyNotification).toHaveBeenCalledWith({
      userId: 'usr_push',
      cliSessionId: 'ses_push',
      title: 'My title',
    });

    // Re-claims (CLI reconnect, UserConnectionDO eviction) must not re-push.
    await durableObject.claimSessionReadyPush('usr_push', 'ses_push', 'My title');
    await settle();

    expect(sendSessionReadyNotification).toHaveBeenCalledTimes(1);
  });

  it('forwards an undefined title when none is supplied', async () => {
    const { durableObject, sendSessionReadyNotification, settle } = makeHarness();

    await durableObject.claimSessionReadyPush('usr_push', 'ses_push');
    await settle();

    expect(sendSessionReadyNotification).toHaveBeenCalledTimes(1);
    expect(sendSessionReadyNotification).toHaveBeenCalledWith({
      userId: 'usr_push',
      cliSessionId: 'ses_push',
      title: undefined,
    });
  });

  it('never pushes for a deleted session', async () => {
    const { durableObject, sendSessionReadyNotification, rows, settle } = makeHarness();
    rows.set('deleted', { value: 'true' });

    await durableObject.claimSessionReadyPush('usr_push', 'ses_gone');
    await settle();

    expect(sendSessionReadyNotification).not.toHaveBeenCalled();
  });

  it('reports a deleted ingest and cleans up caller R2 references', async () => {
    const { durableObject, rows } = makeHarness();
    rows.set('deleted', { value: 'true' });
    const deleteObject = vi.mocked(
      (
        durableObject as unknown as {
          env: { SESSION_INGEST_R2: { delete: ReturnType<typeof vi.fn> } };
        }
      ).env.SESSION_INGEST_R2.delete
    );

    const result = await durableObject.ingest(
      [{ type: 'message', data: { id: 'msg_deleted' } }],
      'usr_deleted',
      'ses_deleted',
      1,
      1,
      { 'message/msg_deleted': 'items/deleted' }
    );

    expect(result).toEqual({ accepted: false, reason: 'deleted', changes: [] });
    expect(deleteObject).toHaveBeenCalledWith(['items/deleted']);
  });

  it('does not push from ingest, even for a parentless session record', async () => {
    const { durableObject, sendSessionReadyNotification, settle } = makeHarness();

    await durableObject.ingest(
      [
        { type: 'kilo_meta', data: { platform: 'cli' } },
        { type: 'session', data: { title: 'Main' } },
      ],
      'usr_push',
      'ses_main',
      1,
      1
    );
    await settle();

    expect(sendSessionReadyNotification).not.toHaveBeenCalled();
  });
});

describe('SessionIngestDO emitSessionMetrics cost persist ordering', () => {
  /**
   * Pins: Postgres total_cost_microdollars persist runs before the unguarded
   * O11Y.ingestSessionMetrics RPC. An O11Y rejection must not skip the persist.
   */
  function makeAlarmHarness(options: { totalCostDollars: number; o11yImpl: () => Promise<void> }) {
    const operations: string[] = [];
    const meta = new Map<string, string | null>([
      ['kiloUserId', 'usr_cost'],
      ['sessionId', 'ses_cost'],
      ['closeReason', 'completed'],
      ['ingestVersion', '3'],
    ]);

    const itemData = JSON.stringify({
      role: 'assistant',
      time: { created: 1000 },
      tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
      cost: options.totalCostDollars,
    });
    const ingestItemRows = [{ item_type: 'message', item_data: itemData }];

    type EqCondition = { queryChunks?: unknown[] };
    /** Walk nested drizzle queryChunks (eq / and) and collect string Param values. */
    const collectBoundStringParams = (condition: unknown, out: string[] = []): string[] => {
      const chunks = (condition as EqCondition | undefined)?.queryChunks ?? [];
      for (const chunk of chunks) {
        if (chunk == null || typeof chunk !== 'object') continue;
        const value = (chunk as { value?: unknown }).value;
        if (typeof value === 'string') {
          out.push(value);
          continue;
        }
        // Nested SQL (e.g. and(eq(...), eq(...))) embeds child conditions as chunks.
        if ('queryChunks' in (chunk as object)) {
          collectBoundStringParams(chunk, out);
        }
      }
      return out;
    };
    const extractEqValue = (condition: unknown): string | undefined => {
      return collectBoundStringParams(condition)[0];
    };

    const selectQuery = {
      from: vi.fn(() => selectQuery),
      where: vi.fn((condition: unknown) => {
        // Stash eq-bound key for .get(); .all() paths ignore it.
        (selectQuery as { _key?: string })._key = extractEqValue(condition);
        return selectQuery;
      }),
      orderBy: vi.fn(() => selectQuery),
      limit: vi.fn(() => selectQuery),
      get: vi.fn(() => {
        const key = (selectQuery as { _key?: string })._key;
        if (key === 'metricsEmitted') {
          const value = meta.get('metricsEmitted');
          return value === undefined ? undefined : { value };
        }
        if (key === 'model') {
          return undefined;
        }
        // alarm() loads meta via select().from().where(inArray(...)).all()
        // — handled by all() below. get() for other keys:
        if (key !== undefined && meta.has(key)) {
          return { value: meta.get(key) };
        }
        return undefined;
      }),
      all: vi.fn(() => {
        // alarm meta load: returns rows with key/value, while the metrics anchor lookup has
        // no anchors in this fixture.
        return (selectQuery as { _allKind?: 'meta' | 'items' })._allKind === 'items'
          ? []
          : [...meta.entries()].map(([key, value]) => ({ key, value }));
      }),
    };

    const originalSelect = vi.fn((columns?: unknown) => {
      if (
        columns &&
        typeof columns === 'object' &&
        'item_type' in (columns as Record<string, unknown>)
      ) {
        (selectQuery as { _allKind?: 'meta' | 'items' })._allKind = 'items';
      } else if (
        columns &&
        typeof columns === 'object' &&
        'item_data' in (columns as Record<string, unknown>) &&
        !('item_type' in (columns as Record<string, unknown>))
      ) {
        // model lookup: select({ item_data }).from().where(eq item_id 'model').get()
        (selectQuery as { _allKind?: 'meta' | 'items' })._allKind = undefined;
      } else if (
        columns &&
        typeof columns === 'object' &&
        'value' in (columns as Record<string, unknown>)
      ) {
        // metricsEmitted check
        (selectQuery as { _allKind?: 'meta' | 'items' })._allKind = undefined;
      } else {
        // bare select() for alarm meta
        (selectQuery as { _allKind?: 'meta' | 'items' })._allKind = 'meta';
      }
      return selectQuery;
    });

    const db = {
      all: vi.fn(() =>
        ingestItemRows.map((row, index) => ({
          ...row,
          id: index + 1,
          item_id: `message/${index}`,
          body_bytes: new TextEncoder().encode(row.item_data).byteLength,
          dropped: 0,
        }))
      ),
      select: originalSelect,
      insert: vi.fn(() => ({
        values: vi.fn((values: { key?: string; value?: string | null }) => ({
          onConflictDoUpdate: vi.fn(() => ({
            run: vi.fn(() => {
              if (values.key !== undefined) {
                meta.set(values.key, values.value ?? null);
                operations.push(`meta:${values.key}:${values.value}`);
              }
            }),
          })),
        })),
      })),
      delete: vi.fn(() => ({
        where: vi.fn(() => ({
          run: vi.fn(),
          returning: vi.fn(() => ({ all: vi.fn(() => []) })),
        })),
      })),
    };
    drizzleMocks.db = db;

    let persistedSet: Record<string, unknown> | undefined;
    let pgWhereCondition: unknown;
    let pgWhereBoundParams: string[] = [];
    /**
     * Record persist only when the drizzle chain is AWAITED (via .then), not when
     * .where() is merely invoked. A build-now-await-later refactor must fail this test.
     */
    const pgWhere = vi.fn((condition: unknown) => {
      pgWhereCondition = condition;
      pgWhereBoundParams = collectBoundStringParams(condition);
      const resolve = () => {
        operations.push('persist:live_session_columns');
        return Promise.resolve([{ worktreeId: null, organizationId: null, parentSessionId: null }]);
      };
      return {
        returning: vi.fn(() => resolve()),
        then(
          onFulfilled?: ((value: unknown) => unknown) | null,
          onRejected?: ((reason: unknown) => unknown) | null
        ) {
          return resolve().then(onFulfilled, onRejected);
        },
      };
    });
    const pgSet = vi.fn((set: Record<string, unknown>) => {
      persistedSet = set;
      return { where: pgWhere };
    });
    const pgUpdate = vi.fn(() => ({ set: pgSet }));
    dbClientMocks.getWorkerDb.mockReset();
    dbClientMocks.getWorkerDb.mockReturnValue({ update: pgUpdate });

    const ingestSessionMetrics = vi.fn(async () => {
      operations.push('o11y:ingestSessionMetrics');
      return options.o11yImpl();
    });

    const deleteAlarm = vi.fn(async () => {
      operations.push('deleteAlarm');
    });
    const state = {
      storage: { setAlarm: vi.fn(), deleteAlarm, transactionSync: (fn: () => unknown) => fn() },
      blockConcurrencyWhile: vi.fn((fn: () => void) => fn()),
    } as unknown as DurableObjectState;

    const env = {
      SESSION_INGEST_R2: { delete: vi.fn() },
      HYPERDRIVE: { connectionString: 'postgres://test' },
      O11Y: { ingestSessionMetrics },
    } as never;

    return {
      durableObject: new SessionIngestDO(state, env),
      operations,
      ingestSessionMetrics,
      pgSet,
      pgWhere,
      getWorkerDb: dbClientMocks.getWorkerDb,
      get persistedSet() {
        return persistedSet;
      },
      get pgWhereCondition() {
        return pgWhereCondition;
      },
      get pgWhereBoundParams() {
        return pgWhereBoundParams;
      },
      meta,
      deleteAlarm,
    };
  }

  it('persists total_cost_microdollars via persistLiveSessionColumns before O11Y when O11Y rejects', async () => {
    const o11yError = new Error('o11y unavailable');
    const harness = makeAlarmHarness({
      totalCostDollars: 0.15,
      o11yImpl: async () => {
        throw o11yError;
      },
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await expect(harness.durableObject.alarm()).rejects.toThrow(
        'SessionIngestDO alarm failed (Error)'
      );
    } finally {
      error.mockRestore();
    }

    expect(harness.getWorkerDb).toHaveBeenCalledWith('postgres://test');
    expect(harness.pgSet).toHaveBeenCalledTimes(1);
    const setArg = harness.persistedSet!;
    // Close path: cost only (no last_activity_at).
    expect(setArg).toHaveProperty('total_cost_microdollars');
    expect(setArg).not.toHaveProperty('last_activity_at');
    // CASE guard binds the cost value; SQL shape asserted via stringified chunks.
    const costSql = sqlFragmentText(setArg.total_cost_microdollars);
    expect(costSql).toMatch(/CASE/i);
    expect(costSql).toContain('150000');
    expect(harness.pgWhere).toHaveBeenCalledTimes(1);
    // where() must bind both session_id and kilo_user_id (and(...) nests eq chunks).
    expect(harness.pgWhereBoundParams).toEqual(expect.arrayContaining(['ses_cost', 'usr_cost']));
    expect(harness.ingestSessionMetrics).toHaveBeenCalledTimes(1);
    expect(harness.ingestSessionMetrics).toHaveBeenCalledWith(
      expect.objectContaining({
        kiloUserId: 'usr_cost',
        sessionId: 'ses_cost',
        ingestVersion: 3,
        totalCost: 0.15,
        terminationReason: 'completed',
      })
    );

    // Ordering: persist must precede the unguarded O11Y RPC.
    const persistIdx = harness.operations.indexOf('persist:live_session_columns');
    const o11yIdx = harness.operations.indexOf('o11y:ingestSessionMetrics');
    expect(persistIdx).toBeGreaterThanOrEqual(0);
    expect(o11yIdx).toBeGreaterThanOrEqual(0);
    expect(persistIdx).toBeLessThan(o11yIdx);

    // Rejection propagates out of alarm(); metricsEmitted must not be marked.
    expect(harness.operations).not.toContain('meta:metricsEmitted:true');
    expect(harness.operations).not.toContain('deleteAlarm');
    expect(harness.meta.get('metricsEmitted')).toBeUndefined();
  });

  it('keeps stored ids and error text out of the failed alarm log and rethrown error', async () => {
    const leakyMessage = 'failed for ses_cost user usr_cost token sk-live-SECRETVALUE';
    const harness = makeAlarmHarness({
      totalCostDollars: 0.15,
      o11yImpl: async () => {
        throw new TypeError(leakyMessage);
      },
    });
    harness.getWorkerDb.mockImplementation(() => {
      throw new Error(leakyMessage);
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const thrown = await harness.durableObject.alarm().then(
        () => undefined,
        (reason: unknown) => reason
      );

      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toBe('SessionIngestDO alarm failed (TypeError)');
      expect((thrown as Error).cause).toBeUndefined();
      expect((thrown as Error).stack).not.toMatch(/ses_cost|usr_cost|SECRETVALUE/);
      expect(error).toHaveBeenCalledWith('SessionIngestDO failed to persist session total cost', {
        errorClass: 'Error',
      });
      expect(error).toHaveBeenCalledWith('SessionIngestDO alarm failed', {
        closeReason: 'completed',
        ingestVersion: 3,
        errorClass: 'TypeError',
      });
      expect(JSON.stringify(error.mock.calls)).not.toMatch(/ses_cost|usr_cost|SECRETVALUE/);
      // The alarm still fails, so the runtime retries and metrics stay unmarked.
      expect(harness.meta.get('metricsEmitted')).toBeUndefined();
    } finally {
      error.mockRestore();
    }
  });
});

/** Collect Drizzle scalar interpolations and explicitly bound parameters. */
function collectBoundParams(
  condition: unknown,
  out: Array<string | number> = []
): Array<string | number> {
  const chunks = Array.isArray(condition)
    ? condition
    : ((condition as { queryChunks?: unknown[] } | undefined)?.queryChunks ?? []);
  for (const chunk of chunks) {
    if (typeof chunk === 'string' || typeof chunk === 'number') {
      out.push(chunk);
      continue;
    }
    if (Array.isArray(chunk)) {
      collectBoundParams(chunk, out);
      continue;
    }
    if (chunk == null || typeof chunk !== 'object') continue;
    const value = (chunk as { value?: unknown }).value;
    if (typeof value === 'string' || typeof value === 'number') {
      out.push(value);
      continue;
    }
    if ('queryChunks' in (chunk as object)) {
      collectBoundParams(chunk, out);
    }
  }
  return out;
}

/** Flatten drizzle SQL fragment chunks to a debug string (literals + bound params). */
function sqlFragmentText(fragment: unknown): string {
  const parts: string[] = [];
  const walk = (node: unknown, depth = 0) => {
    if (node == null || depth > 12) return;
    if (typeof node === 'string') {
      parts.push(node);
      return;
    }
    if (typeof node === 'number') {
      parts.push(String(node));
      return;
    }
    if (typeof node !== 'object') return;
    const value = (node as { value?: unknown }).value;
    // StringChunk: value is string[]; Param: value is scalar; nested SQL: queryChunks
    if (typeof value === 'string' || typeof value === 'number') {
      parts.push(String(value));
    } else if (Array.isArray(value) && value.every(v => typeof v === 'string')) {
      parts.push(...(value as string[]));
    }
    const chunks = (node as { queryChunks?: unknown[] }).queryChunks;
    if (Array.isArray(chunks)) {
      for (const c of chunks) walk(c, depth + 1);
    }
  };
  walk(fragment);
  return parts.join(' ');
}

function sqlContainsCase(sqlFragment: unknown): boolean {
  return /CASE/i.test(sqlFragmentText(sqlFragment));
}

describe('SessionIngestDO live activity + cost persist', () => {
  type LiveHarnessOptions = {
    /** Pre-seeded ingest_meta rows (throttle state, prior status, etc.). */
    seedMeta?: Record<string, string | null>;
    /** Pre-seeded message item rows the cost seed reads in batches. */
    seedMessageRows?: Array<{
      item_data: string;
      item_id?: string;
      /** Stored contribution; omitted means a row that predates the column. */
      cost_usd?: number | null;
      item_data_r2_key?: string | null;
    }>;
    /** If set, Postgres update awaits this gate before resolving. */
    persistGate?: Promise<void>;
    /** If set, runs right after each Postgres transaction callback finishes (before COMMIT resolves). */
    afterTransaction?: () => Promise<void>;
    /** If set, Postgres update rejects with this error. */
    persistError?: Error;
    /** If set, writing this ingest meta key throws. */
    failMetaWriteKey?: string;
    r2Objects?: Record<string, string>;
    sessionRow?: {
      worktreeId: string | null;
      organizationId: string | null;
      parentSessionId: string | null;
    };
  };

  function makeLiveHarness(options: LiveHarnessOptions = {}) {
    const meta = new Map<string, string | null>(Object.entries(options.seedMeta ?? {}));
    const messageRows = options.seedMessageRows ?? [];

    // item rows keyed by item_id for stale-guard lookups during ingest loop
    const itemRows = new Map<
      string,
      {
        id: number;
        item_id: string;
        item_type: string;
        item_data: string;
        ingested_at: number | null;
        item_data_r2_key: string | null;
        cost_usd: number | null;
      }
    >();
    // Seeded message rows are stored rows: the cost seed projects them like any other stored
    // message row, so it stays a true recomputation of what the DO holds.
    messageRows.forEach((row, index) => {
      const itemId = row.item_id ?? `message/seed-${index}`;
      itemRows.set(itemId, {
        id: index + 1,
        item_id: itemId,
        item_type: 'message',
        item_data: row.item_data,
        ingested_at: null,
        item_data_r2_key: row.item_data_r2_key ?? null,
        cost_usd: row.cost_usd ?? null,
      });
    });
    let costScanCount = 0;
    // Monotonic row id for stored items, so the metrics window orders rows like SQLite does.
    // Seeded rows take the ids before it, so no two rows share one.
    let nextItemId = messageRows.length;
    // Replaced-row projections that returned a stored message body: the CASE materializes
    // one only for a row that has no stored contribution.
    let messageBodyReads = 0;
    // Rows the cost seed read, and the pre-column bodies it materialized.
    let costSeedRowsRead = 0;
    let costSeedBodyReads = 0;

    type SelectKind =
      | 'meta_get'
      | 'item_guard'
      | 'message_cost'
      | 'cost_seed'
      | 'cost_seed_body'
      | 'metrics_window'
      | 'row_exists'
      | 'meta_rows'
      | 'parent_message'
      | 'part_excerpt'
      | 'other';
    let selectKind: SelectKind = 'other';
    let eqKey: string | undefined;
    let boundKeys: string[] = [];
    let boundNumbers: number[] = [];
    let selectLimit = Infinity;
    let orderedQuery = false;
    let partRowsRead = 0;
    // Rows the metrics window scan read, so a test can assert its fixed budget.
    let metricsWindowRowsRead = 0;

    const selectQuery = {
      from: vi.fn((table: unknown) => {
        if (table === ingestMeta && selectKind === 'other') selectKind = 'meta_rows';
        return selectQuery;
      }),
      where: vi.fn((condition: unknown) => {
        const params = collectBoundParams(condition);
        eqKey = params.find((p): p is string => typeof p === 'string');
        boundKeys = params.filter((p): p is string => typeof p === 'string');
        boundNumbers = params.filter((p): p is number => typeof p === 'number');
        return selectQuery;
      }),
      orderBy: vi.fn(() => {
        orderedQuery = true;
        return selectQuery;
      }),
      limit: vi.fn((limit: number) => {
        selectLimit = limit;
        return selectQuery;
      }),
      get: vi.fn(() => {
        if (selectKind === 'row_exists') {
          const cursor = boundNumbers[0];
          // The cost seed's forward probe guards rows after its cursor and binds no item
          // types; the metrics window's cut test binds the counted item types and looks
          // below its cursor.
          if (boundKeys.length === 0 && cursor !== undefined) {
            return [...itemRows.values()].some(
              row => row.item_type === 'message' && row.item_data_r2_key === null && row.id > cursor
            )
              ? { id: 1 }
              : undefined;
          }
          // The cut test: is there a counted row (message or part) older than the cursor the
          // scan stopped at?
          return [...itemRows.values()].some(
            row =>
              (row.item_type === 'message' || row.item_type === 'part') &&
              (cursor === undefined || row.id < cursor)
          )
            ? { id: 1 }
            : undefined;
        }
        if (
          (selectKind === 'item_guard' || selectKind === 'parent_message') &&
          eqKey !== undefined
        ) {
          const row = itemRows.get(eqKey);
          if (row === undefined) return undefined;
          if (selectKind !== 'item_guard') return row;
          // The replaced-row projection materializes a body only for a row that has no
          // stored contribution, like the SQL CASE it models.
          if (row.item_type === 'message' && row.cost_usd === null) messageBodyReads += 1;
          return {
            ...row,
            legacy_item_data: row.cost_usd === null ? row.item_data : null,
          };
        }
        if (selectKind === 'message_cost' && eqKey !== undefined) {
          const row = itemRows.get(eqKey);
          return row === undefined ? undefined : { item_data: row.item_data };
        }
        if (eqKey !== undefined && meta.has(eqKey)) {
          return { value: meta.get(eqKey) };
        }
        // hasIngestMeta: presence check — undefined means missing
        if (eqKey !== undefined) {
          return meta.has(eqKey) ? { value: meta.get(eqKey) } : undefined;
        }
        return undefined;
      }),
      all: vi.fn(() => {
        if (selectKind === 'meta_rows') {
          return boundKeys
            .filter(key => meta.has(key))
            .map(key => ({ key, value: meta.get(key) ?? null }));
        }
        if (selectKind === 'part_excerpt') {
          const [, start, end] = boundKeys;
          const rows = [...itemRows.values()]
            .filter(row => row.item_type === 'part' && row.item_id >= start && row.item_id < end)
            .sort((left, right) => left.id - right.id)
            .slice(0, selectLimit);
          partRowsRead += rows.length;
          return rows;
        }
        if (selectKind === 'metrics_window') {
          const projected = (row: {
            id: number;
            item_id: string;
            item_type: string;
            item_data: string;
            item_data_r2_key: string | null;
          }) => {
            const bytes = new TextEncoder().encode(row.item_data).byteLength;
            const dropped =
              row.item_data_r2_key !== null || bytes > SESSION_METRICS_WINDOW_MAX_ROW_BYTES;
            // The scan projects a body away when it is R2-offloaded, or when its bytes exceed
            // the per-row ceiling the SQL measures with length(CAST(item_data AS BLOB)).
            return {
              id: row.id,
              item_id: row.item_id,
              item_type: row.item_type,
              item_data: dropped ? '' : row.item_data,
              body_bytes: dropped ? 0 : bytes,
            };
          };
          if (boundKeys.includes('kilo_meta')) {
            return [...itemRows.values()]
              .filter(row => row.item_type === 'session' || row.item_type === 'kilo_meta')
              .sort((left, right) => left.id - right.id)
              .map(projected);
          }
          const cursor = boundNumbers[0];
          const rows = [...itemRows.values()]
            .filter(
              row => row.item_type !== 'session_diff' && (cursor === undefined || row.id < cursor)
            )
            .sort((left, right) => right.id - left.id)
            .slice(0, selectLimit);
          metricsWindowRowsRead += rows.length;
          return rows.map(projected);
        }
        if (selectKind === 'cost_seed') {
          const cursor = boundNumbers[0];
          const rows = [...itemRows.values()]
            .filter(
              row =>
                row.item_type === 'message' &&
                row.item_data_r2_key === null &&
                (cursor === undefined || row.id > cursor)
            )
            .sort((left, right) => left.id - right.id)
            .slice(0, selectLimit);
          costScanCount += 1;
          costSeedRowsRead += rows.length;
          return rows.map(row => ({
            id: row.id,
            cost_usd: row.cost_usd,
            // The step reads a body's size, never the body itself.
            body_bytes:
              row.cost_usd === null ? new TextEncoder().encode(row.item_data).byteLength : 0,
          }));
        }
        if (selectKind === 'cost_seed_body') {
          const ids = new Set(boundNumbers);
          const rows = [...itemRows.values()].filter(
            row => row.item_type === 'message' && ids.has(row.id)
          );
          costSeedBodyReads += rows.length;
          return rows.map(row => ({ id: row.id, item_data: row.item_data }));
        }
        if (selectKind === 'message_cost') {
          const rows = [...itemRows.values()]
            .filter(row => row.item_type === 'message' && row.item_data_r2_key === null)
            .sort(
              (left, right) =>
                (right.ingested_at ?? 0) - (left.ingested_at ?? 0) || right.id - left.id
            )
            .map(row => ({ item_data: row.item_data }));
          // The completed-turn lookup is ordered and bounded.
          if (orderedQuery) return rows.slice(0, selectLimit);
          return rows;
        }
        return [];
      }),
    };

    const db = {
      all: vi.fn((query: unknown) => {
        const text = sqlFragmentText(query);
        if (text.includes('sqlite_master')) return [{ name: 'ingest_items' }];
        if (!text.includes('session_diff')) {
          return [...itemRows.values()].map(row => ({ id: row.id, item_data: row.item_data }));
        }
        const projected = (row: {
          id: number;
          item_id: string;
          item_type: string;
          item_data: string;
          item_data_r2_key: string | null;
        }) => {
          const bytes = new TextEncoder().encode(row.item_data).byteLength;
          const dropped =
            row.item_data_r2_key !== null ||
            bytes > SESSION_METRICS_WINDOW_MAX_ROW_BYTES ||
            row.item_data === '';
          const inline = bytes <= SESSION_METRICS_WINDOW_INLINE_BODY_BYTES;
          return {
            id: row.id,
            item_id: row.item_id,
            item_type: row.item_type,
            item_data: dropped || !inline ? '' : row.item_data,
            body_bytes: dropped ? 0 : bytes,
            dropped: dropped ? 1 : 0,
          };
        };
        const scanned = [...itemRows.values()]
          .filter(row => row.item_type !== 'session_diff')
          .sort((left, right) => right.id - left.id)
          .slice(0, SESSION_METRICS_WINDOW_MAX_ROWS)
          .map(projected);
        metricsWindowRowsRead += scanned.length;
        return scanned;
      }),
      select: vi.fn((columns?: unknown) => {
        selectLimit = Infinity;
        orderedQuery = false;
        const cols = columns as Record<string, unknown> | undefined;
        boundKeys = [];
        boundNumbers = [];
        if (cols && 'id' in cols && 'item_id' in cols && 'item_type' in cols) {
          selectKind = 'metrics_window';
        } else if (cols && 'id' in cols && Object.keys(cols).length === 1) {
          selectKind = 'row_exists';
        } else if (cols && 'item_type' in cols && !('item_id' in cols)) {
          selectKind = 'metrics_window';
        } else if (cols && 'id' in cols && 'cost_usd' in cols && 'body_bytes' in cols) {
          selectKind = 'cost_seed';
        } else if (cols && 'id' in cols && 'item_data' in cols && Object.keys(cols).length === 2) {
          selectKind = 'cost_seed_body';
        } else if (cols && 'id' in cols && 'item_data' in cols) {
          selectKind = 'part_excerpt';
        } else if (cols && 'item_data' in cols && 'item_data_r2_key' in cols) {
          selectKind = 'parent_message';
        } else if (cols && 'item_data' in cols && !('item_type' in cols) && !('value' in cols)) {
          // An item guard has ingested_at; the model row has none.
          if ('ingested_at' in cols) {
            selectKind = 'item_guard';
          } else {
            selectKind = 'message_cost';
          }
        } else if (cols && 'value' in cols) {
          selectKind = 'meta_get';
        } else if (cols && 'ingested_at' in cols) {
          selectKind = 'item_guard';
        } else {
          selectKind = 'other';
        }
        return selectQuery;
      }),
      insert: vi.fn(() => ({
        values: vi.fn(
          (values: {
            key?: string;
            value?: string | null;
            item_id?: string;
            item_type?: string;
            item_data?: string;
            item_data_r2_key?: string | null;
            ingested_at?: number | null;
            cost_usd?: number | null;
          }) => ({
            onConflictDoUpdate: vi.fn(() => ({
              run: vi.fn(() => {
                if (values.key !== undefined) {
                  if (options.failMetaWriteKey === values.key) {
                    throw new Error('meta write failed');
                  }
                  meta.set(values.key, values.value ?? null);
                  if (inTransaction) metaWritesInTransaction.add(values.key);
                } else if (values.item_id !== undefined) {
                  const existing = itemRows.get(values.item_id);
                  nextItemId = Math.max(nextItemId, existing?.id ?? 0) + 1;
                  itemRows.set(values.item_id, {
                    id: existing?.id ?? nextItemId,
                    item_id: values.item_id,
                    item_type: values.item_type ?? 'message',
                    item_data: values.item_data ?? '{}',
                    ingested_at: values.ingested_at ?? null,
                    item_data_r2_key: values.item_data_r2_key ?? null,
                    cost_usd: values.cost_usd ?? null,
                  });
                }
              }),
            })),
            onConflictDoNothing: vi.fn(() => ({
              run: vi.fn(() => {
                if (values.key !== undefined && !meta.has(values.key))
                  meta.set(values.key, values.value ?? null);
              }),
              returning: vi.fn(() => ({
                get: vi.fn(() => ({ state: 'pending' })),
              })),
            })),
          })
        ),
      })),
      delete: vi.fn(() => ({
        where: vi.fn((condition: unknown) => ({
          run: vi.fn(() => {
            for (const key of collectBoundParams(condition))
              if (typeof key === 'string') meta.delete(key);
          }),
          returning: vi.fn(() => ({ all: vi.fn(() => []) })),
        })),
      })),
    };
    drizzleMocks.db = db;

    const waitUntilPromises: Promise<unknown>[] = [];
    const waitUntil = vi.fn((promise: Promise<unknown>) => {
      waitUntilPromises.push(promise);
    });
    let alarmAt: number | null = null;
    let inTransaction = false;
    const metaWritesInTransaction = new Set<string>();
    const storage = {
      setAlarm: vi.fn(async (at: number) => {
        alarmAt = at;
      }),
      getAlarm: vi.fn(async () => alarmAt),
      deleteAlarm: vi.fn(async () => {
        alarmAt = null;
      }),
      transactionSync: vi.fn((fn: () => unknown) => {
        // Model SQLite's rollback: a throw discards every row and meta write the callback made.
        const rowsBefore = new Map([...itemRows].map(([key, row]) => [key, { ...row }]));
        const metaBefore = new Map(meta);
        inTransaction = true;
        try {
          return fn();
        } catch (error) {
          itemRows.clear();
          for (const [key, row] of rowsBefore) itemRows.set(key, row);
          meta.clear();
          for (const [key, value] of metaBefore) meta.set(key, value);
          throw error;
        } finally {
          inTransaction = false;
        }
      }),
    };
    const state = {
      storage,
      waitUntil,
      blockConcurrencyWhile: vi.fn((fn: () => void) => fn()),
    } as unknown as DurableObjectState;

    let lastPgSet: Record<string, unknown> | undefined;
    let pgCallCount = 0;
    const returnedSessionRow = options.sessionRow ?? {
      worktreeId: 'worktree_live',
      organizationId: null,
      parentSessionId: null,
    };
    const pgWhere = vi.fn((_condition: unknown) => {
      const resolveUpdate = () => {
        pgCallCount += 1;
        return (async () => {
          if (options.persistGate) {
            await options.persistGate;
          }
          if (options.persistError) {
            throw options.persistError;
          }
          return [returnedSessionRow];
        })();
      };
      return {
        returning: vi.fn(() => resolveUpdate()),
        then(
          onFulfilled?: ((value: unknown) => unknown) | null,
          onRejected?: ((reason: unknown) => unknown) | null
        ) {
          return resolveUpdate().then(onFulfilled, onRejected);
        },
      };
    });
    const pgSet = vi.fn((set: Record<string, unknown>) => {
      lastPgSet = set;
      return { where: pgWhere };
    });
    const workspacePgWhere = vi.fn(async (_condition: unknown) => undefined);
    const workspacePgSet = vi.fn((_set: Record<string, unknown>) => ({ where: workspacePgWhere }));
    const pgUpdate = vi.fn((table: unknown) => {
      if (table === cli_sessions_v2) return { set: pgSet };
      if (table === cloud_agent_worktrees) return { set: workspacePgSet };
      throw new Error('Unexpected PostgreSQL update target');
    });
    dbClientMocks.getWorkerDb.mockReset();
    const authority = {
      from: () => authority,
      innerJoin: () => authority,
      where: () => authority,
      limit: () => authority,
      for: async () => [{ id: 'fixture' }],
    };
    const pg = {
      update: pgUpdate,
      select: () => authority,
      insert: () => ({ values: () => ({ onConflictDoUpdate: async () => undefined }) }),
      execute: vi.fn(async () => ({
        rows: [
          {
            revision: 'fixture-revision',
            organizationId: null,
            cloudAgentSessionId: null,
            cloudAgentSessionScopeId: null,
            cloudAgentWorktreeId: null,
            authorized: true,
          },
        ],
      })),
    };
    dbClientMocks.getWorkerDb.mockReturnValue({
      ...pg,
      transaction: async (operation: (tx: typeof pg) => Promise<unknown>) => {
        const result = await operation(pg);
        if (options.afterTransaction) {
          await options.afterTransaction();
        }
        return result;
      },
    });

    const ingestSessionMetrics = vi.fn(async (_params: unknown) => undefined);
    const r2Get = vi.fn(async (key: string) => {
      const text = options.r2Objects?.[key];
      return text === undefined ? null : { text: async () => text };
    });
    const env = {
      SESSION_INGEST_R2: {
        delete: vi.fn(async () => undefined),
        get: r2Get,
      },
      HYPERDRIVE: { connectionString: 'postgres://test' },
      NOTIFICATIONS: { sendSessionReadyNotification: vi.fn(async () => ({ dispatched: true })) },
      O11Y: { ingestSessionMetrics },
    } as never;

    return {
      durableObject: new SessionIngestDO(state, env),
      meta,
      itemRows,
      messageRows,
      waitUntil,
      ingestSessionMetrics,
      storage,
      r2Get,
      get partRowsRead() {
        return partRowsRead;
      },
      get alarmAt() {
        return alarmAt;
      },
      settle: () => Promise.all(waitUntilPromises),
      get lastPgSet() {
        return lastPgSet;
      },
      get pgCallCount() {
        return pgCallCount;
      },
      get costScanCount() {
        return costScanCount;
      },
      get costSeedRowsRead() {
        return costSeedRowsRead;
      },
      get costSeedBodyReads() {
        return costSeedBodyReads;
      },
      get messageBodyReads() {
        return messageBodyReads;
      },
      get metricsWindowRowsRead() {
        return metricsWindowRowsRead;
      },
      metaWritesInTransaction,
      pgSet,
      pgWhere,
      workspacePgSet,
      workspacePgWhere,
      getWorkerDb: dbClientMocks.getWorkerDb,
    };
  }

  function assistantItem(id: string, cost: number) {
    return {
      type: 'message' as const,
      data: {
        id,
        role: 'assistant',
        time: { created: 1000 },
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        cost,
      },
    };
  }

  function userItem(id: string) {
    return {
      type: 'message' as const,
      data: {
        id,
        role: 'user',
        time: { created: 1000 },
      },
    };
  }

  function toolPart(id: string, status: 'running' | 'completed', filePath: string) {
    return {
      type: 'part' as const,
      data: {
        id,
        messageID: 'm1',
        type: 'tool',
        tool: 'edit',
        state: { status, input: { filePath } },
      },
    };
  }

  function persistedBriefingExcerpt(harness: { lastPgSet: Record<string, unknown> | undefined }) {
    const serialized = collectBoundParams(harness.lastPgSet?.briefing_excerpt).find(
      value => typeof value === 'string' && value.startsWith('{')
    );
    return typeof serialized === 'string' ? JSON.parse(serialized) : undefined;
  }

  function warmLiveMeta() {
    const now = Date.now();
    return {
      lastActivityPersistedAtMs: String(now),
      lastActivityPersistedValueMs: String(now),
      lastCostPersistedAtMs: String(now),
      lastCostPersistedMicrodollars: '100000',
    };
  }

  it('does not add a database write or eligibility read for streaming text and reasoning batches', async () => {
    const harness = makeLiveHarness({ seedMeta: warmLiveMeta() });
    for (let index = 0; index < 3; index += 1) {
      await harness.durableObject.ingest(
        [
          assistantItem('streaming', 0.1),
          {
            type: 'part',
            data: {
              id: 'stream',
              messageID: 'streaming',
              type: index === 1 ? 'reasoning' : 'text',
              text: 'Not a completed final response',
              time: { start: 1000 },
            },
          },
        ],
        'usr_live',
        'ses_live',
        1,
        10_000 + index
      );
    }
    await harness.settle();
    expect(harness.getWorkerDb).not.toHaveBeenCalled();
    expect(harness.pgCallCount).toBe(0);
  });

  it('persists completed final text even while the existing live-column throttle is closed', async () => {
    const harness = makeLiveHarness({ seedMeta: warmLiveMeta() });
    await harness.durableObject.ingest(
      [
        {
          type: 'part',
          data: {
            id: 'final-text',
            messageID: 'final',
            type: 'text',
            text: 'Final response.',
            time: { start: 1000, end: 3000 },
          },
        },
        {
          type: 'message',
          data: {
            ...assistantItem('final', 0.1).data,
            finish: 'stop',
            time: { created: 1000, completed: 3000 },
          },
        },
      ],
      'usr_live',
      'ses_live',
      1,
      10_000
    );
    await harness.settle();
    expect(harness.pgCallCount).toBe(1);
    expect(Object.keys(harness.lastPgSet ?? {})).toEqual(['briefing_excerpt']);
    expect(persistedBriefingExcerpt(harness)).toEqual({
      messageId: 'final',
      completedAt: new Date(3000).toISOString(),
      text: 'Final response.',
    });
  });

  it('selects the latest completed source in a reverse-ordered batch and skips a stale envelope', async () => {
    const harness = makeLiveHarness({ seedMeta: warmLiveMeta() });
    await harness.durableObject.ingest(
      [
        {
          type: 'message',
          data: {
            id: 'z-final',
            role: 'assistant',
            finish: 'stop',
            text: 'Latest',
            time: { completed: 3000 },
          },
        },
        {
          type: 'message',
          data: {
            id: 'a-older',
            role: 'assistant',
            finish: 'stop',
            text: 'Older',
            time: { completed: 2000 },
          },
        },
      ],
      'usr_live',
      'ses_live',
      1,
      20_000
    );
    await harness.settle();
    expect(persistedBriefingExcerpt(harness)?.messageId).toBe('z-final');
    const writes = harness.pgCallCount;
    await harness.durableObject.ingest(
      [
        {
          type: 'message',
          data: {
            id: 'z-final',
            role: 'assistant',
            finish: 'stop',
            text: 'Stale replacement',
            time: { completed: 3000 },
          },
        },
      ],
      'usr_live',
      'ses_live',
      1,
      10_000
    );
    await harness.settle();
    expect(harness.pgCallCount).toBe(writes);
  });

  it('writes each distinct completed briefing excerpt once', async () => {
    const harness = makeLiveHarness({ seedMeta: warmLiveMeta() });
    const completedBatch = [
      {
        type: 'part' as const,
        data: {
          id: 'final-text',
          messageID: 'final',
          type: 'text',
          text: 'Final response.',
          time: { start: 1000, end: 3000 },
        },
      },
      {
        type: 'message' as const,
        data: {
          ...assistantItem('final', 0.1).data,
          finish: 'stop',
          time: { created: 1000, completed: 3000 },
        },
      },
    ];

    await harness.durableObject.ingest(completedBatch, 'usr_live', 'ses_live', 1, 20_000);
    await harness.settle();
    expect(harness.pgCallCount).toBe(1);
    expect(persistedBriefingExcerpt(harness)).toEqual({
      messageId: 'final',
      completedAt: new Date(3000).toISOString(),
      text: 'Final response.',
    });
    expect(harness.meta.get('lastBriefingExcerptPersisted')).toBe(
      JSON.stringify({ messageId: 'final', completedAt: new Date(3000).toISOString() })
    );

    // A batch that repeats a completed response whose excerpt is already persisted writes no
    // excerpt column.
    await harness.durableObject.ingest(completedBatch, 'usr_live', 'ses_live', 1, 20_000);
    await harness.settle();
    expect(harness.pgCallCount).toBe(1);

    await harness.durableObject.ingest(
      [
        {
          type: 'part',
          data: {
            id: 'later-text',
            messageID: 'later',
            type: 'text',
            text: 'Later response.',
            time: { start: 4000, end: 6000 },
          },
        },
        {
          type: 'message',
          data: {
            ...assistantItem('later', 0.1).data,
            finish: 'stop',
            time: { created: 4000, completed: 6000 },
          },
        },
      ],
      'usr_live',
      'ses_live',
      1,
      22_000
    );
    await harness.settle();
    expect(harness.pgCallCount).toBe(2);
    expect(Object.keys(harness.lastPgSet ?? {})).toEqual(['briefing_excerpt']);
    expect(persistedBriefingExcerpt(harness)?.messageId).toBe('later');
  });

  it('writes one briefing excerpt when two batches carry the same response', async () => {
    const harness = makeLiveHarness({ seedMeta: warmLiveMeta() });
    const completedBatch = [
      {
        type: 'part' as const,
        data: {
          id: 'final-text',
          messageID: 'final',
          type: 'text',
          text: 'Final response.',
          time: { start: 1000, end: 3000 },
        },
      },
      {
        type: 'message' as const,
        data: {
          ...assistantItem('final', 0.1).data,
          finish: 'stop',
          time: { created: 1000, completed: 3000 },
        },
      },
    ];

    // Both batches are accepted before either write lands, so they overlap.
    await harness.durableObject.ingest(completedBatch, 'usr_live', 'ses_live', 1, 20_000);
    await harness.durableObject.ingest(completedBatch, 'usr_live', 'ses_live', 1, 20_000);
    await harness.settle();
    expect(harness.pgCallCount).toBe(1);
    expect(persistedBriefingExcerpt(harness)?.messageId).toBe('final');
  });

  it('releases the briefing excerpt record when the write is rejected', async () => {
    const harness = makeLiveHarness({
      seedMeta: warmLiveMeta(),
      persistError: new Error('postgres unavailable'),
    });
    await harness.durableObject.ingest(
      [
        {
          type: 'part',
          data: {
            id: 'final-text',
            messageID: 'final',
            type: 'text',
            text: 'Final response.',
            time: { start: 1000, end: 3000 },
          },
        },
        {
          type: 'message',
          data: {
            ...assistantItem('final', 0.1).data,
            finish: 'stop',
            time: { created: 1000, completed: 3000 },
          },
        },
      ],
      'usr_live',
      'ses_live',
      1,
      20_000
    );
    await harness.settle();
    expect(harness.pgCallCount).toBe(1);
    expect(harness.meta.get('lastBriefingExcerptPersisted')).toBeUndefined();
  });

  it('omits offloaded final text without fetching an R2 body', async () => {
    const part = {
      id: 'large-text',
      messageID: 'final',
      type: 'text',
      text: 'Done for person@example.com. ' + '界'.repeat(1000),
      time: { start: 1000, end: 3000 },
    };
    const harness = makeLiveHarness({
      seedMeta: warmLiveMeta(),
      r2Objects: { 'test/final-part': JSON.stringify(part) },
    });
    await harness.durableObject.ingest(
      [{ type: 'part', data: part }],
      'usr_live',
      'ses_live',
      1,
      10_000,
      { 'part/final/large-text': 'test/final-part' }
    );
    await harness.settle();
    expect(harness.pgCallCount).toBe(0);
    await harness.durableObject.ingest(
      [
        {
          type: 'message',
          data: { id: 'final', role: 'assistant', finish: 'stop', time: { completed: 3000 } },
        },
      ],
      'usr_live',
      'ses_live',
      1,
      20_000
    );
    await harness.settle();
    expect(harness.r2Get).not.toHaveBeenCalled();
    expect(harness.pgCallCount).toBe(0);
  });

  it('omits an offloaded completed message without reading its body', async () => {
    const harness = makeLiveHarness({ seedMeta: warmLiveMeta() });
    await harness.durableObject.ingest(
      [
        {
          type: 'message',
          data: {
            id: 'final',
            role: 'assistant',
            finish: 'stop',
            text: 'Offloaded response',
            time: { completed: 3000 },
          },
        },
      ],
      'usr_live',
      'ses_live',
      1,
      10_000,
      { 'message/final': 'test/final-message' }
    );
    await harness.settle();
    expect(harness.r2Get).not.toHaveBeenCalled();
    expect(harness.pgCallCount).toBe(0);
  });

  it('uses inline final text without reading offloaded tool or reasoning bodies', async () => {
    const harness = makeLiveHarness({ seedMeta: warmLiveMeta() });
    await harness.durableObject.ingest(
      [
        {
          type: 'part',
          data: { id: 'tool', messageID: 'final', type: 'tool', state: { output: 'Tool secret' } },
        },
        {
          type: 'part',
          data: {
            id: 'reasoning',
            messageID: 'final',
            type: 'reasoning',
            text: 'Reasoning secret',
          },
        },
        {
          type: 'part',
          data: {
            id: 'text',
            messageID: 'final',
            type: 'text',
            text: 'Final response.',
            time: { start: 1000, end: 3000 },
          },
        },
        {
          type: 'message',
          data: { id: 'final', role: 'assistant', finish: 'stop', time: { completed: 3000 } },
        },
      ],
      'usr_live',
      'ses_live',
      1,
      10_000,
      { 'part/final/tool': 'test/tool', 'part/final/reasoning': 'test/reasoning' }
    );
    await harness.settle();
    expect(persistedBriefingExcerpt(harness)?.text).toBe('Final response.');
    expect(harness.r2Get).not.toHaveBeenCalled();
    expect(harness.pgCallCount).toBe(1);
  });

  it('reads only the source-row sentinel and omits an over-budget response', async () => {
    const harness = makeLiveHarness({ seedMeta: warmLiveMeta() });
    await harness.durableObject.ingest(
      [
        ...Array.from({ length: 40 }, (_, index) => ({
          type: 'part' as const,
          data: {
            id: `text-${index}`,
            messageID: 'final',
            type: 'text',
            text: 'Response text.',
            time: { start: 1000, end: 3000 },
          },
        })),
        {
          type: 'message',
          data: { id: 'final', role: 'assistant', finish: 'stop', time: { completed: 3000 } },
        },
      ],
      'usr_live',
      'ses_live',
      1,
      10_000
    );
    await harness.settle();
    expect(harness.partRowsRead).toBe(33);
    expect(harness.pgCallCount).toBe(0);
    expect(harness.r2Get).not.toHaveBeenCalled();
  });

  it('omits oversized inline response evidence without persisting a truncated prefix', async () => {
    const harness = makeLiveHarness({ seedMeta: warmLiveMeta() });
    await harness.durableObject.ingest(
      [
        {
          type: 'part',
          data: {
            id: 'oversized-text',
            messageID: 'final',
            type: 'text',
            text: 'token=' + 'x'.repeat(8192),
            time: { start: 1000, end: 3000 },
          },
        },
        {
          type: 'message',
          data: { id: 'final', role: 'assistant', finish: 'stop', time: { completed: 3000 } },
        },
      ],
      'usr_live',
      'ses_live',
      1,
      10_000
    );
    await harness.settle();
    expect(harness.pgCallCount).toBe(0);
    expect(harness.r2Get).not.toHaveBeenCalled();
  });

  it('builds the excerpt from at most the source-row limit', async () => {
    const harness = makeLiveHarness({ seedMeta: { status: 'busy' } });
    await harness.durableObject.ingest(
      [
        ...Array.from({ length: 200 }, (_, index) => ({
          type: 'part' as const,
          data: { id: `text-${index}`, messageID: 'final', type: 'text', text: 'x' },
        })),
        {
          type: 'message' as const,
          data: { id: 'final', role: 'assistant', time: { created: 1, completed: 2 } },
        },
      ],
      'usr_live',
      'ses_live',
      1,
      10_000
    );
    await harness.settle();
    const rowsBeforeIdle = harness.partRowsRead;

    const result = await harness.durableObject.ingest(
      [{ type: 'session_status', data: { status: 'idle' } }],
      'usr_live',
      'ses_live',
      1,
      20_000
    );
    await harness.settle();

    expect(result).toMatchObject({
      accepted: true,
      attentionSignals: [
        {
          signalId: 'final',
          kind: 'completed',
          messageExcerpt: 'x'.repeat(BRIEFING_MAX_EXCERPT_SOURCE_ROWS),
        },
      ],
    });
    expect(harness.partRowsRead - rowsBeforeIdle).toBeLessThanOrEqual(
      BRIEFING_MAX_EXCERPT_SOURCE_ROWS + 1
    );
  });

  it('limits the excerpt read to a text byte budget', async () => {
    const harness = makeLiveHarness({ seedMeta: { status: 'busy' } });
    await harness.durableObject.ingest(
      [
        ...Array.from({ length: 40 }, (_, index) => ({
          type: 'part' as const,
          data: { id: `blank-${index}`, messageID: 'final', type: 'text', text: ' '.repeat(1000) },
        })),
        {
          type: 'message' as const,
          data: { id: 'final', role: 'assistant', time: { created: 1, completed: 2 } },
        },
      ],
      'usr_live',
      'ses_live',
      1,
      10_000
    );
    await harness.settle();
    const rowsBeforeIdle = harness.partRowsRead;

    const result = await harness.durableObject.ingest(
      [{ type: 'session_status', data: { status: 'idle' } }],
      'usr_live',
      'ses_live',
      1,
      20_000
    );
    await harness.settle();

    expect(result).toMatchObject({
      accepted: true,
      attentionSignals: [{ signalId: 'final', kind: 'completed', messageExcerpt: '' }],
    });
    expect(harness.partRowsRead - rowsBeforeIdle).toBeLessThanOrEqual(
      BRIEFING_MAX_EXCERPT_SOURCE_ROWS + 1
    );
  });

  it('keeps the snippet of a large single text part', async () => {
    const harness = makeLiveHarness({ seedMeta: { status: 'busy' } });
    await harness.durableObject.ingest(
      [
        {
          type: 'part',
          data: {
            id: 'long-text',
            messageID: 'final',
            type: 'text',
            text: `${'z'.repeat(20_000)} tail`,
          },
        },
        {
          type: 'message',
          data: { id: 'final', role: 'assistant', time: { created: 1, completed: 2 } },
        },
      ],
      'usr_live',
      'ses_live',
      1,
      10_000
    );
    await harness.settle();
    const rowsBeforeIdle = harness.partRowsRead;

    const result = await harness.durableObject.ingest(
      [{ type: 'session_status', data: { status: 'idle' } }],
      'usr_live',
      'ses_live',
      1,
      20_000
    );
    await harness.settle();

    expect(result).toMatchObject({
      accepted: true,
      attentionSignals: [
        { signalId: 'final', kind: 'completed', messageExcerpt: `${'z'.repeat(97)}...` },
      ],
    });
    expect(harness.partRowsRead - rowsBeforeIdle).toBe(1);
  });

  it('does not reuse a prior producer timestamp for a legacy status transition', async () => {
    const harness = makeLiveHarness({
      seedMeta: {
        status: 'busy',
        statusOccurredAt: '2026-07-24T07:59:00.000Z',
      },
    });
    const result = await harness.durableObject.ingest(
      [{ type: 'session_status', data: { status: 'question' } }],
      'usr_live',
      'ses_live',
      1,
      10_000
    );
    expect(result.changes).toEqual(
      expect.arrayContaining([
        { name: 'status', value: 'question' },
        { name: 'statusOccurredAt', value: null },
      ])
    );
    await harness.settle();
  });
  it('delivers delayed historical status without regressing current local or live state', async () => {
    const harness = makeLiveHarness({
      seedMeta: {
        status: 'idle',
        statusOccurredAt: '2026-07-24T08:05:00.000Z',
      },
    });
    const result = await harness.durableObject.ingest(
      [
        {
          type: 'session_status',
          data: { status: 'question', occurredAt: '2026-07-24T07:59:00.000Z' },
        },
      ],
      'usr_live',
      'ses_live',
      1,
      20_000
    );
    expect(harness.meta.get('status')).toBe('idle');
    expect(harness.meta.get('statusOccurredAt')).toBe('2026-07-24T08:05:00.000Z');
    expect(result.changes).toEqual(
      expect.arrayContaining([
        { name: 'status', value: 'question' },
        { name: 'statusOccurredAt', value: '2026-07-24T07:59:00.000Z' },
      ])
    );
    if (result.accepted) expect(result.attentionSignals).toEqual([]);
    await harness.settle();
    expect(harness.pgCallCount).toBe(0);
  });
  it('delivers source time when an identical untimestamped snapshot was already committed', async () => {
    const harness = makeLiveHarness({ seedMeta: { status: 'question' } });
    const result = await harness.durableObject.ingest(
      [
        {
          type: 'session_status',
          data: {
            status: 'question',
            previousStatus: 'busy',
            occurredAt: '2026-07-24T07:59:00.000Z',
          },
        },
      ],
      'usr_live',
      'ses_live',
      1,
      20_000
    );
    expect(result.changes).toEqual(
      expect.arrayContaining([
        { name: 'status', value: 'question' },
        { name: 'statusOccurredAt', value: '2026-07-24T07:59:00.000Z' },
      ])
    );
    if (result.accepted) expect(result.attentionSignals).toEqual([]);
    await harness.settle();
  });

  it('does not regress local status when an old envelope is skipped', async () => {
    const harness = makeLiveHarness();
    await harness.durableObject.ingest(
      [
        {
          type: 'session_status',
          data: {
            status: 'idle',
            previousStatus: 'question',
            occurredAt: '2026-07-24T08:05:00.000Z',
          },
        },
      ],
      'usr_live',
      'ses_live',
      1,
      20_000
    );
    await harness.settle();
    const result = await harness.durableObject.ingest(
      [
        {
          type: 'session_status',
          data: {
            status: 'question',
            previousStatus: 'busy',
            occurredAt: '2026-07-24T07:59:00.000Z',
          },
        },
      ],
      'usr_live',
      'ses_live',
      1,
      10_000
    );
    await harness.settle();
    expect(result.changes).toEqual([]);
    expect(harness.meta.get('status')).toBe('idle');
  });

  it('projects the newest transition identity when same-millisecond statuses arrive out of order', async () => {
    const harness = makeLiveHarness();
    const occurredAt = '2026-07-24T07:59:00.000Z';
    const latest = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
    await harness.durableObject.ingest(
      [
        {
          type: 'session_status',
          data: { status: 'busy', previousStatus: 'question', occurredAt, transitionId: latest },
        },
        {
          type: 'session_status',
          data: {
            status: 'question',
            previousStatus: 'busy',
            occurredAt,
            transitionId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
          },
        },
        {
          type: 'session_status',
          data: {
            status: 'busy',
            previousStatus: 'idle',
            occurredAt,
            transitionId: '01ARZ3NDEKTSV4RRFFQ69G5FAT',
          },
        },
      ],
      'usr_live',
      'ses_live',
      1,
      20_000
    );
    await harness.settle();
    expect(harness.meta.get('status')).toBe('busy');
    expect(harness.meta.get('statusTransitionId')).toBe(latest);
  });
  it('keeps the newer equal-millisecond status when an older identity arrives later', async () => {
    const harness = makeLiveHarness();
    const occurredAt = '2026-07-24T07:59:00.000Z';
    await harness.durableObject.ingest(
      [
        {
          type: 'session_status',
          data: {
            status: 'busy',
            previousStatus: 'question',
            occurredAt,
            transitionId: '01ARZ3NDEKTSV4RRFFQ69G5FAW',
          },
        },
      ],
      'usr_live',
      'ses_live',
      1,
      20_000
    );
    await harness.settle();
    const result = await harness.durableObject.ingest(
      [
        {
          type: 'session_status',
          data: {
            status: 'question',
            previousStatus: 'busy',
            occurredAt,
            transitionId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
          },
        },
      ],
      'usr_live',
      'ses_live',
      1,
      30_000
    );
    await harness.settle();
    expect(harness.meta.get('status')).toBe('busy');
    expect(harness.meta.get('statusTransitionId')).toBe('01ARZ3NDEKTSV4RRFFQ69G5FAW');
    expect(result.changes).toEqual(
      expect.arrayContaining([
        { name: 'status', value: 'question' },
        { name: 'statusTransitionId', value: '01ARZ3NDEKTSV4RRFFQ69G5FAV' },
      ])
    );
    if (result.accepted) expect(result.attentionSignals).toEqual([]);
  });

  it('re-emits every extracted metadata key on repeated deliveries without unused shadow rows', async () => {
    // A pre-existing retired shadow row is ignored rather than suppressing delivery.
    const harness = makeLiveHarness({ seedMeta: { title: 'Hello' } });
    const items: IngestBatch = [
      { type: 'session', data: { title: 'Hello', parentID: 'ses_parent' } },
      {
        type: 'kilo_meta',
        data: {
          platform: 'cli',
          orgId: 'org_org',
          gitUrl: 'https://github.com/acme/repo',
          gitBranch: 'main',
        },
      },
      {
        type: 'session_pr_link',
        data: {
          platform: 'github',
          prUrl: 'https://github.com/acme/repo/pull/42',
          prNumber: 42,
          headRef: 'main',
          headSha: 'abc123',
        },
      },
    ];
    const expectedChanges = [
      { name: 'title', value: 'Hello' },
      { name: 'parentId', value: 'ses_parent' },
      { name: 'platform', value: 'cli' },
      { name: 'orgId', value: 'org_org' },
      { name: 'gitUrl', value: 'https://github.com/acme/repo' },
      { name: 'gitBranch', value: 'main' },
      { name: 'prPlatform', value: 'github' },
      { name: 'prUrl', value: 'https://github.com/acme/repo/pull/42' },
      { name: 'prNumber', value: '42' },
      { name: 'prHeadRef', value: 'main' },
      { name: 'prHeadSha', value: 'abc123' },
    ];

    const first = await harness.durableObject.ingest(items, 'usr_live', 'ses_live', 1, 10_000, {
      session: 'items/session',
    });
    const second = await harness.durableObject.ingest(items, 'usr_live', 'ses_live', 1, 20_000, {
      session: 'items/session',
    });
    await harness.settle();

    expect(first).toMatchObject({ accepted: true });
    expect(second).toMatchObject({ accepted: true });
    if (first.accepted) {
      expect(first.changes).toEqual(expectedChanges);
      expect(first.attentionSignals).toEqual([]);
    }
    if (second.accepted) {
      expect(second.changes).toEqual(expectedChanges);
      expect(second.attentionSignals).toEqual([]);
    }
    expect(harness.meta.get('orgId')).toBe('org_org');
    expect(harness.meta.get('title')).toBe('Hello');
    for (const retiredShadowKey of [
      'parentId',
      'platform',
      'gitUrl',
      'gitBranch',
      'prPlatform',
      'prUrl',
      'prNumber',
      'prHeadRef',
      'prHeadSha',
    ]) {
      expect(harness.meta.has(retiredShadowKey)).toBe(false);
    }
  });

  it('re-emits repeated status metadata without duplicate attention signals or live-state regression', async () => {
    const occurredAt = '2026-07-24T08:00:00.000Z';
    const transitionId = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
    const harness = makeLiveHarness({ seedMeta: { status: 'busy' } });
    const items: IngestBatch = [
      { type: 'session_status', data: { status: 'question', occurredAt, transitionId } },
    ];

    const first = await harness.durableObject.ingest(items, 'usr_live', 'ses_live', 1, 20_000);
    const second = await harness.durableObject.ingest(items, 'usr_live', 'ses_live', 1, 30_000);
    await harness.settle();

    const statusChanges = [
      { name: 'status', value: 'question' },
      { name: 'statusOccurredAt', value: occurredAt },
      { name: 'statusTransitionId', value: transitionId },
    ];
    expect(first).toMatchObject({ accepted: true });
    expect(second).toMatchObject({ accepted: true });
    if (first.accepted) {
      expect(first.changes).toEqual(statusChanges);
      expect(first.attentionSignals).toHaveLength(1);
    }
    if (second.accepted) {
      expect(second.changes).toEqual(statusChanges);
      expect(second.attentionSignals).toEqual([]);
    }
    expect(harness.meta.get('status')).toBe('question');
    expect(harness.meta.get('statusOccurredAt')).toBe(occurredAt);
    expect(harness.meta.get('statusTransitionId')).toBe(transitionId);
    expect(harness.pgCallCount).toBe(0);
  });

  describe('metrics alarm lifecycle', () => {
    it.each([
      { reason: 'completed', expected: 'completed' },
      { reason: 'error', expected: 'error' },
      { reason: 'interrupted', expected: 'interrupted' },
      { reason: 'superseded', expected: 'completed' },
    ] as const)(
      'emits valid $expected metrics once for a legitimate $reason close and keeps it on replay',
      async ({ reason, expected }) => {
        const harness = makeLiveHarness();
        const close = SessionItemSchema.parse({
          ...autoTurnClose,
          data: { ...autoTurnClose.data, reason },
        });
        const closedAt = Date.now();
        await harness.durableObject.ingest(
          [{ type: 'session_open', data: {} }],
          'usr_live',
          'ses_live',
          1,
          closedAt - 1
        );
        await harness.durableObject.ingest([close], 'usr_live', 'ses_live', 1, closedAt);
        expect(harness.meta.get('closeReason')).toBe(expected);
        const storedClose = harness.itemRows.get('session_close');
        expect(storedClose && JSON.parse(storedClose.item_data)).toEqual(close.data);
        const closeAlarm = harness.alarmAt;

        // A stale replayed close leaves the stored close and its alarm unchanged.
        await harness.durableObject.ingest([close], 'usr_live', 'ses_live', 1, closedAt - 2);
        expect(harness.itemRows.get('session_close')).toEqual(storedClose);
        expect(harness.alarmAt).toBe(closeAlarm);

        // Apply the actual o11y RPC validation rather than accepting an arbitrary mock payload.
        harness.ingestSessionMetrics.mockImplementationOnce(async params => {
          expect(SessionMetricsParamsSchema.parse(params).terminationReason).toBe(expected);
        });
        harness.meta.set('metricsAlarmAt', String(Date.now() - 1));
        await expect(harness.durableObject.alarm()).resolves.toBeUndefined();
        expect(harness.ingestSessionMetrics).toHaveBeenCalledTimes(1);
        expect(harness.meta.get('closeReason')).toBe(expected);
        expect(harness.itemRows.get('session_close')).toEqual(storedClose);
        expect(harness.meta.get('metricsEmitted')).toBe('true');
        expect(harness.meta.has('metricsAlarmAt')).toBe(false);
        expect(harness.alarmAt).toBeNull();
        await harness.durableObject.alarm();
        expect(harness.ingestSessionMetrics).toHaveBeenCalledTimes(1);
        expect(harness.alarmAt).toBeNull();
        await harness.settle();
      }
    );

    it('keeps abandoned as the missing close reason default', async () => {
      const harness = makeLiveHarness();
      await harness.durableObject.ingest(
        [{ type: 'session_open', data: {} }],
        'usr_live',
        'ses_live',
        1
      );
      harness.meta.set('metricsAlarmAt', String(Date.now() - 1));
      await harness.durableObject.alarm();
      expect(harness.ingestSessionMetrics).toHaveBeenCalledWith(
        expect.objectContaining({ terminationReason: 'abandoned' })
      );
      await harness.settle();
    });

    it.each([1, 0])(
      'retains scoped attribution when a legacy v%s upload continues the turn',
      async version => {
        const scopedOrganization = crypto.randomUUID();
        const harness = makeLiveHarness({
          seedMeta: {
            metricsOrganizationId: scopedOrganization,
            metricsAlarmAt: String(Date.now() + INACTIVITY_TIMEOUT_MS),
          },
        });

        await harness.durableObject.ingest(
          version === 1
            ? [{ type: 'session_close', data: { reason: 'completed' } }]
            : [{ type: 'kilo_meta', data: { platform: 'cli' } }],
          'usr_live',
          'ses_live',
          version
        );
        harness.meta.set('metricsAlarmAt', String(Date.now() - 1));
        await harness.durableObject.alarm();

        expect(harness.ingestSessionMetrics).toHaveBeenCalledWith(
          expect.objectContaining({ organizationId: scopedOrganization })
        );
      }
    );

    it.each([
      { version: 1, kind: 'close' },
      { version: 1, kind: 'metadata' },
      { version: 0, kind: 'metadata' },
    ])(
      'uses verified attribution when a scoped v$version $kind continues a legacy turn',
      async ({ version, kind }) => {
        const scopedOrganization = crypto.randomUUID();
        const harness = makeLiveHarness();
        await harness.durableObject.ingest(
          [{ type: 'session_open', data: {} }],
          'usr_live',
          'ses_live',
          1
        );
        await harness.durableObject.ingestScoped(
          kind === 'close'
            ? [{ type: 'session_close', data: { reason: 'completed' } }]
            : [{ type: 'kilo_meta', data: { platform: 'cli' } }],
          'usr_live',
          'ses_live',
          version,
          Date.now(),
          scopedOrganization
        );
        await harness.durableObject.ingest(
          [{ type: 'session_close', data: { reason: 'completed' } }],
          'usr_live',
          'ses_live',
          1
        );
        harness.meta.set('metricsAlarmAt', String(Date.now() - 1));
        await harness.durableObject.alarm();

        expect(harness.ingestSessionMetrics).toHaveBeenCalledWith(
          expect.objectContaining({ organizationId: scopedOrganization })
        );
      }
    );

    it('publishes a scoped turn without staging a manifest in R2, then attributes a new legacy turn separately', async () => {
      const scopedOrganization = crypto.randomUUID();
      const legacyOrganization = crypto.randomUUID();
      const harness = makeLiveHarness({
        sessionRow: { worktreeId: null, organizationId: legacyOrganization, parentSessionId: null },
      });

      const scopedOpen = await harness.durableObject.ingestScoped(
        [{ type: 'session_open', data: {} }],
        'usr_live',
        'ses_live',
        1,
        Date.now(),
        scopedOrganization
      );
      expect(scopedOpen).toMatchObject({ accepted: true });
      await harness.durableObject.ingest(
        [
          { type: 'session_open', data: {} },
          { type: 'kilo_meta', data: { platform: 'cli', orgId: crypto.randomUUID() } },
          { type: 'session_close', data: { reason: 'completed' } },
        ],
        'usr_live',
        'ses_live',
        1
      );
      harness.meta.set('metricsAlarmAt', String(Date.now() - 1));
      await harness.durableObject.alarm();

      expect(harness.ingestSessionMetrics).toHaveBeenCalledWith(
        expect.objectContaining({ organizationId: legacyOrganization })
      );
    });

    it('ignores a client-supplied kilo_meta orgId when emitting metrics for a personal session', async () => {
      const spoofedOrganization = crypto.randomUUID();
      const harness = makeLiveHarness();

      await harness.durableObject.ingest(
        [
          { type: 'session_open', data: {} },
          { type: 'kilo_meta', data: { platform: 'cli', orgId: spoofedOrganization } },
          { type: 'session_close', data: { reason: 'completed' } },
        ],
        'usr_live',
        'ses_live',
        1
      );
      harness.meta.set('metricsAlarmAt', String(Date.now() - 1));
      await harness.durableObject.alarm();

      expect(harness.ingestSessionMetrics).toHaveBeenCalledWith(
        expect.objectContaining({ organizationId: undefined })
      );
    });

    it('truncates legacy oversized stored model ids before emitting metrics', async () => {
      const harness = makeLiveHarness({
        seedMeta: {
          kiloUserId: 'usr_live',
          sessionId: 'ses_live',
          metricsAlarmAt: String(Date.now() - 1),
        },
      });
      harness.itemRows.set('kilo_meta', {
        id: 1,
        item_id: 'kilo_meta',
        item_type: 'kilo_meta',
        item_data: JSON.stringify({ platform: 'cli' }),
        ingested_at: null,
        item_data_r2_key: null,
        cost_usd: null,
      });
      harness.itemRows.set('model', {
        id: 2,
        item_id: 'model',
        item_type: 'model',
        item_data: JSON.stringify([{ id: 'm'.repeat(MAX_SESSION_MODEL_ID_LENGTH + 50) }]),
        ingested_at: null,
        item_data_r2_key: null,
        cost_usd: null,
      });

      await harness.durableObject.alarm();

      const emitted = harness.ingestSessionMetrics.mock.calls[0]?.[0] as { model?: string };
      expect(emitted.model).toBe('m'.repeat(MAX_SESSION_MODEL_ID_LENGTH));
      expect(SessionMetricsParamsSchema.safeParse(emitted).success).toBe(true);
    });

    it('retains the close drain alarm across final-response and straggler ingests', async () => {
      const harness = makeLiveHarness();
      const before = Date.now();
      await harness.durableObject.ingest(
        [{ type: 'session_open', data: {} }],
        'usr_live',
        'ses_live',
        1
      );
      expect(harness.alarmAt).toBeGreaterThanOrEqual(before + INACTIVITY_TIMEOUT_MS);
      await harness.durableObject.ingest(
        [{ type: 'session_close', data: { reason: 'completed' } }],
        'usr_live',
        'ses_live',
        1
      );
      const closeAlarm = harness.alarmAt;
      expect(closeAlarm).toBeLessThanOrEqual(Date.now() + POST_CLOSE_DRAIN_MS);
      await harness.durableObject.ingest(
        [
          {
            type: 'message',
            data: {
              ...assistantItem('final', 0.1).data,
              finish: 'stop',
              text: 'Completed the change.',
              time: { completed: 20_000 },
            },
          },
        ],
        'usr_live',
        'ses_live',
        1,
        20_000
      );
      await harness.settle();
      expect(harness.lastPgSet).toHaveProperty('briefing_excerpt');
      expect(harness.alarmAt).toBe(closeAlarm);
      expect(harness.meta.get('metricsAlarmAt')).toBe(String(closeAlarm));
      expect(harness.ingestSessionMetrics).not.toHaveBeenCalled();
    });

    it('re-arms an early alarm and emits due metrics once without scheduling another job', async () => {
      const harness = makeLiveHarness();
      await harness.durableObject.ingest(
        [{ type: 'session_open', data: {} }],
        'usr_live',
        'ses_live',
        1
      );
      const scheduled = harness.alarmAt;
      await harness.durableObject.alarm();
      expect(harness.alarmAt).toBe(scheduled);
      expect(harness.ingestSessionMetrics).not.toHaveBeenCalled();
      harness.meta.set('metricsAlarmAt', String(Date.now() - 1));
      await harness.durableObject.alarm();
      expect(harness.ingestSessionMetrics).toHaveBeenCalledTimes(1);
      expect(harness.meta.get('metricsEmitted')).toBe('true');
      expect(harness.meta.has('metricsAlarmAt')).toBe(false);
      expect(harness.alarmAt).toBeNull();
      await harness.durableObject.alarm();
      expect(harness.ingestSessionMetrics).toHaveBeenCalledTimes(1);
      expect(harness.alarmAt).toBeNull();
    });

    it('reports a running total that no longer matches the stored rows', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const harness = makeLiveHarness({
          seedMeta: {
            kiloUserId: 'usr_live',
            sessionId: 'ses_live',
            runningAssistantCostUsd: '0.5',
            metricsAlarmAt: String(Date.now() - 1),
          },
          seedMessageRows: [
            { item_data: JSON.stringify(assistantItem('existing-turn', 0.25).data) },
          ],
        });

        await harness.durableObject.alarm();

        expect(harness.ingestSessionMetrics).toHaveBeenCalledTimes(1);
        expect(harness.ingestSessionMetrics).toHaveBeenCalledWith(
          expect.objectContaining({ metricsBounded: false, totalCost: 0.25 })
        );
        expect(warn).toHaveBeenCalledWith(
          'SessionIngestDO session cost total diverges from its stored rows',
          { storedUsd: 0.5, recomputedUsd: 0.25 }
        );
        expect(harness.meta.get('runningAssistantCostUsd')).toBe('0.25');
      } finally {
        warn.mockRestore();
      }
    });

    it('reads a fixed window of a history longer than the ceiling and states the partial figures', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const harness = makeLiveHarness({
          seedMeta: {
            kiloUserId: 'usr_live',
            sessionId: 'ses_live',
            runningAssistantCostUsd: '2.5',
            metricsAlarmAt: String(Date.now() - 1),
          },
        });
        const seedRow = (
          id: number,
          itemId: string,
          itemType: string,
          data: Record<string, unknown>
        ) => {
          harness.itemRows.set(itemId, {
            id,
            item_id: itemId,
            item_type: itemType,
            item_data: JSON.stringify(data),
            ingested_at: null,
            item_data_r2_key: null,
            cost_usd: null,
          });
        };
        // The single-row anchors of a session whose newest rows fill the read.
        seedRow(1, 'session', 'session', { time: { created: 1000, updated: 61_000 } });
        seedRow(2, 'kilo_meta', 'kilo_meta', { platform: 'cli', orgId: 'org_live' });
        // One row past the read ceiling.
        for (let index = 0; index <= SESSION_METRICS_WINDOW_MAX_ROWS; index += 1) {
          const id = `m${String(index).padStart(5, '0')}`;
          seedRow(index + 3, `message/${id}`, 'message', userItem(id).data);
        }

        await harness.durableObject.alarm();

        expect(harness.metricsWindowRowsRead).toBe(SESSION_METRICS_WINDOW_MAX_ROWS);
        expect(harness.ingestSessionMetrics).toHaveBeenCalledWith(
          expect.objectContaining({
            metricsBounded: true,
            // The counted figures cover the read; the cost comes from the running total.
            totalTurns: SESSION_METRICS_WINDOW_MAX_ROWS,
            totalCost: 2.5,
            // The anchors outside the read identify the session.
            platform: 'cli',
            organizationId: undefined,
            sessionDurationMs: 60_000,
          })
        );
        expect(harness.ingestSessionMetrics).toHaveBeenCalledWith(
          expect.objectContaining({ metricsBounded: true, timeToFirstResponseMs: undefined })
        );
        expect(warn).not.toHaveBeenCalled();
        expect(harness.meta.get('metricsEmitted')).toBe('true');
      } finally {
        warn.mockRestore();
      }
    });

    it('seeds a missing running total from the stored rows on a bounded close', async () => {
      const assistant = assistantItem('legacy-turn', 0.125);
      const oversizedBody = JSON.stringify({
        ...assistant.data,
        text: 'x'.repeat(SESSION_METRICS_WINDOW_MAX_ROW_BYTES + 1),
      });
      const harness = makeLiveHarness({
        seedMeta: {
          kiloUserId: 'usr_live',
          sessionId: 'ses_live',
          metricsAlarmAt: String(Date.now() - 1),
          runningCostSeedCursor: '1',
          runningCostSeedTotalUsd: '0',
        },
        seedMessageRows: [{ item_data: oversizedBody }],
      });

      await harness.durableObject.alarm();

      expect(harness.ingestSessionMetrics).toHaveBeenCalledWith(
        expect.objectContaining({
          metricsBounded: true,
          totalCost: 0.125,
        })
      );
      expect(harness.meta.get('runningAssistantCostUsd')).toBe('0.125');
      expect(harness.meta.has(RUNNING_COST_SEED_CURSOR_META_KEY)).toBe(false);
      expect(harness.meta.has(RUNNING_COST_SEED_TOTAL_META_KEY)).toBe(false);
      expect(harness.costSeedRowsRead).toBe(1);
    });

    it('falls back to the bounded window total when the close-path seed exceeds its budget', async () => {
      const totalRows = SESSION_METRICS_WINDOW_MAX_ROWS + 1;
      const rows = Array.from({ length: totalRows }, (_, index) =>
        index === totalRows - 1
          ? {
              item_id: `message/newest-${index}`,
              item_data: JSON.stringify(assistantItem(`newest-${index}`, 0.25).data),
            }
          : {
              item_id: `message/seed-${index}`,
              item_data: JSON.stringify(userItem(`seed-${index}`).data),
            }
      );
      const harness = makeLiveHarness({
        seedMeta: {
          kiloUserId: 'usr_live',
          sessionId: 'ses_live',
          metricsAlarmAt: String(Date.now() - 1),
        },
        seedMessageRows: rows,
      });

      await harness.durableObject.alarm();

      expect(harness.costSeedRowsRead).toBe(SESSION_METRICS_WINDOW_MAX_ROWS);
      expect(harness.meta.has('runningAssistantCostUsd')).toBe(false);
      expect(harness.ingestSessionMetrics).toHaveBeenCalledWith(
        expect.objectContaining({
          metricsBounded: true,
          totalCost: 0.25,
        })
      );
    });

    it('seeds a running total when the close-path seed ends exactly on its row budget', async () => {
      const rows = Array.from({ length: SESSION_METRICS_WINDOW_MAX_ROWS }, (_, index) => {
        if (index === 0) {
          return {
            item_id: 'message/oversized',
            item_data: JSON.stringify({
              ...userItem('oversized').data,
              text: 'x'.repeat(SESSION_METRICS_WINDOW_MAX_ROW_BYTES + 1),
            }),
          };
        }
        return {
          item_id: `message/exact-${index}`,
          item_data: '{}',
          cost_usd: index === 1 ? 0.25 : 0,
        };
      });
      const harness = makeLiveHarness({
        seedMeta: {
          kiloUserId: 'usr_live',
          sessionId: 'ses_live',
          metricsAlarmAt: String(Date.now() - 1),
        },
        seedMessageRows: rows,
      });

      await harness.durableObject.alarm();

      expect(harness.costSeedRowsRead).toBe(SESSION_METRICS_WINDOW_MAX_ROWS);
      expect(harness.meta.get('runningAssistantCostUsd')).toBe('0.25');
      expect(harness.ingestSessionMetrics).toHaveBeenCalledWith(
        expect.objectContaining({
          metricsBounded: true,
          totalCost: 0.25,
        })
      );
    });

    it('treats a body above the per-row ceiling as a partial read', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const harness = makeLiveHarness({
          seedMeta: {
            kiloUserId: 'usr_live',
            sessionId: 'ses_live',
            runningAssistantCostUsd: '0.4',
            metricsAlarmAt: String(Date.now() - 1),
          },
          seedMessageRows: [
            {
              item_data: JSON.stringify({
                ...userItem('huge').data,
                text: 'x'.repeat(SESSION_METRICS_WINDOW_MAX_ROW_BYTES + 1),
              }),
            },
            { item_data: JSON.stringify(userItem('small').data) },
          ],
        });

        await harness.durableObject.alarm();

        expect(harness.ingestSessionMetrics).toHaveBeenCalledWith(
          expect.objectContaining({
            metricsBounded: true,
            timeToFirstResponseMs: undefined,
            totalTurns: 1,
            // The stored total covers the rows the read left out.
            totalCost: 0.4,
          })
        );
        // A partial read has nothing to compare against the stored total.
        expect(warn).not.toHaveBeenCalled();
        expect(harness.meta.get('runningAssistantCostUsd')).toBe('0.4');
      } finally {
        warn.mockRestore();
      }
    });

    it('still emits for a session whose scanned bodies were all dropped', async () => {
      const oversizedBody = JSON.stringify({
        ...userItem('huge').data,
        text: 'x'.repeat(SESSION_METRICS_WINDOW_MAX_ROW_BYTES + 1),
      });
      const harness = makeLiveHarness({
        seedMeta: {
          kiloUserId: 'usr_live',
          sessionId: 'ses_live',
          runningAssistantCostUsd: '0.75',
          metricsAlarmAt: String(Date.now() - 1),
        },
        seedMessageRows: [{ item_data: oversizedBody }, { item_data: oversizedBody }],
      });

      await harness.durableObject.alarm();

      expect(harness.ingestSessionMetrics).toHaveBeenCalledWith(
        expect.objectContaining({
          metricsBounded: true,
          totalTurns: 0,
          totalCost: 0.75,
        })
      );
      expect(harness.meta.get('metricsEmitted')).toBe('true');
    });

    it('keeps a newer open alarm that interleaves with metrics emission', async () => {
      const harness = makeLiveHarness({
        seedMeta: {
          kiloUserId: 'usr_live',
          sessionId: 'ses_live',
          metricsAlarmAt: String(Date.now() - 1),
        },
        seedMessageRows: [{ item_data: JSON.stringify(assistantItem('existing-turn', 0.1).data) }],
      });
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      harness.ingestSessionMetrics.mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
      });
      const emission = harness.durableObject.alarm();
      await entered.promise;
      await harness.durableObject.ingest(
        [{ type: 'session_open', data: {} }],
        'usr_live',
        'ses_live',
        1
      );
      const newerAlarm = harness.alarmAt;
      release.resolve();
      await emission;
      expect(harness.alarmAt).toBe(newerAlarm);
      expect(harness.meta.get('metricsAlarmAt')).toBe(String(newerAlarm));
    });

    it('does not emit metrics or re-arm a deleted session', async () => {
      const harness = makeLiveHarness({ seedMeta: { deleted: 'true' } });
      await harness.durableObject.alarm();
      expect(harness.ingestSessionMetrics).not.toHaveBeenCalled();
      expect(harness.storage.setAlarm).not.toHaveBeenCalled();
    });
  });

  it('guards the live summary by the activity time it rides with', async () => {
    const harness = makeLiveHarness();
    const ingestedAt = 1_700_000_000_000;

    await harness.durableObject.ingest(
      [assistantItem('m1', 0.15), toolPart('p1', 'running', 'src/auth.ts')],
      'usr_live',
      'ses_live',
      1,
      ingestedAt
    );
    await harness.settle();

    const set = harness.lastPgSet!;
    expect(set).toHaveProperty('live_summary');
    // A slower in-flight write of an older batch must not replace a newer
    // summary, so the write is a CASE on the stored activity, like its siblings.
    expect(sqlContainsCase(set.live_summary)).toBe(true);
    const summarySql = sqlFragmentText(set.live_summary);
    expect(summarySql).toContain(new Date(ingestedAt).toISOString());
    expect(summarySql).toContain('auth.ts');
  });

  it('folds only the items the timestamp guard stored into the live summary', async () => {
    const harness = makeLiveHarness();
    const newer = 1_700_000_100_000;
    const older = 1_700_000_000_000;

    await harness.durableObject.ingest(
      [assistantItem('m1', 0.15), toolPart('p1', 'running', 'src/auth.ts')],
      'usr_live',
      'ses_live',
      1,
      newer
    );
    await harness.settle();
    expect(harness.meta.get('liveSummaryState')).toContain('auth.ts');

    // A replay of an older version of a part the DO already holds newer is
    // skipped by the guard, so it must not move the step either.
    await harness.durableObject.ingest(
      [toolPart('p1', 'running', 'src/stale.ts')],
      'usr_live',
      'ses_live',
      1,
      older
    );
    await harness.settle();
    const state = harness.meta.get('liveSummaryState') ?? '';
    expect(state).toContain('auth.ts');
    expect(state).not.toContain('stale.ts');
  });

  it('persists activity + cost on first assistant message batch', async () => {
    const harness = makeLiveHarness();
    const ingestedAt = 1_700_000_000_000;

    await harness.durableObject.ingest(
      [assistantItem('m1', 0.15)],
      'usr_live',
      'ses_live',
      1,
      ingestedAt
    );
    await harness.settle();

    expect(harness.pgCallCount).toBe(1);
    expect(harness.lastPgSet).toBeDefined();
    const set = harness.lastPgSet!;
    expect(set).toHaveProperty('total_cost_microdollars');
    expect(set).toHaveProperty('last_activity_at');
    expect(sqlContainsCase(set.total_cost_microdollars)).toBe(true);
    expect(sqlContainsCase(set.last_activity_at)).toBe(true);
    expect(sqlFragmentText(set.total_cost_microdollars)).toContain('150000');
    const activityIso = new Date(ingestedAt).toISOString();
    expect(sqlFragmentText(set.last_activity_at)).toContain(activityIso);
    expect(harness.workspacePgSet).toHaveBeenCalledExactlyOnceWith({
      last_activity_at: activityIso,
    });
    expect(harness.workspacePgWhere).toHaveBeenCalledOnce();
    // Meta advanced only after successful write
    expect(harness.meta.get('lastActivityPersistedValueMs')).toBe(String(ingestedAt));
    expect(harness.meta.get('lastCostPersistedMicrodollars')).toBe('150000');
  });

  it.each([
    ['standalone session', { worktreeId: null, organizationId: null, parentSessionId: null }],
    [
      'child session',
      { worktreeId: 'worktree_live', organizationId: null, parentSessionId: 'ses_parent' },
    ],
  ] as const)('skips workspace activity write for a %s', async (_label, sessionRow) => {
    const harness = makeLiveHarness({ sessionRow });
    await harness.durableObject.ingest(
      [assistantItem('m1', 0.05)],
      'usr_live',
      'ses_live',
      1,
      1_700_000_000_000
    );
    await harness.settle();
    expect(harness.pgCallCount).toBe(1);
    expect(harness.workspacePgSet).not.toHaveBeenCalled();
  });

  it('does not persist activity for session_open / session_close / metadata-only batches', async () => {
    const harness = makeLiveHarness();
    await harness.durableObject.ingest(
      [
        { type: 'session_open', data: {} },
        { type: 'session_close', data: { reason: 'completed' } },
        { type: 'session', data: { title: 'T' } },
        { type: 'kilo_meta', data: { platform: 'cli' } },
      ],
      'usr_live',
      'ses_live',
      1,
      1000
    );
    await harness.settle();
    expect(harness.pgCallCount).toBe(0);
    expect(harness.workspacePgSet).not.toHaveBeenCalled();
  });

  it('does not persist when message is stale-skipped by ingested_at guard', async () => {
    const harness = makeLiveHarness();
    harness.itemRows.set('message/m1', {
      id: 1,
      item_id: 'message/m1',
      item_type: 'message',
      item_data: '{}',
      ingested_at: 5000,
      item_data_r2_key: null,
      cost_usd: null,
    });

    await harness.durableObject.ingest(
      [assistantItem('m1', 0.15)],
      'usr_live',
      'ses_live',
      1,
      1000 // older than existing 5000 → stale skip
    );
    await harness.settle();
    expect(harness.pgCallCount).toBe(0);
  });

  it('idle-only batch after prior assistant messages persists cost (D17)', async () => {
    const priorCost = JSON.stringify({
      role: 'assistant',
      time: { created: 1000 },
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      cost: 0.25,
    });
    const harness = makeLiveHarness({
      seedMeta: {
        status: 'busy',
        lastCostPersistedMicrodollars: '100000',
        lastCostPersistedAtMs: String(Date.now()), // within 30s — idle forces anyway
      },
      seedMessageRows: [{ item_data: priorCost }],
    });

    await harness.durableObject.ingest(
      [{ type: 'session_status', data: { status: 'idle' } }],
      'usr_live',
      'ses_live',
      1,
      Date.now()
    );
    await harness.settle();

    expect(harness.pgCallCount).toBe(1);
    const set = harness.lastPgSet!;
    expect(set).toHaveProperty('total_cost_microdollars');
    expect(set).not.toHaveProperty('last_activity_at'); // no message/part upsert
    expect(sqlFragmentText(set.total_cost_microdollars)).toContain('250000');
    expect(harness.meta.get('lastCostPersistedMicrodollars')).toBe('250000');
  });

  it('terminalized-without-idle batch does not live-persist cost', async () => {
    // session_close is lifecycle only — no idle status change, no message upsert
    const harness = makeLiveHarness({
      seedMessageRows: [
        {
          item_data: JSON.stringify({
            role: 'assistant',
            time: { created: 1000 },
            tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
            cost: 0.5,
          }),
        },
      ],
    });

    await harness.durableObject.ingest(
      [{ type: 'session_close', data: { reason: 'completed' } }],
      'usr_live',
      'ses_live',
      1,
      Date.now()
    );
    await harness.settle();
    expect(harness.pgCallCount).toBe(0);
  });

  it('handles a persist failure', async () => {
    const harness = makeLiveHarness({
      persistError: new Error('postgres down'),
    });
    const ingestedAt = 1_700_000_000_100;

    await harness.durableObject.ingest(
      [assistantItem('m1', 0.1)],
      'usr_live',
      'ses_live',
      1,
      ingestedAt
    );
    await harness.settle();

    expect(harness.pgCallCount).toBe(1);
    expect(harness.meta.get('lastCostPersistedMicrodollars')).toBeUndefined();
    expect(harness.meta.get('lastActivityPersistedValueMs')).toBeUndefined();
  });

  it('one persist call per batch carries exactly the fired columns', async () => {
    const harness = makeLiveHarness();
    await harness.durableObject.ingest(
      [
        {
          type: 'part',
          data: {
            id: 'p1',
            messageID: 'm1',
            type: 'text',
            text: 'hi',
          },
        },
      ],
      'usr_live',
      'ses_live',
      1,
      2_000
    );
    await harness.settle();

    // part → activity only, no cost compute
    expect(harness.pgCallCount).toBe(1);
    expect(harness.waitUntil).toHaveBeenCalledTimes(1);
    const set = harness.lastPgSet!;
    expect(set).toHaveProperty('last_activity_at');
    expect(set).not.toHaveProperty('total_cost_microdollars');
    expect(sqlFragmentText(set.last_activity_at)).toContain(new Date(2000).toISOString());
  });

  it('skips full message cost scan when 30s cost window is closed (KB-3)', async () => {
    const harness = makeLiveHarness({
      seedMeta: {
        lastCostPersistedAtMs: String(Date.now()), // within 30s
        lastCostPersistedMicrodollars: '100000',
        // activity throttle closed so we isolate cost-scan behavior
        lastActivityPersistedAtMs: String(Date.now()),
        lastActivityPersistedValueMs: '9999999999999',
      },
      seedMessageRows: [
        {
          item_data: JSON.stringify({
            role: 'assistant',
            time: { created: 1000 },
            tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
            cost: 0.5,
          }),
        },
      ],
    });

    await harness.durableObject.ingest(
      [assistantItem('m_throttled', 0.99)],
      'usr_live',
      'ses_live',
      1,
      Date.now()
    );
    await harness.settle();

    expect(harness.costScanCount).toBe(0);
    expect(harness.pgCallCount).toBe(0);
    expect(harness.meta.get('lastCostPersistedMicrodollars')).toBe('100000');
  });

  it('persists cost during an idle transition', async () => {
    const priorCost = JSON.stringify({
      role: 'assistant',
      time: { created: 1000 },
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      cost: 0.25,
    });
    const harness = makeLiveHarness({
      seedMeta: {
        status: 'busy',
        lastCostPersistedMicrodollars: '100000',
        lastCostPersistedAtMs: String(Date.now()),
      },
      seedMessageRows: [{ item_data: priorCost }],
    });

    await harness.durableObject.ingest(
      [{ type: 'session_status', data: { status: 'idle' } }],
      'usr_live',
      'ses_live',
      1,
      Date.now()
    );
    await harness.settle();

    // No stored total yet: the idle transition seeds it with the one full read.
    expect(harness.costScanCount).toBe(1);
    expect(harness.pgCallCount).toBe(1);
    expect(sqlFragmentText(harness.lastPgSet!.total_cost_microdollars)).toContain('250000');
    expect(harness.meta.get('lastCostPersistedMicrodollars')).toBe('250000');
  });

  it('keeps the running cost equal to a full recomputation across message versions', async () => {
    const harness = makeLiveHarness();
    await harness.durableObject.ingest(
      [assistantItem('m1', 0.25)],
      'usr_live',
      'ses_live',
      1,
      1_000
    );
    await harness.settle();
    // First persist of a session without a stored total seeds it from the stored rows.
    expect(harness.costScanCount).toBe(1);
    expect(harness.meta.get('runningAssistantCostUsd')).toBe('0.25');

    // A newer version of the same message replaces its contribution: no history read, and
    // the 30s window keeps this batch from persisting.
    await harness.durableObject.ingest(
      [assistantItem('m1', 0.5)],
      'usr_live',
      'ses_live',
      1,
      2_000
    );
    await harness.settle();
    expect(harness.costScanCount).toBe(1);
    expect(harness.meta.get('runningAssistantCostUsd')).toBe('0.5');

    // The idle transition forces the persist and reads the stored total.
    await harness.durableObject.ingest(
      [{ type: 'session_status', data: { status: 'idle' } }],
      'usr_live',
      'ses_live',
      1,
      3_000
    );
    await harness.settle();
    expect(harness.costScanCount).toBe(1);
    expect(sqlFragmentText(harness.lastPgSet!.total_cost_microdollars)).toContain('500000');
    expect(harness.meta.get('lastCostPersistedMicrodollars')).toBe('500000');
  });

  it('persists a stored total without reading the message history', async () => {
    const priorCost = JSON.stringify(assistantItem('prior', 0.5).data);
    const harness = makeLiveHarness({
      seedMeta: {
        status: 'busy',
        runningAssistantCostUsd: '0.5',
        lastCostPersistedMicrodollars: '100000',
        lastCostPersistedAtMs: String(Date.now()),
      },
      seedMessageRows: [{ item_data: priorCost }],
    });

    await harness.durableObject.ingest(
      [{ type: 'session_status', data: { status: 'idle' } }],
      'usr_live',
      'ses_live',
      1,
      Date.now()
    );
    await harness.settle();

    expect(harness.costScanCount).toBe(0);
    expect(sqlFragmentText(harness.lastPgSet!.total_cost_microdollars)).toContain('500000');
    expect(harness.meta.get('lastCostPersistedMicrodollars')).toBe('500000');
  });

  it('seeds a long history in bounded batches whose total matches the stored rows', async () => {
    const stored = Array.from({ length: 40 }, (_, index) =>
      index % 2 === 0
        ? { item_id: `message/s${index}`, item_data: '{}', cost_usd: 0.01 }
        : {
            item_id: `message/s${index}`,
            item_data: JSON.stringify(assistantItem(`s${index}`, 0.02).data),
          }
    );
    const harness = makeLiveHarness({ seedMessageRows: stored });

    await harness.durableObject.ingest(
      [assistantItem('m_new', 0.05)],
      'usr_live',
      'ses_live',
      1,
      1_000
    );
    await harness.settle();

    // 40 stored rows plus the batch's own row, read in batches of 16.
    expect(harness.costSeedRowsRead).toBe(41);
    expect(harness.costScanCount).toBe(3);
    // A body is materialized only for a row that predates the stored contribution.
    expect(harness.costSeedBodyReads).toBe(20);
    const expected = 20 * 0.01 + 20 * 0.02 + 0.05;
    expect(Number(harness.meta.get('runningAssistantCostUsd'))).toBeCloseTo(expected, 10);
    expect(sqlFragmentText(harness.lastPgSet!.total_cost_microdollars)).toContain(
      String(Math.round(expected * 1_000_000))
    );
  });

  it('sums a body above the batch byte ceiling and still moves forward', async () => {
    const filler = 'x'.repeat(RUNNING_COST_SEED_BATCH_BYTES + 1_000_000);
    const harness = makeLiveHarness({
      seedMeta: { status: 'busy' },
      seedMessageRows: [
        {
          item_id: 'message/huge',
          item_data: JSON.stringify({ ...assistantItem('huge', 0.5).data, filler }),
        },
        {
          item_id: 'message/small',
          item_data: JSON.stringify(assistantItem('small', 0.25).data),
        },
      ],
    });

    await harness.durableObject.ingest(
      [{ type: 'session_status', data: { status: 'idle' } }],
      'usr_live',
      'ses_live',
      1,
      1_000
    );
    await harness.settle();

    // The oversized body opens a batch of its own; the next batch sums the row after it.
    expect(harness.costSeedBodyReads).toBe(2);
    expect(harness.costScanCount).toBe(2);
    expect(Number(harness.meta.get('runningAssistantCostUsd'))).toBeCloseTo(0.75, 10);
  });

  it('rolls a batch over when its bodies pass the byte ceiling and keeps the total exact', async () => {
    const bodyBytes = Math.floor(RUNNING_COST_SEED_BATCH_BYTES / 3) - 2_048;
    const filler = 'x'.repeat(bodyBytes);
    const costs = [0.5, 0.25, 0.125, 0.0625];
    const harness = makeLiveHarness({
      seedMeta: { status: 'busy' },
      seedMessageRows: costs.map((cost, index) => ({
        item_id: `message/big${index}`,
        item_data: JSON.stringify({ ...assistantItem(`big${index}`, cost).data, filler }),
      })),
    });

    await harness.durableObject.ingest(
      [{ type: 'session_status', data: { status: 'idle' } }],
      'usr_live',
      'ses_live',
      1,
      1_000
    );
    await harness.settle();

    // Three bodies of this size fill one batch; the fourth opens the next one. Each body is
    // read once, and the ceiling drops no row.
    expect(harness.costScanCount).toBe(2);
    expect(harness.costSeedBodyReads).toBe(4);
    expect(harness.costSeedRowsRead).toBe(4 + 1);
    expect(Number(harness.meta.get('runningAssistantCostUsd'))).toBeCloseTo(0.9375, 10);
  });

  it('seeds a session without a stored total once', async () => {
    const harness = makeLiveHarness({
      seedMeta: { status: 'busy' },
      seedMessageRows: [
        { item_data: JSON.stringify(assistantItem('m1', 0.25).data) },
        { item_data: JSON.stringify(assistantItem('m2', 0.25).data) },
      ],
    });
    const idle = [{ type: 'session_status' as const, data: { status: 'idle' } }];

    await harness.durableObject.ingest(idle, 'usr_live', 'ses_live', 1, 1_000);
    await harness.settle();
    expect(harness.costScanCount).toBe(1);
    expect(harness.meta.get('runningAssistantCostUsd')).toBe('0.5');
    expect(sqlFragmentText(harness.lastPgSet!.total_cost_microdollars)).toContain('500000');

    await harness.durableObject.ingest(
      [{ type: 'session_status', data: { status: 'busy' } }],
      'usr_live',
      'ses_live',
      1,
      2_000
    );
    await harness.settle();
    await harness.durableObject.ingest(idle, 'usr_live', 'ses_live', 1, 3_000);
    await harness.settle();

    expect(harness.costScanCount).toBe(1);
    expect(harness.meta.get('runningAssistantCostUsd')).toBe('0.5');
  });

  it('bounds each ingest step of an unseeded history and resumes to an exact total', async () => {
    const seededRows = Array.from({ length: SESSION_METRICS_WINDOW_MAX_ROWS + 2 }, (_, index) => ({
      item_id: `message/seed-${index}`,
      item_data: '{}',
      cost_usd: 0.001,
    }));
    const harness = makeLiveHarness({ seedMessageRows: seededRows });

    await harness.durableObject.ingest(
      [assistantItem('new', 0.5)],
      'usr_live',
      'ses_live',
      1,
      1_000
    );
    await harness.settle();

    expect(harness.costSeedRowsRead).toBe(SESSION_METRICS_WINDOW_MAX_ROWS);
    expect(harness.meta.has('runningAssistantCostUsd')).toBe(false);
    expect(harness.meta.get(RUNNING_COST_SEED_CURSOR_META_KEY)).toBe(
      String(SESSION_METRICS_WINDOW_MAX_ROWS)
    );
    expect(Number(harness.meta.get(RUNNING_COST_SEED_TOTAL_META_KEY))).toBeCloseTo(2, 10);
    expect(harness.metaWritesInTransaction.has(RUNNING_COST_SEED_CURSOR_META_KEY)).toBe(true);
    expect(harness.metaWritesInTransaction.has(RUNNING_COST_SEED_TOTAL_META_KEY)).toBe(true);
    expect(harness.lastPgSet).not.toHaveProperty('total_cost_microdollars');

    // Between seed steps, replace a seeded row's cost and offload another seeded row's body.
    harness.metaWritesInTransaction.clear();
    await harness.durableObject.ingest(
      [assistantItem('seed-0', 0.25), assistantItem('seed-1', 0.5)],
      'usr_live',
      'ses_live',
      1,
      2_000,
      { 'message/seed-1': 'r2/seed-1' }
    );
    await harness.settle();

    expect(harness.metaWritesInTransaction.has(RUNNING_COST_SEED_TOTAL_META_KEY)).toBe(true);
    expect(harness.costSeedRowsRead).toBe(SESSION_METRICS_WINDOW_MAX_ROWS + 3);
    expect(harness.meta.has(RUNNING_COST_SEED_CURSOR_META_KEY)).toBe(false);
    expect(harness.meta.has(RUNNING_COST_SEED_TOTAL_META_KEY)).toBe(false);
    const expected =
      SESSION_METRICS_WINDOW_MAX_ROWS * 0.001 + 0.001 + 0.001 + 0.5 + 0.25 - 0.001 - 0.001;
    expect(Number(harness.meta.get('runningAssistantCostUsd'))).toBeCloseTo(expected, 10);
    expect(sqlFragmentText(harness.lastPgSet!.total_cost_microdollars)).toContain('2750000');
  });

  it('rolls back partial seed progress when persisting it fails', async () => {
    const seededRows = Array.from({ length: SESSION_METRICS_WINDOW_MAX_ROWS + 2 }, (_, index) => ({
      item_id: `message/seed-${index}`,
      item_data: '{}',
      cost_usd: 0.001,
    }));
    const harness = makeLiveHarness({
      seedMessageRows: seededRows,
      failMetaWriteKey: RUNNING_COST_SEED_TOTAL_META_KEY,
    });

    await expect(
      harness.durableObject.ingest([assistantItem('new', 0.5)], 'usr_live', 'ses_live', 1, 1_000)
    ).rejects.toThrow('meta write failed');
    await harness.settle();

    expect(harness.meta.has(RUNNING_COST_SEED_CURSOR_META_KEY)).toBe(false);
    expect(harness.meta.has(RUNNING_COST_SEED_TOTAL_META_KEY)).toBe(false);
  });

  it('tracks an un-offloaded seeded row in the partial seed total', async () => {
    const harness = makeLiveHarness({
      seedMeta: {
        runningCostSeedCursor: '2',
        runningCostSeedTotalUsd: '0.25',
      },
      seedMessageRows: [
        {
          item_id: 'message/offloaded',
          item_data: '{}',
          item_data_r2_key: 'r2/offloaded',
          cost_usd: 0,
        },
        { item_id: 'message/inline', item_data: '{}', cost_usd: 0.25 },
      ],
    });

    await harness.durableObject.ingest(
      [assistantItem('offloaded', 0.5)],
      'usr_live',
      'ses_live',
      1,
      1_000
    );
    await harness.settle();

    expect(harness.meta.has(RUNNING_COST_SEED_CURSOR_META_KEY)).toBe(false);
    expect(harness.meta.has(RUNNING_COST_SEED_TOTAL_META_KEY)).toBe(false);
    expect(Number(harness.meta.get('runningAssistantCostUsd'))).toBeCloseTo(0.75, 10);
  });

  it('drops an offloaded message body from the running total', async () => {
    const harness = makeLiveHarness();
    await harness.durableObject.ingest(
      [assistantItem('m1', 0.25)],
      'usr_live',
      'ses_live',
      1,
      1_000
    );
    await harness.settle();
    expect(harness.meta.get('runningAssistantCostUsd')).toBe('0.25');

    // The same message now stores its body in R2, where the cost sum does not read it.
    await harness.durableObject.ingest(
      [assistantItem('m1', 0.25)],
      'usr_live',
      'ses_live',
      1,
      2_000,
      { 'message/m1': 'items/m1-blob' }
    );
    await harness.settle();
    expect(harness.costScanCount).toBe(1);
    expect(harness.meta.get('runningAssistantCostUsd')).toBe('0');

    // Nothing to persist: the stored total did not grow.
    await harness.durableObject.ingest(
      [{ type: 'session_status', data: { status: 'idle' } }],
      'usr_live',
      'ses_live',
      1,
      3_000
    );
    await harness.settle();
    expect(harness.costScanCount).toBe(1);
    expect(harness.meta.get('lastCostPersistedMicrodollars')).toBe('250000');
  });

  it('commits the running total in the same transaction as the stored rows', async () => {
    const harness = makeLiveHarness();
    await harness.durableObject.ingest(
      [assistantItem('m1', 0.25)],
      'usr_live',
      'ses_live',
      1,
      1_000
    );
    await harness.settle();
    // The first batch has no total yet, so the seed writes it in its own transaction.
    expect(harness.metaWritesInTransaction.has('runningAssistantCostUsd')).toBe(true);
    harness.metaWritesInTransaction.clear();

    await harness.durableObject.ingest(
      [assistantItem('m1', 0.5)],
      'usr_live',
      'ses_live',
      1,
      2_000
    );
    await harness.settle();
    expect(harness.metaWritesInTransaction.has('runningAssistantCostUsd')).toBe(true);
    expect(harness.meta.get('runningAssistantCostUsd')).toBe('0.5');
  });

  it('moves the running total from the stored contribution of the row it replaces', async () => {
    const harness = makeLiveHarness();
    await harness.durableObject.ingest(
      [assistantItem('m1', 0.25)],
      'usr_live',
      'ses_live',
      1,
      1_000
    );
    await harness.settle();
    expect(harness.meta.get('runningAssistantCostUsd')).toBe('0.25');

    await harness.durableObject.ingest(
      [assistantItem('m1', 0.5)],
      'usr_live',
      'ses_live',
      1,
      2_000
    );
    await harness.settle();

    expect(harness.messageBodyReads).toBe(0);
    expect(harness.meta.get('runningAssistantCostUsd')).toBe('0.5');
  });

  it('reads a pre-column row body once and uses its stored contribution afterwards', async () => {
    const harness = makeLiveHarness({
      seedMeta: { runningAssistantCostUsd: '0.25' },
      seedMessageRows: [
        { item_id: 'message/m1', item_data: JSON.stringify(assistantItem('m1', 0.25).data) },
      ],
    });

    await harness.durableObject.ingest(
      [assistantItem('m1', 0.5)],
      'usr_live',
      'ses_live',
      1,
      2_000
    );
    await harness.settle();
    expect(harness.messageBodyReads).toBe(1);
    expect(harness.costScanCount).toBe(0);
    expect(harness.meta.get('runningAssistantCostUsd')).toBe('0.5');

    await harness.durableObject.ingest(
      [assistantItem('m1', 0.75)],
      'usr_live',
      'ses_live',
      1,
      3_000
    );
    await harness.settle();
    expect(harness.messageBodyReads).toBe(1);
    expect(harness.meta.get('runningAssistantCostUsd')).toBe('0.75');
  });

  it('discards stored rows and the running total when a batch throws after a row write', async () => {
    const harness = makeLiveHarness({ seedMeta: { runningAssistantCostUsd: '0.25' } });
    const unstringifiable: Record<string, unknown> = { ...assistantItem('m2', 0.5).data };
    unstringifiable.self = unstringifiable;

    await expect(
      harness.durableObject.ingest(
        [assistantItem('m1', 0.1), { type: 'message', data: unstringifiable } as never],
        'usr_live',
        'ses_live',
        1,
        2_000
      )
    ).rejects.toThrow();

    expect(harness.itemRows.has('message/m1')).toBe(false);
    expect(harness.meta.get('runningAssistantCostUsd')).toBe('0.25');
  });

  it('user-only message batch does not open cost persist (KB-4)', async () => {
    const harness = makeLiveHarness({
      seedMeta: {
        // leave activity path free so we can see activity-only write
      },
    });

    await harness.durableObject.ingest([userItem('u1')], 'usr_live', 'ses_live', 1, 3_000);
    await harness.settle();

    expect(harness.costScanCount).toBe(0);
    expect(harness.pgCallCount).toBe(1);
    const set = harness.lastPgSet!;
    expect(set).toHaveProperty('last_activity_at');
    expect(set).not.toHaveProperty('total_cost_microdollars');
    expect(harness.meta.get('lastCostPersistedMicrodollars')).toBeUndefined();
  });

  it('assistant message still opens cost path (KB-4 regression)', async () => {
    const harness = makeLiveHarness();
    await harness.durableObject.ingest(
      [assistantItem('a1', 0.05)],
      'usr_live',
      'ses_live',
      1,
      4_000
    );
    await harness.settle();

    expect(harness.costScanCount).toBe(1);
    expect(harness.pgCallCount).toBe(1);
    expect(sqlFragmentText(harness.lastPgSet!.total_cost_microdollars)).toContain('50000');
    expect(harness.meta.get('lastCostPersistedMicrodollars')).toBe('50000');
  });

  it('decreased recomputed cost does not move lastCostPersistedMicrodollars backward (KB-7)', async () => {
    // Prior persist was 200000; R2 offload left '{}' so the recomputation yields only the
    // 0.01 inline upsert → gate closed.
    const harness = makeLiveHarness({
      seedMeta: {
        lastCostPersistedMicrodollars: '200000',
        lastCostPersistedAtMs: String(Date.now() - 60_000), // window open
        lastActivityPersistedAtMs: String(Date.now()),
        lastActivityPersistedValueMs: '9999999999999',
      },
      seedMessageRows: [{ item_data: '{}' }],
    });

    await harness.durableObject.ingest(
      [assistantItem('m_r2', 0.01)], // upserted as inline in harness, but seed rows dominate scan
      'usr_live',
      'ses_live',
      1,
      Date.now()
    );
    await harness.settle();

    // Scan ran (window open) but cost gate rejects decrease; no PG cost write / meta regression.
    expect(harness.costScanCount).toBe(1);
    // activity throttled → no persist at all, or only if activity fired
    expect(harness.meta.get('lastCostPersistedMicrodollars')).toBe('200000');
    if (harness.pgCallCount > 0) {
      expect(harness.lastPgSet).not.toHaveProperty('total_cost_microdollars');
    }
  });

  it('post-await throttle meta max-merges so older completion cannot regress newer (KB-6)', async () => {
    // Two concurrent waitUntil tasks: newer cost meta is written first; older completion must not clobber.
    type Gate = { resolve: () => void; promise: Promise<void> };
    const makeGate = (): Gate => {
      let resolve!: () => void;
      const promise = new Promise<void>(r => {
        resolve = r;
      });
      return { resolve, promise };
    };

    const gateA = makeGate(); // older, lower cost — completes second
    const gateB = makeGate(); // newer, higher cost — completes first
    let pgInvoke = 0;

    const meta = new Map<string, string | null>();
    // Stored message rows in row-id order, with the column each one carries.
    const messageRows: Array<{ item_data: string; cost_usd: number | null }> = [];
    const itemRows = new Map<
      string,
      { ingested_at: number | null; item_data_r2_key: string | null }
    >();
    let selectKind: 'meta_get' | 'item_guard' | 'cost_seed' | 'cost_seed_body' | 'other' = 'other';
    let eqKey: string | undefined;
    let seedCursor: number | undefined;
    let seedBodyIds: number[] = [];
    let seedLimit = Infinity;

    const selectQuery = {
      from: vi.fn(() => selectQuery),
      where: vi.fn((condition: unknown) => {
        const params = collectBoundParams(condition);
        eqKey = params.find((p): p is string => typeof p === 'string');
        const numbers = params.filter((p): p is number => typeof p === 'number');
        if (selectKind === 'cost_seed_body') seedBodyIds = numbers;
        else seedCursor = numbers[0];
        return selectQuery;
      }),
      orderBy: vi.fn(() => selectQuery),
      limit: vi.fn((limit: number) => {
        seedLimit = limit;
        return selectQuery;
      }),
      get: vi.fn(() => {
        if (selectKind === 'item_guard' && eqKey !== undefined) return itemRows.get(eqKey);
        if (eqKey !== undefined && meta.has(eqKey)) return { value: meta.get(eqKey) };
        if (eqKey !== undefined) return meta.has(eqKey) ? { value: meta.get(eqKey) } : undefined;
        return undefined;
      }),
      all: vi.fn(() => {
        if (selectKind === 'cost_seed') {
          return messageRows
            .map((row, index) => ({ ...row, id: index + 1 }))
            .filter(row => seedCursor === undefined || row.id > seedCursor)
            .slice(0, seedLimit)
            .map(row => ({
              id: row.id,
              cost_usd: row.cost_usd,
              body_bytes:
                row.cost_usd === null ? new TextEncoder().encode(row.item_data).byteLength : 0,
            }));
        }
        if (selectKind === 'cost_seed_body') {
          const ids = new Set(seedBodyIds);
          return messageRows
            .map((row, index) => ({ ...row, id: index + 1 }))
            .filter(row => ids.has(row.id))
            .map(row => ({ id: row.id, item_data: row.item_data }));
        }
        return [];
      }),
    };

    const db = {
      select: vi.fn((columns?: unknown) => {
        seedLimit = Infinity;
        seedCursor = undefined;
        seedBodyIds = [];
        const cols = columns as Record<string, unknown> | undefined;
        if (cols && 'id' in cols && 'cost_usd' in cols && 'body_bytes' in cols) {
          selectKind = 'cost_seed';
        } else if (cols && 'id' in cols && 'item_data' in cols && Object.keys(cols).length === 2) {
          selectKind = 'cost_seed_body';
        } else if (cols && 'item_data' in cols && !('item_type' in cols) && !('value' in cols)) {
          selectKind = 'ingested_at' in cols ? 'item_guard' : 'other';
        } else if (cols && 'value' in cols) {
          selectKind = 'meta_get';
        } else if (cols && 'ingested_at' in cols) {
          selectKind = 'item_guard';
        } else {
          selectKind = 'other';
        }
        return selectQuery;
      }),
      insert: vi.fn(() => ({
        values: vi.fn(
          (values: {
            key?: string;
            value?: string | null;
            item_id?: string;
            item_type?: string;
            item_data?: string;
            item_data_r2_key?: string | null;
            ingested_at?: number | null;
            cost_usd?: number | null;
          }) => ({
            onConflictDoUpdate: vi.fn(() => ({
              run: vi.fn(() => {
                if (values.key !== undefined) {
                  meta.set(values.key, values.value ?? null);
                } else if (values.item_id !== undefined) {
                  itemRows.set(values.item_id, {
                    ingested_at: values.ingested_at ?? null,
                    item_data_r2_key: values.item_data_r2_key ?? null,
                  });
                  if (values.item_type === 'message' && values.item_data) {
                    messageRows.push({
                      item_data: values.item_data,
                      cost_usd: values.cost_usd ?? null,
                    });
                  }
                }
              }),
            })),
            onConflictDoNothing: vi.fn(() => ({
              run: vi.fn(() => {
                if (values.key !== undefined && !meta.has(values.key))
                  meta.set(values.key, values.value ?? null);
              }),
              returning: vi.fn(() => ({ get: vi.fn(() => ({ state: 'pending' })) })),
            })),
          })
        ),
      })),
      delete: vi.fn(() => ({
        where: vi.fn(() => ({
          run: vi.fn(),
          returning: vi.fn(() => ({ all: vi.fn(() => []) })),
        })),
      })),
    };
    drizzleMocks.db = db;

    const waitUntilPromises: Promise<unknown>[] = [];
    const waitUntil = vi.fn((promise: Promise<unknown>) => {
      waitUntilPromises.push(promise);
    });
    const state = {
      storage: {
        setAlarm: vi.fn(),
        getAlarm: vi.fn(async () => null),
        deleteAlarm: vi.fn(),
        transactionSync: (fn: () => unknown) => fn(),
      },
      waitUntil,
      blockConcurrencyWhile: vi.fn((fn: () => void) => fn()),
    } as unknown as DurableObjectState;

    const pgWhere = vi.fn(() => {
      pgInvoke += 1;
      const gate = pgInvoke === 1 ? gateA : gateB;
      return {
        returning: vi.fn(() => gate.promise.then(() => [])),
        then(
          onFulfilled?: ((value: unknown) => unknown) | null,
          onRejected?: ((reason: unknown) => unknown) | null
        ) {
          return gate.promise.then(() => undefined).then(onFulfilled, onRejected);
        },
      };
    });
    dbClientMocks.getWorkerDb.mockReset();
    dbClientMocks.getWorkerDb.mockReturnValue({
      update: vi.fn(() => ({ set: vi.fn(() => ({ where: pgWhere })) })),
    });

    const env = {
      SESSION_INGEST_R2: { delete: vi.fn() },
      HYPERDRIVE: { connectionString: 'postgres://test' },
      NOTIFICATIONS: { sendSessionReadyNotification: vi.fn(async () => ({ dispatched: true })) },
    } as never;
    const durableObject = new SessionIngestDO(state, env);

    // Ingest A: cost 100000 — its PG write is held on gateA
    await durableObject.ingest([assistantItem('ma', 0.1)], 'usr_live', 'ses_live', 1, 10_000);
    // Ingest B: cost 250000 — held on gateB
    await durableObject.ingest([assistantItem('mb', 0.25)], 'usr_live', 'ses_live', 1, 20_000);

    expect(waitUntilPromises.length).toBe(2);

    // B completes first (sum 0.1+0.25 → 350000), then A (0.1 → 100000).
    // Without max-merge, A would regress meta to 100000.
    gateB.resolve();
    await waitUntilPromises[1];
    expect(meta.get('lastCostPersistedMicrodollars')).toBe('350000');

    gateA.resolve();
    await waitUntilPromises[0];
    expect(meta.get('lastCostPersistedMicrodollars')).toBe('350000');
    // activity value also max-merged
    expect(Number(meta.get('lastActivityPersistedValueMs'))).toBe(20_000);
  });

  function missingActivityLogs(warn: { mock: { calls: unknown[][] } }) {
    return warn.mock.calls
      .map(([line]) => line)
      .filter(
        (line): line is string =>
          typeof line === 'string' && line.includes('session_ingest_activity_missing')
      )
      .map(line => JSON.parse(line) as Record<string, unknown>);
  }

  it('does not log session_ingest_activity_missing while an earlier activity persist is in flight', async () => {
    const { promise: persistGate, resolve: releasePersist } = Promise.withResolvers<void>();
    const harness = makeLiveHarness({
      seedMeta: { status: 'busy' },
      persistGate,
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      // Batch 1 writes a message and schedules its Postgres activity persist, held on persistGate.
      await harness.durableObject.ingest(
        [assistantItem('m1', 0.05)],
        'usr_live',
        'ses_inflight',
        1,
        10_000
      );
      expect(harness.meta.get('lastActivityPersistedValueMs')).toBeUndefined();

      // Batch 2 arrives concurrently before Batch 1's Postgres write resolves.
      await harness.durableObject.ingest(
        [{ type: 'session_status', data: { status: 'idle' } }],
        'usr_live',
        'ses_inflight',
        1,
        11_000
      );
      expect(missingActivityLogs(warn)).toEqual([]);

      releasePersist();
      await harness.settle();
      expect(harness.meta.get('lastActivityPersistedValueMs')).toBe('10000');
    } finally {
      releasePersist();
      warn.mockRestore();
    }
  });

  it('does not log session_ingest_activity_missing when a concurrent batch interleaves during scoped Postgres commit', async () => {
    const { promise: commitGate, resolve: releaseCommit } = Promise.withResolvers<void>();
    const { promise: rowsCommitted, resolve: markRowsCommitted } = Promise.withResolvers<void>();
    let paused = false;
    const harness = makeLiveHarness({
      seedMeta: { status: 'busy' },
      afterTransaction: async () => {
        // Hold the live-write-lock transaction right after applyLiveRows
        // committed the assistant message into SQLite, before ingestScoped
        // reaches decideLivePersist / ctx.waitUntil.
        if (!paused && harness.itemRows.size > 0) {
          paused = true;
          markRowsCommitted();
          await commitGate;
        }
      },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const scopedPromise = harness.durableObject.ingestScoped(
        [assistantItem('m_scoped', 0.05)],
        'usr_live',
        'ses_scoped_interleave',
        1,
        10_000,
        crypto.randomUUID()
      );
      await rowsCommitted;
      expect(harness.itemRows.size).toBe(1);
      expect(harness.meta.get('lastActivityPersistedValueMs')).toBeUndefined();

      // Concurrent status-only batch arrives while scoped COMMIT is still pending.
      await harness.durableObject.ingest(
        [{ type: 'session_status', data: { status: 'idle' } }],
        'usr_live',
        'ses_scoped_interleave',
        1,
        11_000
      );
      expect(missingActivityLogs(warn)).toEqual([]);

      releaseCommit();
      const scopedResult = await scopedPromise;
      expect(scopedResult).toMatchObject({ accepted: true });
      await harness.settle();
      expect(harness.meta.get('lastActivityPersistedValueMs')).toBe('10000');
    } finally {
      releaseCommit();
      warn.mockRestore();
    }
  });

  it('releases the in-flight activity claim if a scoped commit throws before waitUntil', async () => {
    let shouldFailCommit = true;
    const harness = makeLiveHarness({
      seedMeta: { status: 'busy' },
      afterTransaction: async () => {
        if (shouldFailCommit && harness.itemRows.size > 0) {
          shouldFailCommit = false;
          throw new Error('simulated commit failure');
        }
      },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(
        harness.durableObject.ingestScoped(
          [assistantItem('m_fail', 0.05)],
          'usr_live',
          'ses_commit_fail',
          1,
          10_000,
          crypto.randomUUID()
        )
      ).rejects.toThrow('simulated commit failure');

      // Because the claim was released in finally, a later idle batch sees
      // the stored message with no persisted or in-flight activity and warns.
      await harness.durableObject.ingest(
        [{ type: 'session_status', data: { status: 'idle' } }],
        'usr_live',
        'ses_commit_fail',
        1,
        11_000
      );
      await harness.settle();
      expect(missingActivityLogs(warn)).toEqual([
        {
          event: 'session_ingest_activity_missing',
          reason: 'cost_without_activity',
          sessionId: 'ses_commit_fail',
        },
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it('does not log session_ingest_activity_missing on an empty busy->idle turn with no messages', async () => {
    const harness = makeLiveHarness({ seedMeta: { status: 'busy' } });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await harness.durableObject.ingest(
        [{ type: 'session_status', data: { status: 'idle' } }],
        'usr_live',
        'ses_empty_turn',
        1,
        10_000
      );
      await harness.settle();
      expect(missingActivityLogs(warn)).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it('does not log session_ingest_activity_missing on a cloned session without local activity meta', async () => {
    const harness = makeLiveHarness({
      seedMeta: { status: 'busy', cloneSourceSessionId: 'ses_origin' },
      seedMessageRows: [
        { item_data: JSON.stringify(assistantItem('m1', 0.05).data), cost_usd: 0.05 },
      ],
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await harness.durableObject.ingest(
        [{ type: 'session_status', data: { status: 'idle' } }],
        'usr_live',
        'ses_cloned',
        1,
        10_000
      );
      await harness.settle();
      expect(missingActivityLogs(warn)).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it('logs session_ingest_activity_missing with sessionId when work lands with no activity written', async () => {
    const costHarness = makeLiveHarness({
      seedMeta: { status: 'busy' },
      seedMessageRows: [
        { item_data: JSON.stringify(assistantItem('m1', 0.05).data), cost_usd: 0.05 },
      ],
    });
    const turnHarness = makeLiveHarness({
      seedMeta: { status: 'busy' },
      seedMessageRows: [{ item_data: JSON.stringify(userItem('u1').data), cost_usd: 0 }],
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await costHarness.durableObject.ingest(
        [{ type: 'session_status', data: { status: 'idle' } }],
        'usr_live',
        'ses_missing_cost',
        1,
        10_000
      );
      await costHarness.settle();

      await turnHarness.durableObject.ingest(
        [{ type: 'session_status', data: { status: 'idle' } }],
        'usr_live',
        'ses_missing_turn',
        1,
        10_000
      );
      await turnHarness.settle();

      expect(missingActivityLogs(warn)).toEqual([
        {
          event: 'session_ingest_activity_missing',
          reason: 'cost_without_activity',
          sessionId: 'ses_missing_cost',
        },
        {
          event: 'session_ingest_activity_missing',
          reason: 'turn_without_activity',
          sessionId: 'ses_missing_turn',
        },
      ]);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('SessionIngestDO clone primitives', () => {
  type ItemRow = {
    id: number;
    item_id: string;
    item_type: string;
    item_data: string;
    item_data_r2_key: string | null;
    ingested_at: number | null;
  };

  /**
   * Recover the ingest-order cursor bound into an `afterIngestOrderCursor` SQL
   * condition. The non-null branch binds [ingestedAt, id]; the null
   * branch binds [id]; no cursor binds no numbers.
   */
  function extractIngestCursor(
    condition: unknown
  ): { ingestedAt: number | null; id: number } | null {
    const numbers = collectBoundParams(condition).filter((p): p is number => typeof p === 'number');
    if (numbers.length === 0) return null;
    if (numbers.length === 1) return { ingestedAt: null, id: numbers[0] };
    return { ingestedAt: numbers[0], id: numbers[numbers.length - 1] };
  }

  function compareIngestOrder(
    a: { ingested_at: number | null; id: number },
    b: { ingested_at: number | null; id: number }
  ): number {
    if (a.ingested_at === null && b.ingested_at !== null) return -1;
    if (a.ingested_at !== null && b.ingested_at === null) return 1;
    if (a.ingested_at !== null && b.ingested_at !== null && a.ingested_at !== b.ingested_at) {
      return a.ingested_at - b.ingested_at;
    }
    return a.id - b.id;
  }

  function isAfterIngestOrder(
    row: { ingested_at: number | null; id: number },
    cursor: { ingestedAt: number | null; id: number }
  ): boolean {
    if (cursor.ingestedAt === null) {
      if (row.ingested_at === null) return row.id > cursor.id;
      return true;
    }
    if (row.ingested_at === null) return false;
    if (row.ingested_at !== cursor.ingestedAt) return row.ingested_at > cursor.ingestedAt;
    return row.id > cursor.id;
  }

  function makeCloneHarness(seedItems: ItemRow[] = [], doName?: string, failOnMetaInsert?: number) {
    const items: ItemRow[] = seedItems.map(row => ({ ...row }));
    const meta = new Map<string, string | null>();
    let nextId = items.reduce((max, row) => Math.max(max, row.id), 0) + 1;
    let metaInsertCount = 0;

    type SelectKind = 'items_export' | 'items_r2' | 'meta_get' | 'other';
    let selectKind: SelectKind = 'other';
    let whereCondition: unknown;
    let eqKey: string | undefined;
    let limitValue: number | undefined;
    let orderByArgs: unknown[] = [];

    const selectQuery = {
      from: vi.fn(() => selectQuery),
      where: vi.fn((condition: unknown) => {
        whereCondition = condition;
        eqKey = collectBoundParams(condition).find((p): p is string => typeof p === 'string');
        return selectQuery;
      }),
      orderBy: vi.fn((...args: unknown[]) => {
        orderByArgs = args;
        return selectQuery;
      }),
      limit: vi.fn((n: number) => {
        limitValue = n;
        return selectQuery;
      }),
      get: vi.fn(() => {
        if (selectKind === 'meta_get' && eqKey !== undefined) {
          const value = meta.get(eqKey);
          return value === undefined ? undefined : { value };
        }
        return undefined;
      }),
      all: vi.fn(() => {
        if (selectKind === 'items_export') {
          const params = collectBoundParams(whereCondition);
          const allowedTypes = params.filter((p): p is string => typeof p === 'string');
          const cursor = extractIngestCursor(whereCondition);
          return items
            .filter(row => allowedTypes.includes(row.item_type))
            .filter(row => cursor === null || isAfterIngestOrder(row, cursor))
            .sort(compareIngestOrder)
            .slice(0, limitValue ?? Number.POSITIVE_INFINITY)
            .map(row => ({
              id: row.id,
              item_id: row.item_id,
              item_type: row.item_type,
              item_data: row.item_data,
              item_data_r2_key: row.item_data_r2_key,
              ingested_at: row.ingested_at,
            }));
        }
        if (selectKind === 'items_r2') {
          return items
            .filter(row => row.item_data_r2_key !== null)
            .map(row => ({ item_data_r2_key: row.item_data_r2_key }));
        }
        return [];
      }),
    };

    const db = {
      select: vi.fn((columns?: unknown) => {
        const cols = columns as Record<string, unknown> | undefined;
        if (cols && 'item_id' in cols) selectKind = 'items_export';
        else if (cols && 'item_data_r2_key' in cols) selectKind = 'items_r2';
        else if (cols && 'value' in cols) selectKind = 'meta_get';
        else selectKind = 'other';
        return selectQuery;
      }),
      insert: vi.fn(() => ({
        values: vi.fn(
          (values: {
            key?: string;
            value?: string | null;
            item_id?: string;
            item_type?: string;
            item_data?: string;
            item_data_r2_key?: string | null;
            ingested_at?: number | null;
          }) => ({
            onConflictDoUpdate: vi.fn(() => ({
              run: vi.fn(() => {
                if (values.key !== undefined) {
                  metaInsertCount += 1;
                  if (metaInsertCount === failOnMetaInsert) throw new Error('insert failed');
                  meta.set(values.key, values.value ?? null);
                } else if (values.item_id !== undefined) {
                  const existing = items.find(row => row.item_id === values.item_id);
                  if (existing) {
                    existing.item_type = values.item_type ?? existing.item_type;
                    existing.item_data = values.item_data ?? existing.item_data;
                    existing.item_data_r2_key = values.item_data_r2_key ?? null;
                    existing.ingested_at = values.ingested_at ?? null;
                  } else {
                    items.push({
                      id: nextId++,
                      item_id: values.item_id,
                      item_type: values.item_type ?? '',
                      item_data: values.item_data ?? '',
                      item_data_r2_key: values.item_data_r2_key ?? null,
                      ingested_at: values.ingested_at ?? null,
                    });
                  }
                }
              }),
            })),
          })
        ),
      })),
      delete: vi.fn((table: unknown) => ({
        run: () => {
          if (table === ingestItems) items.length = 0;
          if (table === ingestMeta) meta.clear();
        },
        where: (condition: unknown) => ({
          run: () => {
            if (table !== ingestMeta) return;
            // `ne(key, 'deleted')` wipes all but the tombstone; keyed deletes remove the
            // bound key or keys.
            const keys = collectBoundParams(condition).filter(
              (p): p is string => typeof p === 'string'
            );
            if (keys.includes('deleted')) {
              for (const k of meta.keys()) if (k !== 'deleted') meta.delete(k);
            } else {
              for (const key of keys) meta.delete(key);
            }
          },
          returning: () => ({
            all: () => {
              if (table !== ingestItems) return [];
              const [itemId, itemType] = collectBoundParams(condition);
              if (typeof itemId !== 'string' || itemType !== 'part') return [];
              const removed = items.filter(
                row => row.item_id === itemId && row.item_type === 'part'
              );
              for (const row of removed) items.splice(items.indexOf(row), 1);
              return removed.map(row => ({ item_data_r2_key: row.item_data_r2_key }));
            },
          }),
        }),
      })),
    };
    drizzleMocks.db = db;

    const deleteObject = vi.fn(async () => {});
    const deleteAlarm = vi.fn(async () => {});
    const clearSqlite = vi.fn((fn: () => unknown) => {
      const itemSnapshot = items.map(row => ({ ...row }));
      const metaSnapshot = new Map(meta);
      const nextIdSnapshot = nextId;
      try {
        return fn();
      } catch (error) {
        items.splice(0, items.length, ...itemSnapshot);
        meta.clear();
        for (const [key, value] of metaSnapshot) meta.set(key, value);
        nextId = nextIdSnapshot;
        throw error;
      }
    });
    const state = {
      ...(doName === undefined ? {} : { id: { name: doName } }),
      storage: {
        setAlarm: vi.fn(),
        deleteAlarm,
        transactionSync: clearSqlite,
      },
      waitUntil: vi.fn(),
      blockConcurrencyWhile: vi.fn((fn: () => void) => fn()),
    } as unknown as DurableObjectState;
    const env = {
      SESSION_INGEST_R2: {
        delete: deleteObject,
        list: vi.fn(async () => ({ objects: [], truncated: false })),
      },
    } as never;

    return {
      durableObject: new SessionIngestDO(state, env),
      items,
      meta,
      deleteObject,
      deleteAlarm,
      clearSqlite,
      get orderByArgs() {
        return orderByArgs;
      },
    };
  }

  function itemRow(
    id: number,
    itemId: string,
    itemType: string,
    ingestedAt: number | null,
    r2Key: string | null = null
  ): ItemRow {
    return {
      id,
      item_id: itemId,
      item_type: itemType,
      item_data: JSON.stringify({ id: itemId }),
      item_data_r2_key: r2Key,
      ingested_at: ingestedAt,
    };
  }

  it('exports bounded batches in (ingested_at, id) order with only allowed item types', async () => {
    const harness = makeCloneHarness([
      itemRow(1, 'session/1', 'session', 100),
      itemRow(2, 'message/2', 'message', 100),
      itemRow(3, 'kilo_meta/3', 'kilo_meta', 100),
      itemRow(4, 'part/4', 'part', 200),
      itemRow(5, 'session_diff/5', 'session_diff', 300),
      itemRow(6, 'message/6', 'message', 50),
    ]);

    const first = await harness.durableObject.exportCloneBatch(null, 2);
    expect(harness.orderByArgs).toEqual([ingestItems.ingested_at, ingestItems.id]);
    expect(first.rows.map(row => row.itemId)).toEqual(['message/6', 'session/1']);
    expect(
      first.rows.every(row => ['session', 'message', 'part', 'session_diff'].includes(row.itemType))
    ).toBe(true);
    expect(first.done).toBe(false);
    expect(first.nextCursor).toEqual({ ingestedAt: 100, id: 1 });

    const second = await harness.durableObject.exportCloneBatch(first.nextCursor, 2);
    expect(second.rows.map(row => row.itemId)).toEqual(['message/2', 'part/4']);
    expect(second.done).toBe(false);
    expect(second.nextCursor).toEqual({ ingestedAt: 200, id: 4 });

    const third = await harness.durableObject.exportCloneBatch(second.nextCursor, 2);
    expect(third.rows.map(row => row.itemId)).toEqual(['session_diff/5']);
    expect(third.done).toBe(true);
    expect(third.nextCursor).toBeNull();
  });

  it('bounds one clone window by stored row bytes as well as row count', async () => {
    const largeBody = 'x'.repeat(3 * 1024 * 1024);
    const harness = makeCloneHarness([
      {
        ...itemRow(1, 'session/1', 'session', 100),
        item_data: JSON.stringify({ text: largeBody }),
      },
      {
        ...itemRow(2, 'message/2', 'message', 200),
        item_data: JSON.stringify({ text: largeBody }),
      },
    ]);

    const first = await harness.durableObject.exportCloneBatch(null, 10);
    // One 3 MiB row fits the 4 MiB window; the second row must wait for the next one.
    expect(first.rows.map(row => row.itemId)).toEqual(['session/1']);
    expect(first.done).toBe(false);
    expect(first.nextCursor).toEqual({ ingestedAt: 100, id: 1 });

    const second = await harness.durableObject.exportCloneBatch(first.nextCursor, 10);
    expect(second.rows.map(row => row.itemId)).toEqual(['message/2']);
    expect(second.done).toBe(true);
    expect(second.nextCursor).toBeNull();
  });

  it('records and reports clone verification progress for the same stage only', async () => {
    const harness = makeCloneHarness();
    await harness.durableObject.stageCloneBatch('usr_test', {
      sourceSessionId: 'src',
      destinationSessionId: 'dst',
      rows: [],
      nextCursor: { ingestedAt: 2, id: 9 },
      rollingDigest: 'digest-1',
      copiedItemCount: 3,
    });

    expect(
      (
        await harness.durableObject.stageCloneVerification('usr_test', {
          sourceSessionId: 'src',
          destinationSessionId: 'dst',
          verifyCursor: { ingestedAt: 2, id: 7 },
          verifyChain: 'chain-1',
          verifyRows: 2,
        })
      ).status
    ).toBe('staged');
    expect(
      (
        await harness.durableObject.stageCloneVerification('usr_test', {
          sourceSessionId: 'src-other',
          destinationSessionId: 'dst',
          verifyCursor: null,
          verifyChain: '',
          verifyRows: 0,
        })
      ).status
    ).toBe('mismatch');

    expect(
      harness.durableObject.inspectCloneStage({
        sourceSessionId: 'src',
        destinationSessionId: 'dst',
      })
    ).toMatchObject({
      status: 'in_progress',
      rollingDigest: 'digest-1',
      copiedItemCount: 3,
      verifyCursor: { ingestedAt: 2, id: 7 },
      verifyChain: 'chain-1',
      verifyRows: 2,
    });
  });

  it('stages, inspects, and finalizes a clone round-trip', async () => {
    const harness = makeCloneHarness();
    const rows = [
      {
        itemId: 'session/dst',
        itemType: 'session' as const,
        itemData: '{}',
        itemDataR2Key: null,
        ingestedAt: 1,
      },
      {
        itemId: 'message/dst',
        itemType: 'message' as const,
        itemData: '{}',
        itemDataR2Key: null,
        ingestedAt: 2,
      },
    ];

    const staged = await harness.durableObject.stageCloneBatch('usr_test', {
      sourceSessionId: 'src',
      destinationSessionId: 'dst',
      rows,
      nextCursor: { ingestedAt: 2, id: 9 },
      rollingDigest: 'digest-1',
      copiedItemCount: 2,
    });
    expect(staged).toMatchObject({ status: 'staged', copiedItemCount: 2 });

    const inspected = harness.durableObject.inspectCloneStage({
      sourceSessionId: 'src',
      destinationSessionId: 'dst',
    });
    expect(inspected).toMatchObject({
      status: 'in_progress',
      nextCursor: { ingestedAt: 2, id: 9 },
      rollingDigest: 'digest-1',
      copiedItemCount: 2,
    });

    const finalized = await harness.durableObject.finalizeCloneStage('usr_test', {
      sourceSessionId: 'src',
      destinationSessionId: 'dst',
      finalDigest: 'digest-1',
      finalItemCount: 2,
    });
    expect(finalized).toMatchObject({ status: 'complete', sourceSessionId: 'src' });

    expect(
      harness.durableObject.inspectCloneStage({
        sourceSessionId: 'src',
        destinationSessionId: 'dst',
      })
    ).toMatchObject({ status: 'complete' });
    expect(harness.items).toHaveLength(2);
  });

  it('rolls back staged rows and metadata when a metadata insert fails partway', async () => {
    // Fail on the third clone metadata insert, after rows and the first two metadata keys
    // have been written inside the transaction.
    const harness = makeCloneHarness([], undefined, 3);

    await expect(
      harness.durableObject.stageCloneBatch('usr_test', {
        sourceSessionId: 'src',
        destinationSessionId: 'dst',
        rows: [
          {
            itemId: 'message/a',
            itemType: 'message' as const,
            itemData: '{}',
            itemDataR2Key: null,
            ingestedAt: 1,
          },
          {
            itemId: 'message/b',
            itemType: 'message' as const,
            itemData: '{}',
            itemDataR2Key: null,
            ingestedAt: 2,
          },
        ],
        nextCursor: { ingestedAt: 2, id: 2 },
        rollingDigest: 'digest-failed',
        copiedItemCount: 2,
      })
    ).rejects.toThrow('insert failed');

    expect(harness.items).toEqual([]);
    expect(harness.meta.size).toBe(0);
    expect(
      harness.durableObject.inspectCloneStage({
        sourceSessionId: 'src',
        destinationSessionId: 'dst',
      })
    ).toEqual({ status: 'empty' });
  });

  it('drops a destination running cost when staged rows are written', async () => {
    const harness = makeCloneHarness();
    harness.meta.set('runningAssistantCostUsd', '0.5');
    harness.meta.set(RUNNING_COST_SEED_CURSOR_META_KEY, '4');
    harness.meta.set(RUNNING_COST_SEED_TOTAL_META_KEY, '0.5');
    harness.meta.set('cloneSourceSessionId', 'src');

    await harness.durableObject.stageCloneBatch('usr_test', {
      sourceSessionId: 'src',
      destinationSessionId: 'dst',
      rows: [
        {
          itemId: 'message/a',
          itemType: 'message' as const,
          itemData: JSON.stringify({ role: 'assistant', cost: 0.25 }),
          itemDataR2Key: null,
          ingestedAt: 1,
        },
      ],
      nextCursor: { ingestedAt: 1, id: 1 },
      rollingDigest: 'digest-1',
      copiedItemCount: 1,
    });

    // The staged rows now describe the cost; the destination recomputes it from them.
    expect(harness.meta.has('runningAssistantCostUsd')).toBe(false);
    expect(harness.meta.has(RUNNING_COST_SEED_CURSOR_META_KEY)).toBe(false);
    expect(harness.meta.has(RUNNING_COST_SEED_TOTAL_META_KEY)).toBe(false);
    expect(harness.meta.get('cloneSourceSessionId')).toBe('src');
    expect(harness.items.map(row => row.item_id)).toEqual(['message/a']);
  });

  it('resumes an incomplete same-source stage with the persisted next cursor', async () => {
    const harness = makeCloneHarness();

    await harness.durableObject.stageCloneBatch('usr_test', {
      sourceSessionId: 'src',
      destinationSessionId: 'dst',
      rows: [
        {
          itemId: 'message/a',
          itemType: 'message' as const,
          itemData: '{}',
          itemDataR2Key: null,
          ingestedAt: 1,
        },
        {
          itemId: 'message/b',
          itemType: 'message' as const,
          itemData: '{}',
          itemDataR2Key: null,
          ingestedAt: 2,
        },
      ],
      nextCursor: { ingestedAt: 2, id: 11 },
      rollingDigest: 'digest-partial',
      copiedItemCount: 2,
    });

    const inspected = harness.durableObject.inspectCloneStage({
      sourceSessionId: 'src',
      destinationSessionId: 'dst',
    });
    expect(inspected).toMatchObject({
      status: 'in_progress',
      nextCursor: { ingestedAt: 2, id: 11 },
      copiedItemCount: 2,
    });

    await harness.durableObject.stageCloneBatch('usr_test', {
      sourceSessionId: 'src',
      destinationSessionId: 'dst',
      rows: [
        {
          itemId: 'message/c',
          itemType: 'message' as const,
          itemData: '{}',
          itemDataR2Key: null,
          ingestedAt: 3,
        },
        {
          itemId: 'message/d',
          itemType: 'message' as const,
          itemData: '{}',
          itemDataR2Key: null,
          ingestedAt: 4,
        },
      ],
      nextCursor: null,
      rollingDigest: 'digest-full',
      copiedItemCount: 4,
    });

    expect(
      harness.durableObject.inspectCloneStage({
        sourceSessionId: 'src',
        destinationSessionId: 'dst',
      })
    ).toMatchObject({
      status: 'in_progress',
      nextCursor: null,
      rollingDigest: 'digest-full',
      copiedItemCount: 4,
    });
    expect(harness.items).toHaveLength(4);
  });

  it('rejects a different source or destination across stage, inspect, and finalize', async () => {
    const harness = makeCloneHarness();

    await harness.durableObject.stageCloneBatch('usr_test', {
      sourceSessionId: 'src-a',
      destinationSessionId: 'dst',
      rows: [
        {
          itemId: 'message/a',
          itemType: 'message' as const,
          itemData: '{}',
          itemDataR2Key: null,
          ingestedAt: 1,
        },
      ],
      nextCursor: null,
      rollingDigest: 'digest-a',
      copiedItemCount: 1,
    });

    const stagedB = await harness.durableObject.stageCloneBatch('usr_test', {
      sourceSessionId: 'src-b',
      destinationSessionId: 'dst',
      rows: [
        {
          itemId: 'message/b',
          itemType: 'message' as const,
          itemData: '{}',
          itemDataR2Key: null,
          ingestedAt: 1,
        },
      ],
      nextCursor: null,
      rollingDigest: 'digest-b',
      copiedItemCount: 1,
    });
    expect(stagedB).toMatchObject({ status: 'mismatch', storedSourceSessionId: 'src-a' });

    expect(
      harness.durableObject.inspectCloneStage({
        sourceSessionId: 'src-b',
        destinationSessionId: 'dst',
      })
    ).toMatchObject({ status: 'mismatch', storedSourceSessionId: 'src-a' });

    expect(
      await harness.durableObject.finalizeCloneStage('usr_test', {
        sourceSessionId: 'src-b',
        destinationSessionId: 'dst',
        finalDigest: 'digest-a',
        finalItemCount: 1,
      })
    ).toMatchObject({ status: 'mismatch', storedSourceSessionId: 'src-a' });

    // A destination mismatch is rejected too.
    expect(
      harness.durableObject.inspectCloneStage({
        sourceSessionId: 'src-a',
        destinationSessionId: 'dst-other',
      })
    ).toMatchObject({ status: 'mismatch', storedDestinationSessionId: 'dst' });

    // The rejected batch did not mutate the stage.
    expect(harness.items).toHaveLength(1);
    expect(harness.items[0].item_id).toBe('message/a');
  });

  it('reports whether a mismatched stage was complete or in_progress', async () => {
    const harness = makeCloneHarness();

    await harness.durableObject.stageCloneBatch('usr_test', {
      sourceSessionId: 'src-a',
      destinationSessionId: 'dst',
      rows: [
        {
          itemId: 'message/a',
          itemType: 'message' as const,
          itemData: '{}',
          itemDataR2Key: null,
          ingestedAt: 1,
        },
      ],
      nextCursor: null,
      rollingDigest: 'digest-a',
      copiedItemCount: 1,
    });

    expect(
      harness.durableObject.inspectCloneStage({
        sourceSessionId: 'src-b',
        destinationSessionId: 'dst',
      })
    ).toMatchObject({ status: 'mismatch', storedStage: 'in_progress' });

    await harness.durableObject.finalizeCloneStage('usr_test', {
      sourceSessionId: 'src-a',
      destinationSessionId: 'dst',
      finalDigest: 'digest-a',
      finalItemCount: 1,
    });

    expect(
      harness.durableObject.inspectCloneStage({
        sourceSessionId: 'src-b',
        destinationSessionId: 'dst',
      })
    ).toMatchObject({ status: 'mismatch', storedStage: 'complete' });
  });

  it('is idempotent when re-staging the same batch and re-finalizing the same source', async () => {
    const harness = makeCloneHarness();
    const params = {
      sourceSessionId: 'src',
      destinationSessionId: 'dst',
      rows: [
        {
          itemId: 'message/a',
          itemType: 'message' as const,
          itemData: '{}',
          itemDataR2Key: null,
          ingestedAt: 1,
        },
        {
          itemId: 'message/b',
          itemType: 'message' as const,
          itemData: '{}',
          itemDataR2Key: null,
          ingestedAt: 2,
        },
      ],
      nextCursor: null,
      rollingDigest: 'digest-full',
      copiedItemCount: 2,
    };

    expect((await harness.durableObject.stageCloneBatch('usr_test', params)).status).toBe('staged');
    expect((await harness.durableObject.stageCloneBatch('usr_test', params)).status).toBe('staged');
    expect(harness.items).toHaveLength(2);

    const finalized = {
      sourceSessionId: 'src',
      destinationSessionId: 'dst',
      finalDigest: 'digest-full',
      finalItemCount: 2,
    };
    expect((await harness.durableObject.finalizeCloneStage('usr_test', finalized)).status).toBe(
      'complete'
    );
    expect((await harness.durableObject.finalizeCloneStage('usr_test', finalized)).status).toBe(
      'complete'
    );
  });

  it('rejects finalization when the digest or item count does not match', async () => {
    const harness = makeCloneHarness();
    await harness.durableObject.stageCloneBatch('usr_test', {
      sourceSessionId: 'src',
      destinationSessionId: 'dst',
      rows: [
        {
          itemId: 'message/a',
          itemType: 'message' as const,
          itemData: '{}',
          itemDataR2Key: null,
          ingestedAt: 1,
        },
      ],
      nextCursor: null,
      rollingDigest: 'digest-real',
      copiedItemCount: 1,
    });

    expect(
      await harness.durableObject.finalizeCloneStage('usr_test', {
        sourceSessionId: 'src',
        destinationSessionId: 'dst',
        finalDigest: 'digest-wrong',
        finalItemCount: 1,
      })
    ).toMatchObject({
      status: 'digest_mismatch',
      expectedDigest: 'digest-wrong',
      actualDigest: 'digest-real',
    });

    expect(
      await harness.durableObject.finalizeCloneStage('usr_test', {
        sourceSessionId: 'src',
        destinationSessionId: 'dst',
        finalDigest: 'digest-real',
        finalItemCount: 5,
      })
    ).toMatchObject({ status: 'digest_mismatch', expectedItemCount: 5, actualItemCount: 1 });

    // No complete marker was written.
    expect(
      harness.durableObject.inspectCloneStage({
        sourceSessionId: 'src',
        destinationSessionId: 'dst',
      })
    ).toMatchObject({ status: 'in_progress' });
  });

  it('resets staged rows, R2 objects, and clone markers', async () => {
    const harness = makeCloneHarness();
    await harness.durableObject.stageCloneBatch('usr_test', {
      sourceSessionId: 'src',
      destinationSessionId: 'dst',
      rows: [
        {
          itemId: 'session/dst',
          itemType: 'session' as const,
          itemData: '{}',
          itemDataR2Key: null,
          ingestedAt: 1,
        },
        {
          itemId: 'message/dst',
          itemType: 'message' as const,
          itemData: '{}',
          itemDataR2Key: 'items/staged-blob',
          ingestedAt: 2,
        },
      ],
      nextCursor: null,
      rollingDigest: 'digest',
      copiedItemCount: 2,
    });

    await harness.durableObject.resetCloneStage('usr_test', 'dst');

    // The SQLite wipe must complete before the R2 delete await opens the input gate.
    expect(harness.clearSqlite.mock.invocationCallOrder[0]).toBeLessThan(
      harness.deleteObject.mock.invocationCallOrder[0]
    );
    expect(harness.deleteObject).toHaveBeenCalledWith(['items/staged-blob']);
    expect(harness.items).toHaveLength(0);
    expect(harness.meta.size).toBe(0);
    expect(
      harness.durableObject.inspectCloneStage({
        sourceSessionId: 'src',
        destinationSessionId: 'dst',
      })
    ).toEqual({ status: 'empty' });
  });

  it('treats a stage built for another message cut as a different clone', async () => {
    const harness = makeCloneHarness();
    const cutIdentity = {
      sourceSessionId: 'src',
      destinationSessionId: 'dst',
      upToMessageId: 'msg_02',
    };

    expect(
      (
        await harness.durableObject.stageCloneBatch('usr_test', {
          ...cutIdentity,
          rows: [
            {
              itemId: 'message/msg_01',
              itemType: 'message' as const,
              itemData: '{}',
              itemDataR2Key: null,
              ingestedAt: 1,
            },
          ],
          nextCursor: { ingestedAt: 1, id: 1 },
          rollingDigest: 'digest-cut',
          copiedItemCount: 1,
        })
      ).status
    ).toBe('staged');
    expect(harness.meta.get('cloneUpToMessageId')).toBe('msg_02');

    expect(harness.durableObject.inspectCloneStage(cutIdentity)).toMatchObject({
      status: 'in_progress',
      copiedItemCount: 1,
    });
    for (const other of [
      { sourceSessionId: 'src', destinationSessionId: 'dst' },
      { ...cutIdentity, upToMessageId: 'msg_03' },
    ]) {
      expect(harness.durableObject.inspectCloneStage(other)).toMatchObject({
        status: 'mismatch',
        storedStage: 'in_progress',
      });
      expect(
        (
          await harness.durableObject.stageCloneBatch('usr_test', {
            ...other,
            rows: [],
            nextCursor: null,
            rollingDigest: 'digest-other',
            copiedItemCount: 0,
          })
        ).status
      ).toBe('mismatch');
      expect(
        (
          await harness.durableObject.finalizeCloneStage('usr_test', {
            ...other,
            finalDigest: 'digest-cut',
            finalItemCount: 1,
          })
        ).status
      ).toBe('mismatch');
    }

    expect(
      (
        await harness.durableObject.finalizeCloneStage('usr_test', {
          ...cutIdentity,
          finalDigest: 'digest-cut',
          finalItemCount: 1,
        })
      ).status
    ).toBe('complete');
    expect(harness.durableObject.inspectCloneStage(cutIdentity)).toMatchObject({
      status: 'complete',
    });
    expect(
      harness.durableObject.inspectCloneStage({ ...cutIdentity, upToMessageId: 'msg_01' })
    ).toMatchObject({ status: 'mismatch', storedStage: 'complete' });
  });

  it('clears stored running cost and seed progress when staging a clone batch', async () => {
    const harness = makeCloneHarness();
    harness.meta.set('runningAssistantCostUsd', '1');
    harness.meta.set(RUNNING_COST_SEED_CURSOR_META_KEY, '1');
    harness.meta.set(RUNNING_COST_SEED_TOTAL_META_KEY, '1');
    await harness.durableObject.stageCloneBatch('usr_test', {
      sourceSessionId: 'src',
      destinationSessionId: 'dst',
      rows: [],
      nextCursor: null,
      rollingDigest: 'digest',
      copiedItemCount: 0,
    });

    expect(harness.meta.has('runningAssistantCostUsd')).toBe(false);
    expect(harness.meta.has(RUNNING_COST_SEED_CURSOR_META_KEY)).toBe(false);
    expect(harness.meta.has(RUNNING_COST_SEED_TOTAL_META_KEY)).toBe(false);
  });

  it('records no message cut for a full clone stage and clears a stale one', async () => {
    const harness = makeCloneHarness();
    // A leftover cut with no stage identity reads as an empty stage.
    harness.meta.set('cloneUpToMessageId', 'msg_stale');
    await harness.durableObject.stageCloneBatch('usr_test', {
      sourceSessionId: 'src',
      destinationSessionId: 'dst',
      rows: [],
      nextCursor: null,
      rollingDigest: 'digest',
      copiedItemCount: 0,
    });

    expect(harness.meta.has('cloneUpToMessageId')).toBe(false);
    expect(
      harness.durableObject.inspectCloneStage({
        sourceSessionId: 'src',
        destinationSessionId: 'dst',
        upToMessageId: 'msg_01',
      })
    ).toMatchObject({ status: 'mismatch' });
  });

  it('swallows an R2 delete failure so resetCloneStage still returns a typed reject', async () => {
    const harness = makeCloneHarness([itemRow(1, 'message/src', 'message', 1, 'items/blob')]);
    harness.deleteObject.mockRejectedValueOnce(new Error('r2 unavailable'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(harness.durableObject.resetCloneStage('usr_test', 'dst')).resolves.toBeUndefined();

    expect(harness.clearSqlite).toHaveBeenCalled();
    expect(harness.items).toHaveLength(0);
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it('fences writes and retains R2 discovery after a failed clear, then retries cleanup', async () => {
    const harness = makeCloneHarness([itemRow(1, 'message/src', 'message', 1, 'items/blob')]);
    harness.deleteObject.mockRejectedValueOnce(new Error('r2 unavailable'));

    await expect(harness.durableObject.clear()).rejects.toThrow('r2 unavailable');
    expect(harness.meta.get('deleted')).toBe('true');
    expect(harness.items).toHaveLength(1);
    expect(harness.clearSqlite).not.toHaveBeenCalled();

    await expect(harness.durableObject.clear()).resolves.toBeUndefined();
    expect(harness.items).toHaveLength(0);
    expect(harness.meta.get('deleted')).toBe('true');
    expect(harness.deleteObject).toHaveBeenCalledTimes(2);
  });

  it('marks a deleted session without erasing content, then a later clear still erases it', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const harness = makeCloneHarness(
      [itemRow(1, 'message/stored', 'message', 1, 'items/stored')],
      `usr_test/${sessionId}`
    );

    await harness.durableObject.markDeleted('usr_test', sessionId);

    expect(harness.durableObject.isDeleted()).toBe(true);
    // The marker write alone leaves the stored content for the handoff clear.
    expect(harness.items).toHaveLength(1);
    expect(harness.deleteObject).not.toHaveBeenCalled();

    await harness.durableObject.clear({ kiloUserId: 'usr_test', sessionId });

    expect(harness.durableObject.isDeleted()).toBe(true);
    expect(harness.items).toHaveLength(0);
    expect(harness.deleteObject).toHaveBeenCalledWith(['items/stored']);
    expect([...harness.meta.keys()]).toEqual(['deleted']);
  });
});

describe('SessionIngestDO lazy migration', () => {
  function createLazyDb() {
    const meta = new Map<string, string | null>();
    const db = {
      values: () => [],
      all: () => [],
      select: () => {
        const chain = {
          from: () => chain,
          where: () => chain,
          get: () => undefined,
        };
        return chain;
      },
      insert: vi.fn(() => ({
        values: (values: { key?: string; value?: string | null }) => ({
          onConflictDoUpdate: vi.fn(() => ({
            run: vi.fn(() => {
              if (values.key !== undefined) meta.set(values.key, values.value ?? null);
            }),
          })),
          onConflictDoNothing: vi.fn(() => ({ run: vi.fn() })),
        }),
      })),
      delete: vi.fn(() => ({
        where: vi.fn(() => ({
          run: vi.fn(),
          returning: vi.fn(() => ({ all: vi.fn(() => []) })),
        })),
      })),
      meta,
    };
    return db;
  }

  function createLazyState() {
    return {
      id: { name: undefined },
      storage: {
        setAlarm: vi.fn(async () => undefined),
        transactionSync: (fn: () => unknown) => fn(),
      },
      waitUntil: vi.fn(),
      blockConcurrencyWhile: vi.fn((fn: () => void) => fn()),
    } as unknown as DurableObjectState;
  }

  it('coalesces concurrent writes onto one in-flight migration and retries after a rejected migration', async () => {
    const db = createLazyDb();
    drizzleMocks.db = db;
    drizzleMocks.migrate.mockReset();
    const pending = Promise.withResolvers<void>();
    drizzleMocks.migrate.mockImplementationOnce(() => pending.promise);
    const env = { SESSION_INGEST_R2: { delete: vi.fn() } } as never;
    try {
      const instance = new SessionIngestDO(createLazyState(), env);
      const writes = [
        instance.fencePersonalDiffForOrganization(),
        instance.fencePersonalDiffForOrganization(),
        instance.fencePersonalDiffForOrganization(),
      ];

      expect(drizzleMocks.migrate).toHaveBeenCalledTimes(1);
      pending.resolve();
      await expect(Promise.all(writes)).resolves.toEqual([undefined, undefined, undefined]);
      expect(drizzleMocks.migrate).toHaveBeenCalledTimes(1);
      expect(db.meta.get('personalDiffOrganizationFence')).toBe('true');

      const retryDb = createLazyDb();
      drizzleMocks.db = retryDb;
      drizzleMocks.migrate.mockImplementationOnce(() =>
        Promise.reject(new Error('migration failed'))
      );
      const retryInstance = new SessionIngestDO(createLazyState(), env);
      await expect(retryInstance.fencePersonalDiffForOrganization()).rejects.toThrow(
        'migration failed'
      );
      expect(retryDb.meta.has('personalDiffOrganizationFence')).toBe(false);

      await expect(retryInstance.fencePersonalDiffForOrganization()).resolves.toBeUndefined();
      expect(drizzleMocks.migrate).toHaveBeenCalledTimes(3);
      expect(retryDb.meta.get('personalDiffOrganizationFence')).toBe('true');
    } finally {
      drizzleMocks.migrate.mockReset();
    }
  });

  it('re-checks committed retirement after a lazy migration await', async () => {
    const db = createLazyDb();
    drizzleMocks.db = db;
    drizzleMocks.migrate.mockReset();
    const pending = Promise.withResolvers<void>();
    drizzleMocks.migrate.mockImplementationOnce(() => pending.promise);
    const retirement = vi.mocked(readCommittedSessionRetirement);
    retirement.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    try {
      const deleteObject = vi.fn(async () => {});
      const instance = new SessionIngestDO(createLazyState(), {
        SESSION_INGEST_R2: { delete: deleteObject },
      } as never);
      const ingest = instance.ingest(
        [{ type: 'session', data: { title: 'Review remark' } }],
        'usr_lazy_retire',
        'ses_lazy_retire',
        1,
        1,
        { session: 'items/lazy-retire' }
      );
      for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();

      expect(drizzleMocks.migrate).toHaveBeenCalledTimes(1);
      pending.resolve();
      await expect(ingest).resolves.toEqual({ accepted: false, reason: 'deleted', changes: [] });
      expect(deleteObject).toHaveBeenCalledWith(['items/lazy-retire']);
      expect(db.meta.get('deleted')).toBe('true');
      expect(retirement).toHaveBeenCalledTimes(2);
    } finally {
      retirement.mockReset();
      retirement.mockImplementation(async () => false);
      drizzleMocks.migrate.mockReset();
    }
  });
});
