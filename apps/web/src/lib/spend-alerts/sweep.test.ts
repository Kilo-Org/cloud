const mockSweepLog = jest.fn();
const mockEvent = jest.fn();
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  sentryLogger: jest.fn(() => mockSweepLog),
  logExceptInTest: (event: string) => mockEvent(JSON.parse(event)),
  warnExceptInTest: (event: string) => mockEvent(JSON.parse(event)),
}));

import { describe, expect, it } from '@jest/globals';
import { spend_alert_deliveries, spend_alert_rule_state } from '@kilocode/db/schema';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  MAX_SCOPE_DECISIONS_PER_RUN,
  SCOPE_BATCH_SIZE,
  createSpendAlertSweepStore,
  evaluateScope,
  runSpendAlertSweep,
  type SpendAlertDeliveryDraft,
  type SpendAlertEvaluation,
  type SpendAlertRuleSnapshot,
  type SpendAlertScopeSnapshot,
  type SpendAlertSweepStore,
} from './sweep';

const SCOPE_KEY = 'user:owner-1';
const THRESHOLD_RULE_ID = 'rule-threshold';
const ANOMALY_RULE_ID = 'rule-anomaly';
const NOW = new Date('2026-09-16T16:32:00.000Z');
/** The hour bucket `NOW` falls in; the dedupe key is anchored to it. */
const NOW_HOUR = '2026-09-16T16:00:00.000Z';

function thresholdRule(overrides: Partial<SpendAlertRuleSnapshot> = {}): SpendAlertRuleSnapshot {
  return {
    ruleId: THRESHOLD_RULE_ID,
    kind: 'threshold',
    enabled: true,
    thresholdMicrodollars: 5_000_000,
    windowHours: 24,
    multiplierBasisPoints: null,
    emailEnabled: true,
    pushEnabled: false,
    firing: false,
    conditionStartedAt: null,
    lastValueMicrodollars: null,
    ...overrides,
  };
}

function anomalyRule(overrides: Partial<SpendAlertRuleSnapshot> = {}): SpendAlertRuleSnapshot {
  return {
    ruleId: ANOMALY_RULE_ID,
    kind: 'anomaly',
    enabled: true,
    thresholdMicrodollars: null,
    windowHours: null,
    multiplierBasisPoints: 300,
    emailEnabled: true,
    pushEnabled: false,
    firing: false,
    conditionStartedAt: null,
    lastValueMicrodollars: null,
    ...overrides,
  };
}

function snapshot(overrides: Partial<SpendAlertScopeSnapshot> = {}): SpendAlertScopeSnapshot {
  return {
    scopeKey: SCOPE_KEY,
    enabled: true,
    rules: [],
    windowMicrodollars: {},
    currentHourMicrodollars: 0,
    baselineHourlyMicrodollars: null,
    ...overrides,
  };
}

/** A store that answers one fixed snapshot for every scope it is asked about. */
function stubStore(value: SpendAlertScopeSnapshot | null): SpendAlertSweepStore {
  return {
    loadScopeSnapshots: async scopeKeys =>
      value === null ? new Map() : new Map(scopeKeys.map(scopeKey => [scopeKey, value])),
  };
}

/** A store whose snapshot follows the rule state a sweep would have written. */
function lifecycleStore(options: {
  rule: SpendAlertRuleSnapshot;
  windowMicrodollars: Record<number, number>;
}) {
  const state = {
    firing: options.rule.firing,
    conditionStartedAt: options.rule.conditionStartedAt,
    lastValueMicrodollars: options.rule.lastValueMicrodollars,
  };
  const value = { windowMicrodollars: options.windowMicrodollars };

  const store: SpendAlertSweepStore = {
    loadScopeSnapshots: async scopeKeys =>
      new Map(
        scopeKeys.map(scopeKey => [
          scopeKey,
          snapshot({
            scopeKey,
            rules: [
              {
                ...options.rule,
                firing: state.firing,
                conditionStartedAt: state.conditionStartedAt,
                lastValueMicrodollars: state.lastValueMicrodollars,
              },
            ],
            windowMicrodollars: value.windowMicrodollars,
          }),
        ])
      ),
  };

  return {
    store,
    setWindowMicrodollars(next: Record<number, number>) {
      value.windowMicrodollars = next;
    },
    apply(evaluation: SpendAlertEvaluation) {
      for (const transition of evaluation.transitions) {
        state.firing = transition.action === 'fire';
        state.conditionStartedAt = transition.conditionStartedAt;
        state.lastValueMicrodollars = transition.lastValueMicrodollars;
      }
    },
  };
}

