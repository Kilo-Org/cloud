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
let mockReportRow: Record<string, unknown> | null = null;
const mockFindFirst = jest.fn(async () => mockReportRow);
const mockLimit = jest.fn();
const mockOrderBy = jest.fn();
const mockWhere = jest.fn();
const mockInnerJoin = jest.fn();
const mockFrom = jest.fn();
let mockSelect = jest.fn((_selection?: unknown): unknown => undefined);

const mockInsertOnConflictDoNothing = jest.fn();
const mockInsertValues = jest.fn((_values: unknown) => ({
  onConflictDoNothing: mockInsertOnConflictDoNothing,
}));
const mockInsert = jest.fn((_table: unknown) => ({ values: mockInsertValues }));

const mockUpdateReturning = jest.fn(async () => []);
const mockUpdateWhere = jest.fn(() => ({ returning: mockUpdateReturning }));
const mockUpdateSet = jest.fn(() => ({ where: mockUpdateWhere }));
const mockUpdate = jest.fn(() => ({ set: mockUpdateSet }));

const dbMock = {
  select: (selection?: unknown) => mockSelect(selection),
  insert: (table: unknown) => mockInsert(table),
  update: () => mockUpdate(),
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
  ({ dispatchQueuedImpactAdvocateRewardRedemptions, dispatchImpactConversionReportById } =
    await import('@/lib/impact/referral-delivery'));
});

beforeEach(() => {
  mockSelectRows = [];
  mockReportRow = null;
  mockSelect = jest.fn((_selection?: unknown) => {
    const chain = {
      from: mockFrom,
      innerJoin: mockInnerJoin,
      where: mockWhere,
      orderBy: mockOrderBy,
      limit: mockLimit,
    };
    mockFrom.mockReturnValue(chain);
    mockInnerJoin.mockReturnValue(chain);
    mockWhere.mockReturnValue(chain);
    mockOrderBy.mockReturnValue(chain);
    mockLimit.mockResolvedValue(mockSelectRows);
    return chain;
  });
  jest.clearAllMocks();
  mockUpdateReturning.mockResolvedValue([]);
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
