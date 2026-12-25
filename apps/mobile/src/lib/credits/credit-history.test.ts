import { describe, expect, it, vi } from 'vitest';

import type * as Utils from '@/lib/utils';
import { parseTimestamp } from '@/lib/utils';

import {
  buildCreditHistoryItems,
  type CreditDeduction,
  type CreditGrant,
  creditGrantKind,
  creditPurchaseChannel,
  type CreditPurchaseEntry,
} from './credit-history';

function purchase(overrides: Partial<CreditPurchaseEntry>): CreditPurchaseEntry {
  return {
    id: 'purchase-1',
    date: '2026-02-01T00:00:00.000Z',
    kind: 'purchase',
    amount_mUsd: 20_000_000,
    expiryDate: null,
    creditSource: 'stripe',
    ...overrides,
  };
}

function deduction(overrides: Partial<CreditDeduction>): CreditDeduction {
  return {
    id: 'deduction-1',
    date: '2026-02-02T00:00:00.000Z',
    description: 'Usage',
    amount_mUsd: -1_000_000,
    kind: 'deduction',
    expiry: null,
    reason: null,
    planName: null,
    purchase: null,
    ...overrides,
  };
}

function creditGrant(overrides: Partial<CreditGrant>): CreditGrant {
  return {
    id: 'grant-1',
    date: '2026-02-03T00:00:00.000Z',
    amount_mUsd: 5_000_000,
    kind: 'welcome',
    expiryDate: null,
    ...overrides,
  };
}

describe('creditPurchaseChannel', () => {
  it.each([
    ['apple', 'app_store'],
    ['google_play', 'google_play'],
    ['stripe', 'card'],
    // A legacy top-up recorded before the column existed is still a card
    // purchase; the receipt lookup decides whether a receipt exists.
    [null, 'card'],
    ['pass', 'other'],
    ['admin', 'other'],
  ] as const)('maps %s to %s', (source, expected) => {
    expect(creditPurchaseChannel(source)).toBe(expected);
  });
});

describe('creditGrantKind', () => {
  it.each([
    [{ creditSource: 'stripe', isFree: false }, 'purchase'],
    [{ creditSource: 'apple', isFree: false }, 'purchase'],
    [{ creditSource: 'google_play', isFree: false }, 'purchase'],
    [{ creditSource: 'pass', isFree: false }, 'pass'],
    [{ creditSource: 'admin', isFree: false }, 'grant'],
    [{ creditSource: null, isFree: true }, 'grant'],
    [{ creditSource: null, isFree: false }, 'purchase'],
  ] as const)('labels %o as %s', (grant, expected) => {
    expect(creditGrantKind(grant)).toBe(expected);
  });
});

