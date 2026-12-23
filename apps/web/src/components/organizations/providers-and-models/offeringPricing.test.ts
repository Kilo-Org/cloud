import { describe, expect, test } from '@jest/globals';
import { OpenRouterPricing } from '@kilocode/db/schema-types';
import {
  getLowestOfferingPricing,
  getOfferingPricing,
} from '@/components/organizations/providers-and-models/offeringPricing';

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

  const unitRate = (
    sku_label: string,
    price: string,
    unitLabel: string,
    displayMultiplier = 1
  ) => ({
    kind: 'unit',
    sku_label,
    price,
    unitLabel,
    displayMultiplier,
  });
  const tokenRate = (sku_label: string, price: string) => ({
    kind: 'token',
    sku_label,
    price,
    unitLabel: '/M tokens',
    displayMultiplier: 1_000_000,
  });

  test.each([
    {
      name: 'per-image prices',
      prompt: '0',
      completion: '0',
      rates: [
        unitRate('Image Output', '0.014', '/image'),
        unitRate('Image Output above 1 MP', '0.001', '/megapixel'),
        unitRate('Image Input', '0.001', '/image'),
      ],
      outputs: ['image'],
      expected: { promptPrice: '$0.001/image', completionPrice: '$0.014/image' },
    },
    {
      name: 'an image input price listed before the output price',
      prompt: '0',
      completion: '0',
      rates: [
        unitRate('Image Input', '0.06', '/megapixel'),
        unitRate('Image Output', '0.07', '/megapixel'),
      ],
      outputs: ['image'],
      expected: { promptPrice: '$0.06/megapixel', completionPrice: '$0.07/megapixel' },
    },
    {
      name: 'token-priced image output without a completion price',
      prompt: '0.000005',
      completion: '0',
      rates: [tokenRate('Text Input', '0.000005'), tokenRate('Image Output', '0.000034')],
      outputs: ['image'],
      expected: { promptPrice: '$5.00/1M', completionPrice: '$34.00/1M' },
    },
    {
      name: 'image output instead of the text output price of an image-only model',
      prompt: '0.000008',
      completion: '0.000008',
      rates: [tokenRate('Output Price', '0.000008'), tokenRate('Image Output', '0.00003')],
      outputs: ['image'],
      expected: { promptPrice: '$8.00/1M', completionPrice: '$30.00/1M' },
    },
    {
      name: 'a merged Vercel output price above the image output rate',
      prompt: '0.000008',
      completion: '0.00005',
      rates: [tokenRate('Image Output', '0.00003')],
      outputs: ['image'],
      expected: { promptPrice: '$8.00/1M', completionPrice: '$50.00/1M' },
    },
    {
      name: 'per-request prices',
      prompt: '0',
      completion: '0',
      rates: [unitRate('Request', '0.001', '/K requests', 1000)],
      outputs: ['decisions'],
      expected: { promptPrice: '—', completionPrice: '$1.00/K requests' },
    },
    {
      name: 'per-song prices',
      prompt: '0',
      completion: '0',
      rates: [unitRate('Song Generation', '0.08', '/song')],
      outputs: ['text', 'audio'],
      expected: { promptPrice: '—', completionPrice: '$0.08/song' },
    },
    {
      name: 'free text models',
      prompt: '0',
      completion: '0',
      rates: [tokenRate('Input Price', '0'), tokenRate('Output Price', '0')],
      outputs: ['text'],
      expected: { promptPrice: 'Free', completionPrice: 'Free' },
    },
  ])('shows $name', ({ prompt, completion, rates, outputs, expected }) => {
    const pricing = OpenRouterPricing.parse({ prompt, completion, display_pricing: rates });
    expect(getOfferingPricing(pricing, outputs)).toEqual(expected);
  });

  test('undoes the discount on per-image prices', () => {
    expect(
      getOfferingPricing(
        {
          prompt: '0',
          completion: '0',
          discount: 0.5,
          display_pricing: [unitRate('Image Output', '0.02', '/image')],
        },
        ['image']
      )
    ).toEqual({ promptPrice: '—', completionPrice: '$0.04/image' });
  });

  test('does not call image models without a known image price free', () => {
    expect(getOfferingPricing({ prompt: '0', completion: '0' }, ['image'])).toEqual({
      promptPrice: '—',
      completionPrice: '—',
    });
  });
});

describe('getLowestOfferingPricing', () => {
  const text = (prompt: string, completion: string) => ({
    pricing: { prompt, completion },
    outputModalities: ['text'],
  });

  test('has no price without endpoints', () => {
    expect(getLowestOfferingPricing([])).toBeUndefined();
  });

  test('takes both prices from the endpoint with the lowest input price', () => {
    expect(
      getLowestOfferingPricing([
        text('0.000003', '0.000004'),
        text('0.000001', '0.000006'),
        text('0.000001', '0.000005'),
      ])
    ).toEqual({ promptPrice: '$1.00/1M', completionPrice: '$5.00/1M' });
  });

  test('ranks list prices, not discounted prices', () => {
    const discounted = {
      pricing: { prompt: '0.000001', completion: '0.000001', discount: 0.75 },
      outputModalities: ['text'],
    };
    expect(getLowestOfferingPricing([discounted, text('0.000002', '0.000003')])).toEqual({
      promptPrice: '$2.00/1M',
      completionPrice: '$3.00/1M',
    });
  });

  test('does not rank prices that are not per token', () => {
    const image = (completion: string) => ({
      pricing: { prompt: '0', completion },
      outputModalities: ['image'],
    });
    expect(getLowestOfferingPricing([image('0'), image('0')])).toEqual({
      promptPrice: '—',
      completionPrice: '—',
    });
    expect(getLowestOfferingPricing([image('0'), image('0.00003')])).toEqual({
      promptPrice: 'Varies',
      completionPrice: 'Varies',
    });
  });

  test('does not rank image models by prices that are not shown', () => {
    const image = (price: string) => ({
      pricing: {
        prompt: '0.000001',
        completion: '0.000002',
        display_pricing: [{ kind: 'token', sku_label: 'Image Output', price }],
      },
      outputModalities: ['image'],
    });
    expect(getLowestOfferingPricing([image('0.00004'), image('0.00003')])).toEqual({
      promptPrice: 'Varies',
      completionPrice: 'Varies',
    });
  });
});
