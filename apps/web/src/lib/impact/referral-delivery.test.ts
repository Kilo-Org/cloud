import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import {
  ImpactAdvocateProgramKey,
  ImpactAdvocateRewardRedemptionState,
  ImpactConversionReportState,
  ImpactReferralProduct,
  ImpactReferralRewardKind,
  ImpactReferralRewardStatus,
} from '@kilocode/db/schema-types';
import type {
  dispatchImpactConversionReportById as DispatchConversionReportFn,
  dispatchQueuedImpactAdvocateRewardRedemptions as DispatchQueuedRedemptionsFn,
  dispatchQueuedImpactConversionReports as DispatchQueuedConversionReportsFn,
} from '@/lib/impact/referral-delivery';

type RewardCandidateRow = {
  id: string;
  beneficiaryUserId: string;
  rewardAmountUsd: number | null;
  status: ImpactReferralRewardStatus;
  product: ImpactReferralProduct;
  rewardKind: ImpactReferralRewardKind;
  email: string;
};

let mockSelectRows: RewardCandidateRow[] = [];
let mockStatusRows: Array<{ id: string; status: ImpactReferralRewardStatus }> = [];
let mockReportRow: Record<string, unknown> | null = null;
const mockFindFirst = jest.fn(async () => mockReportRow);
const mockLimit = jest.fn();
const mockOrderBy = jest.fn();
const mockWhere = jest.fn();
const mockInnerJoin = jest.fn();
const mockFrom = jest.fn();
let mockSelect = jest.fn((_selection?: unknown): unknown => undefined);
const mockExecute = jest.fn(async (_query: unknown): Promise<{ rows: unknown[] }> => ({
  rows: [],
}));

const mockInsertOnConflictDoNothing = jest.fn();
const mockInsertValues = jest.fn((_values: unknown) => ({
  onConflictDoNothing: mockInsertOnConflictDoNothing,
}));
const mockInsert = jest.fn((_table: unknown) => ({ values: mockInsertValues }));

const mockUpdateReturning = jest.fn(async () => []);
const mockUpdateWhere = jest.fn(() => ({ returning: mockUpdateReturning }));
const mockUpdateSet = jest.fn(() => ({ where: mockUpdateWhere }));
const mockUpdate = jest.fn(() => ({ set: mockUpdateSet }));

type DbMock = {
  select: (selection?: unknown) => unknown;
  insert: (table: unknown) => ReturnType<typeof mockInsert>;
  update: () => ReturnType<typeof mockUpdate>;
  execute: (query: unknown) => ReturnType<typeof mockExecute>;
  transaction: <T>(callback: (tx: DbMock) => Promise<T>) => Promise<T>;
  query: {
    impact_conversion_reports: {
      findFirst: () => ReturnType<typeof mockFindFirst>;
    };
  };
};

const mockTransaction = jest.fn(
  async (callback: (tx: DbMock) => Promise<unknown>): Promise<unknown> => callback(dbMock)
);

const dbMock: DbMock = {
  select: (selection?: unknown) => mockSelect(selection),
  insert: (table: unknown) => mockInsert(table),
  update: () => mockUpdate(),
  execute: (query: unknown) => mockExecute(query),
  transaction: <T>(callback: (tx: DbMock) => Promise<T>) => mockTransaction(callback) as Promise<T>,
  query: {
    impact_conversion_reports: {
      findFirst: () => mockFindFirst(),
    },
  },
};

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: dbMock }));

jest.mock('@/lib/impact', () => ({
  isImpactConfigured: jest.fn(() => false),
  sendImpactConversionPayload: jest.fn(),
}));

jest.mock('@/lib/impact/advocate', () => ({
  isImpactAdvocateConfigured: jest.fn(() => false),
  sendImpactAdvocateRewardLookupPayload: jest.fn(),
  sendImpactAdvocateRewardRedemptionPayload: jest.fn(),
}));

jest.mock('@/lib/impact/debug', () => ({
  logImpactReferralDebug: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  sentryLogger: () => jest.fn(),
}));

type DispatchQueuedRedemptions = typeof DispatchQueuedRedemptionsFn;
let dispatchQueuedImpactAdvocateRewardRedemptions: DispatchQueuedRedemptions;
type DispatchQueuedConversionReports = typeof DispatchQueuedConversionReportsFn;
let dispatchQueuedImpactConversionReports: DispatchQueuedConversionReports;
type DispatchConversionReport = typeof DispatchConversionReportFn;
let dispatchImpactConversionReportById: DispatchConversionReport;

function candidateRow(overrides: Partial<RewardCandidateRow> = {}): RewardCandidateRow {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    beneficiaryUserId: 'user-1',
    rewardAmountUsd: 24.5,
    status: ImpactReferralRewardStatus.Pending,
    product: ImpactReferralProduct.KiloPass,
    rewardKind: ImpactReferralRewardKind.KiloPassBonus,
    email: 'beneficiary@example.com',
    ...overrides,
  };
}

beforeAll(async () => {
  ({
    dispatchQueuedImpactAdvocateRewardRedemptions,
    dispatchQueuedImpactConversionReports,
    dispatchImpactConversionReportById,
  } = await import('@/lib/impact/referral-delivery'));
});

beforeEach(() => {
  mockSelectRows = [];
  mockStatusRows = [];
  mockReportRow = null;
  jest.clearAllMocks();
  mockUpdateReturning.mockResolvedValue([]);
  mockExecute.mockReset();
  mockExecute.mockImplementation(async () => ({ rows: [] }));
  mockTransaction.mockReset();
  mockTransaction.mockImplementation(
    async (callback: (tx: DbMock) => Promise<unknown>): Promise<unknown> => callback(dbMock)
  );
  mockSelect = jest.fn((selection?: unknown) => {
    const isStatusSelection =
      typeof selection === 'object' &&
      selection !== null &&
      !Array.isArray(selection) &&
      Object.keys(selection).length === 2 &&
      'status' in selection;
    const rowsPromise = Promise.resolve(isStatusSelection ? mockStatusRows : mockSelectRows);
    const chain = {
      from: mockFrom,
      innerJoin: mockInnerJoin,
      where: mockWhere,
      orderBy: mockOrderBy,
      limit: mockLimit,
      then: (
        onFulfilled?: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown
      ) => rowsPromise.then(onFulfilled, onRejected),
    };
    mockFrom.mockReturnValue(chain);
    mockInnerJoin.mockReturnValue(chain);
    mockWhere.mockReturnValue(chain);
    mockOrderBy.mockReturnValue(chain);
    mockLimit.mockReturnValue(rowsPromise);
    return chain;
  });
});