describe('buildCreditHistoryItems', () => {
  it('merges purchases and ledger rows newest first', () => {
    const items = buildCreditHistoryItems(
      [purchase({ id: 'p1', date: '2026-01-10T00:00:00.000Z' })],
      [deduction({ id: 'd1', date: '2026-02-10T00:00:00.000Z' })],
      []
    );

    expect(items.map(item => item.key)).toEqual(['ledger:d1', 'purchase:p1']);
  });

  it('sorts an expiry under the grant it closed, not under the expiry date', () => {
    const items = buildCreditHistoryItems(
      [purchase({ id: 'p2', date: '2026-03-01T00:00:00.000Z' })],
      [
        deduction({
          id: 'expiry',
          date: '2026-06-01T00:00:00.000Z',
          kind: 'adjustment',
          purchase: {
            id: 'p1',
            date: '2026-01-01T00:00:00.000Z',
            description: 'Credit purchase',
            amount_mUsd: 20_000_000,
            is_free: false,
            credit_source: 'stripe',
            kind: 'promotional',
          },
        }),
      ],
      []
    );

    expect(items.map(item => item.key)).toEqual(['purchase:p2', 'ledger:expiry']);
  });

  it('keeps a stable order for two rows on the same timestamp', () => {
    const items = buildCreditHistoryItems(
      [purchase({ id: 'b', date: '2026-01-01T00:00:00.000Z' })],
      [deduction({ id: 'a', date: '2026-01-01T00:00:00.000Z' })],
      []
    );

    expect(items.map(item => item.key)).toEqual(['ledger:a', 'purchase:b']);
  });

  it('returns nothing for an account with no history', () => {
    expect(buildCreditHistoryItems([], [], [])).toEqual([]);
  });

  it('ranks the ledger by the PostgreSQL time the device cannot parse', () => {
    // Hermes rejects the server's `created_at` form, so the order cannot come
    // from `Date.parse`; every such row used to rank at epoch 0.
    const parseSpy = vi.spyOn(Date, 'parse').mockReturnValue(Number.NaN);
    try {
      const items = buildCreditHistoryItems(
        [purchase({ id: 'p1', date: '2026-03-16T15:40:00.000Z' })],
        [deduction({ id: 'd1', date: '2026-03-16 15:21:40.957+00' })],
        []
      );

      expect(items.map(item => item.key)).toEqual(['purchase:p1', 'ledger:d1']);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('sorts a row whose time does not parse below every dated row', () => {
    const items = buildCreditHistoryItems(
      [],
      [
        deduction({ id: 'broken', date: 'not a time' }),
        deduction({ id: 'dated', date: '2026-02-02 00:00:00+00' }),
      ],
      []
    );

    expect(items.map(item => item.key)).toEqual(['ledger:dated', 'ledger:broken']);
  });

  it('marks a ledger row whose grant already has its purchase row', () => {
    const items = buildCreditHistoryItems(
      [purchase({ id: 'p1', date: '2026-01-01T00:00:00.000Z' })],
      [
        deduction({
          id: 'expiry',
          date: '2026-04-01T00:00:00.000Z',
          kind: 'adjustment',
          purchase: {
            id: 'p1',
            date: '2026-01-01T00:00:00.000Z',
            description: 'Top-up via stripe',
            amount_mUsd: 20_000_000,
            is_free: false,
            credit_source: 'stripe',
            kind: 'promotional',
          },
        }),
      ],
      []
    );

    const ledger = items.find(item => item.key === 'ledger:expiry');
    expect(ledger).toMatchObject({ kind: 'ledger', grantListed: true });
  });

  it('keeps the grant line while its purchase page is not loaded', () => {
    const items = buildCreditHistoryItems(
      [],
      [
        deduction({
          id: 'expiry',
          date: '2026-04-01T00:00:00.000Z',
          kind: 'adjustment',
          purchase: {
            id: 'p1',
            date: '2026-01-01T00:00:00.000Z',
            description: 'Top-up via stripe',
            amount_mUsd: 20_000_000,
            is_free: false,
            credit_source: 'stripe',
            kind: 'promotional',
          },
        }),
      ],
      []
    );

    const ledger = items.find(item => item.key === 'ledger:expiry');
    expect(ledger).toMatchObject({ kind: 'ledger', grantListed: false });
  });

  it('lists the grant that funds a balance with no purchases', () => {
    const items = buildCreditHistoryItems([], [], [creditGrant({ id: 'welcome' })]);

    expect(items).toEqual([
      {
        kind: 'grant',
        key: 'grant:welcome',
        grant: creditGrant({ id: 'welcome' }),
        sortDate: '2026-02-03T00:00:00.000Z',
      },
    ]);
  });

  it('does not list a grant a loaded deduction already prints', () => {
    const items = buildCreditHistoryItems(
      [],
      [
        deduction({
          id: 'expiry',
          date: '2026-06-01T00:00:00.000Z',
          kind: 'adjustment',
          purchase: {
            id: 'welcome',
            date: '2026-02-03T00:00:00.000Z',
            description: 'Welcome credits',
            amount_mUsd: 5_000_000,
            is_free: true,
            credit_source: null,
            kind: 'welcome',
          },
        }),
      ],
      [creditGrant({ id: 'welcome' })]
    );

    expect(items.map(item => item.key)).toEqual(['ledger:expiry']);
  });

  it('interleaves purchases, grants, and deductions newest first', () => {
    const items = buildCreditHistoryItems(
      [purchase({ id: 'p1', date: '2026-01-10T00:00:00.000Z' })],
      [deduction({ id: 'd1', date: '2026-04-10T00:00:00.000Z' })],
      [creditGrant({ id: 'g1', date: '2026-03-10T00:00:00.000Z' })]
    );

    expect(items.map(item => item.key)).toEqual(['ledger:d1', 'grant:g1', 'purchase:p1']);
  });

  it('parses each row timestamp once, independent of the sort comparisons', () => {
    const parseMock = vi.mocked(parseTimestamp);
    parseMock.mockClear();
    const purchases = Array.from({ length: 20 }, (_, index) =>
      purchase({
        id: `p-${index}`,
        date: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
      })
    );
    const deductions = Array.from({ length: 20 }, (_, index) =>
      deduction({
        id: `d-${index}`,
        date: new Date(Date.UTC(2026, 1, 1, 0, index)).toISOString(),
      })
    );
    const grants = Array.from({ length: 20 }, (_, index) =>
      creditGrant({
        id: `g-${index}`,
        date: new Date(Date.UTC(2026, 2, 1, 0, index)).toISOString(),
      })
    );

    const items = buildCreditHistoryItems(purchases, deductions, grants);

    expect(items).toHaveLength(60);
    expect(parseMock).toHaveBeenCalledTimes(60);
  });

  it('orders multiple unparseable timestamps deterministically and filters duplicate grants', () => {
    const items = buildCreditHistoryItems(
      [purchase({ id: 'p1', date: '2026-01-01T00:00:00.000Z' })],
      [
        deduction({ id: 'broken-b', date: 'not a time' }),
        deduction({
          id: 'duplicate-expiry',
          date: '2026-02-01T00:00:00.000Z',
          kind: 'adjustment',
          purchase: {
            id: 'welcome',
            date: '2026-01-15T00:00:00.000Z',
            description: 'Welcome credits',
            amount_mUsd: 5_000_000,
            is_free: true,
            credit_source: null,
            kind: 'welcome',
          },
        }),
        deduction({ id: 'broken-a', date: '2026-13-45 99:99:99+00' }),
      ],
      [creditGrant({ id: 'welcome', date: '2026-01-15T00:00:00.000Z' })]
    );

    expect(items.map(item => item.key)).toEqual([
      'ledger:duplicate-expiry',
      'purchase:p1',
      'ledger:broken-a',
      'ledger:broken-b',
    ]);
  });
});

vi.mock('@/lib/utils', async importOriginal => {
  const actual = await importOriginal<typeof Utils>();
  return { ...actual, parseTimestamp: vi.fn(actual.parseTimestamp) };
});
