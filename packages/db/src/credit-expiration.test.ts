import { describe, expect, it, jest } from '@jest/globals';
import { drizzle } from 'drizzle-orm/pg-proxy';
import {
  computeCreditLotAllocations,
  computeExpiration,
  earliestUnexpiredExpiry,
  reconcileCreditExpirationsInTransaction,
  type DrizzleTransaction,
  type ExpiringTransaction,
} from './credit-expiration';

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

describe('credit expiration reconciliation query shape', () => {
  type ReconcileOwner = {
    id: string;
    microdollars_used: number;
    total_microdollars_acquired: number;
    next_credit_expiration_at: string | null;
  };
  type RecordedQuery = { sql: string; params: unknown[]; method: string };

  function fakeReconcileDb(owner: ReconcileOwner, lots: ExpiringTransaction[]) {
    const queries: RecordedQuery[] = [];
    const tx = drizzle(async (sql, params, method) => {
      queries.push({ sql, params, method });
      const normalized = sql.toLowerCase();
      if (normalized.includes('for no key update')) {
        return {
          rows: [
            [
              owner.id,
              owner.microdollars_used,
              owner.total_microdollars_acquired,
              owner.next_credit_expiration_at,
            ],
          ],
        };
      }
      if (normalized.includes('left join lateral')) {
        let rows = lots.filter(lot => lot.amount_microdollars > 0);
        if (/expiry_date"?\s+is\s+not\s+null/.test(normalized)) {
          rows = rows.filter(lot => lot.expiry_date !== null);
        } else if (/expiry_date"?\s+is\s+null/.test(normalized)) {
          rows = rows.filter(lot => lot.expiry_date === null);
        }
        return {
          rows: rows.map(lot => [
            lot.id,
            lot.amount_microdollars,
            lot.expiration_baseline_microdollars_used ?? null,
            lot.consumed_microdollars ?? 0,
            lot.retired_microdollars ?? 0,
            lot.paid_credit_policy ?? null,
            lot.credit_source ?? null,
            lot.source_transaction_id ?? null,
            lot.expiry_date ?? null,
            lot.description ?? null,
            lot.is_free ?? true,
          ]),
        };
      }
      return { rows: [] };
    });
    return { tx: tx as unknown as DrizzleTransaction, queries };
  }

  it('loads all open lots in one query and shifts null-expiry baselines', async () => {
    const owner: ReconcileOwner = {
      id: 'user-1',
      microdollars_used: 30,
      total_microdollars_acquired: 100,
      next_credit_expiration_at: '2026-01-01T00:00:00.000Z',
    };
    const lots = [
      makeLot({
        id: 'lot-expired',
        amount_microdollars: 20,
        expiration_baseline_microdollars_used: 0,
        expiry_date: '2026-01-01T00:00:00.000Z',
      }),
      makeLot({
        id: 'lot-future',
        amount_microdollars: 10,
        expiration_baseline_microdollars_used: 0,
        expiry_date: '2026-06-01T00:00:00.000Z',
      }),
      makeLot({
        id: 'lot-never',
        amount_microdollars: 10,
        expiration_baseline_microdollars_used: 5,
        expiry_date: null,
      }),
    ];
    const { tx, queries } = fakeReconcileDb(owner, lots);

    const state = await reconcileCreditExpirationsInTransaction(
      { type: 'user', id: owner.id },
      tx,
      NOW,
      { onlyIfDue: true }
    );

    const lotQueries = queries.filter(query =>
      query.sql.toLowerCase().includes('left join lateral')
    );
    expect(lotQueries).toHaveLength(1);
    expect(lotQueries[0]?.sql).not.toMatch(/expiry_date"?\s+is\s+(?:not\s+)?null/i);

    expect(state.next_credit_expiration_at).toBe('2026-06-01T00:00:00.000Z');
    const inserts = queries.filter(query =>
      query.sql.toLowerCase().includes('insert into "credit_transactions"')
    );
    expect(inserts).toHaveLength(1);
    expect(JSON.stringify(inserts[0]?.params)).toContain('lot-expired');

    const baselineUpdates = queries.filter(query =>
      query.sql.toLowerCase().includes('jsonb_to_recordset')
    );
    expect(baselineUpdates).toHaveLength(1);
    const updates = JSON.parse(String(baselineUpdates[0]?.params[0])) as {
      id: string;
      baseline: number;
    }[];
    expect(updates.sort((left, right) => left.id.localeCompare(right.id))).toEqual([
      { id: 'lot-future', baseline: 20 },
      { id: 'lot-never', baseline: 20 },
    ]);
  });

  it('skips expiration work and owner updates when no lot is due', async () => {
    const owner: ReconcileOwner = {
      id: 'user-1',
      microdollars_used: 30,
      total_microdollars_acquired: 100,
      next_credit_expiration_at: '2026-06-01T00:00:00.000Z',
    };
    const lots = [
      makeLot({
        id: 'lot-future',
        amount_microdollars: 10,
        expiration_baseline_microdollars_used: 0,
        expiry_date: '2026-06-01T00:00:00.000Z',
      }),
      makeLot({
        id: 'lot-never',
        amount_microdollars: 10,
        expiration_baseline_microdollars_used: 5,
        expiry_date: null,
      }),
    ];
    const { tx, queries } = fakeReconcileDb(owner, lots);

    const state = await reconcileCreditExpirationsInTransaction(
      { type: 'user', id: owner.id },
      tx,
      NOW
    );

    expect(
      queries.filter(query => query.sql.toLowerCase().includes('left join lateral'))
    ).toHaveLength(1);
    expect(
      queries.filter(
        query =>
          query.sql.toLowerCase().includes('credit_transactions') &&
          !query.sql.toLowerCase().includes('left join lateral')
      )
    ).toEqual([]);
    expect(state).toEqual(owner);
  });

  it('returns without credit_transactions queries when onlyIfDue is future', async () => {
    const owner: ReconcileOwner = {
      id: 'user-1',
      microdollars_used: 0,
      total_microdollars_acquired: 0,
      next_credit_expiration_at: '2026-06-01T00:00:00.000Z',
    };
    const { tx, queries } = fakeReconcileDb(owner, []);

    const state = await reconcileCreditExpirationsInTransaction(
      { type: 'user', id: owner.id },
      tx,
      NOW,
      { onlyIfDue: true }
    );

    expect(queries).toHaveLength(1);
    expect(state).toEqual(owner);
  });
});
