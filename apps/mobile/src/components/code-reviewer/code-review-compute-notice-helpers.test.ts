/* eslint-disable max-lines -- one cohesive suite for the compute notice kind, rate plan and state resolution */
import { describe, expect, it } from 'vitest';

import {
  resolveCodeReviewComputeNoticeState,
  reviewComputeNoticeKind,
  reviewComputeRatePlan,
} from './code-review-compute-notice-helpers';

type Capabilities = NonNullable<Parameters<typeof reviewComputeNoticeKind>[1]>;
type AllocationRequest = Capabilities['options'][number]['allocation'];
type ResolveInput = Parameters<typeof resolveCodeReviewComputeNoticeState>[0];
type Rate = NonNullable<ResolveInput['rate']>;

const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';
const UNAVAILABLE_REASON = 'Connect AWS BYOC in Cloud Agent settings to use AWS compute';
const KILO_HOSTED_REASON =
  'Kilo-hosted container sizes are not available for code reviews. Choose Kilo default or a BYOC allocation.';
const REPOSITORY_REASON = 'AWS is not enabled for this repository';

const KILO_HOSTED: AllocationRequest = {
  provider: { id: 'cloudflare-containers', account: 'kilo' },
  instanceType: 'standard-3',
};
const AWS_8G: AllocationRequest = {
  provider: { id: 'aws-ec2', account: 'byoc' },
  instanceType: 'm7i.large',
};
const AWS_4G: AllocationRequest = {
  provider: { id: 'aws-ec2', account: 'byoc' },
  instanceType: 'c7i.large',
};

const CAPABILITIES: Capabilities = {
  enabled: true,
  options: [
    { allocation: KILO_HOSTED, unavailableReason: KILO_HOSTED_REASON },
    { allocation: AWS_8G },
    { allocation: AWS_4G, unavailableReason: UNAVAILABLE_REASON },
  ],
};

const PAID_RATE: Rate = {
  enabled: true,
  hourlyUsd: 0.5,
  policy: 'charged',
  admitted: true,
  placement: 'dedicated',
};

function resolveState(overrides: Partial<ResolveInput> = {}) {
  return resolveCodeReviewComputeNoticeState({
    organizationId: ORGANIZATION_ID,
    allocation: null,
    kind: { kind: 'default' },
    offers: { isPending: false, isError: false },
    rate: PAID_RATE,
    rateError: false,
    ...overrides,
  });
}

describe('reviewComputeNoticeKind', () => {
  it('describes the Kilo default when no allocation is chosen', () => {
    expect(reviewComputeNoticeKind(null, CAPABILITIES)).toEqual({ kind: 'default' });
  });

  it('labels the default fallback when selection is disabled', () => {
    expect(reviewComputeNoticeKind('aws-ec2-8g', { enabled: false, options: [] })).toEqual({
      kind: 'fallback',
      reason: { kind: 'selection-disabled' },
    });
  });

  it('labels the default fallback for a Kilo-hosted container size without an offer reason', () => {
    expect(
      reviewComputeNoticeKind('cloudflare-containers-standard-3', {
        enabled: true,
        options: [{ allocation: KILO_HOSTED }],
      })
    ).toEqual({ kind: 'fallback', reason: { kind: 'kilo-hosted' } });
  });

  it('reports ineligible offers by their canonical reason before any server reason', () => {
    const capabilities: Capabilities = {
      enabled: true,
      options: [
        { allocation: KILO_HOSTED, unavailableReason: KILO_HOSTED_REASON },
        {
          allocation: {
            provider: { id: 'vercel', account: 'byoc' },
            instanceType: 'large',
          } as unknown as AllocationRequest,
          unavailableReason: UNAVAILABLE_REASON,
        },
      ],
    };

    expect(reviewComputeNoticeKind('cloudflare-containers-standard-3', capabilities)).toEqual({
      kind: 'fallback',
      reason: { kind: 'kilo-hosted' },
    });
    expect(reviewComputeNoticeKind('vercel-large', capabilities)).toEqual({
      kind: 'fallback',
      reason: { kind: 'unsupported-provider' },
    });
  });

  it('prefers the offer unavailability reason over the repository reason', () => {
    const capabilities: Capabilities = {
      enabled: true,
      options: [
        {
          allocation: AWS_8G,
          unavailableReason: UNAVAILABLE_REASON,
          repositoryUnavailableReason: REPOSITORY_REASON,
        },
        { allocation: AWS_4G, repositoryUnavailableReason: REPOSITORY_REASON },
      ],
    };

    expect(reviewComputeNoticeKind('aws-ec2-8g', capabilities)).toEqual({
      kind: 'fallback',
      reason: { kind: 'offer', message: UNAVAILABLE_REASON },
    });
    expect(reviewComputeNoticeKind('aws-ec2-4g', capabilities)).toEqual({
      kind: 'fallback',
      reason: { kind: 'offer', message: REPOSITORY_REASON },
    });
  });

  it('describes an offered provider-billed allocation with its provider and capacity', () => {
    expect(reviewComputeNoticeKind('aws-ec2-8g', CAPABILITIES)).toEqual({
      kind: 'byoc',
      label: 'AWS EC2 · 2 vCPU · 8 GiB',
    });
  });

  it('labels the default fallback when a saved allocation is unavailable or left the offers', () => {
    expect(reviewComputeNoticeKind('aws-ec2-4g', CAPABILITIES)).toEqual({
      kind: 'fallback',
      reason: { kind: 'offer', message: UNAVAILABLE_REASON },
    });
    expect(reviewComputeNoticeKind('aws-ec2-16g', CAPABILITIES)).toEqual({ kind: 'fallback' });
  });

  it('waits for the offers before describing a chosen allocation', () => {
    expect(reviewComputeNoticeKind('aws-ec2-8g', undefined)).toBeUndefined();
  });
});

