import { describe, expect, it, jest } from '@jest/globals';
import { getSandboxAllocationRequest } from '@kilocode/worker-utils/sandbox-allocation';
import {
  computePolicyLabel,
  computePriceNote,
  formatBuildComputePrice,
  formatComputePrice,
  formatComputeRatePresentation,
  formatHourlyRate,
  kiloContainersInstance,
  resolveComputeRatePresentation,
  type ComputeRatePresentation,
} from './compute-price';

describe('compute price formatting', () => {
  it('formats hourly rates and compute prices', () => {
    expect(formatHourlyRate(0.18)).toBe('$0.18/hr');
    expect(formatHourlyRate(12.346)).toBe('$12.35/hr');
    expect(formatHourlyRate(1234.5)).toBe('$1,234.50/hr');
    expect(formatComputePrice(0.18)).toBe('~$0.18/hr');
    expect(formatComputePrice(0.001)).toBe('<$0.01/hr');
    expect(formatComputePrice(0.01)).toBe('~$0.01/hr');
    expect(formatComputePrice(null)).toBe('Price unavailable');
    expect(formatComputePrice(undefined)).toBe('Price unavailable');
    expect(formatComputePrice(0)).toBe('Price unavailable');
    expect(formatComputePrice(-1)).toBe('Price unavailable');
    expect(formatComputePrice(Number.NaN)).toBe('Price unavailable');
    expect(formatComputePrice(Number.POSITIVE_INFINITY)).toBe('Price unavailable');
  });

  it('reuses the module-level formatter across repeated calls', () => {
    const numberFormatSpy = jest.spyOn(Intl, 'NumberFormat');
    try {
      for (let i = 1; i <= 100; i++) {
        formatHourlyRate(i / 100);
        formatComputePrice(i / 100);
      }
      expect(numberFormatSpy).not.toHaveBeenCalled();
    } finally {
      numberFormatSpy.mockRestore();
    }
  });
});

describe('kiloContainersInstance', () => {
  it('returns the instance of a Kilo-hosted container only', () => {
    expect(
      kiloContainersInstance(getSandboxAllocationRequest('cloudflare-containers-standard-4'))
    ).toBe('standard-4');
    expect(kiloContainersInstance(getSandboxAllocationRequest('vercel-small'))).toBeNull();
    expect(kiloContainersInstance(undefined)).toBeNull();
  });
});

const rate = { hourlyUsd: 0.18, available: true };

describe('computePriceNote', () => {
  it('labels a shadow-mode price as upcoming', () => {
    expect(computePriceNote('shadow', rate)).toEqual({
      label: 'Upcoming compute price',
      price: '~$0.18/hr',
    });
  });

  it('labels a charged price as the compute price', () => {
    expect(computePriceNote('paid', rate)).toEqual({ label: 'Compute price', price: '~$0.18/hr' });
  });

  it.each([
    ['the billing mode is unknown', undefined, rate],
    ['the rate is unknown', 'shadow', undefined],
    ['the SKU accepts no new usage', 'shadow', { hourlyUsd: 0.18, available: false }],
    ['the SKU has no price', 'paid', { hourlyUsd: null, available: true }],
    ['the price is zero', 'paid', { hourlyUsd: 0, available: true }],
  ] as const)('shows nothing when %s', (_case, billingMode, candidate) => {
    expect(computePriceNote(billingMode, candidate)).toBeNull();
  });
});

it('distinguishes included, rollout and unavailable compute', () => {
  expect(computePolicyLabel({ policy: 'exempt', admitted: true })).toBe('Included');
  expect(computePolicyLabel({ policy: 'shadow', admitted: true })).toBe('No charge (rollout)');
  expect(computePolicyLabel({ policy: 'shadow', admitted: false })).toBe('Unavailable');
  expect(computePolicyLabel({ policy: 'charged', admitted: true })).toBeUndefined();
});

