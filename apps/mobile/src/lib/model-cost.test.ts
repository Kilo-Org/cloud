import {
  type OpenRouterCatalogPricing,
  OpenRouterCatalogPricingSchema,
} from '@kilocode/app-shared/model-variants';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { formatModelCostPer1M, modelPickerCostLabel } from './model-cost';

// The formatter consumes the shared catalog pricing contract directly, so a
// field change there fails typecheck instead of silently hiding picker costs.
expectTypeOf<Parameters<typeof formatModelCostPer1M>[0]>().toEqualTypeOf<
  OpenRouterCatalogPricing | undefined
>();
expectTypeOf<Parameters<typeof modelPickerCostLabel>[0]>().toEqualTypeOf<{
  isFree?: boolean;
  hasUserByokAvailable?: boolean;
  pricing?: OpenRouterCatalogPricing;
}>();

describe('formatModelCostPer1M', () => {
  it('returns null for undefined pricing', () => {
    expect(formatModelCostPer1M(undefined)).toBeNull();
  });

  it('formats pricing parsed from the shared catalog schema', () => {
    const pricing = OpenRouterCatalogPricingSchema.parse({
      prompt: '0.00000175',
      completion: '0.000014',
      input_cache_read: '0.000000175',
      input_cache_write: '0.000002',
    });
    expect(formatModelCostPer1M(pricing)).toBe('Input $1.75 · Output $14.00 / 1M tokens');
    expect(modelPickerCostLabel({ pricing })).toBe('Input $1.75 · Output $14.00 / 1M tokens');
  });

  it('returns null when one side is missing', () => {
    expect(formatModelCostPer1M({ prompt: '0.00000175' })).toBeNull();
    expect(formatModelCostPer1M({ completion: '0.000014' })).toBeNull();
  });

  it('returns null when one side is zero', () => {
    expect(formatModelCostPer1M({ prompt: '0.00000175', completion: '0.0000000' })).toBeNull();
    expect(formatModelCostPer1M({ prompt: '0.0000000', completion: '0.000014' })).toBeNull();
  });

  it('returns null when one side is negative', () => {
    expect(formatModelCostPer1M({ prompt: '-0.00000175', completion: '0.000014' })).toBeNull();
    expect(formatModelCostPer1M({ prompt: '0.00000175', completion: '-0.000014' })).toBeNull();
  });

  it('returns null for NaN or garbage strings', () => {
    expect(formatModelCostPer1M({ prompt: 'not-a-number', completion: '0.000014' })).toBeNull();
    expect(formatModelCostPer1M({ prompt: '0.00000175', completion: '' })).toBeNull();
    expect(formatModelCostPer1M({ prompt: '', completion: '0.000014' })).toBeNull();
  });

  it('renders $120-class with fixed two decimals', () => {
    expect(formatModelCostPer1M({ prompt: '0.00012', completion: '0.000014' })).toBe(
      'Input $120.00 · Output $14.00 / 1M tokens'
    );
  });

  it('renders $3 with fixed two decimals', () => {
    expect(formatModelCostPer1M({ prompt: '0.000003', completion: '0.000014' })).toBe(
      'Input $3.00 · Output $14.00 / 1M tokens'
    );
  });

  it('renders $1.75 and $1.50 with fixed two decimals', () => {
    expect(formatModelCostPer1M({ prompt: '0.00000175', completion: '0.0000015' })).toBe(
      'Input $1.75 · Output $1.50 / 1M tokens'
    );
  });

  it('renders $0.15', () => {
    expect(formatModelCostPer1M({ prompt: '0.00000015', completion: '0.000014' })).toBe(
      'Input $0.15 · Output $14.00 / 1M tokens'
    );
  });

  it('renders $0.03', () => {
    expect(formatModelCostPer1M({ prompt: '0.00000003', completion: '0.000014' })).toBe(
      'Input $0.03 · Output $14.00 / 1M tokens'
    );
  });

  it('renders <$0.01 for sub-cent (but positive) prices', () => {
    expect(formatModelCostPer1M({ prompt: '0.000000009', completion: '0.000014' })).toBe(
      'Input <$0.01 · Output $14.00 / 1M tokens'
    );
    expect(formatModelCostPer1M({ prompt: '0.00000175', completion: '0.000000009' })).toBe(
      'Input $1.75 · Output <$0.01 / 1M tokens'
    );
  });

  it('renders asymmetric pairs with one side sub-cent', () => {
    expect(formatModelCostPer1M({ prompt: '0.000000005', completion: '0.00003' })).toBe(
      'Input <$0.01 · Output $30.00 / 1M tokens'
    );
  });

  it('uses the same two-decimal precision as sibling rows ($0.60 beside $0.54)', () => {
    expect(formatModelCostPer1M({ prompt: '0.0000006', completion: '0.00000054' })).toBe(
      'Input $0.60 · Output $0.54 / 1M tokens'
    );
    expect(formatModelCostPer1M({ prompt: '0.00000015', completion: '0.0000006' })).toBe(
      'Input $0.15 · Output $0.60 / 1M tokens'
    );
  });
});

describe('modelPickerCostLabel', () => {
  it('returns null when hasUserByokAvailable is true even with non-zero pricing', () => {
    expect(
      modelPickerCostLabel({
        hasUserByokAvailable: true,
        pricing: { prompt: '0.00000175', completion: '0.000014' },
      })
    ).toBeNull();
  });

  it('returns null when isFree is true even with non-zero pricing', () => {
    expect(
      modelPickerCostLabel({
        isFree: true,
        pricing: { prompt: '0.00000175', completion: '0.000014' },
      })
    ).toBeNull();
  });

  it('returns formatted label for plain non-zero pricing', () => {
    expect(
      modelPickerCostLabel({
        pricing: { prompt: '0.00000175', completion: '0.000014' },
      })
    ).toBe('Input $1.75 · Output $14.00 / 1M tokens');
  });

  it('returns null for undefined pricing on non-free, non-BYOK option', () => {
    expect(modelPickerCostLabel({})).toBeNull();
  });
});
