import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  clearHumanizedDimensionCache,
  formatComputeAmount,
  formatComputeHourlyRate,
  HUMANIZED_DIMENSION_CACHE_MAX_ENTRIES_PER_LOCALE,
  HUMANIZED_DIMENSION_CACHE_MAX_KEY_LENGTH,
  HUMANIZED_DIMENSION_CACHE_MAX_LOCALES,
  HUMANIZED_DIMENSION_CACHE_TTL_MS,
  humanizeDimension,
} from './usage-format';

let upperCaseCalls = 0;

type ToLocaleUpperCase = (
  this: string,
  locales?: Intl.LocalesArgument,
  options?: Intl.CollatorOptions
) => string;

function spyOnUpperCaseCalls() {
  upperCaseCalls = 0;
  const original = Object.getOwnPropertyDescriptor(String.prototype, 'toLocaleUpperCase')
    ?.value as ToLocaleUpperCase;
  return vi.spyOn(String.prototype, 'toLocaleUpperCase').mockImplementation(function uppercaseSpy(
    this: string,
    locales?: Intl.LocalesArgument,
    options?: Intl.CollatorOptions
  ) {
    upperCaseCalls += 1;
    return original.call(this, locales, options);
  });
}

describe('humanizeDimension', () => {
  beforeEach(() => {
    clearHumanizedDimensionCache();
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test('turns a slug into words', () => {
    expect(humanizeDimension('code-review', 'en')).toBe('Code Review');
    expect(humanizeDimension('smoke_mode', 'en')).toBe('Smoke Mode');
  });

  test('leaves an empty key alone', () => {
    expect(humanizeDimension('', 'en')).toBe('');
  });

  test("cases with the reader's language, not the runtime default", () => {
    // A Turkish lowercase i upper-cases to İ; a bare toUpperCase() would write
    // "Inspect" to a Turkish reader.
    expect(humanizeDimension('inspect-usage', 'tr')).toBe('İnspect Usage');
    expect(humanizeDimension('inspect-usage', 'en')).toBe('Inspect Usage');
  });

  test('handles separator-only and mixed-separator strings', () => {
    expect(humanizeDimension('___', 'en')).toBe('');
    expect(humanizeDimension('---', 'en')).toBe('');
    expect(humanizeDimension('-_-', 'en')).toBe('');
    expect(humanizeDimension('__hello--world__', 'en')).toBe('Hello World');
  });

  test('keeps cached labels isolated per locale', () => {
    expect(humanizeDimension('inspect-usage', 'en')).toBe('Inspect Usage');
    expect(humanizeDimension('inspect-usage', 'tr')).toBe('İnspect Usage');
    expect(humanizeDimension('inspect-usage', 'en')).toBe('Inspect Usage');
  });

  test('warm cache hits avoid locale case conversion', () => {
    const spy = spyOnUpperCaseCalls();
    expect(humanizeDimension('code-review', 'en')).toBe('Code Review');
    expect(upperCaseCalls).toBeGreaterThan(0);

    const callsAfterMiss = upperCaseCalls;
    expect(humanizeDimension('code-review', 'en')).toBe('Code Review');
    expect(humanizeDimension('code-review', 'en')).toBe('Code Review');
    expect(upperCaseCalls).toBe(callsAfterMiss);
    spy.mockRestore();
  });

  test('empty input returns without consulting the cache or clock', () => {
    const nowSpy = vi.spyOn(Date, 'now');
    expect(humanizeDimension('', 'en')).toBe('');
    expect(nowSpy).not.toHaveBeenCalled();
  });

  test('expires entries after the TTL', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const spy = spyOnUpperCaseCalls();

    expect(humanizeDimension('code-review', 'en')).toBe('Code Review');
    const afterMiss = upperCaseCalls;

    vi.advanceTimersByTime(HUMANIZED_DIMENSION_CACHE_TTL_MS - 1);
    expect(humanizeDimension('code-review', 'en')).toBe('Code Review');
    expect(upperCaseCalls).toBe(afterMiss);

    vi.advanceTimersByTime(1);
    expect(humanizeDimension('code-review', 'en')).toBe('Code Review');
    expect(upperCaseCalls).toBeGreaterThan(afterMiss);
    spy.mockRestore();
  });

  test('treats backwards clock steps as stale', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:01:00.000Z'));
    const spy = spyOnUpperCaseCalls();

    expect(humanizeDimension('code-review', 'en')).toBe('Code Review');
    const afterMiss = upperCaseCalls;

    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    expect(humanizeDimension('code-review', 'en')).toBe('Code Review');
    expect(upperCaseCalls).toBeGreaterThan(afterMiss);
    spy.mockRestore();
  });

  test('evicts the least recently used entry within a locale', () => {
    const spy = spyOnUpperCaseCalls();
    const total = HUMANIZED_DIMENSION_CACHE_MAX_ENTRIES_PER_LOCALE;
    for (let index = 0; index < total; index += 1) {
      humanizeDimension(`key-${index}`, 'en');
    }

    // Refresh the oldest entry so the next-newest becomes the eviction target.
    const beforeRefreshHit = upperCaseCalls;
    humanizeDimension('key-0', 'en');
    expect(upperCaseCalls).toBe(beforeRefreshHit);

    humanizeDimension('key-overflow', 'en');

    const beforeOldestHit = upperCaseCalls;
    expect(humanizeDimension('key-0', 'en')).toBe('Key 0');
    expect(upperCaseCalls).toBe(beforeOldestHit);

    expect(humanizeDimension('key-1', 'en')).toBe('Key 1');
    expect(upperCaseCalls).toBeGreaterThan(beforeOldestHit);
    spy.mockRestore();
  });

  test('evicts the least recently used locale', () => {
    const spy = spyOnUpperCaseCalls();
    const locales = ['en', 'fr', 'de', 'es', 'it', 'pt', 'ja', 'ko'];
    expect(locales).toHaveLength(HUMANIZED_DIMENSION_CACHE_MAX_LOCALES);
    for (const locale of locales) {
      humanizeDimension('code-review', locale);
    }

    // Refresh the oldest locale; the second-oldest should be evicted next.
    const beforeRefreshHit = upperCaseCalls;
    humanizeDimension('code-review', 'en');
    expect(upperCaseCalls).toBe(beforeRefreshHit);

    humanizeDimension('code-review', 'tr');

    const beforeRetainedHit = upperCaseCalls;
    expect(humanizeDimension('code-review', 'en')).toBe('Code Review');
    expect(upperCaseCalls).toBe(beforeRetainedHit);

    expect(humanizeDimension('code-review', 'fr')).toBe('Code Review');
    expect(upperCaseCalls).toBeGreaterThan(beforeRetainedHit);
    spy.mockRestore();
  });

  test('oversized keys bypass the cache without evicting existing entries', () => {
    expect(humanizeDimension('code-review', 'en')).toBe('Code Review');

    const spy = spyOnUpperCaseCalls();
    const oversized = 'a'.repeat(HUMANIZED_DIMENSION_CACHE_MAX_KEY_LENGTH + 1);
    const expectedOversized = `A${'a'.repeat(oversized.length - 1)}`;
    expect(humanizeDimension(oversized, 'en')).toBe(expectedOversized);
    const afterFirst = upperCaseCalls;
    expect(afterFirst).toBeGreaterThan(0);
    expect(humanizeDimension(oversized, 'en')).toBe(expectedOversized);
    expect(upperCaseCalls).toBeGreaterThan(afterFirst);

    const afterSecond = upperCaseCalls;
    expect(humanizeDimension('code-review', 'en')).toBe('Code Review');
    expect(upperCaseCalls).toBe(afterSecond);
    spy.mockRestore();
  });

  test('does not cache invalid locales that throw', () => {
    const spy = spyOnUpperCaseCalls();
    const validLocales = ['en', 'fr', 'de', 'es', 'it', 'pt', 'ja'];
    for (const locale of validLocales) {
      humanizeDimension('code-review', locale);
    }

    expect(() => humanizeDimension('code-review', 'not_a_locale!')).toThrow(RangeError);

    humanizeDimension('code-review', 'ko');

    const beforeHit = upperCaseCalls;
    expect(humanizeDimension('code-review', 'en')).toBe('Code Review');
    expect(upperCaseCalls).toBe(beforeHit);
    expect(HUMANIZED_DIMENSION_CACHE_MAX_LOCALES).toBeGreaterThanOrEqual(8);
    spy.mockRestore();
  });

  test('clearHumanizedDimensionCache invalidates cached entries', () => {
    const spy = spyOnUpperCaseCalls();
    expect(humanizeDimension('code-review', 'en')).toBe('Code Review');
    const afterMiss = upperCaseCalls;

    clearHumanizedDimensionCache();
    expect(humanizeDimension('code-review', 'en')).toBe('Code Review');
    expect(upperCaseCalls).toBeGreaterThan(afterMiss);
    spy.mockRestore();
  });
});

describe('formatComputeAmount', () => {
  test('keeps six fraction digits so sub-cent charges stay visible', () => {
    expect(formatComputeAmount(1_234_567, 'en')).toBe('$1.234567');
    expect(formatComputeAmount(744_000, 'en')).toBe('$0.744000');
    expect(formatComputeAmount(0, 'en')).toBe('$0.000000');
  });
});

describe('formatComputeHourlyRate', () => {
  test('reads the per-second rate as the hourly rate the session sheet shows', () => {
    expect(formatComputeHourlyRate(0.2, 'en')).toBe('$7.20');
    expect(formatComputeHourlyRate(0.4, 'en')).toBe('$14.40');
  });

  test('keeps sub-dollar hourly rates in money precision', () => {
    expect(formatComputeHourlyRate(0.05, 'en')).toBe('$1.80');
    expect(formatComputeHourlyRate(0, 'en')).toBe('$0.00');
  });
});
