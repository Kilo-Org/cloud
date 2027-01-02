import { describe, expect, it } from 'vitest';

import {
  reviewComputeNoticeKind,
  reviewComputePolicy,
  reviewComputeRatePlan,
} from './review-compute';

const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';
const AWS_8G = {
  allocation: {
    provider: { id: 'aws-ec2', account: 'byoc' },
    instanceType: 'm7i.large',
  },
} as const;

describe('reviewComputeNoticeKind', () => {
  it('delegates reason derivation while resolving labels through shared presentation', () => {
    expect(
      reviewComputeNoticeKind({
        allocation: 'aws-ec2-8g',
        capabilities: { enabled: true, options: [AWS_8G] },
        selectionDisabledReason: 'disabled',
        optionReason: () => undefined,
      })
    ).toEqual({ kind: 'byoc', label: 'AWS EC2 · 2 vCPU · 8 GiB' });

    expect(
      reviewComputeNoticeKind({
        allocation: 'aws-ec2-8g',
        capabilities: { enabled: true, options: [AWS_8G] },
        selectionDisabledReason: 'disabled',
        optionReason: () => 'unavailable',
      })
    ).toEqual({ kind: 'fallback', reason: 'unavailable' });

    expect(
      reviewComputeNoticeKind({
        allocation: 'aws-8g',
        capabilities: { enabled: false, options: [] },
        selectionDisabledReason: 'disabled',
        optionReason: () => undefined,
      })
    ).toEqual({ kind: 'fallback', reason: 'disabled' });
  });

  it('keeps the legacy descriptor label for a retired known allocation', () => {
    expect(
      reviewComputeNoticeKind({
        allocation: 'isolated-standard',
        capabilities: {
          enabled: true,
          options: [
            {
              allocation: {
                provider: { id: 'cloudflare', account: 'kilo' },
                instanceType: 'isolated-standard',
              },
            },
          ],
        },
        selectionDisabledReason: 'disabled',
        optionReason: () => undefined,
      })
    ).toEqual({ kind: 'byoc', label: 'Cloudflare · Large' });
  });
});

describe('reviewComputeRatePlan', () => {
  it('keeps only the allocation query active for offered BYOC compute', () => {
    expect(
      reviewComputeRatePlan({
        organizationId: ORGANIZATION_ID,
        allocation: 'aws-ec2-8g',
        kind: { kind: 'byoc' },
      })
    ).toEqual({
      defaultEnabled: false,
      allocationEnabled: true,
      active: 'allocation',
      allocation: 'aws-ec2-8g',
    });
  });

  it('schedules both candidate rate queries while offers load', () => {
    expect(
      reviewComputeRatePlan({
        organizationId: ORGANIZATION_ID,
        allocation: 'aws-ec2-8g',
        kind: undefined,
      })
    ).toEqual({
      defaultEnabled: true,
      allocationEnabled: true,
      active: undefined,
      allocation: 'aws-ec2-8g',
    });
  });

  it('keeps only the default query active for fallbacks and the Kilo default', () => {
    expect(
      reviewComputeRatePlan({
        organizationId: ORGANIZATION_ID,
        allocation: 'aws-ec2-4g',
        kind: { kind: 'fallback' },
      })
    ).toEqual({
      defaultEnabled: true,
      allocationEnabled: false,
      active: 'default',
      allocation: 'aws-ec2-4g',
    });
    expect(
      reviewComputeRatePlan({
        organizationId: ORGANIZATION_ID,
        allocation: null,
        kind: { kind: 'default' },
      })
    ).toEqual({ defaultEnabled: true, allocationEnabled: false, active: 'default' });
  });

  it('schedules nothing for a saved allocation without an organization', () => {
    expect(
      reviewComputeRatePlan({
        organizationId: undefined,
        allocation: 'aws-ec2-8g',
        kind: undefined,
      })
    ).toEqual({
      defaultEnabled: false,
      allocationEnabled: false,
      active: undefined,
      allocation: 'aws-ec2-8g',
    });
  });

  it('does not schedule an allocation query for an unrecognized allocation', () => {
    expect(
      reviewComputeRatePlan({
        organizationId: ORGANIZATION_ID,
        allocation: 'not-an-allocation',
        kind: undefined,
      })
    ).toEqual({ defaultEnabled: true, allocationEnabled: false, active: undefined });
  });
});

describe('reviewComputePolicy', () => {
  it('classifies exempt and shadow admission states', () => {
    expect(reviewComputePolicy({ policy: 'exempt' })).toBe('included');
    expect(reviewComputePolicy({ policy: 'shadow', admitted: true })).toBe('rollout');
    expect(reviewComputePolicy({ policy: 'shadow', admitted: false })).toBe('unavailable');
    expect(reviewComputePolicy({ policy: 'shadow' })).toBe('unavailable');
    expect(reviewComputePolicy({ policy: 'charged', admitted: true })).toBeUndefined();
  });
});
