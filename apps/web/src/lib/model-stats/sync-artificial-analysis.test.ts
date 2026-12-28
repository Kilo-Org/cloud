import { jest } from '@jest/globals';
import type { fetchWithBackoff as FetchWithBackoff } from '@kilocode/web-shared/lib/fetchWithBackoff';

const mockedFetch = jest.fn() as jest.MockedFunction<typeof FetchWithBackoff>;

jest.mock('@kilocode/web-shared/lib/fetchWithBackoff', () => ({
  fetchWithBackoff: mockedFetch,
}));

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { modelStats } from '@kilocode/db/schema';
import { eq, inArray } from 'drizzle-orm';
import { insertTestModelStats } from '@/tests/helpers/model-stats.helper';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';

const openrouterIds = ['aa-sync/matched', 'aa-sync/missing', 'aa-sync/matched-second'];

async function syncArtificialAnalysisBenchmarks() {
  const loaded = await import('./sync-artificial-analysis');
  return loaded.syncArtificialAnalysisBenchmarks();
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function model(slug: string, overrides: Record<string, unknown> = {}) {
  return {
    id: `id-${slug}`,
    name: slug,
    slug,
    release_date: '2026-08-18',
    evaluations: {
      artificial_analysis_coding_index: null,
      scicode: 0.59,
      terminalbench_hard: null,
      aa_lcr: 0.797,
      ifbench: null,
    },
    performance: {
      median_output_tokens_per_second: 80.07,
      median_time_to_first_token_seconds: 2.22,
    },
    performance_v3: {
      mean_output_tokens_per_second: 62.36,
      mean_time_to_first_token_seconds: 3.45,
    },
    ...overrides,
  };
}

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    ARTIFICIAL_ANALYSIS_API_KEY: 'test-artificial-analysis-key',
  });
});

afterEach(async () => {
  jest.restoreAllMocks();
  mockedFetch.mockReset();
  await db.delete(modelStats).where(inArray(modelStats.openrouterId, openrouterIds));
});

