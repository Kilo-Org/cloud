import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { nextFixtureId } from '@kilocode/web-shared/tests/helpers/fixture-id.helper';
import { insertTestModelStats } from '@/tests/helpers/model-stats.helper';
import { modelStats } from '@kilocode/db/schema';
import type { ModelStatsChartData } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { posthogQuery } from '@/lib/posthog-query';
import { syncInternalUsageStats } from './sync-internal-data';

jest.mock('@/lib/posthog-query', () => ({ posthogQuery: jest.fn() }));

const mockPosthogQuery = jest.mocked(posthogQuery);
const suffix = nextFixtureId('fixture');
const normalizedName = `claude-internal-sync-${suffix}`;
const openrouterId = `anthropic/${normalizedName}`;
const oldUpdatedAt = '2000-01-01T00:00:00.000Z';

describe('syncInternalUsageStats with PostgreSQL', () => {
  beforeEach(() => {
    mockPosthogQuery.mockReset();
    mockPosthogQuery.mockImplementation(async name => {
      if (name === 'sync-model-stats-internal') {
        return {
          status: 'ok',
          body: {
            results: [
              ['code', 2, normalizedName, 100],
              ['ask', 1, openrouterId, 50],
            ],
          },
        };
      }
      if (name === 'sync-model-stats-weekly-tokens') {
        return {
          status: 'ok',
          body: {
            results: [
              ['2026-01-01', normalizedName, 10],
              ['2026-01-02', normalizedName, 20],
            ],
          },
        };
      }
      throw new Error(`Unexpected PostHog query: ${name}`);
    });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await db.delete(modelStats).where(eq(modelStats.openrouterId, openrouterId));
  });

  it('narrows the select and batches merged chartData updates into one statement', async () => {
    const existing = await insertTestModelStats({
      openrouterId,
      updatedAt: oldUpdatedAt,
      chartData: { retained: true, last7DaysTokens: 7 } as unknown as ModelStatsChartData,
    });
    const selectSpy = jest.spyOn(db, 'select');
    const executeSpy = jest.spyOn(db, 'execute');
    const updateSpy = jest.spyOn(db, 'update');

    await syncInternalUsageStats();

    expect(selectSpy).toHaveBeenCalledWith({
      id: modelStats.id,
      openrouterId: modelStats.openrouterId,
    });
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).not.toHaveBeenCalled();

    const [stored] = await db.select().from(modelStats).where(eq(modelStats.id, existing.id));
    if (!stored) throw new Error('Expected stored model stats');
    const chartData = stored.chartData as unknown as Record<string, unknown>;
    expect(chartData).toMatchObject({
      retained: true,
      last7DaysTokens: 50,
      modeRankings: { ask: 1 },
      weeklyTokenUsage: {
        dataPoints: [
          { date: '2026-01-01', tokens: 10 },
          { date: '2026-01-02', tokens: 20 },
        ],
      },
    });
    expect(chartData.modeRankings).toEqual({
      ask: 1,
      lastUpdated: expect.any(String),
    });
    expect(new Date(stored.updatedAt).getTime()).toBeGreaterThan(new Date(oldUpdatedAt).getTime());
  });

  it('handles reserved and unrecognized PostHog keys without corrupting shared state', async () => {
    await insertTestModelStats({ openrouterId, updatedAt: oldUpdatedAt, chartData: {} });

    mockPosthogQuery.mockImplementation(async name => {
      if (name === 'sync-model-stats-internal') {
        return {
          status: 'ok',
          body: {
            results: [
              ['code', 99, '__proto__', 10],
              ['code', 5, 'constructor', 10],
              ['code', 3, 'toString', 10],
              ['invalidMode', 7, normalizedName, 10],
              ['code', 2, normalizedName, 40],
            ],
          },
        };
      }
      if (name === 'sync-model-stats-weekly-tokens') {
        return {
          status: 'ok',
          body: {
            results: [
              ['2026-01-01', '__proto__', 10],
              ['2026-01-02', 'constructor', 20],
              ['2026-01-03', 'toString', 30],
              ['2026-01-04', normalizedName, 15],
            ],
          },
        };
      }
      throw new Error(`Unexpected PostHog query: ${name}`);
    });

    await expect(syncInternalUsageStats()).resolves.toBeUndefined();

    expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'code')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'invalidMode')).toBe(false);

    const [stored] = await db
      .select()
      .from(modelStats)
      .where(eq(modelStats.openrouterId, openrouterId));
    if (!stored) throw new Error('Expected stored model stats');
    const chartData = stored.chartData as unknown as Record<string, unknown>;
    expect(chartData).toMatchObject({
      last7DaysTokens: 50,
      modeRankings: { code: 2 },
      weeklyTokenUsage: {
        dataPoints: [{ date: '2026-01-04', tokens: 15 }],
      },
    });
    expect(chartData.modeRankings).toEqual({
      code: 2,
      lastUpdated: expect.any(String),
    });
  });

  it('persists token totals for models only seen under unlisted modes', async () => {
    await insertTestModelStats({ openrouterId, updatedAt: oldUpdatedAt, chartData: {} });

    mockPosthogQuery.mockImplementation(async name => {
      if (name === 'sync-model-stats-internal') {
        return {
          status: 'ok',
          body: {
            results: [['plan', 1, normalizedName, 75]],
          },
        };
      }
      if (name === 'sync-model-stats-weekly-tokens') {
        return {
          status: 'ok',
          body: {
            results: [],
          },
        };
      }
      throw new Error(`Unexpected PostHog query: ${name}`);
    });

    await syncInternalUsageStats();

    const [stored] = await db
      .select()
      .from(modelStats)
      .where(eq(modelStats.openrouterId, openrouterId));
    if (!stored) throw new Error('Expected stored model stats');
    const chartData = stored.chartData as unknown as Record<string, unknown>;
    expect(chartData).toEqual({ last7DaysTokens: 75 });
  });
});
