import { describe, expect, it, jest } from '@jest/globals';
import { and, eq, isNull, type SQL } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { alias, PgDialect } from 'drizzle-orm/pg-core';
import {
  closedCreditGrantIds,
  computeCreditLotAllocations,
  computeExpiration,
  CREDIT_EXPIRATION_CLOSURE_CATEGORIES,
  creditExpirationClosureKind,
  creditOwnerCondition,
  creditOwnerOf,
  earliestUnexpiredExpiry,
  nextExpirationPointerCondition,
  ORGANIZATION_CREDIT_ACTOR,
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

function refExposure(
  transaction: Pick<
    ExpiringTransaction,
    'amount_microdollars' | 'consumed_microdollars' | 'retired_microdollars'
  >
): number {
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
  transactions: ReadonlyArray<
    Pick<
      ExpiringTransaction,
      | 'id'
      | 'expiry_date'
      | 'amount_microdollars'
      | 'consumed_microdollars'
      | 'retired_microdollars'
    >
  >,
  expiredTransactionIds: ReadonlySet<string | null | undefined>
): string | null {
  let earliest: string | null = null;
  for (const transaction of transactions) {
    if (expiredTransactionIds.has(transaction.id)) continue;
    if (refExposure(transaction) === 0) continue;
    const expiry = transaction.expiry_date;
    if (expiry === null) continue;
    if (earliest === null || refExpiryMillis(expiry) < refExpiryMillis(earliest)) earliest = expiry;
  }
  return earliest;
}

const NOW = new Date('2026-05-01T00:00:00.000Z');

describe('closedCreditGrantIds', () => {
  it('collects grant ids closed by every shared closure category and ignores open lots', () => {
    const transactions = [
      ...CREDIT_EXPIRATION_CLOSURE_CATEGORIES.map((credit_category, index) => ({
        original_transaction_id: `closed-${index}`,
        credit_category,
      })),
      { original_transaction_id: 'open', credit_category: 'promotional' },
      { original_transaction_id: null, credit_category: CREDIT_EXPIRATION_CLOSURE_CATEGORIES[0] },
    ];

    expect(closedCreditGrantIds(transactions)).toEqual(
      new Set(CREDIT_EXPIRATION_CLOSURE_CATEGORIES.map((_, index) => `closed-${index}`))
    );
  });
});

describe('creditExpirationClosureKind', () => {
  it('classifies every shared closure category and rejects non-closure categories', () => {
    expect(CREDIT_EXPIRATION_CLOSURE_CATEGORIES.map(creditExpirationClosureKind)).toEqual([
      'expired',
      'expired',
      'voided',
    ]);
    expect(creditExpirationClosureKind('promotional')).toBeNull();
    expect(creditExpirationClosureKind(null)).toBeNull();
  });
});

describe('creditOwnerOf', () => {
  it('maps a non-null organization id to an organization owner and nullish ids to the user owner', () => {
    expect(creditOwnerOf({ organization_id: 'org-1', kilo_user_id: 'user-1' })).toEqual({
      type: 'organization',
      id: 'org-1',
    });
    expect(creditOwnerOf({ organization_id: null, kilo_user_id: 'user-1' })).toEqual({
      type: 'user',
      id: 'user-1',
    });
    expect(
      creditOwnerOf({
        organization_id: undefined as unknown as string | null,
        kilo_user_id: 'user-1',
      })
    ).toEqual({
      type: 'user',
      id: 'user-1',
    });
    expect(creditOwnerOf({ organization_id: '', kilo_user_id: 'user-1' })).toEqual({
      type: 'organization',
      id: '',
    });
  });
});

describe('creditOwnerCondition', () => {
  it('correlates an aliased table to the outer table by organization or personal owner', () => {
    const aliased = alias(credit_transactions, 'correlated_owner');
    const rendered = new PgDialect().sqlToQuery(
      creditOwnerCondition(aliased, credit_transactions) as SQL
    );

    expect(rendered.sql).toContain(
      '"correlated_owner"."organization_id" = "credit_transactions"."organization_id"'
    );
    expect(rendered.sql).toContain(
      '"correlated_owner"."kilo_user_id" = "credit_transactions"."kilo_user_id"'
    );
    expect(rendered.sql).toContain('"credit_transactions"."organization_id" is null');
    expect(rendered.sql).toContain('"correlated_owner"."organization_id" is null');
  });
});

describe('earliestUnexpiredExpiry', () => {
  it('ignores fully consumed and retired lots when selecting the next expiration', () => {
    const lots = [
      makeLot({
        id: 'exhausted',
        amount_microdollars: 100,
        consumed_microdollars: 40,
        retired_microdollars: 60,
        expiry_date: '2026-01-01T00:00:00.000Z',
      }),
      makeLot({
        id: 'live',
        amount_microdollars: 100,
        consumed_microdollars: 40,
        retired_microdollars: 50,
        expiry_date: '2026-02-01T00:00:00.000Z',
      }),
    ];

    expect(earliestUnexpiredExpiry(lots, new Set())).toBe('2026-02-01T00:00:00.000Z');
  });

  it('excludes lots expired during the current reconciliation', () => {
    const lots = [
      makeLot({
        id: 'expiring-now',
        amount_microdollars: 100,
        expiry_date: '2026-01-01T00:00:00.000Z',
      }),
      makeLot({
        id: 'later',
        amount_microdollars: 100,
        expiry_date: '2026-02-01T00:00:00.000Z',
      }),
    ];

    expect(earliestUnexpiredExpiry(lots, new Set(['expiring-now']))).toBe(
      '2026-02-01T00:00:00.000Z'
    );
  });
});

describe('nextExpirationPointerCondition', () => {
  it('selects only open lots with remaining exposure and excludes closed grants', () => {
    const queryDb = drizzle({ client: {} as never });
    const condition = nextExpirationPointerCondition(
      queryDb as unknown as DrizzleTransaction,
      and(
        eq(credit_transactions.kilo_user_id, 'user-1'),
        isNull(credit_transactions.organization_id)
      )
    );
    const rendered = new PgDialect().sqlToQuery(condition);
    const sql = rendered.sql;

    expect(sql).toContain('"credit_transactions"."kilo_user_id" = $');
    expect(sql).toContain('"credit_transactions"."organization_id" is null');
    expect(sql).toContain('"credit_transactions"."amount_microdollars" > $');
    expect(sql).toContain(
      '"credit_transactions"."amount_microdollars" > "credit_transactions"."consumed_microdollars" + "credit_transactions"."retired_microdollars"'
    );
    expect(sql).toContain('"credit_transactions"."expiry_date" is not null');
    expect(sql).toContain('not exists');
    expect(sql).toContain(
      '"pointer_closures"."original_transaction_id" = "credit_transactions"."id"'
    );
    expect(sql).toContain('"pointer_closures"."credit_category" in');
    expect(rendered.params).toEqual(
      expect.arrayContaining(['user-1', ...CREDIT_EXPIRATION_CLOSURE_CATEGORIES])
    );
  });
});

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

describe('credit expiration reconciliation scans', () => {
  type Owner = { type: 'user'; id: string } | { type: 'organization'; id: string };

  function makeFakeTransaction(
    entity: {
      id: string;
      microdollars_used: number;
      total_microdollars_acquired: number;
      next_credit_expiration_at: string | null;
    },
    lots: ExpiringTransaction[]
  ) {
    const state = {
      selects: 0,
      lotScans: 0,
      inserts: [] as Record<string, unknown>[],
      lotWheres: [] as SQL[],
      closureJoins: [] as SQL[],
      baselineUpdates: 0,
    };
    const select = () => {
      let isOwnerQuery = false;
      let lotWhere: SQL | undefined;
      const query: Record<string, unknown> = {};
      query.from = () => query;
      query.where = (condition?: unknown) => {
        lotWhere = condition as SQL;
        if (state.lotScans > 0) state.lotWheres.push(lotWhere);
        return query;
      };
      query.limit = () => query;
      query.as = () => alias(credit_transactions, 'closures');
      query.for = () => {
        isOwnerQuery = true;
        return query;
      };
      query.leftJoinLateral = (_joined?: unknown, condition?: unknown) => {
        state.lotScans += 1;
        state.closureJoins.push(condition as SQL);
        return query;
      };
      query.then = (
        onFulfilled: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown
      ) => {
        state.selects += 1;
        if (isOwnerQuery) {
          return Promise.resolve([entity]).then(onFulfilled, onRejected);
        }
        const whereSql = lotWhere ? new PgDialect().sqlToQuery(lotWhere).sql : '';
        const rows = whereSql.includes('"credit_transactions"."expiry_date" is not null')
          ? lots.filter(lot => lot.expiry_date !== null)
          : whereSql.includes('"credit_transactions"."expiry_date" is null')
            ? lots.filter(lot => lot.expiry_date === null)
            : lots;
        return Promise.resolve(rows).then(onFulfilled, onRejected);
      };
      return query;
    };
    const tx = {
      select,
      insert: () => ({
        values: async (rows: Record<string, unknown>[]) => {
          state.inserts.push(...rows);
        },
      }),
      execute: async () => {
        state.baselineUpdates += 1;
      },
      update: () => ({ set: () => ({ where: async () => undefined }) }),
    };
    return { tx: tx as unknown as DrizzleTransaction, state };
  }

  it.each([
    {
      label: 'user',
      owner: { type: 'user', id: 'user-1' } as Owner,
      expectedActor: 'user-1',
      expectedOrganizationId: undefined,
    },
    {
      label: 'organization',
      owner: { type: 'organization', id: 'ORG-1' } as Owner,
      expectedActor: ORGANIZATION_CREDIT_ACTOR,
      expectedOrganizationId: 'ORG-1',
    },
  ])('loads due and never-expiring positive lots for a $label owner', async scenario => {
    const entity = {
      id: scenario.owner.id,
      microdollars_used: 25,
      total_microdollars_acquired: 0,
      next_credit_expiration_at: null,
    };
    const lots = [
      makeLot({ id: 'due', amount_microdollars: 100, expiry_date: '2026-01-01T00:00:00.000Z' }),
      makeLot({ id: 'never', amount_microdollars: 40, expiry_date: null }),
    ];
    const { tx, state } = makeFakeTransaction(entity, lots);

    const result = await reconcileCreditExpirationsInTransaction(scenario.owner, tx, NOW);

    expect(state.lotWheres).toHaveLength(2);
    for (const [index, lotWhere] of state.lotWheres.entries()) {
      const lotQuery = new PgDialect().sqlToQuery(lotWhere);
      expect(lotQuery.sql).toContain('"credit_transactions"."amount_microdollars" > 0');
      expect(lotQuery.sql).toContain(
        index === 0
          ? '"credit_transactions"."expiry_date" is not null'
          : '"credit_transactions"."expiry_date" is null'
      );
      expect(lotQuery.params).not.toContain(0);
      if (scenario.owner.type === 'organization') {
        expect(lotQuery.sql).toContain('"credit_transactions"."organization_id" = $');
        expect(lotQuery.sql).not.toContain('"credit_transactions"."kilo_user_id"');
        expect(lotQuery.params).toContain('ORG-1');
      } else {
        expect(lotQuery.sql).toContain('"credit_transactions"."kilo_user_id" = $');
        expect(lotQuery.sql).toContain('"credit_transactions"."organization_id" is null');
        expect(lotQuery.params).toContain('user-1');
      }
    }
    expect(state.closureJoins).toHaveLength(2);
    for (const closureJoin of state.closureJoins) {
      const joinQuery = new PgDialect().sqlToQuery(closureJoin);
      expect(joinQuery.sql).toContain('"closures"."credit_category" in');
      expect(joinQuery.sql).not.toContain('"closures"."kilo_user_id"');
      expect(joinQuery.sql).not.toContain('"closures"."organization_id"');
      expect(joinQuery.params).toEqual([...CREDIT_EXPIRATION_CLOSURE_CATEGORIES]);
    }
    expect(state.selects).toBe(3);
    expect(state.lotScans).toBe(2);
    expect(state.inserts).toHaveLength(1);
    expect(state.inserts[0]).toMatchObject({
      original_transaction_id: 'due',
      amount_microdollars: -75,
      kilo_user_id: scenario.expectedActor,
      ...(scenario.expectedOrganizationId === undefined
        ? {}
        : { organization_id: scenario.expectedOrganizationId }),
    });
    expect(state.baselineUpdates).toBe(1);
    expect(result.next_credit_expiration_at).toBeNull();
  });

  it('keeps existing closure rows authoritative across owner-column mismatches', async () => {
    const entity = {
      id: 'org-1',
      microdollars_used: 0,
      total_microdollars_acquired: 10,
      next_credit_expiration_at: null,
    };
    const lots = [
      makeLot({
        id: 'closed-legacy',
        amount_microdollars: 100,
        expiry_date: '2026-01-01T00:00:00.000Z',
      }),
    ];
    const { tx, state } = makeFakeTransaction(entity, lots);

    await reconcileCreditExpirationsInTransaction({ type: 'organization', id: 'org-1' }, tx, NOW);

    // The closure join must match by unique link only, so a legacy closure row with a null or
    // different owner column still prevents a duplicate closing insert.
    expect(state.closureJoins).toHaveLength(2);
    for (const closureJoin of state.closureJoins) {
      const joinQuery = new PgDialect().sqlToQuery(closureJoin);
      expect(joinQuery.sql).not.toContain('"closures"."organization_id"');
      expect(joinQuery.params).toEqual([...CREDIT_EXPIRATION_CLOSURE_CATEGORIES]);
    }
  });

  it('skips the lot scan when onlyIfDue finds no due expiration', async () => {
    for (const nextCreditExpirationAt of [null, '2026-06-01T00:00:00.000Z']) {
      const entity = {
        id: 'user-1',
        microdollars_used: 25,
        total_microdollars_acquired: 0,
        next_credit_expiration_at: nextCreditExpirationAt,
      };
      const { tx, state } = makeFakeTransaction(entity, []);

      await reconcileCreditExpirationsInTransaction({ type: 'user', id: 'user-1' }, tx, NOW, {
        onlyIfDue: true,
      });

      expect(state.selects).toBe(1);
      expect(state.lotScans).toBe(0);
      expect(state.inserts).toHaveLength(0);
    }
  });
});
