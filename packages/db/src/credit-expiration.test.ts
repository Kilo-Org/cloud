import { describe, expect, it, jest } from '@jest/globals';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  computeCreditLotAllocations,
  computeExpiration,
  earliestUnexpiredExpiry,
  reconcileCreditExpirationsInTransaction,
  type DrizzleTransaction,
  type ExpiringTransaction,
} from './credit-expiration';
import { credit_transactions } from './schema';

type Entity = { id: string; microdollars_used: number };
type LotInit = Partial<ExpiringTransaction> & {
  id: string;
  amount_microdollars: number;
};

function makeLot(init: LotInit): ExpiringTransaction {
  return {
    amount_microdollars: init.amount_microdollars,
    expiration_baseline_microdollars_used:
      init.expiration_baseline_microdollars_used === undefined
        ? null
        : init.expiration_baseline_microdollars_used,
    consumed_microdollars: init.consumed_microdollars ?? 0,
    retired_microdollars: init.retired_microdollars ?? 0,
    paid_credit_policy: init.paid_credit_policy ?? null,
    credit_source: init.credit_source ?? null,
    source_transaction_id: init.source_transaction_id ?? null,
    expiry_date: init.expiry_date ?? null,
    description: init.description ?? null,
    is_free: init.is_free ?? true,
    id: init.id,
  };
}

function refExpiryMillis(value: string | null): number {
  return value === null ? Infinity : new Date(value).getTime();
}

function refSort(transactions: ExpiringTransaction[]): ExpiringTransaction[] {
  return transactions
    .filter(transaction => transaction.amount_microdollars > 0)
    .sort(
      (a, b) =>
        refExpiryMillis(a.expiry_date) - refExpiryMillis(b.expiry_date) || a.id.localeCompare(b.id)
    );
}

function refExposure(transaction: ExpiringTransaction): number {
  return Math.max(
    0,
    transaction.amount_microdollars -
      (transaction.consumed_microdollars ?? 0) -
      (transaction.retired_microdollars ?? 0)
  );
}

function refClaim(
  sorted: ExpiringTransaction[],
  index: number,
  microdollarsUsed: number,
  baselines: Map<string, number>
): number {
  const transaction = sorted[index];
  const baseline =
    baselines.get(transaction.id) ?? transaction.expiration_baseline_microdollars_used ?? 0;
  const usageEnd = Math.min(baseline + refExposure(transaction), microdollarsUsed);
  const consumed = Math.max(0, usageEnd - baseline);
  if (consumed === 0) return 0;
  for (let laterIndex = index + 1; laterIndex < sorted.length; laterIndex++) {
    const later = sorted[laterIndex];
    const laterBaseline =
      baselines.get(later.id) ?? later.expiration_baseline_microdollars_used ?? 0;
    const overlap = Math.min(consumed, usageEnd - laterBaseline);
    if (overlap > 0) baselines.set(later.id, laterBaseline + overlap);
  }
  return consumed;
}

function refAllocations(transactions: ExpiringTransaction[], entity: Entity) {
  const sorted = refSort(transactions);
  const baselines = new Map<string, number>();
  return sorted.map((transaction, index) => {
    const consumed = refClaim(sorted, index, entity.microdollars_used, baselines);
    return {
      transaction,
      consumed_microdollars: consumed,
      remaining_microdollars: refExposure(transaction) - consumed,
    };
  });
}

function refExpiration(
  transactions: ExpiringTransaction[],
  entity: Entity,
  now: Date,
  kiloUserId: string
) {
  const newBaselines = new Map<string, number>();
  const newTransactions: Record<string, unknown>[] = [];
  const sorted = refSort(transactions);
  for (let index = 0; index < sorted.length; index++) {
    const transaction = sorted[index];
    if (transaction.expiry_date === null || new Date(transaction.expiry_date) > now) break;
    const consumed = refClaim(sorted, index, entity.microdollars_used, newBaselines);
    const expired = refExposure(transaction) - consumed;
    newTransactions.push({
      kilo_user_id: kiloUserId,
      amount_microdollars: expired === 0 ? 0 : -expired,
      credit_category: 'credits_expired',
      original_transaction_id: transaction.id,
      description: `Expired: ${transaction.description ?? ''}`,
      is_free: transaction.is_free,
      created_at: transaction.expiry_date,
      original_baseline_microdollars_used: entity.microdollars_used,
      paid_credit_policy: transaction.paid_credit_policy,
      credit_source: transaction.credit_source,
    });
  }
  return { newTransactions, newBaselines };
}