describe('evaluateScope decisions', () => {
  type DecisionCase = {
    name: string;
    snapshot: SpendAlertScopeSnapshot;
    expected: { action: 'fire' | 'clear' | 'none'; deliveries: number };
  };

  const cases: DecisionCase[] = [
    {
      name: 'fires when the rolling spend reaches the threshold',
      snapshot: snapshot({
        rules: [thresholdRule()],
        windowMicrodollars: { 24: 5_000_000 },
      }),
      expected: { action: 'fire', deliveries: 1 },
    },
    {
      name: 'stays quiet below the threshold',
      snapshot: snapshot({
        rules: [thresholdRule()],
        windowMicrodollars: { 24: 4_999_999 },
      }),
      expected: { action: 'none', deliveries: 0 },
    },
    {
      name: 'does not fire again while the rule is firing',
      snapshot: snapshot({
        rules: [thresholdRule({ firing: true, conditionStartedAt: '2026-09-16T12:00:00.000Z' })],
        windowMicrodollars: { 24: 9_000_000 },
      }),
      expected: { action: 'none', deliveries: 0 },
    },
    {
      name: 'keeps firing just above the hysteresis band',
      snapshot: snapshot({
        rules: [thresholdRule({ firing: true, conditionStartedAt: '2026-09-16T12:00:00.000Z' })],
        windowMicrodollars: { 24: Math.ceil(5_000_000 * 0.95) },
      }),
      expected: { action: 'none', deliveries: 0 },
    },
    {
      name: 'clears below the hysteresis band',
      snapshot: snapshot({
        rules: [thresholdRule({ firing: true, conditionStartedAt: '2026-09-16T12:00:00.000Z' })],
        windowMicrodollars: { 24: Math.ceil(5_000_000 * 0.95) - 1 },
      }),
      expected: { action: 'clear', deliveries: 0 },
    },
    {
      name: 'clears a firing rule when the feature is off',
      snapshot: snapshot({
        enabled: false,
        rules: [thresholdRule({ firing: true, conditionStartedAt: '2026-09-16T12:00:00.000Z' })],
        windowMicrodollars: { 24: 9_000_000 },
      }),
      expected: { action: 'clear', deliveries: 0 },
    },
    {
      name: 'clears a firing rule that was turned off',
      snapshot: snapshot({
        rules: [
          thresholdRule({
            enabled: false,
            firing: true,
            conditionStartedAt: '2026-09-16T12:00:00.000Z',
          }),
        ],
        windowMicrodollars: { 24: 9_000_000 },
      }),
      expected: { action: 'clear', deliveries: 0 },
    },
    {
      name: 'clears a firing rule that lost its threshold',
      snapshot: snapshot({
        rules: [
          thresholdRule({
            thresholdMicrodollars: null,
            firing: true,
            conditionStartedAt: '2026-09-16T12:00:00.000Z',
          }),
        ],
        windowMicrodollars: { 24: 9_000_000 },
      }),
      expected: { action: 'clear', deliveries: 0 },
    },
    {
      name: 'keeps the anomaly quiet below the 24-bucket baseline floor',
      snapshot: snapshot({
        rules: [anomalyRule()],
        currentHourMicrodollars: 9_000_000,
        baselineHourlyMicrodollars: null,
      }),
      expected: { action: 'none', deliveries: 0 },
    },
    {
      name: 'clears a firing anomaly whose baseline is no longer available',
      snapshot: snapshot({
        rules: [anomalyRule({ firing: true, conditionStartedAt: '2026-09-16T12:00:00.000Z' })],
        currentHourMicrodollars: 9_000_000,
        baselineHourlyMicrodollars: null,
      }),
      expected: { action: 'clear', deliveries: 0 },
    },
    {
      name: 'fires the anomaly when the hour exceeds the baseline times the multiplier',
      snapshot: snapshot({
        rules: [anomalyRule()],
        currentHourMicrodollars: 3_000_001,
        baselineHourlyMicrodollars: 1_000_000,
      }),
      expected: { action: 'fire', deliveries: 1 },
    },
    {
      name: 'keeps the anomaly quiet at exactly the multiplier',
      snapshot: snapshot({
        rules: [anomalyRule()],
        currentHourMicrodollars: 3_000_000,
        baselineHourlyMicrodollars: 1_000_000,
      }),
      expected: { action: 'none', deliveries: 0 },
    },
    {
      name: 'clears a firing anomaly below the hysteresis band',
      snapshot: snapshot({
        rules: [anomalyRule({ firing: true, conditionStartedAt: '2026-09-16T12:00:00.000Z' })],
        currentHourMicrodollars: Math.ceil(3_000_000 * 0.95) - 1,
        baselineHourlyMicrodollars: 1_000_000,
      }),
      expected: { action: 'clear', deliveries: 0 },
    },
  ];

  it.each(cases)('$name', async testCase => {
    const evaluation = await evaluateScope(stubStore(testCase.snapshot), SCOPE_KEY, NOW);

    expect(evaluation.deliveries).toHaveLength(testCase.expected.deliveries);
    if (testCase.expected.action === 'none') {
      expect(evaluation.transitions).toEqual([]);
      return;
    }
    expect(evaluation.transitions).toHaveLength(1);
    expect(evaluation.transitions[0].action).toBe(testCase.expected.action);
  });

  it('returns nothing for a scope that never saved settings', async () => {
    const evaluation = await evaluateScope(stubStore(null), SCOPE_KEY, NOW);
    expect(evaluation).toEqual({ scopeKey: SCOPE_KEY, transitions: [], deliveries: [] });
  });

  it('decides both rules of a scope independently', async () => {
    const evaluation = await evaluateScope(
      stubStore(
        snapshot({
          rules: [thresholdRule({ pushEnabled: true }), anomalyRule({ emailEnabled: false })],
          windowMicrodollars: { 24: 5_000_000 },
          currentHourMicrodollars: 4_000_000,
          baselineHourlyMicrodollars: 1_000_000,
        })
      ),
      SCOPE_KEY,
      NOW
    );

    expect(evaluation.transitions.map(transition => transition.kind)).toEqual([
      'threshold',
      'anomaly',
    ]);
    expect(evaluation.deliveries.map(delivery => delivery.channel)).toEqual(['email', 'push']);
  });
});

