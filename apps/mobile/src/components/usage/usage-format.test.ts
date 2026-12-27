import { describe, expect, test } from 'vitest';

import {
  formatComputeAmount,
  formatComputeHourlyRate,
  humanizeDimension,
  projectDisplayLabel,
  projectDisplayLabels,
} from './usage-format';

const FIRST_ROUTER_ID = '00000000-0000-4000-8000-000000000001';
const SECOND_ROUTER_ID = '00000000-0000-4000-8000-000000000002';
const UNATTRIBUTED = 'Unattributed';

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

describe('projectDisplayLabel', () => {
  test('names a benchmark pool and keeps ordinary projects unchanged', () => {
    const pool = `Auto-routing benchmarks / org/my-pool/${FIRST_ROUTER_ID}`;
    expect(projectDisplayLabel(pool, UNATTRIBUTED)).toBe('my-pool (benchmark pool)');
    expect(projectDisplayLabel('handbook', UNATTRIBUTED)).toBe('handbook');
  });

  test('labels the empty warehouse sentinel as unattributed', () => {
    expect(projectDisplayLabel('', UNATTRIBUTED)).toBe(UNATTRIBUTED);
  });

  test('does not treat malformed reserved values as a benchmark pool', () => {
    for (const value of [
      'Auto-routing benchmarks / org/my-pool',
      'Auto-routing benchmarks / org/my-pool/not-a-uuid',
      `Auto-routing benchmarks / team/my-pool/${FIRST_ROUTER_ID}`,
      'Auto-routing benchmarks / platform',
    ]) {
      expect(projectDisplayLabel(value, UNATTRIBUTED)).toBe(value);
    }
  });
});

describe('projectDisplayLabels', () => {
  test('disambiguates pools that share a slug and leaves the rest plain', () => {
    const first = `Auto-routing benchmarks / org/shared/${FIRST_ROUTER_ID}`;
    const second = `Auto-routing benchmarks / org/shared/${SECOND_ROUTER_ID}`;
    const solo = `Auto-routing benchmarks / user/solo/${FIRST_ROUTER_ID}`;
    const labels = projectDisplayLabels([first, second, solo, 'handbook', ''], UNATTRIBUTED);

    expect(labels.get(first)).toBe(`shared (benchmark pool, ${FIRST_ROUTER_ID.slice(-8)})`);
    expect(labels.get(second)).toBe(`shared (benchmark pool, ${SECOND_ROUTER_ID.slice(-8)})`);
    expect(labels.get(first)).not.toBe(labels.get(second));
    expect(labels.get(solo)).toBe('solo (benchmark pool)');
    expect(labels.get('handbook')).toBe('handbook');
    expect(labels.get('')).toBe(UNATTRIBUTED);
    expect(labels.size).toBe(5);
  });

  test('disambiguates pools whose router ids share a long prefix', () => {
    const first = `Auto-routing benchmarks / org/shared/${FIRST_ROUTER_ID}`;
    const second = `Auto-routing benchmarks / org/shared/${SECOND_ROUTER_ID}`;
    const labels = projectDisplayLabels([first, second], UNATTRIBUTED);
    expect(labels.get(first)).not.toBe(labels.get(second));
    expect(labels.get(first)).toContain('shared (benchmark pool, ');
  });

  test('labels a single pool without a router suffix', () => {
    const pool = `Auto-routing benchmarks / user/only/${FIRST_ROUTER_ID}`;
    expect(projectDisplayLabels([pool], UNATTRIBUTED).get(pool)).toBe('only (benchmark pool)');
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