function refEarliestUnexpiredExpiry(
  transactions: ReadonlyArray<Pick<ExpiringTransaction, 'id' | 'expiry_date'>>,
  expiredTransactionIds: ReadonlySet<string | null | undefined>
): string | null {
  let earliest: string | null = null;
  for (const transaction of transactions) {
    if (expiredTransactionIds.has(transaction.id)) continue;
    const expiry = transaction.expiry_date;
    if (expiry === null) continue;
    if (earliest === null || refExpiryMillis(expiry) < refExpiryMillis(earliest)) earliest = expiry;
  }
  return earliest;
}

const NOW = new Date('2026-05-01T00:00:00.000Z');

describe('credit expiration equivalence with pairwise reference', () => {
  const edgeCases: { name: string; lots: ExpiringTransaction[]; entity: Entity }[] = [
    {
      name: 'monotonic baselines and zero-amount expired marker',
      lots: [
        makeLot({
          id: 'lot-a',
          amount_microdollars: 10,
          expiration_baseline_microdollars_used: 0,
          expiry_date: '2026-01-01T00:00:00.000Z',
        }),
        makeLot({
          id: 'lot-b',
          amount_microdollars: 10,
          expiration_baseline_microdollars_used: 10,
          expiry_date: '2026-01-02T00:00:00.000Z',
        }),
        makeLot({
          id: 'lot-c',
          amount_microdollars: 10,
          expiration_baseline_microdollars_used: 5,
          expiry_date: '2026-01-03 01:16:12.945+00',
        }),
        makeLot({
          id: 'lot-d',
          amount_microdollars: 10,
          expiration_baseline_microdollars_used: null,
          expiry_date: '2026-01-04T00:00:00.000Z',
        }),
      ],
      entity: { id: 'entity', microdollars_used: 20 },
    },
    {
      name: 'reverse-ordered baselines bridge existing claimed intervals',
      lots: [
        makeLot({
          id: 'lot-a',
          amount_microdollars: 5,
          expiration_baseline_microdollars_used: 10,
          expiry_date: '2026-01-01T00:00:00.000Z',
        }),
        makeLot({
          id: 'lot-b',
          amount_microdollars: 5,
          expiration_baseline_microdollars_used: 0,
          expiry_date: '2026-01-02T00:00:00.000Z',
        }),
        makeLot({
          id: 'lot-c',
          amount_microdollars: 10,
          expiration_baseline_microdollars_used: 5,
          expiry_date: '2026-01-03T00:00:00.000Z',
        }),
        makeLot({
          id: 'lot-d',
          amount_microdollars: 5,
          expiration_baseline_microdollars_used: 3,
          expiry_date: '2026-01-04T00:00:00.000Z',
        }),
      ],
      entity: { id: 'entity', microdollars_used: 100 },
    },
    {
      name: 'negative baselines, zero exposure, and non-positive amounts',
      lots: [
        makeLot({
          id: 'lot-a',
          amount_microdollars: 20,
          consumed_microdollars: 15,
          retired_microdollars: 5,
          expiration_baseline_microdollars_used: -20,
          expiry_date: '2026-01-01T00:00:00.000Z',
        }),
        makeLot({
          id: 'lot-b',
          amount_microdollars: 15,
          expiration_baseline_microdollars_used: -5,
          expiry_date: '2026-01-02T00:00:00.000Z',
        }),
        makeLot({
          id: 'lot-zero',
          amount_microdollars: 0,
          expiration_baseline_microdollars_used: 0,
          expiry_date: '2026-01-02T00:00:00.000Z',
        }),
        makeLot({
          id: 'lot-negative',
          amount_microdollars: -50,
          expiration_baseline_microdollars_used: 0,
          expiry_date: '2026-01-02T00:00:00.000Z',
        }),
        makeLot({
          id: 'lot-c',
          amount_microdollars: 12,
          expiration_baseline_microdollars_used: 10,
          expiry_date: '2026-01-03T00:00:00.000Z',
        }),
      ],
      entity: { id: 'entity', microdollars_used: 30 },
    },
    {
      name: 'null expiry tie-breaking and postgres timestamp ordering',
      lots: [
        makeLot({ id: 'lot-z', amount_microdollars: 4, expiration_baseline_microdollars_used: 0 }),
        makeLot({ id: 'lot-a', amount_microdollars: 4, expiration_baseline_microdollars_used: 2 }),
        makeLot({
          id: 'lot-pg',
          amount_microdollars: 6,
          expiration_baseline_microdollars_used: 0,
          expiry_date: '2026-04-29 01:16:12.945+00',
        }),
        makeLot({
          id: 'lot-iso',
          amount_microdollars: 6,
          expiration_baseline_microdollars_used: 0,
          expiry_date: '2026-04-29T01:16:12.945Z',
        }),
        makeLot({
          id: 'lot-future',
          amount_microdollars: 6,
          expiration_baseline_microdollars_used: 0,
          expiry_date: '2026-06-01T00:00:00.000Z',
        }),
      ],
      entity: { id: 'entity', microdollars_used: 25 },
    },
  ];

  for (const { name, lots, entity } of edgeCases) {
    it(name, () => {
      expect(computeCreditLotAllocations(lots, entity)).toEqual(refAllocations(lots, entity));
      expect(computeExpiration(lots, entity, NOW, 'user-1')).toEqual(
        refExpiration(lots, entity, NOW, 'user-1')
      );
    });
  }

  it('records shifted baselines for unexpired and null-expiry lots after expired claims', () => {
    const lots = [
      makeLot({
        id: 'expired',
        amount_microdollars: 20,
        expiration_baseline_microdollars_used: 0,
        expiry_date: '2026-01-01T00:00:00.000Z',
      }),
      makeLot({
        id: 'unexpired',
        amount_microdollars: 10,
        expiration_baseline_microdollars_used: 0,
        expiry_date: '2026-06-01T00:00:00.000Z',
      }),
      makeLot({
        id: 'never',
        amount_microdollars: 10,
        expiration_baseline_microdollars_used: 5,
        expiry_date: null,
      }),
    ];
    const entity = { id: 'entity', microdollars_used: 100 };
    const result = computeExpiration(lots, entity, NOW, 'user-1');
    expect(result).toEqual(refExpiration(lots, entity, NOW, 'user-1'));
    expect(result.newBaselines.get('expired')).toBeUndefined();
    expect(result.newBaselines.get('unexpired')).toBe(20);
    expect(result.newBaselines.get('never')).toBe(20);
  });

  it('matches the reference across deterministic seeded fuzz inputs', () => {
    let state = 0x5eed1234;
    const random = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const int = (min: number, max: number) => min + Math.floor(random() * (max - min + 1));
    const pick = <T>(values: readonly T[]): T => values[int(0, values.length - 1)];
    const expiries = [
      null,
      '2026-01-01T00:00:00.000Z',
      '2026-02-15T12:00:00.000Z',
      '2026-04-29 01:16:12.945+00',
      '2026-04-29T01:16:12.945Z',
      '2026-06-01T00:00:00.000Z',
    ] as const;

    for (let iteration = 0; iteration < 200; iteration++) {
      const count = int(0, 24);
      const lots: ExpiringTransaction[] = [];
      for (let index = 0; index < count; index++) {
        const amount = pick([-10, 0, int(1, 60), int(1, 60)]);
        const consumed = amount > 0 ? int(0, amount) : 0;
        const retired = amount - consumed > 0 ? int(0, amount - consumed) : 0;
        lots.push(
          makeLot({
            id: `lot-${iteration}-${String(index).padStart(2, '0')}`,
            amount_microdollars: amount,
            consumed_microdollars: consumed,
            retired_microdollars: retired,
            expiration_baseline_microdollars_used: pick([
              null,
              -20,
              int(0, 100),
              int(0, 100),
              int(0, 100),
            ]),
            expiry_date: pick(expiries),
            description: pick([null, 'promo', 'grant']),
            is_free: random() < 0.5,
            paid_credit_policy: pick([null, 'standard', 'promo']),
            credit_source: pick([null, 'checkout', 'orb']),
          })
        );
      }
      const entity = { id: 'entity', microdollars_used: int(0, 300) };
      expect(computeCreditLotAllocations(lots, entity)).toEqual(refAllocations(lots, entity));
      expect(computeExpiration(lots, entity, NOW, 'user-1')).toEqual(
        refExpiration(lots, entity, NOW, 'user-1')
      );
      const expiredIds = new Set(lots.filter(() => random() < 0.3).map(lot => lot.id));
      expect(earliestUnexpiredExpiry(lots, expiredIds)).toBe(
        refEarliestUnexpiredExpiry(lots, expiredIds)
      );
    }
  });
});

