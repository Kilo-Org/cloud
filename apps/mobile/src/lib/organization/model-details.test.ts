import { type TFunction } from 'i18next';
import { beforeEach, describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';
import { UNMEASURED_VALUE } from '@/lib/format';
import { type AvailableModel } from '@/lib/organization/model-access';
import {
  formatContextLength,
  formatModalities,
  formatModelPricing,
  formatRetirementDate,
  indexAvailableModelsById,
} from '@/lib/organization/model-details';

function model(id: string, overrides: Partial<AvailableModel> = {}): AvailableModel {
  return {
    id,
    name: id,
    created: 0,
    description: '',
    architecture: { input_modalities: ['text'], output_modalities: ['text'], tokenizer: 'test' },
    top_provider: { is_moderated: false },
    pricing: { prompt: '0', completion: '0' },
    context_length: 0,
    ...overrides,
  };
}

let t = i18n.t as unknown as TFunction;

const isolate = (text: string) => `\u2068${text}\u2069`;
const isolateLtr = (text: string) => `\u2066${text}\u2069`;

beforeEach(async () => {
  await i18n.changeLanguage('en');
  t = i18n.t as unknown as TFunction;
});

describe('indexAvailableModelsById', () => {
  it('keys entries by the bare model id policy uses', () => {
    const free = model('openai/gpt:free', { description: 'Free variant' });
    const exact = model('openai/gpt:exacto', { description: 'Exact variant' });
    const other = model('anthropic/claude');

    const byId = indexAvailableModelsById([free, exact, other]);

    expect(byId.get('openai/gpt')).toBe(free);
    expect(byId.get('openai/gpt:free')).toBeUndefined();
    expect(byId.get('anthropic/claude')).toBe(other);
  });

  it('keeps the first entry for a bare id', () => {
    const first = model('openai/gpt:free', { description: 'First' });
    const second = model('openai/gpt:exacto', { description: 'Second' });

    expect(indexAvailableModelsById([first, second]).get('openai/gpt')).toBe(first);
  });
});

describe('formatContextLength', () => {
  it('formats finite lengths with locale-aware compact notation', () => {
    expect(formatContextLength(128000, 'en')).toBe('128K');
    expect(formatContextLength(200000, 'en')).toBe('200K');
    expect(formatContextLength(1500000, 'en')).toBe('1.5M');
    expect(formatContextLength(1000000, 'en')).toBe('1M');
  });

  it('renders an unmeasured dash for absent or invalid lengths', () => {
    expect(formatContextLength(undefined, 'en')).toBe(UNMEASURED_VALUE);
    expect(formatContextLength(null, 'en')).toBe(UNMEASURED_VALUE);
    expect(formatContextLength(Number.NaN, 'en')).toBe(UNMEASURED_VALUE);
  });
});

describe('formatModalities', () => {
  it('lists modalities with locale-aware conjunctions', () => {
    expect(formatModalities(['text', 'image'], 'en')).toBe(
      `${isolate('text')} and ${isolate('image')}`
    );
    expect(formatModalities(['text', 'image', 'audio'], 'en')).toBe(
      `${isolate('text')}, ${isolate('image')}, and ${isolate('audio')}`
    );
  });

  it('drops blanks and duplicates, falling back to a dash when empty', () => {
    expect(formatModalities([' text ', '', 'text', 'image'], 'en')).toBe(
      `${isolate('text')} and ${isolate('image')}`
    );
    expect(formatModalities([], 'en')).toBe(UNMEASURED_VALUE);
    expect(formatModalities(undefined, 'en')).toBe(UNMEASURED_VALUE);
  });

  it('spaces a right-to-left conjunction between isolated modalities', () => {
    expect(formatModalities(['text', 'image'], 'ar')).toBe(
      `${isolate('text')} و ${isolate('image')}`
    );
  });
});

describe('formatRetirementDate', () => {
  it('formats the retirement date in UTC and omits absent or invalid dates', () => {
    expect(formatRetirementDate('2026-11-20', 'en')).toBe('Nov 20');
    expect(formatRetirementDate(undefined, 'en')).toBeUndefined();
    expect(formatRetirementDate('not-a-date', 'en')).toBeUndefined();
  });
});

describe('formatModelPricing', () => {
  it('formats positive token rates per million with currency and unit', () => {
    expect(
      formatModelPricing({
        pricing: {
          prompt: '0.000003',
          completion: '0.000015',
          input_cache_read: '0.0000003',
          input_cache_write: '0.00000375',
        },
        outputModalities: ['text'],
        locale: 'en',
        t,
      })
    ).toEqual({
      input: isolateLtr('$3.00/1M tokens'),
      output: isolateLtr('$15.00/1M tokens'),
      cacheRead: isolateLtr('$0.30/1M tokens'),
      cacheWrite: isolateLtr('$3.75/1M tokens'),
    });
  });

  it('uses six fraction digits below one cent and two otherwise', () => {
    expect(
      formatModelPricing({
        pricing: { prompt: '0.000000005', completion: '0.000015' },
        outputModalities: ['text'],
        locale: 'en',
        t,
      })
    ).toEqual({
      input: isolateLtr('$0.005000/1M tokens'),
      output: isolateLtr('$15.00/1M tokens'),
    });
  });

  it('renders zero text rates as Free and negative router rates as Varies', () => {
    expect(
      formatModelPricing({
        pricing: { prompt: '0', completion: '0' },
        outputModalities: ['text'],
        locale: 'en',
        t,
      })
    ).toEqual({ input: 'Free', output: 'Free' });
    expect(
      formatModelPricing({
        pricing: { prompt: '-1', completion: '-1' },
        outputModalities: ['text'],
        locale: 'en',
        t,
      })
    ).toEqual({ input: 'Varies', output: 'Varies' });
  });

  it('shows only non-zero cache rates and omits zero cache rows', () => {
    expect(
      formatModelPricing({
        pricing: {
          prompt: '0.000003',
          completion: '0.000015',
          input_cache_read: '0',
          input_cache_write: '0.00000375',
        },
        outputModalities: ['text'],
        locale: 'en',
        t,
      })
    ).toEqual({
      input: isolateLtr('$3.00/1M tokens'),
      output: isolateLtr('$15.00/1M tokens'),
      cacheWrite: isolateLtr('$3.75/1M tokens'),
    });
  });

  it('keeps positive transcription prices unmeasured instead of appending token units', () => {
    expect(
      formatModelPricing({
        pricing: { prompt: '0.00002', completion: '0.0001' },
        outputModalities: ['transcription'],
        locale: 'en',
        t,
      })
    ).toEqual({ input: UNMEASURED_VALUE, output: UNMEASURED_VALUE });
  });

  it('keeps image-only models with zero token rates unmeasured instead of Free', () => {
    expect(
      formatModelPricing({
        pricing: { prompt: '0', completion: '0' },
        outputModalities: ['image'],
        locale: 'en',
        t,
      })
    ).toEqual({ input: UNMEASURED_VALUE, output: UNMEASURED_VALUE });
    expect(
      formatModelPricing({
        pricing: { prompt: '0.000003', completion: '0' },
        outputModalities: ['image'],
        locale: 'en',
        t,
      })
    ).toEqual({ input: isolateLtr('$3.00/1M tokens'), output: UNMEASURED_VALUE });
  });

  it('renders an unmeasured dash for missing pricing', () => {
    expect(
      formatModelPricing({ pricing: undefined, outputModalities: ['text'], locale: 'en', t })
    ).toEqual({ input: UNMEASURED_VALUE, output: UNMEASURED_VALUE });
  });
});
