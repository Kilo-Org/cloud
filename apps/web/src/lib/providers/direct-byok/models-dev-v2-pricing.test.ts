import { modelsDevV2Pricing } from './models-dev-v2-pricing';

const weekdays = { utc_days: { in: ['mon', 'tue', 'wed', 'thu', 'fri'] } };
const peak = {
  ...weekdays,
  any: [
    { all: [{ utc_hours: { gte: '01:00' } }, { utc_hours: { lt: '04:00' } }] },
    { all: [{ utc_hours: { gte: '06:00' } }, { utc_hours: { lt: '10:00' } }] },
  ],
};
const text = { input: { price: 0.66, cache: { read: 0.022 } }, output: { price: 1.98 } };
const base = {
  prompt_per_million: 0.66,
  completion_per_million: 1.98,
  input_cache_read_per_million: 0.022,
  input_cache_write_per_million: null,
};

describe('modelsDevV2Pricing', () => {
  test('imports opencode-go/deepseek-v4-pro weekday surcharges', () => {
    expect(modelsDevV2Pricing({ text, multipliers: [{ when: peak, factor: 2 }] })).toEqual([
      {
        start_context_length: 0,
        pricing: base,
        time_adjustments: [
          { days: [1, 2, 3, 4, 5], start: '01:00', end: '04:00', multiplier: 2 },
          { days: [1, 2, 3, 4, 5], start: '06:00', end: '10:00', multiplier: 2 },
        ],
      },
    ]);
  });

  test('merges partial patches in declaration order across independent input and output thresholds', () => {
    const pricing = modelsDevV2Pricing({
      text: {
        input: {
          unit: 'token',
          price: 1,
          cache: { read: 0.1, write: { '5m': 1.25, '1h': 2 } },
          overrides: [
            { when: { context: { gt: 200_000 } }, price: 3, cache: { read: 0 } },
            { when: { context: { gte: 128_000 } }, price: 2 },
          ],
        },
        output: {
          price: 5,
          reasoning: 10,
          overrides: [
            { when: { context: { gte: 200_000 } }, price: 7 },
            { when: { context: { gt: 200_000 } }, reasoning: 0 },
          ],
        },
      },
    });
    const rates = {
      prompt_per_million: 1,
      completion_per_million: 5,
      reasoning_per_million: 10,
      input_cache_read_per_million: 0.1,
      input_cache_write_per_million: 1.25,
    };
    const longer = { ...rates, prompt_per_million: 2 };
    const longest = { ...longer, completion_per_million: 7 };
    expect(pricing).toEqual([
      { start_context_length: 0, pricing: rates },
      { start_context_length: 128_000, pricing: longer },
      { start_context_length: 200_000, pricing: longest },
      {
        start_context_length: 200_001,
        pricing: { ...longest, reasoning_per_million: 0, input_cache_read_per_million: 0 },
      },
    ]);
  });

  test('applies text and scalar factors after timed overrides with no overlapping or default windows', () => {
    const weekend = { not: weekdays };
    const afternoon = { utc_hours: { gte: '14:00' } };
    const pricing = modelsDevV2Pricing({
      text: {
        input: {
          price: 2,
          cache: { read: 1, explicit: { write: 3 } },
          overrides: [
            { when: weekdays, price: 2 },
            { when: weekend, price: 1, cache: { read: 0.5 } },
          ],
        },
        output: { price: 4, reasoning: 6, overrides: [{ when: weekend, price: 3 }] },
      },
      multipliers: [
        { when: afternoon, factor: { text: 0.5 } },
        { when: { ...afternoon, ...weekend }, factor: 3 },
      ],
    });
    expect(pricing?.[0].time_adjustments).toEqual([
      {
        days: [0, 6],
        start: '00:00',
        end: '14:00',
        pricing: {
          prompt_per_million: 1,
          completion_per_million: 3,
          reasoning_per_million: 6,
          input_cache_read_per_million: 0.5,
          input_cache_write_per_million: 3,
        },
      },
      {
        days: [0, 6],
        start: '14:00',
        end: '24:00',
        pricing: {
          prompt_per_million: 1.5,
          completion_per_million: 4.5,
          reasoning_per_million: 9,
          input_cache_read_per_million: 0.75,
          input_cache_write_per_million: 4.5,
        },
      },
      { days: [1, 2, 3, 4, 5], start: '14:00', end: '24:00', multiplier: 0.5 },
    ]);
  });

  test('retains the Chinese holiday exception on DeepSeek peak hours', () => {
    const tiers = modelsDevV2Pricing({
      text,
      multipliers: [{ when: { ...peak, not: { holiday: { equals: 'CN' } } }, factor: 2 }],
    });
    expect(tiers?.[0].time_adjustments).toEqual([
      {
        days: [1, 2, 3, 4, 5],
        start: '01:00',
        end: '04:00',
        multiplier: 2,
        exclude_holidays: 'CN',
      },
      {
        days: [1, 2, 3, 4, 5],
        start: '06:00',
        end: '10:00',
        multiplier: 2,
        exclude_holidays: 'CN',
      },
    ]);
  });

  test('a separate weekend discount does not suppress a holiday-exempt weekday surcharge', () => {
    const tiers = modelsDevV2Pricing({
      text,
      multipliers: [
        { when: { ...peak, not: { holiday: { equals: 'CN' } } }, factor: 2 },
        { when: { utc_days: { in: ['sat', 'sun'] } }, factor: 0.5 },
      ],
    });
    expect(tiers?.[0].time_adjustments).toEqual(
      expect.arrayContaining([
        { days: [0, 6], start: '00:00', end: '24:00', multiplier: 0.5 },
        {
          days: [1, 2, 3, 4, 5],
          start: '01:00',
          end: '04:00',
          multiplier: 2,
          exclude_holidays: 'CN',
        },
      ])
    );
  });

  test('skips entire unsupported conditions, including nested and mixed predicates', () => {
    const priority = { service_tier: { equals: 'priority' } };
    const pricing = modelsDevV2Pricing({
      text: {
        ...text,
        output: {
          ...text.output,
          overrides: [{ when: { context: { gt: 1 }, ...priority }, price: 10 }],
        },
      },
      multipliers: [
        { when: { ...peak, not: { holiday: { equals: 'US' } } }, factor: 2 },
        { when: { any: [weekdays, priority] }, factor: 2 },
        { when: { utc_hours: { gte: '01:30' } }, factor: 2 },
        { when: weekdays, factor: { audio: 2 } },
      ],
    });
    expect(pricing).toEqual([{ start_context_length: 0, pricing: base }]);
  });

  test.each([
    undefined,
    { input: 1, output: 2 },
    { text: { input: { price: 1 } } },
    { text: { ...text, input: { price: 1, unit: 'character' } } },
    { text: { ...text, output: { price: -1 } } },
    { text: { ...text, output: { price: 2, reasoning: Infinity } } },
  ])('falls back on missing, unsupported or invalid rates: %j', cost => {
    expect(modelsDevV2Pricing(cost)).toBeUndefined();
  });
});
