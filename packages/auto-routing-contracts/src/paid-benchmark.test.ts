import { describe, expect, it } from 'vitest';
import {
  PaidBenchmarkAdminCaseSchema,
  PaidBenchmarkAdminRequestSchema,
  PaidBenchmarkAdminRequestStatusSchema,
  PaidBenchmarkCaseStatusSchema,
  PaidBenchmarkPauseReasonSchema,
  PaidBenchmarkProgressSchema,
  PaidBenchmarkRequestStatusSchema,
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
