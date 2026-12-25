import { describe, expect, it } from '@jest/globals';
import { getSandboxAllocationRequest } from '@kilocode/worker-utils/sandbox-allocation';
import {
  computePolicyLabel,
  computePriceNote,
  kiloContainersInstance,
  resolveComputePrice,
} from './compute-price';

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

describe('resolveComputePrice', () => {
  it('prefers explicit policy labels over rates', () => {
    expect(resolveComputePrice({ policy: 'exempt' }, rate)).toEqual({
      kind: 'policy',
      price: 'Included',
    });
    expect(resolveComputePrice({ policy: 'shadow', admitted: false }, rate)).toEqual({
      kind: 'policy',
      price: 'Unavailable',
    });
  });

  it('formats an available rate', () => {
    expect(resolveComputePrice({ policy: 'charged' }, rate)).toEqual({
      kind: 'price',
      price: '~$0.18/hr',
    });
  });

  it.each([
    ['the rate is missing', undefined],
    ['the SKU accepts no new usage', { hourlyUsd: 0.18, available: false }],
    ['the SKU has no price', { hourlyUsd: null, available: true }],
    ['the price is zero', { hourlyUsd: 0, available: true }],
    ['the price is not finite', { hourlyUsd: Number.POSITIVE_INFINITY, available: true }],
  ] as const)('reports unavailable when %s', (_case, candidate) => {
    expect(resolveComputePrice({ policy: 'charged' }, candidate)).toEqual({
      kind: 'unavailable',
      price: 'Price unavailable',
    });
  });
});

it('distinguishes included, rollout and unavailable compute', () => {
  expect(computePolicyLabel({ policy: 'exempt', admitted: true })).toBe('Included');
  expect(computePolicyLabel({ policy: 'shadow', admitted: true })).toBe('No charge (rollout)');
  expect(computePolicyLabel({ policy: 'shadow', admitted: false })).toBe('Unavailable');
  expect(computePolicyLabel({ policy: 'charged', admitted: true })).toBeUndefined();
});