describe('reviewComputeRatePlan', () => {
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

  it('keeps only the allocation query active for offered BYOC compute', () => {
    expect(
      reviewComputeRatePlan({
        organizationId: ORGANIZATION_ID,
        allocation: 'aws-ec2-8g',
        kind: { kind: 'byoc', label: 'AWS EC2 · 2 vCPU · 8 GiB' },
      })
    ).toEqual({
      defaultEnabled: false,
      allocationEnabled: true,
      active: 'allocation',
      allocation: 'aws-ec2-8g',
    });
  });

  it('keeps only the default query active for fallbacks', () => {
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
  });

  it('schedules only the default query when no allocation is chosen', () => {
    expect(
      reviewComputeRatePlan({
        organizationId: ORGANIZATION_ID,
        allocation: null,
        kind: { kind: 'default' },
      })
    ).toEqual({
      defaultEnabled: true,
      allocationEnabled: false,
      active: 'default',
    });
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
    ).toEqual({
      defaultEnabled: true,
      allocationEnabled: false,
      active: undefined,
    });
  });
});

describe('resolveCodeReviewComputeNoticeState', () => {
  it('returns null while the active rate is pending or disabled', () => {
    expect(resolveState({ rate: undefined })).toBeNull();
    expect(resolveState({ rate: { enabled: false, hourlyUsd: null } })).toBeNull();
  });

  it('describes paid compute and its hourly rate', () => {
    expect(resolveState()).toEqual({ kind: 'paid', hourlyUsd: 0.5 });
    expect(resolveState({ rate: { enabled: true, hourlyUsd: null } })).toEqual({
      kind: 'paid',
      hourlyUsd: null,
    });
  });

  it('describes policy status even when compute billing is not enabled', () => {
    expect(
      resolveState({
        rate: { enabled: false, hourlyUsd: null, policy: 'exempt', admitted: true },
      })
    ).toEqual({ kind: 'policy', policy: 'included' });
    expect(
      resolveState({
        rate: { enabled: false, hourlyUsd: null, policy: 'shadow', admitted: true },
      })
    ).toEqual({ kind: 'policy', policy: 'rollout' });
    expect(
      resolveState({
        rate: { enabled: false, hourlyUsd: null, policy: 'shadow', admitted: false },
      })
    ).toEqual({ kind: 'policy', policy: 'unavailable' });
  });

  it('renders nothing for a saved allocation without an organization', () => {
    expect(
      resolveState({
        organizationId: undefined,
        allocation: 'aws-ec2-8g',
        kind: undefined,
      })
    ).toBeNull();
  });

  it('renders nothing while a saved allocation has pending or errored offers', () => {
    expect(
      resolveState({
        allocation: 'aws-ec2-8g',
        kind: { kind: 'byoc', label: 'AWS EC2 · 2 vCPU · 8 GiB' },
        offers: { isPending: true, isError: false },
      })
    ).toBeNull();
    expect(
      resolveState({
        allocation: 'aws-ec2-8g',
        kind: { kind: 'byoc', label: 'AWS EC2 · 2 vCPU · 8 GiB' },
        offers: { isPending: false, isError: true },
      })
    ).toBeNull();
  });

  it('describes offered BYOC compute and fallback when its placement is dedicated', () => {
    expect(
      resolveState({
        allocation: 'aws-ec2-8g',
        kind: { kind: 'byoc', label: 'AWS EC2 · 2 vCPU · 8 GiB' },
        rate: {
          enabled: false,
          hourlyUsd: null,
          policy: 'exempt',
          admitted: true,
          placement: 'byoc',
        },
      })
    ).toEqual({ kind: 'byoc', label: 'AWS EC2 · 2 vCPU · 8 GiB' });

    expect(
      resolveState({
        allocation: 'aws-ec2-8g',
        kind: { kind: 'byoc', label: 'AWS EC2 · 2 vCPU · 8 GiB' },
        rate: {
          enabled: false,
          hourlyUsd: null,
          policy: 'exempt',
          admitted: true,
          placement: 'dedicated',
        },
      })
    ).toEqual({
      kind: 'fallback',
      rate: { policy: 'included', hourlyUsd: null },
    });
  });

  it('describes offered BYOC compute when the rate omits its placement', () => {
    expect(
      resolveState({
        allocation: 'aws-ec2-8g',
        kind: { kind: 'byoc', label: 'AWS EC2 · 2 vCPU · 8 GiB' },
        rate: { enabled: true, hourlyUsd: 0.5, policy: 'charged', admitted: true },
      })
    ).toEqual({ kind: 'byoc', label: 'AWS EC2 · 2 vCPU · 8 GiB' });
    expect(
      resolveState({
        allocation: 'aws-ec2-8g',
        kind: { kind: 'byoc', label: 'AWS EC2 · 2 vCPU · 8 GiB' },
        rate: { enabled: false, hourlyUsd: null, policy: 'exempt', admitted: true },
      })
    ).toEqual({ kind: 'byoc', label: 'AWS EC2 · 2 vCPU · 8 GiB' });
  });

  it('omits the rate on fallbacks when compute billing is disabled without a policy', () => {
    expect(
      resolveState({
        allocation: 'aws-ec2-4g',
        kind: { kind: 'fallback' },
        rate: { enabled: false, hourlyUsd: null },
      })
    ).toEqual({ kind: 'fallback' });
    expect(
      resolveState({
        allocation: 'aws-ec2-4g',
        kind: { kind: 'fallback' },
        rate: { enabled: false, hourlyUsd: 1.25 },
      })
    ).toEqual({ kind: 'fallback' });
  });

  it('describes fallbacks with their reason and default rate', () => {
    expect(
      resolveState({
        allocation: 'aws-ec2-4g',
        kind: { kind: 'fallback', reason: { kind: 'offer', message: UNAVAILABLE_REASON } },
      })
    ).toEqual({
      kind: 'fallback',
      reason: { kind: 'offer', message: UNAVAILABLE_REASON },
      rate: { hourlyUsd: 0.5 },
    });
    expect(
      resolveState({
        allocation: 'aws-ec2-16g',
        kind: { kind: 'fallback' },
        rate: undefined,
      })
    ).toEqual({ kind: 'fallback' });
  });

  it('describes a pricing failure with the retry state', () => {
    expect(resolveState({ rateError: true })).toEqual({ kind: 'error' });
    expect(
      resolveState({
        allocation: 'aws-ec2-4g',
        kind: { kind: 'fallback' },
        rateError: true,
      })
    ).toEqual({ kind: 'error' });
  });

  it('renders nothing for an offered allocation whose rate has not settled', () => {
    expect(
      resolveState({
        allocation: 'aws-ec2-8g',
        kind: { kind: 'byoc', label: 'AWS EC2 · 2 vCPU · 8 GiB' },
        rate: undefined,
      })
    ).toBeNull();
  });
});