describe('credit expiration structural work bounds', () => {
  function countedLot(
    lot: ExpiringTransaction,
    counts: { expiryReads: number; baselineReads: number }
  ): ExpiringTransaction {
    const wrapped: ExpiringTransaction = { ...lot };
    Object.defineProperty(wrapped, 'expiry_date', {
      enumerable: true,
      get() {
        counts.expiryReads += 1;
        return lot.expiry_date;
      },
    });
    Object.defineProperty(wrapped, 'expiration_baseline_microdollars_used', {
      enumerable: true,
      get() {
        counts.baselineReads += 1;
        return lot.expiration_baseline_microdollars_used;
      },
    });
    return wrapped;
  }

  const baseLots = Array.from({ length: 40 }, (_, index) =>
    makeLot({
      id: `lot-${String(index).padStart(2, '0')}`,
      amount_microdollars: 10 + (index % 5),
      expiration_baseline_microdollars_used: index % 3 === 0 ? null : index * 7,
      expiry_date:
        index < 20
          ? `2026-01-${String((index % 28) + 1).padStart(2, '0')}T00:00:00.000Z`
          : index % 2 === 0
            ? null
            : `2026-06-${String((index % 28) + 1).padStart(2, '0')}T00:00:00.000Z`,
    })
  );
  const entity = { id: 'entity', microdollars_used: 150 };
  const nonNullExpiryCount = baseLots.filter(lot => lot.expiry_date !== null).length;

  it('reads each expiry_date and baseline at most once per lot in allocations', () => {
    const counts = { expiryReads: 0, baselineReads: 0 };
    const lots = baseLots.map(lot => countedLot(lot, counts));
    const parseSpy = jest.spyOn(Date, 'parse');
    try {
      computeCreditLotAllocations(lots, entity);
      expect(counts.expiryReads).toBeLessThanOrEqual(lots.length);
      expect(counts.baselineReads).toBeLessThanOrEqual(lots.length);
      expect(parseSpy).toHaveBeenCalledTimes(nonNullExpiryCount);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('reads each expiry_date and baseline at most once per lot in expiration', () => {
    const counts = { expiryReads: 0, baselineReads: 0 };
    const lots = baseLots.map(lot => countedLot(lot, counts));
    const parseSpy = jest.spyOn(Date, 'parse');
    try {
      computeExpiration(lots, entity, NOW, 'user-1');
      expect(counts.expiryReads).toBeLessThanOrEqual(lots.length);
      expect(counts.baselineReads).toBeLessThanOrEqual(lots.length);
      expect(parseSpy).toHaveBeenCalledTimes(nonNullExpiryCount);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('parses each unexpired expiry once in earliestUnexpiredExpiry', () => {
    const counts = { expiryReads: 0, baselineReads: 0 };
    const lots = baseLots
      .filter(lot => lot.expiry_date !== null)
      .map(lot => countedLot(lot, counts));
    const parseSpy = jest.spyOn(Date, 'parse');
    try {
      earliestUnexpiredExpiry(lots, new Set());
      expect(counts.expiryReads).toBe(lots.length);
      expect(parseSpy).toHaveBeenCalledTimes(lots.length);
    } finally {
      parseSpy.mockRestore();
    }
  });
});

type RecordedSelect = {
  table: unknown;
  where: SQL | null;
  lateralQuery: unknown;
  lateralCondition: SQL | null;
  lock: string | null;
};

type RecordedInsert = { table: unknown; rows: unknown[] };
type RecordedUpdate = {
  table: unknown;
  values: Record<string, unknown>;
  where: SQL | null;
};

function createReconcileTx(fixture: {
  entity: Record<string, unknown>;
  lots: ExpiringTransaction[];
}) {
  const selects: RecordedSelect[] = [];
  const inserts: RecordedInsert[] = [];
  const updates: RecordedUpdate[] = [];
  const executes: SQL[] = [];
  const tx = {
    select(selection: unknown) {
      void selection;
      const call: RecordedSelect = {
        table: null,
        where: null,
        lateralQuery: null,
        lateralCondition: null,
        lock: null,
      };
      const builder = {
        from(table: unknown) {
          call.table = table;
          return builder;
        },
        where(condition: SQL) {
          call.where = condition;
          return builder;
        },
        for(lock: string) {
          call.lock = lock;
          return builder;
        },
        leftJoinLateral(query: unknown, condition: SQL) {
          call.lateralQuery = query;
          call.lateralCondition = condition;
          return builder;
        },
        limit(_count: number) {
          return builder;
        },
        as(aliasName: string) {
          const whereSql = call.where ?? sql`true`;
          const subquerySql = sql`(select "processed_expiration"."original_transaction_id", "processed_expiration"."credit_category" from "credit_transactions" "processed_expiration" where ${whereSql} limit 1)`;
          return {
            credit_category: sql.raw(`"${aliasName}"."credit_category"`),
            original_transaction_id: sql.raw(`"${aliasName}"."original_transaction_id"`),
            getSQL() {
              return subquerySql;
            },
          };
        },
        then<TResult1 = unknown, TResult2 = never>(
          onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
          onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
        ): Promise<TResult1 | TResult2> {
          selects.push(call);
          const rows =
            call.table === credit_transactions && call.lock === null
              ? fixture.lots
              : [fixture.entity];
          return Promise.resolve(rows).then(onfulfilled, onrejected);
        },
      };
      return builder;
    },
    insert(table: unknown) {
      return {
        values(rows: unknown[]) {
          inserts.push({ table, rows });
          return Promise.resolve();
        },
      };
    },
    execute(statement: SQL) {
      executes.push(statement);
      return Promise.resolve();
    },
    update(table: unknown) {
      return {
        set(values: Record<string, unknown>) {
          return {
            where(condition: SQL) {
              updates.push({ table, values, where: condition });
              return Promise.resolve();
            },
          };
        },
      };
    },
  };
  return { tx: tx as unknown as DrizzleTransaction, selects, inserts, updates, executes };
}

const reconcileDialect = new PgDialect();
function queryOf(value: unknown) {
  const getSql = (value as { getSQL?: () => SQL }).getSQL;
  const statement = typeof getSql === 'function' ? getSql.call(value) : (value as SQL);
  return reconcileDialect.sqlToQuery(statement);
}

describe('credit expiration reconciliation query plan', () => {
  const RECONCILE_NOW = new Date('2026-05-01T00:00:00.000Z');
  const DUE_AT = '2026-04-01T00:00:00.000Z';
  const FUTURE_AT = '2026-06-01T00:00:00.000Z';

  const lots = [
    makeLot({
      id: 'lot-due',
      amount_microdollars: 100,
      expiration_baseline_microdollars_used: 0,
      expiry_date: DUE_AT,
    }),
    makeLot({
      id: 'lot-future',
      amount_microdollars: 50,
      expiration_baseline_microdollars_used: 0,
      expiry_date: FUTURE_AT,
    }),
    makeLot({
      id: 'lot-never',
      amount_microdollars: 25,
      expiration_baseline_microdollars_used: 0,
      expiry_date: null,
    }),
  ];

  it.each(['user', 'organization'] as const)(
    'loads open lots in a single positive-only query for %s owners',
    async type => {
      const owner = { type, id: type === 'user' ? 'user-1' : 'org-1' };
      const entity = {
        id: owner.id,
        microdollars_used: 0,
        total_microdollars_acquired: 175,
        next_credit_expiration_at: DUE_AT,
      };
      const { tx, selects, inserts, updates, executes } = createReconcileTx({ entity, lots });

      const state = await reconcileCreditExpirationsInTransaction(owner, tx, RECONCILE_NOW);

      const entitySelects = selects.filter(call => call.lock === 'no key update');
      expect(entitySelects).toHaveLength(1);
      const lotSelects = selects.filter(call => call.table === credit_transactions);
      expect(lotSelects).toHaveLength(1);
      const lotSelect = lotSelects[0];
      if (!lotSelect) throw new Error('missing open-lot select');

      const whereQuery = queryOf(lotSelect.where);
      expect(whereQuery.sql).toContain('"credit_transactions"."amount_microdollars" > 0');
      expect(whereQuery.sql).toContain('"expired_credits"."original_transaction_id" is null');
      if (type === 'user') {
        expect(whereQuery.sql).toContain('"credit_transactions"."kilo_user_id" = $1');
        expect(whereQuery.sql).toContain('"credit_transactions"."organization_id" is null');
      } else {
        expect(whereQuery.sql).toContain('"credit_transactions"."organization_id" = $1');
      }
      expect(whereQuery.params).toEqual([owner.id]);
      expect(whereQuery.sql).not.toContain('"credit_transactions"."expiry_date"');

      const lateralQuery = queryOf(lotSelect.lateralQuery);
      expect(lateralQuery.sql).toContain(
        '"processed_expiration"."original_transaction_id" = "credit_transactions"."id"'
      );
      expect(lateralQuery.sql).toMatch(/limit/i);
      const lateralCondition = queryOf(lotSelect.lateralCondition);
      expect(lateralCondition.params).toEqual([
        'credits_expired',
        'orb_credit_expired',
        'orb_credit_voided',
      ]);

      expect(state.total_microdollars_acquired).toBe(75);
      expect(state.next_credit_expiration_at).toBe(FUTURE_AT);
      expect(executes).toHaveLength(0);
      expect(inserts).toHaveLength(1);
      expect(inserts[0]?.rows).toHaveLength(1);
      const expiredInsert = inserts[0]?.rows[0] as Record<string, unknown>;
      expect(expiredInsert).toMatchObject({
        amount_microdollars: -100,
        credit_category: 'credits_expired',
        original_transaction_id: 'lot-due',
        kilo_user_id: type === 'user' ? owner.id : 'system',
      });
      expect('organization_id' in expiredInsert).toBe(type === 'organization');
      if (type === 'organization') {
        expect(expiredInsert.organization_id).toBe(owner.id);
      }
      expect(updates).toHaveLength(1);
      expect(updates[0]?.values.next_credit_expiration_at).toBe(FUTURE_AT);
    }
  );

  it.each(['user', 'organization'] as const)(
    'skips the credit_transactions scan when onlyIfDue is not due for %s owners',
    async type => {
      const owner = { type, id: type === 'user' ? 'user-1' : 'org-1' };
      const entity = {
        id: owner.id,
        microdollars_used: 0,
        total_microdollars_acquired: 100,
        next_credit_expiration_at: FUTURE_AT,
      };
      const { tx, selects, inserts, updates } = createReconcileTx({ entity, lots });

      const state = await reconcileCreditExpirationsInTransaction(owner, tx, RECONCILE_NOW, {
        onlyIfDue: true,
      });

      expect(state).toEqual(entity);
      expect(selects).toHaveLength(1);
      expect(selects[0]?.lock).toBe('no key update');
      expect(selects.filter(call => call.table === credit_transactions)).toHaveLength(0);
      expect(inserts).toHaveLength(0);
      expect(updates).toHaveLength(0);
    }
  );
});