describe('dispatchQueuedImpactAdvocateRewardRedemptions missing-redemption backfill', () => {
  test('backfills many rewards with one SELECT and one multi-row INSERT', async () => {
    const first = candidateRow({
      id: '11111111-1111-4111-8111-111111111111',
      beneficiaryUserId: 'user-1',
      email: 'first@example.com',
      rewardAmountUsd: 12.5,
    });
    const second = candidateRow({
      id: '22222222-2222-4222-8222-222222222222',
      beneficiaryUserId: 'user-2',
      email: '  second@example.com  ',
      rewardAmountUsd: 25,
      status: ImpactReferralRewardStatus.Applied,
    });
    mockSelectRows = [first, second];

    await dispatchQueuedImpactAdvocateRewardRedemptions({ limit: 10 });

    expect(mockSelect).toHaveBeenCalledTimes(1);
    expect(mockInsert).toHaveBeenCalledTimes(1);
    expect(mockInsertValues).toHaveBeenCalledTimes(1);
    expect(mockInsertValues).toHaveBeenCalledWith([
      {
        reward_id: first.id,
        dedupe_key: `impact-advocate-reward-redemption:${first.id}`,
        beneficiary_user_id: first.beneficiaryUserId,
        state: ImpactAdvocateRewardRedemptionState.Queued,
        request_payload: {
          programKey: ImpactAdvocateProgramKey.KiloPass,
          lookup: {
            accountId: 'first@example.com',
            userId: 'first@example.com',
            rewardTypeFilter: 'CREDIT',
          },
          redemption: { amount: 12.5, unit: 'Kilo Pass Bonus Credits' },
        },
      },
      {
        reward_id: second.id,
        dedupe_key: `impact-advocate-reward-redemption:${second.id}`,
        beneficiary_user_id: second.beneficiaryUserId,
        state: ImpactAdvocateRewardRedemptionState.Queued,
        request_payload: {
          programKey: ImpactAdvocateProgramKey.KiloPass,
          lookup: {
            accountId: 'second@example.com',
            userId: 'second@example.com',
            rewardTypeFilter: 'CREDIT',
          },
          redemption: { amount: 25, unit: 'Kilo Pass Bonus Credits' },
        },
      },
    ]);
    expect(mockInsertOnConflictDoNothing).toHaveBeenCalledTimes(1);
  });

  test('skips rewards with a blank email, logs them, and still inserts valid rows', async () => {
    const valid = candidateRow({ id: '11111111-1111-4111-8111-111111111111' });
    const blank = candidateRow({
      id: '22222222-2222-4222-8222-222222222222',
      beneficiaryUserId: 'user-blank',
      email: '   ',
    });
    mockSelectRows = [blank, valid];
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await dispatchQueuedImpactAdvocateRewardRedemptions({ limit: 10 });

    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '[impact-referrals] missing beneficiary email for Impact reward redemption',
      { rewardId: blank.id, beneficiaryUserId: blank.beneficiaryUserId }
    );
    expect(mockSelect).toHaveBeenCalledTimes(1);
    expect(mockInsert).toHaveBeenCalledTimes(1);
    expect(mockInsertValues).toHaveBeenCalledWith([
      expect.objectContaining({
        reward_id: valid.id,
        beneficiary_user_id: valid.beneficiaryUserId,
      }),
    ]);
    consoleErrorSpy.mockRestore();
  });

  test('does not insert when no eligible rows are returned', async () => {
    mockSelectRows = [];

    await dispatchQueuedImpactAdvocateRewardRedemptions({ limit: 10 });

    expect(mockSelect).toHaveBeenCalledTimes(1);
    expect(mockInsert).not.toHaveBeenCalled();
  });

  test('does not query or insert when limit is not positive', async () => {
    await dispatchQueuedImpactAdvocateRewardRedemptions({ limit: 0 });

    expect(mockSelect).not.toHaveBeenCalled();
    expect(mockInsert).not.toHaveBeenCalled();
  });
});

function redemptionRequestPayload(email: string) {
  return {
    programKey: ImpactAdvocateProgramKey.KiloPass,
    lookup: {
      accountId: email,
      userId: email,
      rewardTypeFilter: 'CREDIT',
    },
    redemption: {
      amount: 24.5,
      unit: 'Kilo Pass Bonus Credits',
    },
  };
}