describe('delivery rows', () => {
  it('enqueues one row per enabled channel, named by scope, kind, channel and hour', async () => {
    const evaluation = await evaluateScope(
      stubStore(
        snapshot({
          rules: [thresholdRule({ pushEnabled: true, windowHours: 168 })],
          windowMicrodollars: { 168: 5_000_000 },
        })
      ),
      SCOPE_KEY,
      NOW
    );

    expect(evaluation.deliveries).toHaveLength(2);
    expect(evaluation.deliveries.map(delivery => delivery.channel)).toEqual(['email', 'push']);
    for (const delivery of evaluation.deliveries) {
      expect(delivery.scopeKey).toBe(SCOPE_KEY);
      expect(delivery.ruleId).toBe(THRESHOLD_RULE_ID);
      expect(delivery.kind).toBe('threshold');
      expect(delivery.firedAt).toBe(NOW.toISOString());
      expect(delivery.dedupeKey).toContain(
        `${SCOPE_KEY}:threshold:${delivery.channel}:${NOW_HOUR}`
      );
      expect(delivery.payload).toEqual({
        valueMicrodollars: 5_000_000,
        thresholdMicrodollars: 5_000_000,
        windowHours: 168,
        multiplierBasisPoints: null,
        baselineHourlyMicrodollars: null,
      });
    }
    expect(evaluation.deliveries[0].dedupeKey).not.toBe(evaluation.deliveries[1].dedupeKey);
  });

  it('enqueues nothing when neither channel is enabled', async () => {
    const evaluation = await evaluateScope(
      stubStore(
        snapshot({
          rules: [thresholdRule({ emailEnabled: false, pushEnabled: false })],
          windowMicrodollars: { 24: 5_000_000 },
        })
      ),
      SCOPE_KEY,
      NOW
    );

    expect(evaluation.transitions).toHaveLength(1);
    expect(evaluation.transitions[0].action).toBe('fire');
    expect(evaluation.deliveries).toEqual([]);
  });

  it('enqueues one delivery per channel when two concurrent sweeps decide the same hour', async () => {
    const store = stubStore(
      snapshot({
        rules: [thresholdRule({ pushEnabled: true })],
        windowMicrodollars: { 24: 9_000_000 },
      })
    );

    const [first, second] = await Promise.all([
      evaluateScope(store, SCOPE_KEY, NOW),
      evaluateScope(store, SCOPE_KEY, NOW),
    ]);

    // The unique index on `dedupe_key` collapses the two sweeps onto one row
    // per channel; the sink below is that index.
    const sink = new Map<string, SpendAlertDeliveryDraft>();
    for (const delivery of [...first.deliveries, ...second.deliveries]) {
      sink.set(delivery.dedupeKey, delivery);
    }

    expect(first.deliveries).toHaveLength(2);
    expect(second.deliveries).toHaveLength(2);
    expect(sink.size).toBe(2);
    expect(first.deliveries.map(delivery => delivery.dedupeKey)).toEqual(
      second.deliveries.map(delivery => delivery.dedupeKey)
    );
  });
});

describe('one alert per crossing', () => {
  it('fires once, stays quiet while firing, then fires again with a new dedupe key', async () => {
    const lifecycle = lifecycleStore({
      rule: thresholdRule(),
      windowMicrodollars: { 24: 6_000_000 },
    });

    const crossing = await evaluateScope(lifecycle.store, SCOPE_KEY, NOW);
    expect(crossing.transitions.map(transition => transition.action)).toEqual(['fire']);
    expect(crossing.transitions[0].conditionStartedAt).toBe(NOW.toISOString());
    const firstKeys = crossing.deliveries.map(delivery => delivery.dedupeKey);
    expect(firstKeys).toHaveLength(1);
    lifecycle.apply(crossing);

    // Still over the threshold, still firing: nothing fires again.
    const repeated = await evaluateScope(lifecycle.store, SCOPE_KEY, NOW);
    expect(repeated).toEqual({ scopeKey: SCOPE_KEY, transitions: [], deliveries: [] });
    lifecycle.apply(repeated);

    // The window decays below the hysteresis band: the rule goes back to armed.
    lifecycle.setWindowMicrodollars({ 24: 3_000_000 });
    const cleared = await evaluateScope(lifecycle.store, SCOPE_KEY, NOW);
    expect(cleared.transitions.map(transition => transition.action)).toEqual(['clear']);
    expect(cleared.deliveries).toEqual([]);
    expect(cleared.transitions[0].conditionStartedAt).toBe(NOW.toISOString());
    lifecycle.apply(cleared);

    // Crossing again in the same hour is a new episode, so a new key.
    lifecycle.setWindowMicrodollars({ 24: 6_000_000 });
    const recrossed = await evaluateScope(lifecycle.store, SCOPE_KEY, NOW);
    expect(recrossed.transitions.map(transition => transition.action)).toEqual(['fire']);
    expect(recrossed.deliveries).toHaveLength(1);
    expect(recrossed.deliveries[0].dedupeKey).not.toBe(firstKeys[0]);
  });

  it('clears a scope that went quiet: the re-arm pass sees the decayed window', async () => {
    const lifecycle = lifecycleStore({
      rule: anomalyRule({ firing: true, conditionStartedAt: '2026-09-16T12:00:00.000Z' }),
      windowMicrodollars: {},
    });

    const evaluation = await evaluateScope(
      lifecycle.store,
      SCOPE_KEY,
      new Date('2026-09-16T20:00:00.000Z')
    );
    expect(evaluation.transitions).toEqual([
      {
        action: 'clear',
        ruleId: ANOMALY_RULE_ID,
        kind: 'anomaly',
        conditionStartedAt: '2026-09-16T12:00:00.000Z',
        lastValueMicrodollars: null,
      },
    ]);
    expect(evaluation.deliveries).toEqual([]);
  });
});

