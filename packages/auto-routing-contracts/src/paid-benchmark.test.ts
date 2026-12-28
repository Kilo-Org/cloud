import { describe, expect, it } from 'vitest';
import {
  DEFAULT_AUTO_ROUTER,
  PAID_BENCHMARK_ACTIVE_REQUEST_STATUSES,
  PAID_BENCHMARK_LIVE_REQUEST_STATUSES,
  PaidBenchmarkAdminCaseSchema,
  PaidBenchmarkAdminListQuerySchema,
  PaidBenchmarkAdminRequestSchema,
  PaidBenchmarkAdminRequestStatusSchema,
  PaidBenchmarkCaseStatusSchema,
  PaidBenchmarkPauseReasonSchema,
  PaidBenchmarkProgressSchema,
  PaidBenchmarkQuoteAliasSchema,
  PaidBenchmarkQuoteCountsSchema,
  PaidBenchmarkQuoteSchema,
  PaidBenchmarkRequestStatusSchema,
  PaidBenchmarkStartResultSchema,
  isPaidBenchmarkActiveRequestStatus,
  isPaidBenchmarkLiveRequestStatus,
} from './index';

const REQUEST_ID = '11111111-1111-4111-8111-111111111111';
const ROUTER_ID = '22222222-2222-4222-8222-222222222222';

const counts = Object.fromEntries(PaidBenchmarkCaseStatusSchema.options.map(status => [status, 0]));

const progressBase = {
  id: REQUEST_ID,
  estimateMicrodollars: 1,
  maximumMicrodollars: 2,
  chargedMicrodollars: 0,
  billedModelRequests: 0,
  kiloCoveredModelRequests: 0,
  kiloCoveredMicrodollars: 0,
  counts,
  cases: [],
  nextCursor: null,
};

const adminRequest = {
  id: REQUEST_ID,
  router: 'efficient',
  routerId: ROUTER_ID,
  organizationId: null,
  requester: { kind: 'user', ownerId: 'user-1', actorUserId: 'user-1', ownerLabel: null },
  status: 'active',
  createdAt: '2026-01-01T00:00:00.000Z',
  activatedAt: null,
  pausedAt: null,
  completedAt: null,
  estimateMicrodollars: 1,
  maximumMicrodollars: 1,
  chargedMicrodollars: 0,
  billedModelRequests: 0,
  kiloCoveredModelRequests: 0,
  kiloCoveredMicrodollars: 0,
  pauseReason: null,
  counts,
  payers: [],
  poolName: null,
  failureReason: null,
  failureRetryable: false,
};

const progressCase = {
  id: 'case-row-1',
  model: 'vendor/model',
  variant: 'high',
  caseId: 'case-1',
  repetition: 0,
  status: 'queued',
  billedModelRequests: 0,
  kiloCoveredModelRequests: 0,
  kiloCoveredMicrodollars: 0,
  coveredByKilo: false,
  chargedMicrodollars: 0,
  reason: null,
};

const adminCase = {
  id: 'case-row-1',
  model: 'vendor/model',
  variant: 'high',
  caseId: 'case-1',
  repetition: 0,
  status: 'queued',
  coveredByKilo: false,
  billedModelRequests: 0,
  chargedMicrodollars: 0,
  reason: null,
};

