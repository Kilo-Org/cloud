import { afterEach, describe, expect, test } from '@jest/globals';
import {
  getSavingsBaseline,
  SavingsBaselineError,
  type SavingsBaseline,
} from '@/lib/usage-analytics/savings-baseline';
import { SAVINGS_BASELINE_ERROR_CODES } from '@/lib/usage-analytics/savings-baseline-policy';
import { DailySavingsOutputSchema } from '@/routers/auto-routing-analytics-schemas';
import { getCachedSavingsBaselines } from './savings-baseline-cache';

jest.mock('@/lib/usage-analytics/savings-baseline', () => ({
  ...jest.requireActual<object>('@/lib/usage-analytics/savings-baseline'),
  getSavingsBaseline: jest.fn(),
}));

const readBaseline = jest.mocked(getSavingsBaseline);
const efficient = { model: 'm', router: 'efficient' } as SavingsBaseline;

// Each test reads its own UTC day, so no test reuses another's cache entry.
const at = (day: string, time = '10:00:00') => new Date(`${day}T${time}.000Z`);
// The ambient clock stands still, so only the injected `now` can expire an entry.
jest.spyOn(Date, 'now').mockImplementation(() => 0);

afterEach(() => {
  readBaseline.mockReset();
});

describe('getCachedSavingsBaselines', () => {
  test('shares one read of both routers per UTC day and refreshes it after an hour', async () => {
    readBaseline.mockImplementation(async ({ router }) =>
      router === 'efficient' ? efficient : null
    );
    const now = at('2026-12-10');

    const results = await Promise.all([
      getCachedSavingsBaselines(now),
      getCachedSavingsBaselines(now),
    ]);
    await getCachedSavingsBaselines(at('2026-12-10', '10:59:00'));

    const expected = { status: 'ok', baselines: { efficient, frontier: null } };
    expect(results).toEqual([expected, expected]);
    expect(readBaseline).toHaveBeenCalledTimes(2);
    expect(readBaseline.mock.calls.map(([options]) => options)).toEqual([
      { reportEnd: new Date('2026-12-10T00:00:00.000Z'), router: 'efficient' },
      { reportEnd: new Date('2026-12-10T00:00:00.000Z'), router: 'frontier' },
    ]);

    await getCachedSavingsBaselines(at('2026-12-10', '11:00:00'));
    expect(readBaseline).toHaveBeenCalledTimes(4);

    await getCachedSavingsBaselines(at('2026-12-11'));
    expect(readBaseline).toHaveBeenCalledTimes(6);
  });

  test('returns typed reasons without upstream text and caches the failure briefly', async () => {
    readBaseline.mockRejectedValue(new SavingsBaselineError('coverage'));
    await expect(getCachedSavingsBaselines(at('2026-12-12'))).resolves.toEqual({
      status: 'unavailable',
      reason: 'coverage',
    });
    await getCachedSavingsBaselines(at('2026-12-12', '10:00:30'));
    expect(readBaseline).toHaveBeenCalledTimes(2);

    readBaseline.mockRejectedValue(new Error('upstream 503: secret body'));
    const result = await getCachedSavingsBaselines(at('2026-12-12', '10:01:01'));
    expect(result).toEqual({ status: 'unavailable', reason: 'benchmark' });
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  test('serves the baseline read earlier that day while a refresh fails', async () => {
    readBaseline.mockResolvedValue(efficient);
    await getCachedSavingsBaselines(at('2026-12-13', '01:00:00'));
    readBaseline.mockRejectedValue(new SavingsBaselineError('spend'));

    await expect(getCachedSavingsBaselines(at('2026-12-13', '03:00:00'))).resolves.toEqual({
      status: 'ok',
      baselines: { efficient, frontier: efficient },
    });
  });

  test('does not serve the previous UTC day baseline when the next day read fails', async () => {
    readBaseline.mockResolvedValue(efficient);
    await getCachedSavingsBaselines(at('2026-12-14', '23:30:00'));
    readBaseline.mockRejectedValue(new SavingsBaselineError('coverage'));

    await expect(getCachedSavingsBaselines(at('2026-12-15', '00:10:00'))).resolves.toEqual({
      status: 'unavailable',
      reason: 'coverage',
    });
  });

  test('every baseline error code and benchmark validate as an output failure reason', () => {
    const reasonSchema = DailySavingsOutputSchema.shape.baselineUnavailableReason;
    for (const code of SAVINGS_BASELINE_ERROR_CODES) {
      expect(reasonSchema.safeParse(code).success).toBe(true);
    }
    expect(reasonSchema.safeParse('benchmark').success).toBe(true);
  });
});