describe('runSpendAlertSweep candidate set and batching', () => {
  type SweepDb = Parameters<typeof runSpendAlertSweep>[0];
  /** A store that records the batch of keys each decision read asked for. */
  function recordingStore(): { store: SpendAlertSweepStore; requestedBatches: string[][] } {
    const requestedBatches: string[][] = [];
    const store: SpendAlertSweepStore = {
      loadScopeSnapshots: async scopeKeys => {
        requestedBatches.push([...scopeKeys]);
        return new Map();
      },
    };
    return { store, requestedBatches };
  }

  function candidates(count: number) {
    const rows = Array.from({ length: count }, (_, index) => ({ scope_key: `user:${index}` }));
    return { execute: async () => ({ rows }) } as unknown as SweepDb;
  }

  it('continues after a failed read and reports the incomplete run without exposing SQL', async () => {
    const { store, requestedBatches } = recordingStore();
    const load = jest
      .spyOn(store, 'loadScopeSnapshots')
      .mockRejectedValueOnce(new Error('sensitive query', { cause: { code: '57014' } }));
    await expect(
      runSpendAlertSweep(candidates(SCOPE_BATCH_SIZE + 1), { store }, { now: NOW })
    ).rejects.toThrow('Spend alert sweep incomplete');
    expect(load).toHaveBeenCalledTimes(2);
    expect(requestedBatches).toHaveLength(1);
    expect(requestedBatches[0]).toHaveLength(1);
    expect(mockEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'spend_alert_sweep',
        outcome: 'incomplete',
        failedBatches: 1,
        failedReadScopes: SCOPE_BATCH_SIZE,
        budgetSkippedScopes: 0,
        lastReadErrorCode: '57014',
        candidateScopes: 1,
      })
    );
    expect(JSON.stringify(mockSweepLog.mock.calls)).not.toContain('sensitive query');
  });

  it('reports candidate query failures without logging the query or payer keys', async () => {
    const database = candidates(0);
    jest
      .spyOn(database, 'execute')
      .mockRejectedValueOnce(new Error('private query and user:secret'));
    await expect(
      runSpendAlertSweep(database, { store: recordingStore().store }, { now: NOW })
    ).rejects.toThrow('failed during candidates');
    expect(mockEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'spend_alert_sweep',
        outcome: 'failed',
        stage: 'candidates',
        batches: 0,
      })
    );
    expect(JSON.stringify(mockEvent.mock.calls)).not.toContain('user:secret');
  });

  it('only reads decision batches for configured candidates', async () => {
    const { store, requestedBatches } = recordingStore();
    await runSpendAlertSweep(candidates(0), { store }, { now: NOW });
    expect(requestedBatches).toEqual([]);
    const result = await runSpendAlertSweep(
      candidates(SCOPE_BATCH_SIZE + 1),
      { store },
      { now: NOW }
    );
    expect(requestedBatches.map(keys => keys.length)).toEqual([SCOPE_BATCH_SIZE, 1]);
    expect(result.candidateScopes).toBe(SCOPE_BATCH_SIZE + 1);
  });

  it('stops starting batches after the budget and rotates the next tick even below the cap', async () => {
    const database = candidates(SCOPE_BATCH_SIZE * 2);
    const { store, requestedBatches } = recordingStore();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(0);
    try {
      const load = store.loadScopeSnapshots;
      store.loadScopeSnapshots = async (keys, now) => {
        clock.mockReturnValue(Date.now() + 250_000);
        return load(keys, now);
      };
      for (const tick of [0, 1]) {
        await expect(
          runSpendAlertSweep(
            database,
            { store },
            {
              now: new Date(NOW.getTime() + tick * 5 * 60_000),
            }
          )
        ).rejects.toThrow('Spend alert sweep incomplete');
      }
      expect(requestedBatches).toHaveLength(2);
      expect(new Set(requestedBatches.flat()).size).toBe(SCOPE_BATCH_SIZE * 2);
      expect(mockEvent).toHaveBeenLastCalledWith(
        expect.objectContaining({
          budgetSkippedScopes: SCOPE_BATCH_SIZE,
          failedBatches: 0,
          slowestBatchReadMs: 250_000,
        })
      );
    } finally {
      clock.mockRestore();
    }
  });

  it('caps each tick and reaches deferred accounts on the next tick without new usage', async () => {
    const count = MAX_SCOPE_DECISIONS_PER_RUN + 25;
    const database = candidates(count);
    const { store, requestedBatches } = recordingStore();
    const first = await runSpendAlertSweep(database, { store }, { now: NOW });
    expect(first.candidateScopes).toBe(MAX_SCOPE_DECISIONS_PER_RUN);
    expect(new Set(requestedBatches.flat()).size).toBe(MAX_SCOPE_DECISIONS_PER_RUN);
    expect(mockEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({ outcome: 'ok', cappedScopes: 25, budgetSkippedScopes: 0 })
    );
    await runSpendAlertSweep(database, { store }, { now: new Date(NOW.getTime() + 5 * 60_000) });
    expect(new Set(requestedBatches.flat()).size).toBe(count);
  });
});