describe('paid benchmark canonical status and pause reason contracts', () => {
  it('uses the request-status schema for both worker progress and admin schemas', () => {
    expect(PaidBenchmarkAdminRequestStatusSchema).toBe(PaidBenchmarkRequestStatusSchema);
    for (const status of PaidBenchmarkRequestStatusSchema.options) {
      const extra =
        status === 'paused'
          ? { reason: null }
          : status === 'failed'
            ? { reason: 'failed', retryable: false }
            : {};
      expect(
        PaidBenchmarkProgressSchema.safeParse({ status, ...progressBase, ...extra }).success
      ).toBe(true);
      expect(PaidBenchmarkAdminRequestSchema.safeParse({ ...adminRequest, status }).success).toBe(
        true
      );
    }
    expect(
      PaidBenchmarkProgressSchema.safeParse({ status: 'unknown', ...progressBase }).success
    ).toBe(false);
    expect(
      PaidBenchmarkAdminRequestSchema.safeParse({ ...adminRequest, status: 'unknown' }).success
    ).toBe(false);
  });

  it('shares quote counts and alias schemas without narrowing quote parsing', () => {
    expect(Object.keys(PaidBenchmarkQuoteCountsSchema.shape)).toEqual([
      'reused',
      'covered',
      'shared',
      'exclusive',
    ]);
    expect(PaidBenchmarkQuoteAliasSchema.parse({ model: '', target: '' })).toEqual({
      model: '',
      target: '',
    });
    expect(
      PaidBenchmarkQuoteSchema.safeParse({
        status: 'ready',
        id: REQUEST_ID,
        expiresAt: '2026-01-01T00:00:00.000Z',
        estimateMicrodollars: 1,
        maximumMicrodollars: 2,
        cases: { reused: 0, covered: 0, shared: 0, exclusive: 1 },
        aliases: [{ model: '', target: '' }],
      }).success
    ).toBe(true);
  });

  it('canonicalizes a legacy in-progress start result to the started shape', () => {
    const request = { status: 'active', ...progressBase } as const;
    expect(
      PaidBenchmarkStartResultSchema.parse({ status: 'already_in_progress', request })
    ).toEqual({ status: 'started', request, alreadyInProgress: true });
    expect(
      PaidBenchmarkStartResultSchema.parse({
        status: 'started',
        request,
        alreadyInProgress: true,
      })
    ).toEqual({ status: 'started', request, alreadyInProgress: true });
    expect(
      PaidBenchmarkStartResultSchema.safeParse({ status: 'already_in_progress' }).success
    ).toBe(false);
  });

  it('derives active and live request status subsets from canonical arrays', () => {
    expect(PAID_BENCHMARK_ACTIVE_REQUEST_STATUSES).toEqual(['preparing', 'active']);
    expect(PAID_BENCHMARK_LIVE_REQUEST_STATUSES).toEqual(['preparing', 'active', 'paused']);
    const allStatuses = PaidBenchmarkRequestStatusSchema.options;
    for (const status of allStatuses) {
      expect(isPaidBenchmarkActiveRequestStatus(status)).toBe(
        PAID_BENCHMARK_ACTIVE_REQUEST_STATUSES.includes(status as never)
      );
      expect(isPaidBenchmarkLiveRequestStatus(status)).toBe(
        PAID_BENCHMARK_LIVE_REQUEST_STATUSES.includes(status as never)
      );
    }
    expect(isPaidBenchmarkActiveRequestStatus(null)).toBe(false);
    expect(isPaidBenchmarkActiveRequestStatus(undefined)).toBe(false);
    expect(isPaidBenchmarkLiveRequestStatus(null)).toBe(false);
    expect(isPaidBenchmarkLiveRequestStatus(undefined)).toBe(false);
    expect(isPaidBenchmarkActiveRequestStatus('completed')).toBe(false);
    expect(isPaidBenchmarkLiveRequestStatus('preparing')).toBe(true);
    expect(isPaidBenchmarkActiveRequestStatus('paused')).toBe(false);
  });

  it('parses pause reasons through the canonical pause-reason schema', () => {
    expect(PaidBenchmarkPauseReasonSchema.options).toEqual(['no_funds', 'owner']);
    for (const pauseReason of PaidBenchmarkPauseReasonSchema.options) {
      expect(
        PaidBenchmarkAdminRequestSchema.safeParse({ ...adminRequest, pauseReason }).success
      ).toBe(true);
    }
    expect(
      PaidBenchmarkAdminRequestSchema.safeParse({ ...adminRequest, pauseReason: 'other' }).success
    ).toBe(false);
  });
});

describe('paid benchmark canonical case variants', () => {
  it('trims non-empty variants and rejects whitespace-only variants on the wire', () => {
    expect(
      PaidBenchmarkProgressSchema.safeParse({
        status: 'active',
        ...progressBase,
        cases: [{ ...progressCase, variant: ' high ' }],
      })
    ).toMatchObject({ success: true, data: { cases: [{ variant: 'high' }] } });
    expect(
      PaidBenchmarkProgressSchema.safeParse({
        status: 'active',
        ...progressBase,
        cases: [{ ...progressCase, variant: '   ' }],
      }).success
    ).toBe(false);
    expect(
      PaidBenchmarkAdminCaseSchema.safeParse({ ...adminCase, variant: ' high ' })
    ).toMatchObject({ success: true, data: { variant: 'high' } });
    expect(PaidBenchmarkAdminCaseSchema.safeParse({ ...adminCase, variant: '   ' }).success).toBe(
      false
    );
  });

  it('accepts null variants for default-keyed cases', () => {
    expect(PaidBenchmarkAdminCaseSchema.safeParse({ ...adminCase, variant: null }).success).toBe(
      true
    );
  });
});

describe('paid benchmark admin list query contract', () => {
  it('defaults router and statuses when omitted', () => {
    expect(PaidBenchmarkAdminListQuerySchema.parse({})).toEqual({
      router: DEFAULT_AUTO_ROUTER,
      status: [],
    });
  });

  it('trims comma-separated statuses and rejects whitespace-only and unknown values', () => {
    expect(
      PaidBenchmarkAdminListQuerySchema.parse({ status: ' active , paused ,,' }).status
    ).toEqual(['active', 'paused']);
    expect(PaidBenchmarkAdminListQuerySchema.parse({ status: ' , ' }).status).toEqual([]);
    expect(PaidBenchmarkAdminListQuerySchema.safeParse({ status: 'active,unknown' }).success).toBe(
      false
    );
  });

  it('rejects empty cursor strings', () => {
    expect(PaidBenchmarkAdminListQuerySchema.safeParse({ cursor: '' }).success).toBe(false);
    expect(PaidBenchmarkAdminListQuerySchema.parse({ cursor: 'next' }).cursor).toBe('next');
  });

  it('coerces limit and enforces bounds', () => {
    expect(PaidBenchmarkAdminListQuerySchema.parse({ limit: '25' }).limit).toBe(25);
    expect(PaidBenchmarkAdminListQuerySchema.safeParse({ limit: '0' }).success).toBe(false);
    expect(PaidBenchmarkAdminListQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
    expect(PaidBenchmarkAdminListQuerySchema.safeParse({ limit: '2.5' }).success).toBe(false);
  });

  it('rejects invalid routers', () => {
    expect(PaidBenchmarkAdminListQuerySchema.safeParse({ router: 'unknown' }).success).toBe(false);
  });
});