describe('syncArtificialAnalysisBenchmarks', () => {
  it('rejects a malformed selected key before entering the fetch retry loop', async () => {
    const name = 'ARTIFICIAL_ANALYSIS_API_KEY';
    const previousReader = globalThis.__kilocodeServerSecretRead;
    const read = jest.fn(
      async (_name: string, _fallback: string) => 'prefix\nsynthetic-aa-header-marker'
    );
    installServerSecretRead(Object.assign(read, { fromSts: (key: string) => key === name }));
    try {
      await expect(syncArtificialAnalysisBenchmarks()).rejects.toThrow(
        /^Invalid provider credential header$/
      );
      expect(read).toHaveBeenCalledWith(name, '');
      expect(mockedFetch).not.toHaveBeenCalled();
    } finally {
      globalThis.__kilocodeServerSecretRead = previousReader;
    }
  });

  it('reports an upstream status without the response body or status text', async () => {
    const marker = 'synthetic-aa-upstream-marker';
    mockedFetch.mockResolvedValue(new Response(marker, { status: 503, statusText: marker }));
    await expect(syncArtificialAnalysisBenchmarks()).rejects.toThrow(
      /^Artificial Analysis API error: 503$/
    );
    expect(mockedFetch).toHaveBeenCalledWith(
      'https://artificialanalysis.ai/api/v2/language/models?page=1',
      { headers: { 'x-api-key': 'test-artificial-analysis-key' } },
      expect.objectContaining({ requestErrorMessage: 'Artificial Analysis API request failed' })
    );
  });

  it.each([
    'synthetic-aa-payload-marker',
    '{"pagination":{"has_more":"synthetic-aa-payload-marker"}}',
  ])('rejects malformed provider data without JSON or schema diagnostics', async body => {
    mockedFetch.mockResolvedValue(new Response(body));
    const result = syncArtificialAnalysisBenchmarks();
    await expect(result).rejects.toHaveProperty(
      'message',
      'Artificial Analysis API returned invalid payload'
    );
    await expect(result).rejects.not.toHaveProperty('cause');
  });

  it('pages the pro language-models endpoint and stores the replacement fields', async () => {
    const matched = await insertTestModelStats({
      openrouterId: 'aa-sync/matched',
      aaSlug: 'glm-5-3',
      codingIndex: '12.00',
    });
    await insertTestModelStats({ openrouterId: 'aa-sync/missing', aaSlug: 'not-in-aa' });

    mockedFetch
      .mockResolvedValueOnce(
        jsonResponse({
          data: [model('glm-5-3')],
          pagination: { has_more: true },
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: [model('other-model')],
          pagination: { has_more: false },
        })
      );

    await expect(syncArtificialAnalysisBenchmarks()).resolves.toEqual({
      success: true,
      matchedCount: 1,
      unmatchedCount: 1,
    });

    expect(mockedFetch).toHaveBeenCalledTimes(2);
    expect(mockedFetch.mock.calls.map(call => call[0])).toEqual([
      'https://artificialanalysis.ai/api/v2/language/models?page=1',
      'https://artificialanalysis.ai/api/v2/language/models?page=2',
    ]);

    const [stored] = await db.select().from(modelStats).where(eq(modelStats.id, matched.id));
    expect(stored?.codingIndex).toBeNull();
    expect(stored?.speedTokensPerSec).toBe('80.07');
    expect(stored?.releaseDate).toBe('2026-08-18');
    expect(stored?.benchmarks?.artificialAnalysis).toMatchObject({
      sciCode: 0.59,
      lcr: 0.797,
      timeToFirstTokenSeconds: 2.22,
    });
    expect(stored?.benchmarks?.artificialAnalysis).not.toHaveProperty('liveCodeBench');
  });

  it('falls back to the free endpoint and performance v3 when pro returns 403', async () => {
    const matched = await insertTestModelStats({
      openrouterId: 'aa-sync/matched',
      aaSlug: 'glm-5-3',
    });

    mockedFetch
      .mockResolvedValueOnce(jsonResponse({ error: 'forbidden' }, 403))
      .mockResolvedValueOnce(
        jsonResponse({
          data: [
            model('glm-5-3', {
              evaluations: { artificial_analysis_coding_index: null },
              performance: {
                median_output_tokens_per_second: null,
                median_time_to_first_token_seconds: null,
              },
            }),
          ],
          pagination: { has_more: false },
        })
      );

    await expect(syncArtificialAnalysisBenchmarks()).resolves.toMatchObject({
      success: true,
      matchedCount: 1,
    });

    expect(mockedFetch.mock.calls.map(call => call[0])).toEqual([
      'https://artificialanalysis.ai/api/v2/language/models?page=1',
      'https://artificialanalysis.ai/api/v2/language/models/free?page=1',
    ]);

    const [stored] = await db.select().from(modelStats).where(eq(modelStats.id, matched.id));
    expect(stored?.speedTokensPerSec).toBe('62.36');
    expect(stored?.benchmarks?.artificialAnalysis?.timeToFirstTokenSeconds).toBe(3.45);
  });

  it('keeps already fetched pro models when a later page is forbidden', async () => {
    const matched = await insertTestModelStats({
      openrouterId: 'aa-sync/matched',
      aaSlug: 'glm-5-3',
    });
    mockedFetch
      .mockResolvedValueOnce(
        jsonResponse({ data: [model('glm-5-3')], pagination: { has_more: true } })
      )
      .mockResolvedValueOnce(jsonResponse({ error: 'forbidden' }, 403));

    await expect(syncArtificialAnalysisBenchmarks()).resolves.toMatchObject({
      success: true,
      matchedCount: 1,
    });
    expect(mockedFetch.mock.calls.map(call => call[0])).toEqual([
      'https://artificialanalysis.ai/api/v2/language/models?page=1',
      'https://artificialanalysis.ai/api/v2/language/models?page=2',
    ]);
    const [stored] = await db.select().from(modelStats).where(eq(modelStats.id, matched.id));
    expect(stored?.speedTokensPerSec).toBe('80.07');
  });

  it('updates all matched models in a single set-based statement', async () => {
    const existingEnkrypt = {
      model_name: 'existing',
      provider: 'existing',
      ingestedAt: '2026-01-01T00:00:00.000Z',
      evaluatedAt: null,
    };
    await insertTestModelStats({
      openrouterId: 'aa-sync/matched',
      aaSlug: 'glm-5-3',
      benchmarks: { enkrypt: existingEnkrypt },
    });
    await insertTestModelStats({
      openrouterId: 'aa-sync/matched-second',
      aaSlug: 'other-model',
    });
    mockedFetch.mockResolvedValue(
      jsonResponse({
        data: [
          model('glm-5-3', {
            evaluations: {
              artificial_analysis_coding_index: 42.5,
              scicode: 0.59,
              terminalbench_hard: null,
              aa_lcr: 0.797,
              ifbench: null,
            },
          }),
          model('other-model'),
        ],
        pagination: { has_more: false },
      })
    );

    const updateSpy = jest.spyOn(db, 'update');
    await expect(syncArtificialAnalysisBenchmarks()).resolves.toEqual({
      success: true,
      matchedCount: 2,
      unmatchedCount: 0,
    });
    expect(updateSpy).toHaveBeenCalledTimes(1);

    const rows = await db
      .select()
      .from(modelStats)
      .where(inArray(modelStats.openrouterId, openrouterIds));
    const storedFirst = rows.find(row => row.openrouterId === 'aa-sync/matched');
    const storedSecond = rows.find(row => row.openrouterId === 'aa-sync/matched-second');
    expect(storedFirst?.codingIndex).toBe('42.50');
    expect(storedFirst?.speedTokensPerSec).toBe('80.07');
    expect(storedFirst?.benchmarks?.enkrypt).toEqual(existingEnkrypt);
    expect(storedFirst?.benchmarks?.artificialAnalysis).toMatchObject({ codingIndex: 42.5 });
    expect(storedSecond?.speedTokensPerSec).toBe('80.07');
    expect(storedSecond?.benchmarks?.artificialAnalysis).toMatchObject({
      sciCode: 0.59,
      lcr: 0.797,
    });
  });

  it('returns models already fetched when pagination does not end', async () => {
    const matched = await insertTestModelStats({
      openrouterId: 'aa-sync/matched',
      aaSlug: 'glm-5-3',
    });
    mockedFetch.mockImplementation(async () =>
      jsonResponse({ data: [model('glm-5-3')], pagination: { has_more: true } })
    );

    await expect(syncArtificialAnalysisBenchmarks()).resolves.toMatchObject({
      success: true,
      matchedCount: 1,
    });
    expect(mockedFetch).toHaveBeenCalledTimes(50);
    const [stored] = await db.select().from(modelStats).where(eq(modelStats.id, matched.id));
    expect(stored?.releaseDate).toBe('2026-08-18');
  });
});
