import { resolveRequestPricing } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing';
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
  input: 0.66,
  output: 1.98,
  cache_read: 0.022,
};

describe('modelsDevV2Pricing', () => {
  test('snapshots date overrides before multipliers without applying other service tiers', () => {
    const date = '2027-01-12';
    const effective = { date: { gte: date } };
    const cost = {
      text: {
        input: {
          price: 1,
          cache: { read: 0.1 },
          overrides: [
            {
              when: { ...effective, not: { batch: { equals: true } } },
              price: 3,
              cache: { read: 0.25, write: 2 },
            },
          ],
        },
        output: { price: 4, overrides: [{ when: effective, price: 6 }] },
      },
      multipliers: [
        { when: { date: { lt: date } }, factor: 0.5 },
        { when: effective, factor: { text: 2 } },
        { when: { ...effective, service_tier: { equals: 'priority' } }, factor: 10 },
      ],
    };
    expect(modelsDevV2Pricing(cost, new Date('2027-01-11T23:59:59Z'))).toEqual([
      { start_context_length: 0, input: 0.5, output: 2, cache_read: 0.05 },
    ]);
    expect(modelsDevV2Pricing(cost, new Date('2027-01-12T00:00:00Z'))).toEqual([
      { start_context_length: 0, input: 6, output: 12, cache_read: 0.5, cache_write: 4 },
    ]);
  });

  test('applies Vertex dated text factors without changing unrelated cache write prices', () => {
    const cost = {
      text: { input: { price: 0.75, cache: { read: 0.075, write: 1 } }, output: { price: 3.75 } },
      multipliers: [
        {
          when: { date: { gte: '2027-01-01' } },
          factor: {
            text: { input: { price: 2, cache: { read: 2 } }, output: 2 },
            audio: { output: 3 },
          },
        },
      ],
    };
    expect(modelsDevV2Pricing(cost, new Date('2027-01-01T08:00:00Z'))).toEqual([
      { start_context_length: 0, input: 1.5, output: 7.5, cache_read: 0.15, cache_write: 1 },
    ]);
  });

  test.each([
    { write: { '1h': 2, '5m': 1.25 }, expected: 1.25 },
    { write: { '12h': 3, '30m': 0 }, expected: 0 },
  ])('selects the default cache write rate after jsonb reorders $write', ({ write, expected }) => {
    const tiers = modelsDevV2Pricing({
      text: { ...text, input: { price: 1, cache: { write } } },
    });
    expect(tiers?.[0].cache_write).toBe(expected);
  });

  test('imports opencode-go/deepseek-v4-pro weekday surcharges', () => {
    expect(modelsDevV2Pricing({ text, multipliers: [{ when: peak, factor: 2 }] })).toEqual([
      {
        start_context_length: 0,
        ...base,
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
      input: 1,
      output: 5,
      reasoning: 10,
      cache_read: 0.1,
      cache_write: 1.25,
    };
    const longer = { ...rates, input: 2 };
    const longest = { ...longer, output: 7 };
    expect(pricing).toEqual([
      { start_context_length: 0, ...rates },
      { start_context_length: 128_000, ...longer },
      { start_context_length: 200_000, ...longest },
      {
        start_context_length: 200_001,
        ...longest,
        reasoning: 0,
        cache_read: 0,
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
          input: 1,
          output: 3,
          reasoning: 6,
          cache_read: 0.5,
          cache_write: 3,
        },
      },
      {
        days: [0, 6],
        start: '14:00',
        end: '24:00',
        pricing: {
          input: 1.5,
          output: 4.5,
          reasoning: 9,
          cache_read: 0.75,
          cache_write: 4.5,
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

  test('applies a holiday-exempt factor on top of timed rates only on ordinary days', () => {
    const tiers = modelsDevV2Pricing({
      text: {
        input: { price: 1, overrides: [{ when: peak, price: 3 }] },
        output: { price: 4 },
      },
      multipliers: [{ when: { ...peak, not: { holiday: { equals: 'CN' } } }, factor: 2 }],
    });
    if (!tiers) throw new Error('Expected imported pricing');
    const rates = (date: string) => resolveRequestPricing(tiers, new Date(date))[0];
    expect(rates('2027-01-08T02:00:00Z')).toMatchObject({
      input: 6,
      output: 8,
    });
    expect(rates('2027-01-01T02:00:00Z')).toMatchObject({
      input: 3,
      output: 4,
    });
  });

  test('keeps the holiday discount when overlapping factors cancel on ordinary days', () => {
    const tiers = modelsDevV2Pricing({
      text,
      multipliers: [
        { when: weekdays, factor: 0.5 },
        { when: { ...peak, not: { holiday: { equals: 'CN' } } }, factor: 2 },
      ],
    });
    if (!tiers) throw new Error('Expected imported pricing');
    const prompt = (date: string) => resolveRequestPricing(tiers, new Date(date))[0].input;
    expect(prompt('2027-01-08T02:00:00Z')).toBe(0.66);
    expect(prompt('2027-01-01T02:00:00Z')).toBe(0.33);
    expect(prompt('2027-01-08T04:00:00Z')).toBe(0.33);
  });

  test('imports a full week of distinct hourly rates with holiday fallbacks', () => {
    const days = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
    const overrides = Array.from({ length: 24 }, (_, hour) => ({
      when: { utc_hours: { gte: `${String(hour).padStart(2, '0')}:00` } },
      price: hour + 2,
    }));
    const tiers = modelsDevV2Pricing({
      text: { input: { price: 1, overrides }, output: { price: 4 } },
      multipliers: days.map((day, index) => ({
        when: { utc_days: { in: [day] }, not: { holiday: { equals: 'CN' } } },
        factor: index + 2,
      })),
    });
    if (!tiers) throw new Error('Expected imported pricing');
    const lastHour = new Date('2027-01-09T23:59:00Z');
    expect(resolveRequestPricing(tiers, lastHour)[0].input).toBe(25 * 8);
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
    expect(pricing).toEqual([{ start_context_length: 0, ...base }]);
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
