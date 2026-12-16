import { CustomPricingTiersSchema, type CustomPricingTiers } from '@kilocode/db/schema-types';
import * as z from 'zod';

type Tier = CustomPricingTiers[number];
type Window = NonNullable<Tier['time_adjustments']>[number];
type Time = { day: number; hour: string };
type Predicate = (time: Time) => boolean;

const day = z.enum(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']);
const hour = z.string().regex(/^(?:[01]\d|2[0-4]):00$/);

// Reject the whole predicate on an unknown condition, including inside `not` or `any`.
const utc: z.ZodType<Predicate, Record<string, unknown>> = z.lazy(() =>
  z
    .strictObject({
      utc_days: z.strictObject({ in: z.array(day) }).optional(),
      utc_hours: z.union([z.strictObject({ gte: hour }), z.strictObject({ lt: hour })]).optional(),
      all: z.array(utc).min(1).optional(),
      any: z.array(utc).min(1).optional(),
      not: utc.optional(),
    })
    .refine(condition => Object.keys(condition).length > 0)
    .transform(
      ({ utc_days, utc_hours, all, any, not }) =>
        (time: Time) =>
          (!utc_days || utc_days.in.includes(day.options[time.day])) &&
          (!utc_hours ||
            ('gte' in utc_hours ? time.hour >= utc_hours.gte : time.hour < utc_hours.lt)) &&
          (!all || all.every(matches => matches(time))) &&
          (!any || any.some(matches => matches(time))) &&
          !not?.(time)
    )
);

const length = z.number().int().nonnegative();
const context = z
  .strictObject({
    context: z.union([z.strictObject({ gt: length }), z.strictObject({ gte: length })]),
  })
  .transform(({ context }) => ('gt' in context ? context.gt + 1 : context.gte));
const when = z.union([context, utc]).optional().catch(undefined);
const price = z.number().nonnegative();
// As in models.dev's v1 projection, the first TTL is the provider's default write price.
const write = z
  .union([
    price,
    z.record(z.string().regex(/^\d+[smhd]$/), price).transform(ttls => Object.values(ttls)[0]),
  ])
  .optional();
const input = z.object({
  price,
  cache: z
    .object({ read: price.optional(), write, explicit: z.object({ write }).optional() })
    .optional(),
});
const output = z.object({ price, reasoning: price.optional() });
const unit = z.literal('token').optional();
// DeepSeek's weekday surcharge excludes Chinese public holidays. Only accept that exact
// exception; unknown conditions inside a negation must not turn into unconditional charges.
const exceptHolidays = z
  .looseObject({
    not: z.strictObject({ holiday: z.strictObject({ equals: z.literal('CN') }) }),
  })
  .transform(({ not, ...when }) => ({ exclude_holidays: not.holiday.equals, matches: when }))
  .pipe(z.object({ exclude_holidays: z.literal('CN'), matches: utc }));
const multiplier = z.object({
  when: z.union([
    utc.transform(matches => ({ matches, exclude_holidays: undefined })),
    exceptHolidays,
  ]),
  factor: z.union([price, z.object({ text: price }).transform(f => f.text)]),
});
const costSchema = z.object({
  text: z.object({
    input: input.extend({ unit, overrides: z.array(input.partial().extend({ when })).default([]) }),
    output: output.extend({
      unit,
      overrides: z.array(output.partial().extend({ when })).default([]),
    }),
  }),
  multipliers: z
    .array(multiplier.optional().catch(undefined))
    .default([])
    .transform(rules => rules.filter(rule => rule !== undefined)),
});

// Reapply matching patches in source order, independently of the sorted tier boundaries.
function ratesAt(
  { input, output }: z.infer<typeof costSchema>['text'],
  start: number,
  time?: Time
): Tier['pricing'] {
  const matches = (when: number | Predicate | undefined) =>
    typeof when === 'number' ? start >= when : time && when?.(time);
  let prompt = input.price;
  let read = input.cache?.read;
  let write = input.cache?.write;
  let explicitWrite = input.cache?.explicit?.write;
  for (const override of input.overrides) {
    if (!matches(override.when)) continue;
    prompt = override.price ?? prompt;
    read = override.cache?.read ?? read;
    write = override.cache?.write ?? write;
    explicitWrite = override.cache?.explicit?.write ?? explicitWrite;
  }
  let completion = output.price;
  let reasoning = output.reasoning;
  for (const override of output.overrides) {
    if (!matches(override.when)) continue;
    completion = override.price ?? completion;
    reasoning = override.reasoning ?? reasoning;
  }
  return {
    prompt_per_million: prompt,
    completion_per_million: completion,
    input_cache_read_per_million: read ?? null,
    input_cache_write_per_million: write ?? explicitWrite ?? null,
    ...(reasoning !== undefined && { reasoning_per_million: reasoning }),
  };
}

function clock(hour: number) {
  return `${String(hour).padStart(2, '0')}:00`;
}

// Collapse equal adjacent hours, then group identical windows across days.
function schedule(
  adjustmentAt: (
    time: Time
  ) => Pick<Window, 'multiplier' | 'pricing' | 'exclude_holidays'> | undefined
) {
  const windows = new Map<string, Window>();
  for (let day = 0; day < 7; day++) {
    const hours = Array.from({ length: 24 }, (_, hour) => adjustmentAt({ day, hour: clock(hour) }));
    const keys = hours.map(value => JSON.stringify(value));
    for (let start = 0; start < 24;) {
      let end = start + 1;
      while (end < 24 && keys[start] === keys[end]) end++;
      const adjustment = hours[start];
      if (adjustment) {
        const key = `${start}-${end}:${keys[start]}`;
        const existing = windows.get(key);
        if (existing) existing.days.push(day);
        else windows.set(key, { days: [day], start: clock(start), end: clock(end), ...adjustment });
      }
      start = end;
    }
  }
  return [...windows.values()];
}

export function modelsDevV2Pricing(cost: unknown): CustomPricingTiers | undefined {
  const parsed = costSchema.safeParse(cost);
  if (!parsed.success) return undefined;
  const { text, multipliers } = parsed.data;
  const starts = new Set([0]);
  let timed = multipliers.length > 0;
  for (const { when } of [...text.input.overrides, ...text.output.overrides]) {
    if (typeof when === 'number') starts.add(when);
    if (typeof when === 'function') timed = true;
  }

  const tiers = [...starts]
    .sort((a, b) => a - b)
    .map(start_context_length => {
      const pricing = ratesAt(text, start_context_length);
      const tier: Tier = { start_context_length, pricing };
      if (!timed) return tier;
      const base = JSON.stringify(pricing);
      const windows = schedule(time => {
        const replacement = ratesAt(text, start_context_length, time);
        let factor = 1;
        let exclude_holidays: Window['exclude_holidays'];
        const active = multipliers.filter(rule => rule.when.matches(time));
        for (const rule of active) {
          if (rule.when.exclude_holidays) {
            // A single window cannot express a second, different holiday rate.
            if (active.length !== 1 || JSON.stringify(replacement) !== base) continue;
            exclude_holidays = rule.when.exclude_holidays;
          }
          factor *= rule.factor;
        }
        if (JSON.stringify(replacement) === base) {
          return factor === 1
            ? undefined
            : { multiplier: factor, ...(exclude_holidays && { exclude_holidays }) };
        }
        // Multipliers apply after overrides. Fold both into a single replacement for this window.
        for (const key of Object.keys(replacement) as (keyof typeof replacement)[]) {
          const rate = replacement[key];
          if (rate != null) replacement[key] = rate * factor;
        }
        return JSON.stringify(replacement) === base ? undefined : { pricing: replacement };
      });
      if (windows.length) tier.time_adjustments = windows;
      return tier;
    });
  return CustomPricingTiersSchema.safeParse(tiers).data;
}