describe('queued outbox dispatch locking and batching', () => {
  test('claims locked rows with batched reads and writes before redeeming', async () => {
    const dialect = new PgDialect();
    const executedQueries: Array<{ text: string; params: unknown[] }> = [];
    const events: string[] = [];
    const claimedRows = [
      {
        id: 'redemption-1',
        reward_id: 'reward-1',
        beneficiary_user_id: 'user-1',
        impact_reward_id: null,
        request_payload: redemptionRequestPayload('first@example.com'),
        attempt_count: 0,
        created_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'redemption-2',
        reward_id: 'reward-2',
        beneficiary_user_id: 'user-2',
        impact_reward_id: 'impact-persisted-2',
        request_payload: redemptionRequestPayload('second@example.com'),
        attempt_count: 1,
        created_at: '2026-01-02T00:00:00.000Z',
      },
    ];
    mockStatusRows = [
      { id: 'reward-1', status: ImpactReferralRewardStatus.Pending },
      { id: 'reward-2', status: ImpactReferralRewardStatus.Applied },
    ];
    mockExecute.mockImplementation(async (query: unknown) => {
      const { sql: text, params } = dialect.sqlToQuery(query as SQL);
      executedQueries.push({ text, params });
      if (text.includes('FOR UPDATE SKIP LOCKED')) {
        events.push('claim');
        return { rows: claimedRows };
      }
      if (text.includes('pg_advisory_xact_lock')) {
        events.push('lock');
      } else if (text.includes('SELECT "impact_advocate_reward_redemptions"."id"')) {
        events.push('load-reserved');
      } else if (text.includes('set_lookup_response_payload')) {
        events.push('final');
      } else if (text.includes('lookup_response_payload = v.lookup_response_payload')) {
        events.push('pre-redeem');
      }
      return { rows: [] };
    });

    const { sendImpactAdvocateRewardLookupPayload, sendImpactAdvocateRewardRedemptionPayload } =
      jest.requireMock('@/lib/impact/advocate');

    let lookupStarted = 0;
    let releaseLookup: () => void = () => undefined;
    const lookupBarrier = new Promise<void>(resolve => {
      releaseLookup = resolve;
    });
    sendImpactAdvocateRewardLookupPayload.mockImplementation(
      async (payload: { accountId: string }) => {
        lookupStarted += 1;
        if (lookupStarted === 2) releaseLookup();
        await lookupBarrier;
        return {
          ok: true,
          statusCode: 200,
          responseBody: `lookup-${payload.accountId}`,
          rewards: [
            {
              id:
                payload.accountId === 'first@example.com' ? 'impact-selected-1' : 'impact-lookup-2',
              type: 'CREDIT',
              status: 'AVAILABLE',
              unit: 'Kilo Pass Bonus Credits',
              amount: 24.5,
            },
          ],
        };
      }
    );

    let redeemStarted = 0;
    let releaseRedeem: () => void = () => undefined;
    const redeemBarrier = new Promise<void>(resolve => {
      releaseRedeem = resolve;
    });
    sendImpactAdvocateRewardRedemptionPayload.mockImplementation(
      async (payload: { rewardId: string }) => {
        redeemStarted += 1;
        events.push(`redeem:${payload.rewardId}`);
        if (redeemStarted === 2) releaseRedeem();
        await redeemBarrier;
        return { ok: true, statusCode: 200, responseBody: 'redeemed' };
      }
    );

    const summary = await dispatchQueuedImpactAdvocateRewardRedemptions({ limit: 10 });

    expect(summary).toEqual({ claimed: 2, redeemed: 2, retried: 0, failed: 0 });
    expect(lookupStarted).toBe(2);
    expect(redeemStarted).toBe(2);
    expect(sendImpactAdvocateRewardRedemptionPayload).toHaveBeenCalledTimes(2);

    // One backfill SELECT and one bulk reward-status SELECT for the whole batch.
    expect(mockSelect).toHaveBeenCalledTimes(2);
    const statusSelectCalls = mockSelect.mock.calls.filter(([selection]) => {
      if (typeof selection !== 'object' || selection === null || Array.isArray(selection)) {
        return false;
      }
      const keys = Object.keys(selection);
      return keys.length === 2 && keys.includes('status');
    });
    expect(statusSelectCalls).toHaveLength(1);

    const claimQuery = executedQueries.find(query => query.text.includes('FOR UPDATE SKIP LOCKED'));
    expect(claimQuery).toBeDefined();
    expect(claimQuery?.text).toContain('impact_advocate_reward_redemptions');

    expect(mockTransaction).toHaveBeenCalledTimes(1);
    const lockQuery = executedQueries.find(query => query.text.includes('pg_advisory_xact_lock'));
    expect(lockQuery).toBeDefined();
    expect(lockQuery?.text).toContain('WITH ordered_locks AS MATERIALIZED');
    expect(lockQuery?.text).toContain('ORDER BY lock_id');
    expect(lockQuery?.params).toEqual([
      `impact-advocate-reward-selection:${ImpactAdvocateProgramKey.KiloPass}:first@example.com`,
    ]);

    const reservationQuery = executedQueries.find(query =>
      query.text.includes('SELECT "impact_advocate_reward_redemptions"."id"')
    );
    expect(reservationQuery).toBeDefined();
    expect(reservationQuery?.params).toEqual(['user-1']);

    const preRedeemQuery = executedQueries.find(query =>
      query.text.includes('lookup_response_payload = v.lookup_response_payload')
    );
    expect(preRedeemQuery).toBeDefined();
    expect(preRedeemQuery?.text).toContain('updated_at = now()');
    expect(preRedeemQuery?.text).toContain("btrim(redemption.impact_reward_id) = ''");
    expect(preRedeemQuery?.params).toContain('redemption-1');
    expect(preRedeemQuery?.params).toContain('impact-selected-1');
    expect(preRedeemQuery?.params).not.toContain('redemption-2');
    expect(preRedeemQuery?.params).not.toContain('impact-persisted-2');

    expect(events.indexOf('lock')).toBeGreaterThan(events.indexOf('claim'));
    expect(events.indexOf('load-reserved')).toBeGreaterThan(events.indexOf('lock'));
    expect(events.indexOf('pre-redeem')).toBeGreaterThan(events.indexOf('load-reserved'));
    expect(events.indexOf('pre-redeem')).toBeLessThan(
      events.findIndex(event => event.startsWith('redeem:'))
    );
    expect(events).toContain('redeem:impact-selected-1');
    expect(events).toContain('redeem:impact-persisted-2');

    const finalUpdateQueries = executedQueries.filter(query =>
      query.text.includes('set_lookup_response_payload')
    );
    expect(finalUpdateQueries).toHaveLength(1);
    const finalUpdate = finalUpdateQueries[0];
    expect(finalUpdate?.text).toContain('updated_at = now()');
    expect(finalUpdate?.text).toContain('WHEN v.set_next_retry_at THEN v.next_retry_at');
    expect(finalUpdate?.text).toContain(
      'COALESCE(v.impact_reward_id, redemption.impact_reward_id)'
    );
    expect(finalUpdate?.params.filter(value => value === 'redeemed')).toHaveLength(2);
    expect(mockExecute).toHaveBeenCalledTimes(5);
  });

  test('assigns distinct Impact rewards to queued rows for the same advocate', async () => {
    const dialect = new PgDialect();
    const executedQueries: Array<{ text: string; params: unknown[] }> = [];
    const claimedRows = [
      {
        id: 'redemption-a',
        reward_id: 'reward-a',
        beneficiary_user_id: 'user-shared',
        impact_reward_id: null,
        request_payload: redemptionRequestPayload('shared@example.com'),
        attempt_count: 0,
        created_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'redemption-b',
        reward_id: 'reward-b',
        beneficiary_user_id: 'user-shared',
        impact_reward_id: null,
        request_payload: redemptionRequestPayload('shared@example.com'),
        attempt_count: 0,
        created_at: '2026-01-02T00:00:00.000Z',
      },
    ];
    mockStatusRows = [
      { id: 'reward-a', status: ImpactReferralRewardStatus.Pending },
      { id: 'reward-b', status: ImpactReferralRewardStatus.Pending },
    ];
    mockExecute.mockImplementation(async (query: unknown) => {
      const { sql: text, params } = dialect.sqlToQuery(query as SQL);
      executedQueries.push({ text, params });
      if (text.includes('FOR UPDATE SKIP LOCKED')) return { rows: claimedRows };
      return { rows: [] };
    });

    const { sendImpactAdvocateRewardLookupPayload, sendImpactAdvocateRewardRedemptionPayload } =
      jest.requireMock('@/lib/impact/advocate');
    sendImpactAdvocateRewardLookupPayload.mockImplementation(async () => ({
      ok: true,
      statusCode: 200,
      responseBody: 'lookup-shared',
      rewards: [
        {
          id: 'impact-1',
          type: 'CREDIT',
          status: 'AVAILABLE',
          unit: 'Kilo Pass Bonus Credits',
          amount: 24.5,
        },
        {
          id: 'impact-2',
          type: 'CREDIT',
          status: 'AVAILABLE',
          unit: 'Kilo Pass Bonus Credits',
          amount: 24.5,
        },
      ],
    }));
    sendImpactAdvocateRewardRedemptionPayload.mockResolvedValue({
      ok: true,
      statusCode: 200,
      responseBody: 'redeemed',
    });

    const summary = await dispatchQueuedImpactAdvocateRewardRedemptions({ limit: 10 });

    expect(summary).toEqual({ claimed: 2, redeemed: 2, retried: 0, failed: 0 });
    const redeemedRewardIds = sendImpactAdvocateRewardRedemptionPayload.mock.calls
      .map(([payload]: [{ rewardId: string }]) => payload.rewardId)
      .sort();
    expect(redeemedRewardIds).toEqual(['impact-1', 'impact-2']);

    const preRedeemQuery = executedQueries.find(query =>
      query.text.includes('lookup_response_payload = v.lookup_response_payload')
    );
    expect(preRedeemQuery?.params.filter(value => value === 'redemption-a')).toHaveLength(1);
    expect(preRedeemQuery?.params.filter(value => value === 'redemption-b')).toHaveLength(1);
    expect(preRedeemQuery?.params.filter(value => value === 'impact-1')).toHaveLength(1);
    expect(preRedeemQuery?.params.filter(value => value === 'impact-2')).toHaveLength(1);
  });

  test('excludes an already-persisted Impact reward from sibling rows for the same advocate', async () => {
    const dialect = new PgDialect();
    const executedQueries: Array<{ text: string; params: unknown[] }> = [];
    const claimedRows = [
      {
        id: 'redemption-persisted',
        reward_id: 'reward-persisted',
        beneficiary_user_id: 'user-shared',
        impact_reward_id: 'impact-persisted',
        request_payload: redemptionRequestPayload('shared@example.com'),
        attempt_count: 1,
        created_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'redemption-new',
        reward_id: 'reward-new',
        beneficiary_user_id: 'user-shared',
        impact_reward_id: null,
        request_payload: redemptionRequestPayload('shared@example.com'),
        attempt_count: 0,
        created_at: '2026-01-02T00:00:00.000Z',
      },
    ];
    mockStatusRows = [
      { id: 'reward-persisted', status: ImpactReferralRewardStatus.Pending },
      { id: 'reward-new', status: ImpactReferralRewardStatus.Pending },
    ];
    mockExecute.mockImplementation(async (query: unknown) => {
      const { sql: text, params } = dialect.sqlToQuery(query as SQL);
      executedQueries.push({ text, params });
      if (text.includes('FOR UPDATE SKIP LOCKED')) return { rows: claimedRows };
      return { rows: [] };
    });

    const { sendImpactAdvocateRewardLookupPayload, sendImpactAdvocateRewardRedemptionPayload } =
      jest.requireMock('@/lib/impact/advocate');
    sendImpactAdvocateRewardLookupPayload.mockResolvedValue({
      ok: true,
      statusCode: 200,
      responseBody: 'lookup-shared',
      rewards: [
        {
          id: 'impact-persisted',
          type: 'CREDIT',
          status: 'AVAILABLE',
          unit: 'Kilo Pass Bonus Credits',
          amount: 24.5,
        },
        {
          id: 'impact-fresh',
          type: 'CREDIT',
          status: 'AVAILABLE',
          unit: 'Kilo Pass Bonus Credits',
          amount: 24.5,
        },
      ],
    });
    sendImpactAdvocateRewardRedemptionPayload.mockResolvedValue({
      ok: true,
      statusCode: 200,
      responseBody: 'redeemed',
    });

    const summary = await dispatchQueuedImpactAdvocateRewardRedemptions({ limit: 10 });

    expect(summary).toEqual({ claimed: 2, redeemed: 2, retried: 0, failed: 0 });
    const redeemedRewardIds = sendImpactAdvocateRewardRedemptionPayload.mock.calls
      .map(([payload]: [{ rewardId: string }]) => payload.rewardId)
      .sort();
    expect(redeemedRewardIds).toEqual(['impact-fresh', 'impact-persisted']);
    const preRedeemQuery = executedQueries.find(query =>
      query.text.includes('lookup_response_payload = v.lookup_response_payload')
    );
    expect(preRedeemQuery?.params).toContain('redemption-new');
    expect(preRedeemQuery?.params).toContain('impact-fresh');
    expect(preRedeemQuery?.params).not.toContain('redemption-persisted');
  });

  test('excludes a persisted Impact reward from sibling rows waiting in retry backoff', async () => {
    const dialect = new PgDialect();
    const executedQueries: Array<{ text: string; params: unknown[] }> = [];
    const claimedRows = [
      {
        id: 'redemption-new',
        reward_id: 'reward-new',
        beneficiary_user_id: 'user-shared',
        impact_reward_id: null,
        request_payload: redemptionRequestPayload('shared@example.com'),
        attempt_count: 0,
        created_at: '2026-01-02T00:00:00.000Z',
      },
    ];
    mockStatusRows = [{ id: 'reward-new', status: ImpactReferralRewardStatus.Pending }];
    mockExecute.mockImplementation(async (query: unknown) => {
      const { sql: text, params } = dialect.sqlToQuery(query as SQL);
      executedQueries.push({ text, params });
      if (text.includes('FOR UPDATE SKIP LOCKED')) return { rows: claimedRows };
      if (text.includes('SELECT "impact_advocate_reward_redemptions"."id"')) {
        return {
          rows: [
            {
              id: 'redemption-backoff',
              impact_reward_id: 'impact-persisted',
              request_payload: redemptionRequestPayload('shared@example.com'),
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { sendImpactAdvocateRewardLookupPayload, sendImpactAdvocateRewardRedemptionPayload } =
      jest.requireMock('@/lib/impact/advocate');
    sendImpactAdvocateRewardLookupPayload.mockResolvedValue({
      ok: true,
      statusCode: 200,
      responseBody: 'lookup-shared',
      rewards: [
        {
          id: 'impact-persisted',
          type: 'CREDIT',
          status: 'AVAILABLE',
          unit: 'Kilo Pass Bonus Credits',
          amount: 24.5,
        },
        {
          id: 'impact-fresh',
          type: 'CREDIT',
          status: 'AVAILABLE',
          unit: 'Kilo Pass Bonus Credits',
          amount: 24.5,
        },
      ],
    });
    sendImpactAdvocateRewardRedemptionPayload.mockResolvedValue({
      ok: true,
      statusCode: 200,
      responseBody: 'redeemed',
    });

    const summary = await dispatchQueuedImpactAdvocateRewardRedemptions({ limit: 10 });

    expect(summary).toEqual({ claimed: 1, redeemed: 1, retried: 0, failed: 0 });
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    const redeemedRewardIds = sendImpactAdvocateRewardRedemptionPayload.mock.calls.map(
      ([payload]: [{ rewardId: string }]) => payload.rewardId
    );
    expect(redeemedRewardIds).toEqual(['impact-fresh']);

    const reservationQuery = executedQueries.find(query =>
      query.text.includes('SELECT "impact_advocate_reward_redemptions"."id"')
    );
    expect(reservationQuery).toBeDefined();
    expect(reservationQuery?.params).toEqual(['user-shared']);
  });

  test('retries instead of double-redeeming when a backoff sibling already reserved the only reward', async () => {
    const dialect = new PgDialect();
    const executedQueries: Array<{ text: string; params: unknown[] }> = [];
    const claimedRows = [
      {
        id: 'redemption-new',
        reward_id: 'reward-new',
        beneficiary_user_id: 'user-shared',
        impact_reward_id: null,
        request_payload: redemptionRequestPayload('shared@example.com'),
        attempt_count: 0,
        created_at: '2026-01-02T00:00:00.000Z',
      },
    ];
    mockStatusRows = [{ id: 'reward-new', status: ImpactReferralRewardStatus.Pending }];
    mockExecute.mockImplementation(async (query: unknown) => {
      const { sql: text, params } = dialect.sqlToQuery(query as SQL);
      executedQueries.push({ text, params });
      if (text.includes('FOR UPDATE SKIP LOCKED')) return { rows: claimedRows };
      if (text.includes('SELECT "impact_advocate_reward_redemptions"."id"')) {
        return {
          rows: [
            {
              id: 'redemption-backoff',
              impact_reward_id: 'impact-only',
              request_payload: redemptionRequestPayload('shared@example.com'),
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { sendImpactAdvocateRewardLookupPayload, sendImpactAdvocateRewardRedemptionPayload } =
      jest.requireMock('@/lib/impact/advocate');
    sendImpactAdvocateRewardLookupPayload.mockResolvedValue({
      ok: true,
      statusCode: 200,
      responseBody: 'lookup-shared',
      rewards: [
        {
          id: 'impact-only',
          type: 'CREDIT',
          status: 'AVAILABLE',
          unit: 'Kilo Pass Bonus Credits',
          amount: 24.5,
        },
      ],
    });

    const summary = await dispatchQueuedImpactAdvocateRewardRedemptions({ limit: 10 });

    expect(summary).toEqual({ claimed: 1, redeemed: 0, retried: 1, failed: 0 });
    expect(sendImpactAdvocateRewardRedemptionPayload).not.toHaveBeenCalled();
    expect(
      executedQueries.find(query =>
        query.text.includes('lookup_response_payload = v.lookup_response_payload')
      )
    ).toBeUndefined();
    const finalUpdate = executedQueries.find(query =>
      query.text.includes('set_lookup_response_payload')
    );
    expect(finalUpdate?.params).toContain(ImpactAdvocateRewardRedemptionState.Retrying);
    expect(
      finalUpdate?.params.some(value => String(value).includes('impact_reward_not_found'))
    ).toBe(true);
  });

  test('reuses an Impact reward ID concurrently persisted for the same row under the lock', async () => {
    const dialect = new PgDialect();
    const executedQueries: Array<{ text: string; params: unknown[] }> = [];
    const claimedRows = [
      {
        id: 'redemption-raced',
        reward_id: 'reward-raced',
        beneficiary_user_id: 'user-raced',
        impact_reward_id: null,
        request_payload: redemptionRequestPayload('raced@example.com'),
        attempt_count: 1,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ];
    mockStatusRows = [{ id: 'reward-raced', status: ImpactReferralRewardStatus.Pending }];
    mockExecute.mockImplementation(async (query: unknown) => {
      const { sql: text, params } = dialect.sqlToQuery(query as SQL);
      executedQueries.push({ text, params });
      if (text.includes('FOR UPDATE SKIP LOCKED')) return { rows: claimedRows };
      if (text.includes('SELECT "impact_advocate_reward_redemptions"."id"')) {
        return {
          rows: [
            {
              id: 'redemption-raced',
              impact_reward_id: 'impact-already-assigned',
              request_payload: redemptionRequestPayload('raced@example.com'),
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { sendImpactAdvocateRewardLookupPayload, sendImpactAdvocateRewardRedemptionPayload } =
      jest.requireMock('@/lib/impact/advocate');
    sendImpactAdvocateRewardLookupPayload.mockResolvedValue({
      ok: true,
      statusCode: 200,
      responseBody: 'lookup-raced',
      rewards: [
        {
          id: 'impact-second-choice',
          type: 'CREDIT',
          status: 'AVAILABLE',
          unit: 'Kilo Pass Bonus Credits',
          amount: 24.5,
        },
      ],
    });
    sendImpactAdvocateRewardRedemptionPayload.mockResolvedValue({
      ok: false,
      failureKind: 'http_4xx',
      statusCode: 400,
      responseBody: 'already redeemed',
      error: 'already redeemed',
    });

    const summary = await dispatchQueuedImpactAdvocateRewardRedemptions({ limit: 10 });

    expect(summary).toEqual({ claimed: 1, redeemed: 1, retried: 0, failed: 0 });
    expect(sendImpactAdvocateRewardRedemptionPayload).toHaveBeenCalledWith(
      { rewardId: 'impact-already-assigned', amount: 24.5, unit: 'Kilo Pass Bonus Credits' },
      { programKey: ImpactAdvocateProgramKey.KiloPass }
    );
    expect(
      executedQueries.find(query =>
        query.text.includes('lookup_response_payload = v.lookup_response_payload')
      )
    ).toBeUndefined();
  });

  test('skips selection locking when every claimed row already has a persisted reward ID', async () => {
    const dialect = new PgDialect();
    const claimedRows = [
      {
        id: 'redemption-persisted',
        reward_id: 'reward-persisted',
        beneficiary_user_id: 'user-persisted',
        impact_reward_id: 'impact-persisted',
        request_payload: redemptionRequestPayload('persisted@example.com'),
        attempt_count: 1,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ];
    mockStatusRows = [{ id: 'reward-persisted', status: ImpactReferralRewardStatus.Pending }];
    mockExecute.mockImplementation(async (query: unknown) => {
      const { sql: text } = dialect.sqlToQuery(query as SQL);
      if (text.includes('FOR UPDATE SKIP LOCKED')) return { rows: claimedRows };
      return { rows: [] };
    });

    const { sendImpactAdvocateRewardLookupPayload, sendImpactAdvocateRewardRedemptionPayload } =
      jest.requireMock('@/lib/impact/advocate');
    sendImpactAdvocateRewardLookupPayload.mockResolvedValue({
      ok: true,
      statusCode: 200,
      responseBody: 'lookup-persisted',
      rewards: [],
    });
    sendImpactAdvocateRewardRedemptionPayload.mockResolvedValue({
      ok: true,
      statusCode: 200,
      responseBody: 'redeemed',
    });

    const summary = await dispatchQueuedImpactAdvocateRewardRedemptions({ limit: 10 });

    expect(summary).toEqual({ claimed: 1, redeemed: 1, retried: 0, failed: 0 });
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockExecute).toHaveBeenCalledTimes(2);
  });

  test('persists completed rows when another redemption worker rejects unexpectedly', async () => {
    const dialect = new PgDialect();
    const executedQueries: Array<{ text: string; params: unknown[] }> = [];
    const claimedRows = [
      {
        id: 'redemption-fail',
        reward_id: 'reward-fail',
        beneficiary_user_id: 'user-fail',
        impact_reward_id: null,
        request_payload: redemptionRequestPayload('fail@example.com'),
        attempt_count: 0,
        created_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'redemption-ok',
        reward_id: 'reward-ok',
        beneficiary_user_id: 'user-ok',
        impact_reward_id: null,
        request_payload: redemptionRequestPayload('ok@example.com'),
        attempt_count: 0,
        created_at: '2026-01-02T00:00:00.000Z',
      },
    ];
    mockStatusRows = [
      { id: 'reward-fail', status: ImpactReferralRewardStatus.Pending },
      { id: 'reward-ok', status: ImpactReferralRewardStatus.Pending },
    ];
    mockExecute.mockImplementation(async (query: unknown) => {
      const { sql: text, params } = dialect.sqlToQuery(query as SQL);
      executedQueries.push({ text, params });
      if (text.includes('FOR UPDATE SKIP LOCKED')) return { rows: claimedRows };
      return { rows: [] };
    });

    const { sendImpactAdvocateRewardLookupPayload, sendImpactAdvocateRewardRedemptionPayload } =
      jest.requireMock('@/lib/impact/advocate');
    sendImpactAdvocateRewardLookupPayload.mockImplementation(
      async (payload: { accountId: string }) => ({
        ok: true,
        statusCode: 200,
        responseBody: `lookup-${payload.accountId}`,
        rewards: [
          {
            id: payload.accountId === 'fail@example.com' ? 'impact-fail' : 'impact-ok',
            type: 'CREDIT',
            status: 'AVAILABLE',
            unit: 'Kilo Pass Bonus Credits',
            amount: 24.5,
          },
        ],
      })
    );
    sendImpactAdvocateRewardRedemptionPayload.mockImplementation(
      async (payload: { rewardId: string }) => {
        if (payload.rewardId === 'impact-fail') {
          throw new Error('redeem exploded');
        }
        return { ok: true, statusCode: 200, responseBody: 'redeemed' };
      }
    );

    await expect(dispatchQueuedImpactAdvocateRewardRedemptions({ limit: 10 })).rejects.toThrow(
      'redeem exploded'
    );

    const finalUpdate = executedQueries.find(query =>
      query.text.includes('set_lookup_response_payload')
    );
    expect(finalUpdate).toBeDefined();
    expect(finalUpdate?.params).toContain('redemption-ok');
    expect(finalUpdate?.params).not.toContain('redemption-fail');
    expect(finalUpdate?.params.filter(value => value === 'redeemed')).toHaveLength(1);
  });

  test('persists terminal, retry, and idempotent completion branches in one batch', async () => {
    const dialect = new PgDialect();
    const executedQueries: Array<{ text: string; params: unknown[] }> = [];
    const claimedRows = [
      {
        id: 'red-invalid',
        reward_id: 'reward-invalid',
        beneficiary_user_id: 'user-invalid',
        impact_reward_id: null,
        request_payload: { programKey: ImpactAdvocateProgramKey.KiloClaw },
        attempt_count: 0,
        created_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'red-missing',
        reward_id: 'reward-missing',
        beneficiary_user_id: 'user-missing',
        impact_reward_id: null,
        request_payload: redemptionRequestPayload('missing@example.com'),
        attempt_count: 0,
        created_at: '2026-01-02T00:00:00.000Z',
      },
      {
        id: 'red-no-reward',
        reward_id: 'reward-nr',
        beneficiary_user_id: 'user-nr',
        impact_reward_id: null,
        request_payload: redemptionRequestPayload('noreward@example.com'),
        attempt_count: 0,
        created_at: '2026-01-03T00:00:00.000Z',
      },
      {
        id: 'red-lookup-400',
        reward_id: 'reward-l400',
        beneficiary_user_id: 'user-l400',
        impact_reward_id: null,
        request_payload: redemptionRequestPayload('lookup400@example.com'),
        attempt_count: 0,
        created_at: '2026-01-04T00:00:00.000Z',
      },
      {
        id: 'red-lookup-500',
        reward_id: 'reward-l500',
        beneficiary_user_id: 'user-l500',
        impact_reward_id: null,
        request_payload: redemptionRequestPayload('lookup500@example.com'),
        attempt_count: 0,
        created_at: '2026-01-05T00:00:00.000Z',
      },
      {
        id: 'red-redeem-400',
        reward_id: 'reward-r400',
        beneficiary_user_id: 'user-r400',
        impact_reward_id: null,
        request_payload: redemptionRequestPayload('redeem400@example.com'),
        attempt_count: 0,
        created_at: '2026-01-06T00:00:00.000Z',
      },
      {
        id: 'red-redeem-500',
        reward_id: 'reward-r500',
        beneficiary_user_id: 'user-r500',
        impact_reward_id: null,
        request_payload: redemptionRequestPayload('redeem500@example.com'),
        attempt_count: 0,
        created_at: '2026-01-07T00:00:00.000Z',
      },
      {
        id: 'red-already',
        reward_id: 'reward-already',
        beneficiary_user_id: 'user-already',
        impact_reward_id: 'already-redeemed',
        request_payload: redemptionRequestPayload('already@example.com'),
        attempt_count: 1,
        created_at: '2026-01-08T00:00:00.000Z',
      },
    ];
    mockStatusRows = claimedRows
      .filter(row => row.reward_id !== 'reward-missing')
      .map(row => ({ id: row.reward_id, status: ImpactReferralRewardStatus.Pending }));
    mockExecute.mockImplementation(async (query: unknown) => {
      const { sql: text, params } = dialect.sqlToQuery(query as SQL);
      executedQueries.push({ text, params });
      if (text.includes('FOR UPDATE SKIP LOCKED')) return { rows: claimedRows };
      return { rows: [] };
    });

    const { sendImpactAdvocateRewardLookupPayload, sendImpactAdvocateRewardRedemptionPayload } =
      jest.requireMock('@/lib/impact/advocate');
    sendImpactAdvocateRewardLookupPayload.mockImplementation(
      async (payload: { accountId: string }) => {
        if (payload.accountId === 'noreward@example.com') {
          return { ok: true, statusCode: 200, responseBody: 'empty', rewards: [] };
        }
        if (payload.accountId === 'lookup400@example.com') {
          return {
            ok: false,
            failureKind: 'http_4xx',
            statusCode: 400,
            responseBody: 'bad lookup',
            error: 'bad lookup',
          };
        }
        if (payload.accountId === 'lookup500@example.com') {
          return {
            ok: false,
            failureKind: 'http_5xx',
            statusCode: 500,
            responseBody: 'lookup down',
            error: 'lookup down',
          };
        }
        const rewardId =
          payload.accountId === 'redeem400@example.com'
            ? 'redeem-400'
            : payload.accountId === 'redeem500@example.com'
              ? 'redeem-500'
              : 'already-redeemed';
        return {
          ok: true,
          statusCode: 200,
          responseBody: `lookup-${payload.accountId}`,
          rewards: [
            {
              id: rewardId,
              type: 'CREDIT',
              status: 'AVAILABLE',
              unit: 'Kilo Pass Bonus Credits',
              amount: 24.5,
            },
          ],
        };
      }
    );
    sendImpactAdvocateRewardRedemptionPayload.mockImplementation(
      async (payload: { rewardId: string }) => {
        if (payload.rewardId === 'redeem-400') {
          return {
            ok: false,
            failureKind: 'http_4xx',
            statusCode: 400,
            responseBody: 'bad redeem',
            error: 'bad redeem',
          };
        }
        if (payload.rewardId === 'redeem-500') {
          return {
            ok: false,
            failureKind: 'http_5xx',
            statusCode: 500,
            responseBody: 'redeem down',
            error: 'redeem down',
          };
        }
        if (payload.rewardId === 'already-redeemed') {
          return {
            ok: false,
            failureKind: 'http_4xx',
            statusCode: 400,
            responseBody: 'already redeemed',
            error: 'already redeemed',
          };
        }
        return { ok: true, statusCode: 200, responseBody: 'redeemed' };
      }
    );

    const summary = await dispatchQueuedImpactAdvocateRewardRedemptions({ limit: 10 });

    expect(summary).toEqual({ claimed: 8, redeemed: 1, retried: 3, failed: 4 });
    const finalUpdate = executedQueries.find(query =>
      query.text.includes('set_lookup_response_payload')
    );
    expect(finalUpdate).toBeDefined();
    const params = finalUpdate?.params ?? [];
    const rowsById = new Map<string, unknown[]>();
    for (let index = 0; index + 12 < params.length; index += 13) {
      const tuple = params.slice(index, index + 13);
      if (typeof tuple[0] === 'string') rowsById.set(tuple[0], tuple);
    }
    const invalid = rowsById.get('red-invalid');
    expect(invalid?.[1]).toBe(ImpactAdvocateRewardRedemptionState.Failed);
    expect(invalid?.[3]).toBe(false);
    expect(invalid?.[5]).toBe(false);
    expect(invalid?.[7]).toBe(false);
    expect(invalid?.[9]).toBe(true);

    const missing = rowsById.get('red-missing');
    expect(missing?.[1]).toBe(ImpactAdvocateRewardRedemptionState.Failed);
    expect(missing?.[3]).toBe(true);
    expect(missing?.[4]).toBeNull();
    expect(missing?.[7]).toBe(false);
    expect(missing?.[9]).toBe(true);

    const lookup400 = rowsById.get('red-lookup-400');
    expect(lookup400?.[1]).toBe(ImpactAdvocateRewardRedemptionState.Failed);
    expect(lookup400?.[7]).toBe(true);
    expect(lookup400?.[9]).toBe(false);

    const lookup500 = rowsById.get('red-lookup-500');
    expect(lookup500?.[1]).toBe(ImpactAdvocateRewardRedemptionState.Retrying);
    expect(lookup500?.[7]).toBe(true);
    expect(lookup500?.[9]).toBe(false);

    const redeem400 = rowsById.get('red-redeem-400');
    expect(redeem400?.[1]).toBe(ImpactAdvocateRewardRedemptionState.Failed);
    expect(redeem400?.[7]).toBe(false);
    expect(redeem400?.[9]).toBe(true);

    const redeem500 = rowsById.get('red-redeem-500');
    expect(redeem500?.[1]).toBe(ImpactAdvocateRewardRedemptionState.Retrying);
    expect(redeem500?.[7]).toBe(false);
    expect(redeem500?.[9]).toBe(true);

    const already = rowsById.get('red-already');
    expect(already?.[1]).toBe(ImpactAdvocateRewardRedemptionState.Redeemed);
    expect(already?.[11]).toBe('already-redeemed');
    expect(String(already?.[10])).toContain('alreadyRedeemed');
  });

  test('claims queued conversion reports with FOR UPDATE SKIP LOCKED', async () => {
    const dialect = new PgDialect();
    const executedQueries: string[] = [];
    mockExecute.mockImplementation(async (query: unknown) => {
      executedQueries.push(dialect.sqlToQuery(query as SQL).sql);
      return { rows: [] };
    });

    const summary = await dispatchQueuedImpactConversionReports({ limit: 10 });

    expect(summary).toEqual({ claimed: 0, delivered: 0, retried: 0, failed: 0 });
    expect(executedQueries).toHaveLength(1);
    expect(executedQueries[0]).toContain('FOR UPDATE SKIP LOCKED');
    expect(executedQueries[0]).toContain('impact_conversion_reports');
    expect(executedQueries[0]).toContain('RETURNING report.id');
  });

  test('dispatches claimed conversion reports with one batched completion update', async () => {
    const { sendImpactConversionPayload } = jest.requireMock('@/lib/impact');
    const dialect = new PgDialect();
    const executed: Array<{ sql: string; params: unknown[] }> = [];
    const payload = {
      CampaignId: 'campaign-1',
      ActionTrackerId: 42,
      EventDate: '2026-01-01T00:00:00.000Z',
      OrderId: 'order-1',
    };
    mockExecute.mockImplementation(async (query: unknown) => {
      const { sql: querySql, params } = dialect.sqlToQuery(query as SQL);
      executed.push({ sql: querySql, params });
      if (executed.length > 1) return { rows: [] };
      return {
        rows: [
          {
            id: 'report-deliver',
            conversion_id: 'conv-1',
            attempt_count: 1,
            request_payload: payload,
          },
          {
            id: 'report-retry',
            conversion_id: 'conv-2',
            attempt_count: 2,
            request_payload: payload,
          },
          {
            id: 'report-fail',
            conversion_id: 'conv-3',
            attempt_count: 0,
            request_payload: payload,
          },
          {
            id: 'report-skipped',
            conversion_id: 'conv-4',
            attempt_count: 0,
            request_payload: payload,
          },
          {
            id: 'report-invalid',
            conversion_id: 'conv-5',
            attempt_count: 0,
            request_payload: null,
          },
        ],
      };
    });
    sendImpactConversionPayload.mockReset();
    sendImpactConversionPayload
      .mockResolvedValueOnce({ ok: true, delivery: 'accepted', responseBody: 'accepted' })
      .mockResolvedValueOnce({
        ok: false,
        failureKind: 'http_5xx',
        statusCode: 503,
        responseBody: 'unavailable',
        error: 'unavailable',
      })
      .mockResolvedValueOnce({
        ok: false,
        failureKind: 'http_4xx',
        statusCode: 400,
        responseBody: 'bad request',
        error: 'bad request',
      })
      .mockResolvedValueOnce({ ok: true, skipped: 'unconfigured' });

    const summary = await dispatchQueuedImpactConversionReports({ limit: 10 });

    expect(summary).toEqual({ claimed: 5, delivered: 2, retried: 1, failed: 2 });
    expect(executed).toHaveLength(2);
    expect(executed[0]?.sql).toContain(
      'RETURNING report.id, report.conversion_id, report.request_payload, report.attempt_count'
    );
    expect(executed[1]?.sql).toContain('UPDATE');
    expect(executed[1]?.sql).toContain('FROM (');
    expect(executed[1]?.sql).toContain('VALUES');
    expect(executed[1]?.sql).toContain(
      'WHEN v.set_attempt_count THEN v.attempt_count ELSE report.attempt_count'
    );
    expect(executed[1]?.sql).toContain(
      'WHEN v.set_next_retry_at THEN v.next_retry_at ELSE report.next_retry_at'
    );
    expect(executed[1]?.sql).toContain(
      'WHEN v.set_delivered_at THEN v.delivered_at ELSE report.delivered_at'
    );
    expect(executed[1]?.sql).toContain(
      'WHEN v.set_response_status_code THEN v.response_status_code ELSE report.response_status_code'
    );
    expect(executed[1]?.sql).toContain('updated_at = now()');
    expect(mockFindFirst).not.toHaveBeenCalled();
    expect(sendImpactConversionPayload).toHaveBeenCalledTimes(4);
    expect(mockUpdateSet).not.toHaveBeenCalled();

    const params = executed[1]?.params ?? [];
    const row = (index: number) => params.slice(index * 11, (index + 1) * 11);

    const delivered = row(0);
    expect(delivered[1]).toBe(ImpactConversionReportState.Delivered);
    expect(delivered.slice(2, 4)).toEqual([true, 2]);
    expect(delivered.slice(4, 6)).toEqual([true, null]);
    expect(delivered[6]).toBe(true);
    expect(typeof delivered[7]).toBe('string');
    expect(delivered.slice(8, 10)).toEqual([true, null]);

    const retried = row(1);
    expect(retried[1]).toBe(ImpactConversionReportState.Retrying);
    expect(retried.slice(2, 4)).toEqual([true, 3]);
    expect(retried[6]).toBe(false);
    expect(retried[8]).toBe(true);
    expect(retried[9]).toBe(503);

    const failed = row(2);
    expect(failed[1]).toBe(ImpactConversionReportState.Failed);
    expect(failed.slice(2, 4)).toEqual([true, 1]);
    expect(failed.slice(4, 6)).toEqual([true, null]);
    expect(failed[6]).toBe(false);
    expect(failed[8]).toBe(true);
    expect(failed[9]).toBe(400);

    const skipped = row(3);
    expect(skipped[1]).toBe(ImpactConversionReportState.Failed);
    expect(skipped.slice(2, 4)).toEqual([true, 1]);
    expect(skipped.slice(4, 6)).toEqual([true, null]);
    expect(skipped[6]).toBe(true);
    expect(skipped[7]).toBeNull();
    expect(skipped[8]).toBe(true);
    expect(skipped[9]).toBeNull();

    const invalid = row(4);
    expect(invalid[1]).toBe(ImpactConversionReportState.Failed);
    expect(invalid[2]).toBe(false);
    expect(invalid[4]).toBe(false);
    expect(invalid[6]).toBe(false);
    expect(invalid[8]).toBe(false);
    expect(JSON.parse(String(invalid[10]))).toEqual({ error: 'missing_request_payload' });
  });

  test('dispatches claimed conversion reports concurrently capped at 10', async () => {
    const { sendImpactConversionPayload } = jest.requireMock('@/lib/impact');
    const payload = {
      CampaignId: 'campaign-1',
      ActionTrackerId: 42,
      EventDate: '2026-01-01T00:00:00.000Z',
      OrderId: 'order-1',
    };
    const rows = Array.from({ length: 12 }, (_, index) => ({
      id: `report-${index}`,
      conversion_id: `conv-${index}`,
      attempt_count: 0,
      request_payload: payload,
    }));
    let executeCount = 0;
    mockExecute.mockImplementation(async () => {
      executeCount++;
      return executeCount === 1 ? { rows } : { rows: [] };
    });
    let resolveGate: () => void = () => {};
    const gate = new Promise<void>(resolve => {
      resolveGate = resolve;
    });
    let inFlight = 0;
    let maxInFlight = 0;
    sendImpactConversionPayload.mockReset();
    sendImpactConversionPayload.mockImplementation(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await gate;
      inFlight--;
      return { ok: true, delivery: 'accepted', responseBody: 'accepted' };
    });

    const dispatchPromise = dispatchQueuedImpactConversionReports({ limit: 12 });
    for (let attempt = 0; attempt < 50 && inFlight < 10; attempt++) {
      await new Promise(resolve => setImmediate(resolve));
    }

    expect(inFlight).toBe(10);
    resolveGate();
    await expect(dispatchPromise).resolves.toEqual({
      claimed: 12,
      delivered: 12,
      retried: 0,
      failed: 0,
    });
    expect(maxInFlight).toBe(10);
    expect(sendImpactConversionPayload).toHaveBeenCalledTimes(12);
    expect(mockUpdateSet).not.toHaveBeenCalled();
    expect(executeCount).toBe(2);
  });

  test('persists conversion completions before rethrowing unexpected rejections', async () => {
    const { sendImpactConversionPayload } = jest.requireMock('@/lib/impact');
    const dialect = new PgDialect();
    const executed: Array<{ sql: string; params: unknown[] }> = [];
    const payload = {
      CampaignId: 'campaign-1',
      ActionTrackerId: 42,
      EventDate: '2026-01-01T00:00:00.000Z',
      OrderId: 'order-1',
    };
    mockExecute.mockImplementation(async (query: unknown) => {
      executed.push(dialect.sqlToQuery(query as SQL));
      if (executed.length > 1) return { rows: [] };
      return {
        rows: [
          {
            id: 'report-invalid',
            conversion_id: 'conv-1',
            attempt_count: 0,
            request_payload: null,
          },
          {
            id: 'report-throws',
            conversion_id: 'conv-2',
            attempt_count: 0,
            request_payload: payload,
          },
        ],
      };
    });
    sendImpactConversionPayload.mockReset();
    sendImpactConversionPayload.mockRejectedValueOnce(new Error('unexpected dispatch failure'));

    await expect(dispatchQueuedImpactConversionReports({ limit: 10 })).rejects.toThrow(
      'unexpected dispatch failure'
    );
    expect(executed).toHaveLength(2);
    expect(executed[1]?.sql).toContain('UPDATE');
    expect(executed[1]?.params[1]).toBe(ImpactConversionReportState.Failed);
    expect(executed[1]?.params[0]).toBe('report-invalid');
    expect(mockUpdateSet).not.toHaveBeenCalled();
  });
});

describe('dispatchImpactConversionReportById result persistence', () => {
  test('reuses the loaded report without reloading it to persist a delivered result', async () => {
    const { sendImpactConversionPayload } = jest.requireMock('@/lib/impact');
    mockReportRow = {
      id: 'report-1',
      conversion_id: 'conversion-1',
      attempt_count: 2,
      request_payload: {
        CampaignId: 'campaign-1',
        ActionTrackerId: 42,
        EventDate: '2026-01-01T00:00:00.000Z',
        OrderId: 'order-1',
      },
    };
    sendImpactConversionPayload.mockResolvedValue({
      ok: true,
      delivery: 'accepted',
      responseBody: 'accepted',
    });

    await expect(dispatchImpactConversionReportById('report-1')).resolves.toBe('delivered');

    expect(mockFindFirst).toHaveBeenCalledTimes(1);
    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        state: ImpactConversionReportState.Delivered,
        attempt_count: 3,
        next_retry_at: null,
        response_status_code: null,
      })
    );
  });
});
