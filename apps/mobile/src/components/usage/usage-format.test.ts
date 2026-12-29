import { describe, expect, test } from 'vitest';

import {
  formatBenchmarkCost,
  formatComputeAmount,
  formatComputeHourlyRate,
  humanizeDimension,
} from './usage-format';

describe('humanizeDimension', () => {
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

describe('formatBenchmarkCost', () => {
  test('uses two fraction digits for ordinary totals', () => {
    expect(formatBenchmarkCost(1_500_000, 'en')).toBe('$1.50');
    expect(formatBenchmarkCost(0, 'en')).toBe('$0.00');
  });

  test('keeps sub-cent benchmark charges visible with up to six digits', () => {
    expect(formatBenchmarkCost(1_234, 'en')).toBe('$0.001234');
    expect(formatBenchmarkCost(1_234_567, 'en')).toBe('$1.234567');
  });
});
