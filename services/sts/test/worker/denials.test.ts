import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUNDLE_DENIED_REASONS } from '@kilocode/sts-contracts';
import {
  DenialBuffer,
  DenialCountsSchema,
  DEPLOY_TOKEN_DENIAL_REASONS,
  DB_MIGRATION_LEASE_DENIAL_REASONS,
  GITHUB_APP_TOKEN_DENIAL_REASONS,
  MAX_DISTINCT_OVERFLOW_ACTORS_PER_BUCKET_PER_MINUTE,
  MAX_DISTINCT_PER_ACTOR_PER_MINUTE,
  MAX_ISOLATE_DISTINCT_PER_MINUTE,
  MAX_OVERFLOW_KEYS,
  TOKEN_DENIED_REASONS,
  denialKey,
  utcMinute,
  type Denial,
  type DenialCount,
} from '../../src/audit/denials';
import { AuditLog } from '../../src/audit/log';
import {
  DENIAL_BATCH_PRUNE_LIMIT,
  DENIAL_BATCH_RETENTION_MS,
  DENIAL_FLUSH_PER_ALARM,
} from '../../src/constants';
import { MAX_DISTINCT_PER_MINUTE } from '../../src/dos/DenialDO';
import { getDenialStub } from '../../src/dos/stubs';
import { stubOfflineNetwork } from './manager';
import { resetDenialObject } from './reset';
import { config, env } from './test-env';

beforeEach(async () => {
  stubOfflineNetwork();
  await resetDenialObject(getDenialStub(env, config));
});

afterEach(() => {
  vi.restoreAllMocks();
});

const now = (): string => utcMinute(Date.now());

function githubDenial(ref: string): Denial {
  return {
    channel: 'http',
    reason: 'identity_rejected',
    actor: 'ci-configured',
    claims: { provider: 'github', repository_id: '999', ref, event_name: 'push' },
  };
}

/** Moves every open window into the past, so the next alarm flushes it. */
async function closeWindows(): Promise<void> {
  await runInDurableObject(getDenialStub(env, config), (_instance, state) => {
    state.storage.sql.exec(`UPDATE denial_window SET minute = '2020-01-01T00:00'`);
  });
}

function events(): Promise<
  Array<{ type: string; data: { outcome: string; attributes: Record<string, unknown> } }>
> {
  return runInDurableObject(getDenialStub(env, config), (_instance, state) =>
    state.storage.sql
      .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
      .toArray()
      .map(row => JSON.parse(row.event))
  );
}

function remainingWindows(): Promise<number> {
  return runInDurableObject(
    getDenialStub(env, config),
    (_instance, state) =>
      state.storage.sql.exec<{ count: number }>('SELECT count(*) AS count FROM denial_window').one()
        .count
  );
}

