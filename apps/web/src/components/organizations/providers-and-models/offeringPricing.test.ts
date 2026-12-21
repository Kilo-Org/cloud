import { describe, expect, test } from '@jest/globals';
import { OpenRouterPricing } from '@kilocode/db/schema-types';
import { getOfferingPricing } from '@/components/organizations/providers-and-models/offeringPricing';

describe('getOfferingPricing', () => {
  test('shows list prices', () => {
    expect(
      getOfferingPricing(
        {
          prompt: '0.000001',
          completion: '0.000005',
        },
        ['text']
      )
    ).toEqual({ promptPrice: '$1.00/1M', completionPrice: '$5.00/1M' });
  });

  test('undoes the OpenRouter discount', () => {
    const pricing = getOfferingPricing(
      {
        prompt: '0.0000005',
        completion: '0.0000025',
        discount: 0.5,
      },
      ['text']
    );
    expect(pricing).toEqual({ promptPrice: '$1.00/1M', completionPrice: '$5.00/1M' });
  });

  test('shows the peak price of time-of-day pricing', () => {
    expect(
      getOfferingPricing(
        {
          prompt: '0.00000009',
          completion: '0.00000036',
          overrides: [
            { utc_start: 0, utc_end: 1400, prompt: '0.00000018', completion: '0.00000072' },
          ],
        },
        ['text']
      )
    ).toEqual({ promptPrice: '$0.18/1M', completionPrice: '$0.72/1M' });
  });

  test.each([
    ['0.1', '/hour', '$0.10/hour'],
    ['0.0001', '/second', '$0.0001/second'],
  ])(
    'shows the audio rate for %s%s without a separate output charge',
    (prompt, unitLabel, expected) => {
      const pricing = OpenRouterPricing.parse({
        prompt,
        completion: '0',
        display_pricing: [{ kind: 'unit', unitLabel, displayMultiplier: 1, price: prompt }],
      });
      expect(getOfferingPricing(pricing, ['transcription'])).toEqual({
        promptPrice: expected,
        completionPrice: '—',
      });
    }
  );

  test('uses the per-second tiers for H3 Max instead of zero token prices', () => {
    const pricing = OpenRouterPricing.parse({
      prompt: '0',
      completion: '0',
      display_pricing: [
        {
          kind: 'unit',
          unitLabel: '/second',
          displayMultiplier: 1,
          price: '0.08',
          tiers: [
            { sku_label: '768p', price: '0.08' },
            { sku_label: '480p', price: '0.05' },
          ],
        },
      ],
    });
    expect(getOfferingPricing(pricing, ['video'])).toEqual({
      promptPrice: '—',
      completionPrice: '$0.05–$0.08/second',
    });
  });

  test('does not infer free video from a snapshot without duration prices', () => {
    expect(getOfferingPricing({ prompt: '0', completion: '0' }, ['video'])).toEqual({
      promptPrice: '—',
      completionPrice: '—',
    });
  });

  test('keeps token-priced transcription on per-million rates', () => {
    expect(
      getOfferingPricing(
        {
          prompt: '0.0000025',
          completion: '0.00001',
          display_pricing: [{ kind: 'token' }, { kind: 'token' }],
        },
        ['transcription']
      )
    ).toEqual({ promptPrice: '$2.50/1M', completionPrice: '$10.00/1M' });
  });

  test('does not guess the unit for older transcription snapshots', () => {
    expect(getOfferingPricing({ prompt: '0.1', completion: '0' }, ['transcription'])).toEqual({
      promptPrice: '—',
      completionPrice: '—',
    });
  });
});