describe('createSpendAlertSweepStore batched reads', () => {
  type StoreDb = Parameters<typeof createSpendAlertSweepStore>[0];

  /** The shape the settings+rules+state select maps one rule row from. */
  function ruleRow(scopeKey: string, overrides: Record<string, unknown> = {}) {
    return {
      scopeKey,
      enabled: true,
      ruleId: `${scopeKey}-threshold`,
      kind: 'threshold',
      ruleEnabled: true,
      thresholdMicrodollars: 1_000_000,
      windowHours: 24,
      multiplierBasisPoints: null,
      emailEnabled: true,
      pushEnabled: false,
      firing: false,
      conditionStartedAt: null,
      lastValueMicrodollars: null,
      ...overrides,
    };
  }

  /** The shape the batched aggregate returns one row per scope from. */
  function totalsRow(scopeKey: string, overrides: Record<string, unknown> = {}) {
    return {
      scope_key: scopeKey,
      hourly_rows: 0,
      live_rows: 0,
      compute_rows: 0,
      current_hour: 0,
      baseline_buckets: 0,
      baseline: null,
      window_24: 0,
      window_168: 0,
      window_720: 0,
      ...overrides,
    };
  }

  /**
   * A database whose only reads are the settings+rules+state select (answered
   * with `settingsRows`) and the aggregate `execute` (answered with
   * `totalsRows`). Both are recorded, so the test can assert the batch's read
   * count and the statements themselves.
   */
  function storeDatabase(
    settingsRows: Record<string, unknown>[],
    totalsRows: Record<string, unknown>[]
  ) {
    const statements: unknown[] = [];
    let selectCalls = 0;
    const chain = {
      from: () => chain,
      leftJoin: () => chain,
      where: () => Promise.resolve(settingsRows),
    };
    const database = {
      transaction: async (work: (tx: StoreDb) => Promise<unknown>) => work(database),
      select: () => {
        selectCalls += 1;
        return chain;
      },
      execute: async (statement: unknown) => {
        statements.push(statement);
        return { rows: totalsRows };
      },
    } as unknown as StoreDb;
    return { database, statements, selectCalls: () => selectCalls };
  }

  it('serves a whole batch with a bounded aggregate and picks the configured window', async () => {
    const database = storeDatabase(
      [
        ruleRow('user:a', { windowHours: 168 }),
        // A later rule row for the same scope shares the snapshot.
        ruleRow('user:a', {
          ruleId: 'user:a-state',
          windowHours: null,
          thresholdMicrodollars: null,
        }),
      ],
      [totalsRow('user:a', { window_24: 11, window_168: 42, window_720: 99 })]
    );
    const store = createSpendAlertSweepStore(database.database);

    const snapshots = await store.loadScopeSnapshots(['user:a', 'user:b', 'team:ignored'], NOW);

    expect(database.selectCalls()).toBe(1);
    expect(database.statements).toHaveLength(2);

    // A key with no settings row is absent; a key that names no scope is dropped
    // before it reaches the database.
    expect([...snapshots.keys()]).toEqual(['user:a']);
    const scope = snapshots.get('user:a');
    expect(scope?.windowMicrodollars).toEqual({ 168: 42 });
    expect(scope?.rules).toHaveLength(2);

    const { sql: text, params } = new PgDialect().sqlToQuery(database.statements[1] as SQL);
    expect(params).toContainEqual(['a']);
    expect(text).not.toContain('spend_alert_hourly');
  });

  it('issues no aggregate for a batch where no scope has settings', async () => {
    const database = storeDatabase([], []);
    const store = createSpendAlertSweepStore(database.database);

    const snapshots = await store.loadScopeSnapshots(['user:a', 'user:b'], NOW);

    expect(snapshots.size).toBe(0);
    expect(database.statements).toHaveLength(0);
  });

  it('does not read at all for a batch whose keys name no scope', async () => {
    const database = storeDatabase([ruleRow('user:a')], []);
    const store = createSpendAlertSweepStore(database.database);

    const snapshots = await store.loadScopeSnapshots(['team:1', 'nonsense'], NOW);

    expect(snapshots.size).toBe(0);
    expect(database.selectCalls()).toBe(0);
    expect(database.statements).toHaveLength(0);
  });

  it('trusts the p95 baseline only at the bucket floor and rounds it', async () => {
    const database = storeDatabase(
      [
        ruleRow('user:anomaly', {
          ruleId: 'user:anomaly-anomaly',
          kind: 'anomaly',
          windowHours: null,
          thresholdMicrodollars: null,
          multiplierBasisPoints: 300,
        }),
      ],
      [totalsRow('user:anomaly', { baseline_buckets: 30, baseline: '1234.6', current_hour: '17' })]
    );
    const store = createSpendAlertSweepStore(database.database);

    const snapshots = await store.loadScopeSnapshots(['user:anomaly'], NOW);
    const scope = snapshots.get('user:anomaly');

    expect(scope?.baselineHourlyMicrodollars).toBe(1235);
    expect(scope?.currentHourMicrodollars).toBe(17);
    // An anomaly rule configures no rolling window.
    expect(scope?.windowMicrodollars).toEqual({});
  });

  it('keeps the baseline null below the bucket floor', async () => {
    const database = storeDatabase(
      [
        ruleRow('user:anomaly', {
          ruleId: 'user:anomaly-anomaly',
          kind: 'anomaly',
          windowHours: null,
          thresholdMicrodollars: null,
          multiplierBasisPoints: 300,
        }),
      ],
      [totalsRow('user:anomaly', { baseline_buckets: 23, baseline: '1234.6' })]
    );
    const store = createSpendAlertSweepStore(database.database);

    const snapshots = await store.loadScopeSnapshots(['user:anomaly'], NOW);

    expect(snapshots.get('user:anomaly')?.baselineHourlyMicrodollars).toBeNull();
  });

  it('decides a settings row that has no rules instead of skipping it', async () => {
    const database = storeDatabase(
      [ruleRow('user:empty', { ruleId: null, kind: null })],
      [totalsRow('user:empty', { current_hour: 5 })]
    );
    const store = createSpendAlertSweepStore(database.database);

    const snapshots = await store.loadScopeSnapshots(['user:empty'], NOW);

    expect(snapshots.get('user:empty')).toMatchObject({
      scopeKey: 'user:empty',
      enabled: true,
      rules: [],
      currentHourMicrodollars: 5,
    });
  });
});

