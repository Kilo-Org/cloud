import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

import type * as RestrictedCouponAudit from './restricted-coupon-audit';
import type * as RestrictedCouponAuditScript from '../../scripts/service-fees/restricted-coupon-audit';

const mockAudit = jest.fn<typeof RestrictedCouponAudit.auditRestrictedCoupons>();

// `jest.mock` from `@jest/globals` is not hoisted here, so the mock is registered first and the
// script is imported only afterwards; it then never calls the real audit.
jest.doMock('@/lib/service-fees/restricted-coupon-audit', () => ({
  ...jest.requireActual<typeof RestrictedCouponAudit>('@/lib/service-fees/restricted-coupon-audit'),
  auditRestrictedCoupons: mockAudit,
}));

let run: typeof RestrictedCouponAuditScript.run;

beforeAll(async () => {
  ({ run } = await import('../../scripts/service-fees/restricted-coupon-audit'));
});

function auditReport(
  findings: RestrictedCouponAudit.RestrictedCouponFinding[]
): RestrictedCouponAudit.RestrictedCouponAuditReport {
  return {
    generatedAtIso: '2026-12-15T00:00:00.000Z',
    couponReviewed: 2,
    feeBearingProductCount: 2,
    findings,
    alert: null,
  };
}

describe('run', () => {
  beforeEach(() => {
    mockAudit.mockReset();
    process.exitCode = undefined;
  });

  test('reports exit code 1 when a restricted fee-bearing coupon is found', async () => {
    mockAudit.mockResolvedValue(
      auditReport([
        {
          couponId: 'co_restricted',
          valid: true,
          intersectingProductIds: ['prod_kilo_pass'],
          appliesToProductCount: 1,
        },
      ])
    );

    await expect(run('--no-alert')).resolves.toEqual({ exitCode: 1 });
    expect(process.exitCode).toBeUndefined();
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({ sendAlert: undefined, capture: undefined })
    );
  });

  test('resolves nothing when no restricted fee-bearing coupon is found', async () => {
    mockAudit.mockResolvedValue(auditReport([]));

    await expect(run('--no-alert')).resolves.toBeUndefined();
    expect(process.exitCode).toBeUndefined();
  });
});
