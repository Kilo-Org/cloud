import { describe, expect, it } from 'vitest';

import {
  computeChargesMicrodollars,
  computeHourlyUsdFromCentsPerSecond,
  isCloudAgentSessionId,
  resolveComputeRatePresentation,
  sandboxComputeInstance,
  sessionTotalMicrodollars,
} from './session-compute-total';

const CLOUD_SESSION_ID = 'workspace_5c1a3f0e-2b7d-4c9a-8f6e-1d2b3c4d5e6f';

describe('isCloudAgentSessionId', () => {
  it('accepts a Cloud Agent id', () => {
    expect(isCloudAgentSessionId(CLOUD_SESSION_ID)).toBe(true);
  });

  it('rejects a session id the compute routers refuse', () => {
    expect(isCloudAgentSessionId('agent_5c1a3f0e-2b7d-4c9a-8f6e-1d2b3c4d5e6f')).toBe(false);
    expect(isCloudAgentSessionId('ses_123')).toBe(false);
    expect(isCloudAgentSessionId('')).toBe(false);
    expect(isCloudAgentSessionId(null)).toBe(false);
    expect(isCloudAgentSessionId(undefined)).toBe(false);
  });
});

describe('computeChargesMicrodollars', () => {
  it('returns the recorded amount', () => {
    expect(computeChargesMicrodollars({ amountMicrodollars: 4250 })).toBe(4250);
  });

  it('keeps zero as a recorded amount', () => {
    expect(computeChargesMicrodollars({ amountMicrodollars: 0 })).toBe(0);
  });

  it('reports nothing for an unsettled or malformed read', () => {
    expect(computeChargesMicrodollars(undefined)).toBeNull();
    expect(computeChargesMicrodollars({ amountMicrodollars: Number.NaN })).toBeNull();
  });
});

describe('sessionTotalMicrodollars', () => {
  it('adds model and compute cost', () => {
    expect(sessionTotalMicrodollars(31_200, 4_500)).toBe(35_700);
  });

  it('keeps the model cost when compute is unknown', () => {
    expect(sessionTotalMicrodollars(31_200, null)).toBe(31_200);
  });

  it('keeps the compute cost when the model cost is unknown', () => {
    expect(sessionTotalMicrodollars(null, 4_500)).toBe(4_500);
  });

  it('paints no total when neither is known', () => {
    expect(sessionTotalMicrodollars(null, null)).toBeNull();
  });
});

describe('sandboxComputeInstance', () => {
  it.each([
    ['containers-standard-3', 'standard-3'],
    ['containers-standard-4', 'standard-4'],
  ] as const)('maps the observed %s sandbox to %s', (sandboxType, expected) => {
    expect(
      sandboxComputeInstance({
        provider: 'Cloudflare Containers',
        runtime: { sandboxType },
      })
    ).toBe(expected);
  });

  it.each(['Vercel', 'Cloudflare', 'AWS', 'Unknown'])('does not price a %s sandbox', provider => {
    expect(
      sandboxComputeInstance({
        provider,
        runtime: { sandboxType: 'containers-standard-3' },
      })
    ).toBeNull();
  });

  it.each([
    undefined,
    null,
    {},
    { provider: 'Cloudflare Containers' },
    { provider: 'Cloudflare Containers', runtime: null },
    { provider: 'Cloudflare Containers', runtime: { sandboxType: 'unknown' } },
    { provider: 'Cloudflare Containers', runtime: { sandboxType: 'shared' } },
  ])('does not price an unobserved or unsupported snapshot: %j', snapshot => {
    expect(sandboxComputeInstance(snapshot)).toBeNull();
  });
});

describe('resolveComputeRatePresentation', () => {
  const paidRate = { available: true, hourlyUsd: 12 };

  it('stays pending while the policy or billing mode is missing', () => {
    expect(resolveComputeRatePresentation(undefined, paidRate)).toEqual({ kind: 'pending' });
    expect(resolveComputeRatePresentation({}, paidRate)).toEqual({ kind: 'pending' });
  });

  it('shows policy labels ahead of missing or unavailable rates', () => {
    expect(
      resolveComputeRatePresentation({ policy: 'exempt', billingMode: 'paid' }, undefined)
    ).toEqual({ kind: 'policy', labelKey: 'cloudAgent.compute.included' });
    expect(
      resolveComputeRatePresentation(
        { policy: 'shadow', admitted: true, billingMode: 'shadow' },
        undefined
      )
    ).toEqual({ kind: 'policy', labelKey: 'cloudAgent.compute.noChargeRollout' });
    expect(
      resolveComputeRatePresentation(
        { policy: 'shadow', admitted: false, billingMode: 'shadow' },
        { available: false, hourlyUsd: 12 }
      )
    ).toEqual({ kind: 'policy', labelKey: 'agentChat.modelSelector.unavailable' });
  });

  it('keeps a missing rate pending when there is no policy label', () => {
    expect(
      resolveComputeRatePresentation({ policy: 'charged', billingMode: 'paid' }, undefined)
    ).toEqual({ kind: 'pending' });
  });

  it.each([
    { available: false, hourlyUsd: 12 },
    { available: true, hourlyUsd: 0 },
    { available: true, hourlyUsd: -1 },
    { available: true, hourlyUsd: Number.NaN },
    { available: true, hourlyUsd: Number.POSITIVE_INFINITY },
    { available: true, hourlyUsd: null },
  ])('never returns a numeric price for an unavailable rate: %j', rate => {
    expect(resolveComputeRatePresentation({ billingMode: 'paid' }, rate)).toEqual({
      kind: 'unavailable',
    });
  });

  it('labels a shadow-mode rate as upcoming and keeps a paid rate unlabeled', () => {
    expect(resolveComputeRatePresentation({ billingMode: 'shadow' }, paidRate)).toEqual({
      kind: 'price',
      billingMode: 'shadow',
      hourlyUsd: 12,
    });
    expect(resolveComputeRatePresentation({ billingMode: 'paid' }, paidRate)).toEqual({
      kind: 'price',
      billingMode: 'paid',
      hourlyUsd: 12,
    });
  });
});

describe('computeHourlyUsdFromCentsPerSecond', () => {
  it('converts cents per second to dollars per hour', () => {
    // $0.60 for a five-minute run is $7.20/hour.
    expect(computeHourlyUsdFromCentsPerSecond(0.2)).toBeCloseTo(7.2, 10);
  });

  it('agrees with the catalogue rate the sheet prints', () => {
    // The server multiplies the same column by 36 for its hourly catalogue.
    expect(computeHourlyUsdFromCentsPerSecond(0.001)).toBeCloseTo(0.036, 10);
  });
});