describe('runSpendAlertSweep batched persistence', () => {
  type SweepDb = Parameters<typeof runSpendAlertSweep>[0];
  type StateRow = {
    rule_id: string;
    firing: boolean;
    condition_started_at: string | null;
    last_value_microdollars: number | null;
  };
  type DeliveryRow = {
    dedupe_key: string;
    scope_key: string;
    rule_id: string;
    kind: string;
    channel: string;
    fired_at: string;
    recipients: { userIds: string[]; emails: string[] };
    payload: unknown;
  };
  type InsertCall = {
    table: unknown;
    values?: unknown;
    conflict?: 'update' | 'nothing';
    conflictConfig?: unknown;
  };

  function storeForSnapshots(snapshots: SpendAlertScopeSnapshot[]): SpendAlertSweepStore {
    const byKey = new Map(snapshots.map(value => [value.scopeKey, value]));
    return {
      loadScopeSnapshots: async scopeKeys =>
        new Map(
          scopeKeys.flatMap(scopeKey => {
            const value = byKey.get(scopeKey);
            return value === undefined ? [] : [[scopeKey, value] as const];
          })
        ),
    };
  }

  function persistenceDatabase(options: {
    candidates: string[];
    personalRecipients: { userId: string; email: string }[];
    organizationRecipients: { organization_id: string; user_id: string; email: string }[];
    enqueuedDeliveries?: number;
  }) {
    const inserts: InsertCall[] = [];
    let transactionCalls = 0;
    let selectCalls = 0;
    const personalQueries: { sql: string; params: unknown[] }[] = [];
    const organizationQueries: { sql: string; params: unknown[] }[] = [];

    const database = {
      execute: async (statement: SQL) => {
        const query = new PgDialect().sqlToQuery(statement);
        if (query.sql.includes('organization_memberships')) {
          organizationQueries.push(query);
          return { rows: options.organizationRecipients };
        }
        return { rows: options.candidates.map(scope_key => ({ scope_key })) };
      },
      select: () => {
        selectCalls += 1;
        const chain = {
          from: () => chain,
          where: (condition: SQL) => {
            personalQueries.push(new PgDialect().sqlToQuery(condition));
            return Promise.resolve(options.personalRecipients);
          },
        };
        return chain;
      },
      insert: (table: unknown) => {
        const record: InsertCall = { table };
        inserts.push(record);
        let values: unknown = [];
        const chain = {
          values(next: unknown) {
            values = next;
            record.values = next;
            return chain;
          },
          onConflictDoUpdate(config: unknown) {
            record.conflict = 'update';
            record.conflictConfig = config;
            return Promise.resolve();
          },
          onConflictDoNothing(config: unknown) {
            record.conflict = 'nothing';
            record.conflictConfig = config;
            return chain;
          },
          returning() {
            const count = Array.isArray(values) ? values.length : 0;
            const returned = Math.min(count, options.enqueuedDeliveries ?? count);
            return Promise.resolve(
              Array.from({ length: returned }, (_, index) => ({ id: `delivery-${index}` }))
            );
          },
        };
        return chain;
      },
      transaction: async (work: (tx: SweepDb) => Promise<unknown>) => {
        transactionCalls += 1;
        return work(database as unknown as SweepDb);
      },
    } as unknown as SweepDb;

    return {
      database,
      inserts,
      selectCalls: () => selectCalls,
      personalQueries,
      organizationQueries,
      transactionCalls: () => transactionCalls,
    };
  }

  it('persists a whole chunk in one transaction with batched lookups and multi-row writes', async () => {
    const candidates = [
      'user:personal-fire',
      'org:org-fire',
      'user:personal-clear',
      'org:org-clear',
      'user:personal-missing',
      'org:org-missing',
      'team:invalid',
    ];
    const firingSnapshot = (scopeKey: string, ruleId: string) =>
      snapshot({
        scopeKey,
        rules: [thresholdRule({ ruleId })],
        windowMicrodollars: { 24: 5_000_000 },
      });
    const clearingSnapshot = (scopeKey: string, ruleId: string) =>
      snapshot({
        scopeKey,
        rules: [
          thresholdRule({
            ruleId,
            firing: true,
            conditionStartedAt: '2026-09-16T12:00:00.000Z',
          }),
        ],
        windowMicrodollars: { 24: 0 },
      });
    const snapshots = [
      firingSnapshot('user:personal-fire', 'rule-personal-fire'),
      firingSnapshot('org:org-fire', 'rule-org-fire'),
      clearingSnapshot('user:personal-clear', 'rule-personal-clear'),
      clearingSnapshot('org:org-clear', 'rule-org-clear'),
      firingSnapshot('user:personal-missing', 'rule-personal-missing'),
      firingSnapshot('org:org-missing', 'rule-org-missing'),
      firingSnapshot('team:invalid', 'rule-invalid'),
    ];

    const fake = persistenceDatabase({
      candidates,
      personalRecipients: [{ userId: 'personal-fire', email: 'personal-fire@example.com' }],
      organizationRecipients: [
        { organization_id: 'org-fire', user_id: 'org-owner', email: 'org-owner@example.com' },
        {
          organization_id: 'org-fire',
          user_id: 'org-billing',
          email: 'org-billing@example.com',
        },
      ],
    });

    const result = await runSpendAlertSweep(
      fake.database,
      { store: storeForSnapshots(snapshots) },
      { now: NOW }
    );

    expect(result).toEqual({
      candidateScopes: 7,
      fired: 5,
      cleared: 2,
      deliveriesEnqueued: 4,
    });

    expect(fake.transactionCalls()).toBe(1);
    expect(fake.selectCalls()).toBe(1);
    expect(fake.organizationQueries).toHaveLength(1);

    // Clearing scopes resolve no recipients: only the firing scopes are looked up.
    expect(fake.personalQueries).toHaveLength(1);
    expect([...(fake.personalQueries[0].params as string[])].sort()).toEqual([
      'personal-fire',
      'personal-missing',
    ]);
    expect(
      fake.organizationQueries[0].params.slice(0, 2).map(params => [...(params as string[])].sort())
    ).toEqual([
      ['org-fire', 'org-missing'],
      ['org-fire', 'org-missing'],
    ]);

    const stateInserts = fake.inserts.filter(insert => insert.table === spend_alert_rule_state);
    expect(stateInserts).toHaveLength(1);
    expect(stateInserts[0].conflict).toBe('update');
    expect(stateInserts[0].conflictConfig).toMatchObject({
      target: spend_alert_rule_state.rule_id,
    });
    const stateSet = (stateInserts[0].conflictConfig as { set: Record<string, SQL> }).set;
    const dialect = new PgDialect();
    expect(Object.keys(stateSet).sort()).toEqual([
      'condition_started_at',
      'firing',
      'last_value_microdollars',
      'updated_at',
    ]);
    expect(dialect.sqlToQuery(stateSet.firing).sql).toBe('excluded.firing');
    expect(dialect.sqlToQuery(stateSet.condition_started_at).sql).toBe(
      'excluded.condition_started_at'
    );
    expect(dialect.sqlToQuery(stateSet.last_value_microdollars).sql).toBe(
      'excluded.last_value_microdollars'
    );
    expect(dialect.sqlToQuery(stateSet.updated_at).sql).toBe('now()');
    const stateRows = stateInserts[0].values as StateRow[];
    expect(stateRows).toHaveLength(7);
    expect(stateRows.find(row => row.rule_id === 'rule-personal-clear')).toMatchObject({
      firing: false,
      condition_started_at: '2026-09-16T12:00:00.000Z',
      last_value_microdollars: 0,
    });
    expect(stateRows.find(row => row.rule_id === 'rule-invalid')).toMatchObject({
      firing: true,
    });

    const deliveryInserts = fake.inserts.filter(insert => insert.table === spend_alert_deliveries);
    expect(deliveryInserts).toHaveLength(1);
    expect(deliveryInserts[0].conflict).toBe('nothing');
    expect(deliveryInserts[0].conflictConfig).toMatchObject({
      target: spend_alert_deliveries.dedupe_key,
    });
    const deliveryRows = deliveryInserts[0].values as DeliveryRow[];
    expect(deliveryRows.map(row => row.scope_key).sort()).toEqual([
      'org:org-fire',
      'org:org-missing',
      'user:personal-fire',
      'user:personal-missing',
    ]);
    expect(deliveryRows.find(row => row.scope_key === 'user:personal-fire')?.recipients).toEqual({
      userIds: ['personal-fire'],
      emails: ['personal-fire@example.com'],
    });
    expect(deliveryRows.find(row => row.scope_key === 'org:org-fire')?.recipients).toEqual({
      userIds: ['org-owner', 'org-billing'],
      emails: ['org-owner@example.com', 'org-billing@example.com'],
    });
    expect(deliveryRows.find(row => row.scope_key === 'user:personal-missing')?.recipients).toEqual(
      { userIds: [], emails: [] }
    );
    expect(deliveryRows.find(row => row.scope_key === 'org:org-missing')?.recipients).toEqual({
      userIds: [],
      emails: [],
    });
    expect(deliveryRows.some(row => row.scope_key === 'team:invalid')).toBe(false);
  });

  it('performs no writes when no scope in the chunk transitions', async () => {
    const fake = persistenceDatabase({
      candidates: ['user:idle'],
      personalRecipients: [],
      organizationRecipients: [],
    });

    const result = await runSpendAlertSweep(
      fake.database,
      {
        store: storeForSnapshots([
          snapshot({
            scopeKey: 'user:idle',
            rules: [thresholdRule({ ruleId: 'rule-idle' })],
            windowMicrodollars: { 24: 0 },
          }),
        ]),
      },
      { now: NOW }
    );

    expect(result).toEqual({
      candidateScopes: 1,
      fired: 0,
      cleared: 0,
      deliveriesEnqueued: 0,
    });
    expect(fake.transactionCalls()).toBe(0);
    expect(fake.selectCalls()).toBe(0);
    expect(fake.personalQueries).toHaveLength(0);
    expect(fake.organizationQueries).toHaveLength(0);
    expect(fake.inserts).toEqual([]);
  });

  it('persists clear transitions without resolving recipients when the chunk only clears', async () => {
    const candidates = ['user:clear-only', 'org:clear-only'];
    const clearingSnapshot = (scopeKey: string, ruleId: string) =>
      snapshot({
        scopeKey,
        rules: [
          thresholdRule({
            ruleId,
            firing: true,
            conditionStartedAt: '2026-09-16T12:00:00.000Z',
          }),
        ],
        windowMicrodollars: { 24: 0 },
      });
    const fake = persistenceDatabase({
      candidates,
      personalRecipients: [],
      organizationRecipients: [],
    });

    const result = await runSpendAlertSweep(
      fake.database,
      {
        store: storeForSnapshots([
          clearingSnapshot('user:clear-only', 'rule-clear-user'),
          clearingSnapshot('org:clear-only', 'rule-clear-org'),
        ]),
      },
      { now: NOW }
    );

    expect(result).toEqual({
      candidateScopes: 2,
      fired: 0,
      cleared: 2,
      deliveriesEnqueued: 0,
    });
    expect(fake.transactionCalls()).toBe(1);
    expect(fake.selectCalls()).toBe(0);
    expect(fake.personalQueries).toHaveLength(0);
    expect(fake.organizationQueries).toHaveLength(0);
    const stateInserts = fake.inserts.filter(insert => insert.table === spend_alert_rule_state);
    expect(stateInserts).toHaveLength(1);
    expect(
      (stateInserts[0].values as StateRow[])
        .map(row => ({ ruleId: row.rule_id, firing: row.firing }))
        .sort((left, right) => left.ruleId.localeCompare(right.ruleId))
    ).toEqual([
      { ruleId: 'rule-clear-org', firing: false },
      { ruleId: 'rule-clear-user', firing: false },
    ]);
    expect(fake.inserts.filter(insert => insert.table === spend_alert_deliveries)).toEqual([]);
  });

  it('reports the number of delivery rows the insert actually enqueued', async () => {
    const candidates = ['user:conflict'];
    const fake = persistenceDatabase({
      candidates,
      personalRecipients: [{ userId: 'conflict', email: 'conflict@example.com' }],
      organizationRecipients: [],
      enqueuedDeliveries: 1,
    });

    const result = await runSpendAlertSweep(
      fake.database,
      {
        store: storeForSnapshots([
          snapshot({
            scopeKey: 'user:conflict',
            rules: [thresholdRule({ ruleId: 'rule-conflict', pushEnabled: true })],
            windowMicrodollars: { 24: 5_000_000 },
          }),
        ]),
      },
      { now: NOW }
    );

    expect(result).toEqual({
      candidateScopes: 1,
      fired: 1,
      cleared: 0,
      deliveriesEnqueued: 1,
    });
    const deliveryInserts = fake.inserts.filter(insert => insert.table === spend_alert_deliveries);
    expect(deliveryInserts).toHaveLength(1);
    expect((deliveryInserts[0].values as DeliveryRow[]).map(row => row.channel)).toEqual([
      'email',
      'push',
    ]);
  });

  it('keeps resolving recipients for a later firing scope after an earlier clearing scope', async () => {
    const candidates = ['user:clear-first', 'user:fire-second'];
    const fake = persistenceDatabase({
      candidates,
      personalRecipients: [{ userId: 'fire-second', email: 'fire-second@example.com' }],
      organizationRecipients: [],
    });

    const result = await runSpendAlertSweep(
      fake.database,
      {
        store: storeForSnapshots([
          snapshot({
            scopeKey: 'user:clear-first',
            rules: [
              thresholdRule({
                ruleId: 'rule-clear-first',
                firing: true,
                conditionStartedAt: '2026-09-16T12:00:00.000Z',
              }),
            ],
            windowMicrodollars: { 24: 0 },
          }),
          snapshot({
            scopeKey: 'user:fire-second',
            rules: [thresholdRule({ ruleId: 'rule-fire-second' })],
            windowMicrodollars: { 24: 5_000_000 },
          }),
        ]),
      },
      { now: NOW }
    );

    expect(result).toEqual({
      candidateScopes: 2,
      fired: 1,
      cleared: 1,
      deliveriesEnqueued: 1,
    });
    expect(fake.personalQueries).toHaveLength(1);
    expect(fake.personalQueries[0].params).toEqual(['fire-second']);
    expect(fake.organizationQueries).toHaveLength(0);
    const stateInserts = fake.inserts.filter(insert => insert.table === spend_alert_rule_state);
    expect(stateInserts).toHaveLength(1);
    expect(
      (stateInserts[0].values as StateRow[])
        .map(row => ({ ruleId: row.rule_id, firing: row.firing }))
        .sort((left, right) => left.ruleId.localeCompare(right.ruleId))
    ).toEqual([
      { ruleId: 'rule-clear-first', firing: false },
      { ruleId: 'rule-fire-second', firing: true },
    ]);
    const deliveryInserts = fake.inserts.filter(insert => insert.table === spend_alert_deliveries);
    expect(deliveryInserts).toHaveLength(1);
    const deliveryRows = deliveryInserts[0].values as DeliveryRow[];
    expect(deliveryRows.map(row => [row.scope_key, row.recipients])).toEqual([
      ['user:fire-second', { userIds: ['fire-second'], emails: ['fire-second@example.com'] }],
    ]);
  });
});
