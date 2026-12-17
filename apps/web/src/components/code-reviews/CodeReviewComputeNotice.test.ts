import { describe, expect, it } from '@jest/globals';
import { getSandboxAllocationRequest } from '@kilocode/worker-utils/sandbox-allocation';
import { reviewComputeNoticeKind } from './CodeReviewComputeNotice';

const UNAVAILABLE_REASON = 'Connect AWS BYOC in Cloud Agent settings to use AWS compute';
const KILO_HOSTED_REASON =
  'Kilo-hosted container sizes are not available for code reviews. Choose Kilo default or a BYOC allocation.';

const capabilities = {
  enabled: true,
  options: [
    {
      allocation: getSandboxAllocationRequest('cloudflare-containers-standard-3'),
      unavailableReason: KILO_HOSTED_REASON,
    },
    { allocation: getSandboxAllocationRequest('aws-ec2-8g') },
    {
      allocation: getSandboxAllocationRequest('aws-ec2-4g'),
      unavailableReason: UNAVAILABLE_REASON,
    },
  ],
};

describe('reviewComputeNoticeKind', () => {
  it('describes the Kilo default when no allocation is chosen', () => {
    expect(reviewComputeNoticeKind(null, capabilities)).toEqual({ kind: 'default' });
  });

  it('labels the default fallback for a Kilo-hosted container size', () => {
    expect(reviewComputeNoticeKind('cloudflare-containers-standard-3', capabilities)).toEqual({
      kind: 'fallback',
      reason: KILO_HOSTED_REASON,
    });
  });

  it.each(['aws-ec2-8g'] as const)(
    'describes an offered provider-billed allocation: %s',
    allocation => {
      expect(reviewComputeNoticeKind(allocation, capabilities)).toEqual({
        kind: 'byoc',
        label: expect.stringContaining('AWS'),
      });
    }
  );

  it('labels the default fallback with the offer reason when a saved allocation is unavailable', () => {
    expect(reviewComputeNoticeKind('aws-ec2-4g', capabilities)).toEqual({
      kind: 'fallback',
      reason: UNAVAILABLE_REASON,
    });
  });

  it.each(['aws-ec2-16g', 'vercel-large'])(
    'labels the default fallback when the allocation left the offers: %s',
    allocation => {
      expect(reviewComputeNoticeKind(allocation, capabilities)).toEqual({ kind: 'fallback' });
    }
  );

  it('waits for the offers before describing a chosen allocation', () => {
    expect(reviewComputeNoticeKind('aws-ec2-4g', undefined)).toBeUndefined();
  });
});