describe('resolveComputeRatePresentation', () => {
  const charged = { policy: 'charged', billingMode: 'paid' } as const;

  it('gives policy labels precedence over rate availability', () => {
    expect(resolveComputeRatePresentation({ policy: 'exempt', admitted: true }, undefined)).toEqual(
      { kind: 'policy', label: 'Included' }
    );
    expect(
      resolveComputeRatePresentation(
        { policy: 'shadow', admitted: true, billingMode: 'shadow' },
        { hourlyUsd: 0.18, available: false }
      )
    ).toEqual({ kind: 'policy', label: 'No charge (rollout)' });
    expect(
      resolveComputeRatePresentation(
        { policy: 'shadow', admitted: false, billingMode: 'shadow' },
        rate
      )
    ).toEqual({ kind: 'policy', label: 'Unavailable' });
  });

  it('labels an omitted-policy shadow mode as upcoming and paid pricing as a current price', () => {
    const shadow = resolveComputeRatePresentation({ billingMode: 'shadow' }, rate);
    const paid = resolveComputeRatePresentation(charged, rate);
    expect(shadow).toEqual({
      kind: 'price',
      billingMode: 'shadow',
      label: 'Upcoming compute price',
      price: '~$0.18/hr',
    });
    expect(paid).toEqual({
      kind: 'price',
      billingMode: 'paid',
      label: 'Compute price',
      price: '~$0.18/hr',
    });
    expect(formatComputeRatePresentation(shadow)).toBe('Upcoming compute price: ~$0.18/hr');
    expect(formatComputeRatePresentation(paid)).toBe('~$0.18/hr');
  });

  it.each([
    ['the rate is missing', undefined],
    ['the SKU accepts no new usage', { hourlyUsd: 0.18, available: false }],
    ['the SKU has no price', { hourlyUsd: null, available: true }],
    ['the price is zero', { hourlyUsd: 0, available: true }],
    ['the price is not finite', { hourlyUsd: Number.NaN, available: true }],
  ] as const)('reports unavailable pricing when %s', (_case, candidate) => {
    expect(resolveComputeRatePresentation(charged, candidate)).toEqual({ kind: 'unavailable' });
    expect(formatComputeRatePresentation(resolveComputeRatePresentation(charged, candidate))).toBe(
      'Price unavailable'
    );
  });

  it('stays pending while the policy status or billing mode is unknown', () => {
    expect(resolveComputeRatePresentation(undefined, rate)).toEqual({ kind: 'pending' });
    expect(resolveComputeRatePresentation({ policy: 'charged', admitted: true }, rate)).toEqual({
      kind: 'pending',
    });
    expect(formatComputeRatePresentation(resolveComputeRatePresentation(undefined, rate))).toBe(
      undefined
    );
  });
});

describe('formatBuildComputePrice', () => {
  const price = (billingMode: 'paid' | 'shadow', hourly: string): ComputeRatePresentation => ({
    kind: 'price',
    billingMode,
    label: billingMode === 'shadow' ? 'Upcoming compute price' : 'Compute price',
    price: hourly,
  });
  const policy = (label: string): ComputeRatePresentation => ({ kind: 'policy', label });

  it('names an upcoming price once ahead of both build rates', () => {
    expect(
      formatBuildComputePrice(price('shadow', '~$0.18/hr'), price('shadow', '~$0.36/hr'))
    ).toBe(
      'Upcoming compute price: ~$0.18/hr without setup commands, ~$0.36/hr with setup commands'
    );
    expect(
      formatBuildComputePrice(price('shadow', '~$0.18/hr'), price('shadow', '~$0.18/hr'))
    ).toBe('Upcoming compute price: ~$0.18/hr');
  });

  it('keeps paid rates and shared policy labels unlabelled', () => {
    expect(formatBuildComputePrice(price('paid', '~$0.18/hr'), price('paid', '~$0.36/hr'))).toBe(
      '~$0.18/hr without setup commands, ~$0.36/hr with setup commands'
    );
    expect(formatBuildComputePrice(policy('Included'), policy('Included'))).toBe('Included');
    expect(formatBuildComputePrice(policy('Included'), undefined)).toBeUndefined();
  });

  it('keeps the upcoming label when only one build rate has a price', () => {
    expect(formatBuildComputePrice(price('shadow', '~$0.18/hr'), { kind: 'unavailable' })).toBe(
      'Upcoming compute price: ~$0.18/hr without setup commands, Price unavailable with setup commands'
    );
    expect(formatBuildComputePrice({ kind: 'unavailable' }, price('shadow', '~$0.36/hr'))).toBe(
      'Price unavailable without setup commands, Upcoming compute price: ~$0.36/hr with setup commands'
    );
  });
});