describe('denial stream', () => {
  it('adds the counts an isolate merged and keeps overflow counts per reason', async () => {
    const stub = getDenialStub(env, config);
    await stub.record([
      { denial: githubDenial('refs/heads/main'), count: 40, overflow: false, minute: now() },
      {
        denial: { channel: 'http', reason: 'unknown_workload', actor: 'overflow', claims: {} },
        count: 7,
        overflow: true,
        minute: now(),
      },
    ]);
    await stub.record([
      { denial: githubDenial('refs/heads/main'), count: 2, overflow: false, minute: now() },
    ]);
    await closeWindows();
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const written = await events();
    expect(
      written.map(event => [event.data.attributes.overflow, event.data.attributes.count]).sort()
    ).toEqual([
      [false, 42],
      [true, 7],
    ]);
  });

  it('applies a retried batch id only for its increase, so a late commit is not counted twice', async () => {
    const stub = getDenialStub(env, config);
    const minute = now();
    const main = { denial: githubDenial('refs/heads/main'), count: 1, overflow: false, minute };
    await stub.record([main], undefined, 'late-batch');
    await stub.record([main], undefined, 'late-batch');
    await stub.record([{ ...main, count: 3 }], undefined, 'late-batch');
    await stub.record(
      [{ denial: githubDenial('refs/heads/other'), count: 1, overflow: false, minute }],
      undefined,
      'late-batch'
    );
    await closeWindows();
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const written = await events();
    expect(
      written.map(event => event.data.attributes.count).sort((a, b) => Number(a) - Number(b))
    ).toEqual([1, 3]);
  });

  it('carries applied counts across overflow collapse and named-to-overflow re-keying', async () => {
    const stub = getDenialStub(env, config);
    const minute = now();
    const actorDenial = (actor: string): Denial => ({
      channel: 'http',
      reason: 'unknown_workload',
      actor,
      claims: {},
    });
    await stub.record(
      [
        { denial: actorDenial('actor-a'), count: 2, overflow: true, minute },
        { denial: actorDenial('actor-b'), count: 3, overflow: true, minute },
      ],
      undefined,
      'collapse-batch'
    );
    // The timed-out send committed 2 + 3; the buffer now retries the collapsed row with 6.
    await stub.record(
      [{ denial: actorDenial('overflow'), count: 6, overflow: true, minute }],
      undefined,
      'collapse-batch'
    );
    await stub.record(
      [{ denial: actorDenial('overflow'), count: 6, overflow: true, minute }],
      undefined,
      'collapse-batch'
    );
    // A late duplicate of the pre-collapse send arrives after the collapsed retry committed.
    await stub.record(
      [
        { denial: actorDenial('actor-a'), count: 2, overflow: true, minute },
        { denial: actorDenial('actor-b'), count: 3, overflow: true, minute },
      ],
      undefined,
      'collapse-batch'
    );
    const collapsed = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ key: string; count: number }>(
          'SELECT key, count FROM denial_window WHERE minute = ? ORDER BY key',
          minute
        )
        .toArray()
    );
    expect(collapsed.reduce((total, row) => total + row.count, 0)).toBe(6);
    expect(collapsed.find(row => row.key.endsWith(':actor-a'))?.count).toBe(2);
    expect(collapsed.find(row => row.key.endsWith(':actor-b'))?.count).toBe(3);
    expect(collapsed.find(row => row.key.endsWith(':overflow'))?.count).toBe(1);

    const named = githubDenial('refs/heads/main');
    await stub.record(
      [{ denial: named, count: 4, overflow: false, minute }],
      undefined,
      'convert-batch'
    );
    const converted: Denial = {
      channel: named.channel,
      reason: 'identity_rejected',
      actor: named.actor,
      claims: {},
    };
    // Converting the retried named row to overflow must not apply its committed 4 again.
    await stub.record(
      [{ denial: converted, count: 4, overflow: true, minute }],
      undefined,
      'convert-batch'
    );
    await stub.record(
      [{ denial: converted, count: 5, overflow: true, minute }],
      undefined,
      'convert-batch'
    );
    const convertedRows = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ count: number }>(
          'SELECT count FROM denial_window WHERE minute = ? AND key IN (?, ?)',
          minute,
          denialKey(named),
          `overflow:http:identity_rejected:${named.actor}`
        )
        .toArray()
    );
    expect(convertedRows.reduce((total, row) => total + row.count, 0)).toBe(5);
  });

  it('ignores a late named commit after named-to-overflow re-keying', async () => {
    const stub = getDenialStub(env, config);
    const minute = now();
    const named = githubDenial('refs/heads/late-named');
    const converted: Denial = {
      channel: named.channel,
      reason: 'identity_rejected',
      actor: named.actor,
      claims: {},
    };
    await stub.record(
      [{ denial: named, count: 4, overflow: false, minute }],
      undefined,
      'late-named-batch'
    );
    // The overflow retry consumes the named ledger row and stores the overflow row.
    await stub.record(
      [{ denial: converted, count: 4, overflow: true, minute }],
      undefined,
      'late-named-batch'
    );
    // The pre-re-key named send commits after the overflow retry; it must not count again.
    await stub.record(
      [{ denial: named, count: 4, overflow: false, minute }],
      undefined,
      'late-named-batch'
    );
    await stub.record(
      [{ denial: named, count: 4, overflow: false, minute }],
      undefined,
      'late-named-batch'
    );
    // Further overflow growth still applies only its increase over the overflow row.
    await stub.record(
      [{ denial: converted, count: 5, overflow: true, minute }],
      undefined,
      'late-named-batch'
    );

    const secondNamed: Denial = {
      ...githubDenial('refs/heads/late-collapsed'),
      actor: 'second-actor',
    };
    const secondConverted: Denial = {
      channel: secondNamed.channel,
      reason: 'identity_rejected',
      actor: secondNamed.actor,
      claims: {},
    };
    await stub.record(
      [{ denial: secondNamed, count: 2, overflow: false, minute }],
      undefined,
      'late-collapsed-batch'
    );
    await stub.record(
      [{ denial: secondConverted, count: 2, overflow: true, minute }],
      undefined,
      'late-collapsed-batch'
    );
    // Collapsing the bucket's overflow rows replaces the per-actor row with the collapsed row.
    await stub.record(
      [
        {
          denial: { channel: 'http', reason: 'identity_rejected', actor: 'overflow', claims: {} },
          count: 3,
          overflow: true,
          minute,
        },
      ],
      undefined,
      'late-collapsed-batch'
    );
    await stub.record(
      [{ denial: secondNamed, count: 2, overflow: false, minute }],
      undefined,
      'late-collapsed-batch'
    );

    const namedOverflowKey = `overflow:http:identity_rejected:${named.actor}`;
    const rows = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ key: string; count: number }>(
          `SELECT key, count FROM denial_window
           WHERE minute = ? AND key IN (?, ?, ?, ?)`,
          minute,
          denialKey(named),
          namedOverflowKey,
          denialKey(secondNamed),
          'overflow:http:identity_rejected:overflow'
        )
        .toArray()
    );
    expect(rows.find(row => row.key === denialKey(named))?.count).toBe(4);
    expect(rows.find(row => row.key === namedOverflowKey)?.count).toBe(1);
    expect(rows.find(row => row.key === denialKey(secondNamed))?.count).toBe(2);
    expect(rows.find(row => row.key === 'overflow:http:identity_rejected:overflow')?.count).toBe(1);
  });

  it('sums source rows that share one denial-object key within a retried batch', async () => {
    const stub = getDenialStub(env, config);
    const denial: Denial = {
      channel: 'http',
      reason: 'unknown_workload',
      actor: 'overflow',
      claims: {},
    };
    const minute = now();
    const batch: DenialCount[] = [
      { denial, count: 2, overflow: true, minute },
      { denial, count: 3, overflow: true, minute },
    ];
    await stub.record(batch, undefined, 'same-key-batch');
    await stub.record(batch, undefined, 'same-key-batch');
    await closeWindows();
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const written = await events();
    expect(written.map(event => Number(event.data.attributes.count))).toEqual([5]);
  });

  it('merges identical denials in a minute into one event with a count', async () => {
    const stub = getDenialStub(env, config);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await stub.record([
        { denial: githubDenial('refs/heads/main'), count: 1, overflow: false, minute: now() },
      ]);
    }
    await stub.record([
      {
        denial: {
          channel: 'worker-binding',
          reason: 'unknown_workload',
          actor: 'rogue',
          claims: {},
        },
        count: 1,
        overflow: false,
        minute: now(),
      },
    ]);
    await closeWindows();
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const written = await events();
    expect(written).toHaveLength(2);
    expect(written.every(event => event.type === 'ai.kilo.sts.bundle.denied')).toBe(true);
    expect(written.every(event => event.data.outcome === 'denied')).toBe(true);
    const github = written.find(event => event.data.attributes.channel === 'http');
    expect(github?.data.attributes).toMatchObject({
      reason: 'identity_rejected',
      count: 3,
      windowStart: '2020-01-01T00:00:00.000Z',
      overflow: false,
      claims: ['event_name=push', 'provider=github', 'ref=refs/heads/main', 'repository_id=999'],
    });
    const remaining = await runInDurableObject(
      stub,
      (_instance, state) =>
        state.storage.sql
          .exec<{ count: number }>('SELECT count(*) AS count FROM denial_window')
          .one().count
    );
    expect(remaining).toBe(0);
  });

  it('counts distinct denials past the per-actor limit in that actor’s overflow event', async () => {
    const stub = getDenialStub(env, config);
    // One minute for every record, so a run that crosses a minute boundary still fills one window.
    const minute = now();
    for (let index = 0; index < MAX_DISTINCT_PER_MINUTE + 5; index += 1) {
      await stub.record([
        {
          denial: { ...githubDenial(`unknown-${index}`), reason: 'unknown_workload' },
          count: 1,
          overflow: false,
          minute,
        },
      ]);
    }
    for (let index = 0; index < MAX_DISTINCT_PER_MINUTE + 5; index += 1) {
      await stub.record([
        {
          denial: githubDenial(`refs/heads/branch-${index}`),
          count: 1,
          overflow: false,
          minute,
        },
      ]);
    }
    // A second actor's distinct denial still gets its own named row after the flood.
    await stub.record([
      {
        denial: { ...githubDenial('refs/heads/other'), actor: 'other-workload' },
        count: 1,
        overflow: false,
        minute,
      },
    ]);
    await closeWindows();
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const written = await events();
    // 20 named rows for the flooding actor, its two overflow events, and the other actor's row.
    expect(written).toHaveLength(23);
    const overflow = written.filter(event => event.data.attributes.overflow === true);
    expect(overflow.map(event => event.data.attributes)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reason: 'identity_rejected',
          count: MAX_DISTINCT_PER_MINUTE + 5 - 20,
          claims: [],
        }),
        expect.objectContaining({
          reason: 'unknown_workload',
          count: MAX_DISTINCT_PER_MINUTE + 5,
          claims: [],
        }),
      ])
    );
    expect(
      written.some(
        event =>
          event.data.attributes.overflow === false &&
          (event.data.attributes.claims as string[]).includes('ref=refs/heads/other')
      )
    ).toBe(true);
  });

  it('bounds distinct overflow actors per reason per minute and folds the rest into one row', async () => {
    const stub = getDenialStub(env, config);
    const minute = now();
    const actors = MAX_DISTINCT_OVERFLOW_ACTORS_PER_BUCKET_PER_MINUTE + 30;
    for (let index = 0; index < actors; index += 1) {
      await stub.record([
        {
          denial: {
            channel: 'http',
            reason: 'unknown_workload',
            actor: `actor-${index}`,
            claims: {},
          },
          count: 1,
          overflow: true,
          minute,
        },
      ]);
    }
    // One more count from an early actor still lands in its own row, not the folded one.
    await stub.record([
      {
        denial: {
          channel: 'http',
          reason: 'unknown_workload',
          actor: 'actor-0',
          claims: {},
        },
        count: 2,
        overflow: true,
        minute,
      },
    ]);
    const rows = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ key: string; count: number }>('SELECT key, count FROM denial_window ORDER BY key')
        .toArray()
    );
    expect(rows).toHaveLength(MAX_DISTINCT_OVERFLOW_ACTORS_PER_BUCKET_PER_MINUTE + 1);
    const folded = rows.find(row => row.key.endsWith(':overflow'));
    expect(folded?.count).toBe(30);
    expect(rows.find(row => row.key.endsWith(':actor-0'))?.count).toBe(3);
    expect(rows.reduce((sum, row) => sum + row.count, 0)).toBe(actors + 2);
  });

  it('keeps named and overflow caps exact within one batch and merges duplicates', async () => {
    const stub = getDenialStub(env, config);
    const minute = now();
    const batch: DenialCount[] = [];
    const namedTotal = MAX_DISTINCT_PER_ACTOR_PER_MINUTE + 2;
    for (let index = 0; index < namedTotal; index += 1) {
      batch.push({
        denial: githubDenial(`refs/heads/batch-${index}`),
        count: 1,
        overflow: false,
        minute,
      });
    }
    batch.push({
      denial: githubDenial('refs/heads/batch-0'),
      count: 3,
      overflow: false,
      minute,
    });
    const overflowTotal = MAX_DISTINCT_OVERFLOW_ACTORS_PER_BUCKET_PER_MINUTE + 2;
    for (let index = 0; index < overflowTotal; index += 1) {
      batch.push({
        denial: {
          channel: 'http',
          reason: 'unknown_workload',
          actor: `batch-overflow-${index}`,
          claims: {},
        },
        count: 1,
        overflow: true,
        minute,
      });
    }
    batch.push({
      denial: {
        channel: 'http',
        reason: 'unknown_workload',
        actor: 'batch-overflow-0',
        claims: {},
      },
      count: 2,
      overflow: true,
      minute,
    });
    await stub.record(batch);
    const rows = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ key: string; count: number }>(
          'SELECT key, count FROM denial_window WHERE minute = ? ORDER BY key',
          minute
        )
        .toArray()
    );
    expect(rows.filter(row => !row.key.startsWith('overflow:'))).toHaveLength(
      MAX_DISTINCT_PER_ACTOR_PER_MINUTE
    );
    expect(rows.find(row => row.key === denialKey(githubDenial('refs/heads/batch-0')))?.count).toBe(
      4
    );
    expect(rows.find(row => row.key.endsWith(':identity_rejected:ci-configured'))?.count).toBe(2);
    const bucketRows = rows.filter(row => row.key.startsWith('overflow:http:unknown_workload:'));
    expect(bucketRows).toHaveLength(MAX_DISTINCT_OVERFLOW_ACTORS_PER_BUCKET_PER_MINUTE + 1);
    expect(rows.find(row => row.key.endsWith(':unknown_workload:batch-overflow-0'))?.count).toBe(3);
    expect(rows.find(row => row.key.endsWith(':unknown_workload:overflow'))?.count).toBe(2);
    expect(rows.reduce((sum, row) => sum + row.count, 0)).toBe(namedTotal + 3 + overflowTotal + 2);
  });

  it('queries each minute and overflow bucket at most once per record batch', async () => {
    // Freeze JS Date ahead of the native clock so the closed minute's alarm cannot auto-fire
    // and flush its rows before the key assertions.
    vi.useFakeTimers({ now: Date.now() + 60 * 60 * 1000, toFake: ['Date'] });
    try {
      const stub = getDenialStub(env, config);
      const observedAt = Date.now();
      const minutes = [utcMinute(observedAt), utcMinute(observedAt - 60_000)];
      const batch: DenialCount[] = [];
      for (const [minuteIndex, minute] of minutes.entries()) {
        for (let index = 0; index < 4; index += 1) {
          batch.push({
            denial: githubDenial(`refs/heads/query-${minute}-${index}`),
            count: 1,
            overflow: false,
            minute,
          });
          batch.push({
            denial: {
              channel: 'http',
              reason: 'unknown_workload',
              actor: `query-overflow-${minute}-${index}`,
              claims: {},
            },
            count: 1,
            overflow: true,
            minute,
          });
        }
        if (minuteIndex === 0) {
          // A second overflow bucket in the same minute must load independently.
          batch.push({
            denial: {
              channel: 'worker-binding',
              reason: 'unknown_workload',
              actor: `query-overflow-${minute}-worker-binding`,
              claims: {},
            },
            count: 1,
            overflow: true,
            minute,
          });
        }
      }
      const queries = await runInDurableObject(stub, async (instance, state) => {
        const seen: string[] = [];
        const sql = state.storage.sql;
        const original = sql.exec.bind(sql);
        const spy = vi.spyOn(sql, 'exec').mockImplementation(((
          query: string,
          ...bindings: unknown[]
        ) => {
          seen.push(query);
          return original(query, ...bindings);
        }) as typeof sql.exec);
        try {
          await instance.record(batch);
        } finally {
          spy.mockRestore();
        }
        return seen;
      });
      // The alarm's oldest-window lookup is excluded: count only the batch's distinct-state loads.
      const denialSelects = queries.filter(
        query =>
          /^\s*select\b/i.test(query) &&
          query.includes('denial_window') &&
          !/\border by\b/i.test(query)
      );
      // One named load per minute, plus one overflow load per (minute, bucket): each
      // minute has an http bucket and the first also has a worker-binding bucket.
      expect(denialSelects).toHaveLength(minutes.length * 2 + 1);
      const keys = await runInDurableObject(stub, (_instance, state) =>
        state.storage.sql
          .exec<{ key: string }>('SELECT key FROM denial_window')
          .toArray()
          .map(row => row.key)
      );
      expect(keys.filter(key => key.startsWith('overflow:'))).toHaveLength(9);
      expect(keys.filter(key => !key.startsWith('overflow:'))).toHaveLength(8);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a flooded isolate batch within DenialCountsSchema when overflow folds collapse', async () => {
    let nowMs = Date.parse('2026-01-01T00:00:00Z');
    const batches: DenialCount[][] = [];
    let failuresLeft = 1;
    const send = async (batch: DenialCount[]): Promise<void> => {
      batches.push(batch);
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        throw new Error('denial object unavailable');
      }
    };
    const buffer = new DenialBuffer(() => nowMs);
    const floodMinute = (): Denial[] => {
      const flood: Denial[] = [];
      // Named rows from ten actors, 15 distinct each: the named bound, then per-actor overflow.
      for (let actor = 0; actor < 10; actor += 1) {
        for (let index = 0; index < 15; index += 1) {
          flood.push({
            ...githubDenial(`refs/heads/flood-${actor}-${index}`),
            actor: `named-${actor}`,
          });
        }
      }
      // Per-actor overflow past the overflow budget for one bucket.
      for (let index = 0; index < MAX_OVERFLOW_KEYS + 50; index += 1) {
        flood.push({
          channel: 'http',
          reason: 'unknown_workload',
          actor: `flood-actor-${index}`,
          claims: {},
        });
      }
      // Every collapsed bucket: a fresh actor-less overflow row if one were created per bucket.
      for (const channel of ['http', 'worker-binding'] as const) {
        for (const reason of BUNDLE_DENIED_REASONS) {
          flood.push({ channel, reason, actor: 'overflow', claims: {} });
        }
        for (const reason of TOKEN_DENIED_REASONS) {
          flood.push({ channel, kind: 'token', reason, actor: 'overflow', claims: {} });
        }
        for (const reason of GITHUB_APP_TOKEN_DENIAL_REASONS) {
          flood.push({ channel, kind: 'github_app_token', reason, actor: 'overflow', claims: {} });
        }
        for (const operation of ['create', 'revoke'] as const) {
          for (const reason of DEPLOY_TOKEN_DENIAL_REASONS) {
            flood.push({
              channel,
              kind: 'deploy_token',
              reason,
              operation,
              actor: 'overflow',
              claims: {},
            });
          }
          for (const reason of DB_MIGRATION_LEASE_DENIAL_REASONS) {
            flood.push({
              channel,
              kind: 'db_migration_lease',
              reason,
              operation,
              actor: 'overflow',
              claims: {},
            });
          }
        }
      }
      return flood;
    };
    // Minute A floods under backoff; at minute B its unsent counts move into retry (capped
    // at 200) and that hop fails too, so retry is held while minute B floods under backoff.
    await buffer.add(send, githubDenial('refs/heads/first'));
    for (const denial of floodMinute()) void buffer.add(send, denial);
    nowMs += 61_000;
    failuresLeft = 1;
    await buffer.add(send, githubDenial('refs/heads/second-minute'));
    for (const denial of floodMinute()) void buffer.add(send, denial);
    // Backoff after the second failure is 20s; still minute B, the trigger hop carries
    // the held retry plus every pending entry of minute B in one batch.
    nowMs += 21_000;
    await buffer.add(send, githubDenial('refs/heads/second-minute'));
    const schemaMax =
      2 * MAX_ISOLATE_DISTINCT_PER_MINUTE + MAX_ISOLATE_DISTINCT_PER_MINUTE + MAX_OVERFLOW_KEYS;
    for (const batch of batches) {
      expect(DenialCountsSchema.safeParse(batch).success).toBe(true);
      expect(batch.length).toBeLessThanOrEqual(schemaMax);
    }
    const flooded = batches[batches.length - 1] ?? [];
    expect(flooded.length).toBeGreaterThan(2 * MAX_ISOLATE_DISTINCT_PER_MINUTE);
  });

  it('re-arms the alarm until every expired applied-batch row is pruned', async () => {
    vi.useFakeTimers({ now: Date.now() + 60 * 60 * 1000, toFake: ['Date'] });
    try {
      const stub = getDenialStub(env, config);
      const total = DENIAL_BATCH_PRUNE_LIMIT + 3;
      await runInDurableObject(stub, async (_instance, state) => {
        const indexes = state.storage.sql
          .exec<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'denial_applied_applied_at_idx'"
          )
          .toArray();
        expect(indexes).toHaveLength(1);
        const expiredAt = Date.now() - DENIAL_BATCH_RETENTION_MS - 1_000;
        for (let index = 0; index < total; index += 1) {
          state.storage.sql.exec(
            'INSERT INTO denial_applied (batch_id, minute, key, count, applied_at) VALUES (?, ?, ?, 1, ?)',
            `expired-${index}`,
            '2020-01-01T00:00',
            'key',
            expiredAt
          );
        }
        await state.storage.setAlarm(Date.now());
      });
      const remaining = (): Promise<number> =>
        runInDurableObject(
          stub,
          (_instance, state) =>
            state.storage.sql
              .exec<{ count: number }>('SELECT count(*) AS count FROM denial_applied')
              .one().count
        );
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(await remaining()).toBe(3);
      const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
      expect(alarm).not.toBeNull();
      expect(alarm).toBeGreaterThan(Date.now());
      expect(alarm).toBeLessThanOrEqual(Date.now() + 1_000);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(await remaining()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('writes one alarm budget of closed windows and keeps the rest for the next alarm', async () => {
    // Freeze JS Date ahead of the native clock so neither the initial alarm nor the 1s
    // continuation alarm can auto-fire before runDurableObjectAlarm() drives each step.
    vi.useFakeTimers({ now: Date.now() + 60 * 60 * 1000, toFake: ['Date'] });
    try {
      const stub = getDenialStub(env, config);
      const total = DENIAL_FLUSH_PER_ALARM + 2;
      await runInDurableObject(stub, async (_instance, state) => {
        for (let index = 0; index < total; index += 1) {
          state.storage.sql.exec(
            'INSERT INTO denial_window (minute, key, count, denial) VALUES (?, ?, 1, ?)',
            '2020-01-01T00:00',
            `key-${index}`,
            JSON.stringify(githubDenial(`refs/heads/branch-${index}`))
          );
        }
        await state.storage.setAlarm(Date.now());
      });
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(await events()).toHaveLength(DENIAL_FLUSH_PER_ALARM);
      expect(await remainingWindows()).toBe(2);

      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(await events()).toHaveLength(total);
      expect(await remainingWindows()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('files each count under the minute the isolate saw it in', async () => {
    const stub = getDenialStub(env, config);
    const threeMinutesAgo = utcMinute(Date.now() - 3 * 60 * 1000);
    await stub.record([
      {
        denial: githubDenial('refs/heads/main'),
        count: 4,
        overflow: false,
        minute: threeMinutesAgo,
      },
    ]);
    const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(alarm).toBeLessThanOrEqual(Date.now() + 2_000);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const written = await events();
    expect(written).toHaveLength(1);
    expect(written[0].data.attributes).toMatchObject({
      count: 4,
      windowStart: `${threeMinutesAgo}:00.000Z`,
    });
  });

  it('keeps late counts that arrive while the same closed window is being audited', async () => {
    const stub = getDenialStub(env, config);
    const entry = {
      denial: githubDenial('refs/heads/main'),
      count: 4,
      overflow: false,
      minute: utcMinute(Date.now() - 3 * 60_000),
    };
    await stub.record([entry]);
    await runInDurableObject(stub, async instance => {
      const prepareAppend = AuditLog.prototype.prepareAppend;
      vi.spyOn(AuditLog.prototype, 'prepareAppend').mockImplementationOnce(async function (
        this: AuditLog,
        ...args
      ) {
        await instance.record([{ ...entry, count: 2 }]);
        return await prepareAppend.apply(this, args);
      });
      await instance.alarm();
      await instance.alarm();
    });
    expect((await events()).map(event => event.data.attributes.count)).toEqual([4, 2]);
  });

  it('files a future or hours-old minute under the current one', async () => {
    const stub = getDenialStub(env, config);
    const future = utcMinute(Date.now() + 10 * 60 * 1000);
    const old = utcMinute(Date.now() - 2 * 60 * 60 * 1000);
    await stub.record([
      { denial: githubDenial('refs/heads/a'), count: 1, overflow: false, minute: future },
      { denial: githubDenial('refs/heads/b'), count: 1, overflow: false, minute: old },
    ]);
    const minutes = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ minute: string }>('SELECT DISTINCT minute FROM denial_window')
        .toArray()
        .map(row => row.minute)
    );
    expect(minutes).toEqual([utcMinute(Date.now())]);
  });

  it('keeps a window open until its minute ends', async () => {
    const stub = getDenialStub(env, config);
    await stub.record([
      { denial: githubDenial('refs/heads/main'), count: 1, overflow: false, minute: now() },
    ]);
    const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
    expect(alarm).toBeGreaterThan(Date.now());
    expect(alarm).toBeLessThanOrEqual(Date.now() + 61_000);
    expect(await events()).toEqual([]);
  });
});
