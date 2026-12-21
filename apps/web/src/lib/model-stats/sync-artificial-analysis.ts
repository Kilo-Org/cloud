import { db } from '@kilocode/web-shared/lib/drizzle';
import { modelStats } from '@kilocode/db/schema';
import { eq, sql, isNotNull } from 'drizzle-orm';
import { fetchWithBackoff } from '@kilocode/web-shared/lib/fetchWithBackoff';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { providerApiKeyHeaderValue } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-api-key-header';
import * as z from 'zod';

/**
 * Sync Artificial Analysis benchmarks
 *
 * Fetches benchmark data from Artificial Analysis API and updates the
 * benchmarks field in model_stats for ALL models that have an aaSlug set.
 *
 * Matching strategy:
 * 1. Query all models with aaSlug set in the database
 * 2. Match against AA API response using the aaSlug
 * 3. Update benchmarks for all matched models (not just preferred ones)
 */
export async function syncArtificialAnalysisBenchmarks() {
  const apiKey = await readServerSecret('ARTIFICIAL_ANALYSIS_API_KEY');
  if (!apiKey) {
    console.log('[artificial-analysis] Skipping sync - API key not configured');
    return;
  }

  console.log('[artificial-analysis] Fetching benchmarks...');

  const aaModels = await fetchArtificialAnalysisModels(apiKey);
  if (!aaModels || aaModels.length === 0) {
    console.warn('[artificial-analysis] No models returned from API');
    return;
  }

  console.log(`[artificial-analysis] Fetched ${aaModels.length} models from API`);

  // Fetch ALL models that have aaSlug set (not just preferred ones)
  const dbModels = await db.select().from(modelStats).where(isNotNull(modelStats.aaSlug));

  console.log(`[artificial-analysis] Found ${dbModels.length} models with aaSlug mappings`);

  const aaModelBySlug = new Map(
    aaModels.filter(model => model.slug).map(model => [model.slug, model])
  );

  const changes: Array<{
    id: string;
    coding_index: string | null;
    speed_tokens_per_sec: string | null;
    release_date: string | null;
    benchmarks: unknown;
  }> = [];
  const unmatchedModels: string[] = [];

  for (const dbModel of dbModels) {
    // Only process models that have an aaSlug set
    if (!dbModel.aaSlug) {
      unmatchedModels.push(`${dbModel.openrouterId} (no aaSlug set)`);
      continue;
    }

    const aaModel = aaModelBySlug.get(dbModel.aaSlug);

    if (aaModel) {
      const benchmarkData = extractBenchmarkData(aaModel);

      changes.push({
        id: dbModel.id,
        coding_index: benchmarkData.codingIndex ? String(benchmarkData.codingIndex) : null,
        speed_tokens_per_sec: benchmarkData.speedTokensPerSec
          ? String(benchmarkData.speedTokensPerSec)
          : null,
        release_date: aaModel.release_date || null,
        benchmarks: benchmarkData.benchmarks,
      });
    } else {
      unmatchedModels.push(`${dbModel.openrouterId} (aaSlug: ${dbModel.aaSlug} not found in AA)`);
    }
  }

  // Execute batch updates in a single set-based statement
  if (changes.length > 0) {
    await db
      .update(modelStats)
      .set({
        codingIndex: sql`changes.coding_index`,
        speedTokensPerSec: sql`changes.speed_tokens_per_sec`,
        releaseDate: sql`changes.release_date`,
        // JSONB merge: || operator merges objects, replacing the artificialAnalysis
        // key if it exists while preserving other benchmark sources (e.g., internal data)
        benchmarks: sql`COALESCE(${modelStats.benchmarks}, '{}'::jsonb) || jsonb_build_object('artificialAnalysis', changes.benchmarks)`,
      })
      .from(
        sql`jsonb_to_recordset(${JSON.stringify(changes)}::jsonb) AS changes(id uuid, coding_index numeric, speed_tokens_per_sec numeric, release_date date, benchmarks jsonb)`
      )
      .where(eq(modelStats.id, sql`changes.id`));
    console.log(`[artificial-analysis] Updated ${changes.length} models with benchmarks`);
  } else {
    console.log('[artificial-analysis] No matching models found');
  }

  if (unmatchedModels.length > 0) {
    console.log(
      `[artificial-analysis] Models without mapping (${unmatchedModels.length}):`,
      unmatchedModels.slice(0, 10)
    );
  }

  return {
    success: true,
    matchedCount: changes.length,
    unmatchedCount: unmatchedModels.length,
  };
}

// Legacy `/api/v2/data/llms/models` returns 410. Pro list is the field-compatible
// replacement; free keys get 403 and must use the free sibling.
const LANGUAGE_MODELS_URL = 'https://artificialanalysis.ai/api/v2/language/models';
const LANGUAGE_MODELS_FREE_URL = 'https://artificialanalysis.ai/api/v2/language/models/free';
const MAX_MODEL_PAGES = 50;

async function fetchArtificialAnalysisModels(apiKey: string): Promise<ArtificialAnalysisModel[]> {
  const apiKeyHeader = providerApiKeyHeaderValue(apiKey, 'raw');
  const proModels = await fetchModelPages(LANGUAGE_MODELS_URL, apiKeyHeader);
  if (proModels !== 'forbidden') return proModels;

  console.log('[artificial-analysis] Pro models endpoint returned 403, using free endpoint');
  const freeModels = await fetchModelPages(LANGUAGE_MODELS_FREE_URL, apiKeyHeader);
  if (freeModels === 'forbidden') {
    throw new Error(
      'Artificial Analysis API error: 403 subscription does not cover language models'
    );
  }
  return freeModels;
}

async function fetchModelPages(
  url: string,
  apiKey: string
): Promise<ArtificialAnalysisModel[] | 'forbidden'> {
  const models: ArtificialAnalysisModel[] = [];

  for (let page = 1; page <= MAX_MODEL_PAGES; page++) {
    const response = await fetchWithBackoff(
      `${url}?page=${page}`,
      { headers: { 'x-api-key': apiKey } },
      {
        baseDelayMs: 1000,
        maxDelayMs: 10000,
        retryResponse: r => r.status === 429 || r.status >= 500,
        requestErrorMessage: 'Artificial Analysis API request failed',
      }
    );

    if (response.status === 403) {
      if (page === 1) return 'forbidden';
      console.warn(
        `[artificial-analysis] Page ${page} returned 403; keeping ${models.length} models already fetched`
      );
      return models;
    }

    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`Artificial Analysis API error: ${response.status}`);
    }

    const parsed = ArtificialAnalysisResponseSchema.safeParse(
      await response.json().catch(() => null)
    );
    if (!parsed.success) {
      throw new Error('Artificial Analysis API returned invalid payload');
    }
    models.push(...(parsed.data.data ?? []));
    if (!parsed.data.pagination?.has_more) return models;
  }

  console.warn(
    `[artificial-analysis] Pagination exceeded ${MAX_MODEL_PAGES} pages; using ${models.length} models already fetched`
  );
  return models;
}

function extractBenchmarkData(aaModel: ArtificialAnalysisModel) {
  const lastUpdated = new Date().toISOString();
  const evals = aaModel.evaluations || {};
  // `performance` medians are null from 2026-12-10; v3 means are the replacement.
  const speedTokensPerSec =
    aaModel.performance?.median_output_tokens_per_second ??
    aaModel.performance_v3?.mean_output_tokens_per_second ??
    null;
  const timeToFirstTokenSeconds =
    aaModel.performance?.median_time_to_first_token_seconds ??
    aaModel.performance_v3?.mean_time_to_first_token_seconds;

  return {
    codingIndex: evals.artificial_analysis_coding_index ?? null,
    speedTokensPerSec,
    benchmarks: {
      codingIndex: evals.artificial_analysis_coding_index,
      sciCode: evals.scicode,
      terminalBenchHard: evals.terminalbench_hard,
      lcr: evals.aa_lcr,
      ifBench: evals.ifbench,
      timeToFirstTokenSeconds,
      lastUpdated,
    },
  };
}

const nullableNumber = z.number().nullable().optional();

const ArtificialAnalysisModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  release_date: z.string().nullable().optional(),
  evaluations: z
    .object({
      artificial_analysis_coding_index: nullableNumber,
      scicode: nullableNumber,
      terminalbench_hard: nullableNumber,
      aa_lcr: nullableNumber,
      ifbench: nullableNumber,
    })
    .optional(),
  performance: z
    .object({
      median_output_tokens_per_second: nullableNumber,
      median_time_to_first_token_seconds: nullableNumber,
    })
    .nullable()
    .optional(),
  performance_v3: z
    .object({
      mean_output_tokens_per_second: nullableNumber,
      mean_time_to_first_token_seconds: nullableNumber,
    })
    .nullable()
    .optional(),
});

const ArtificialAnalysisResponseSchema = z.object({
  data: z.array(ArtificialAnalysisModelSchema).optional(),
  pagination: z
    .object({
      has_more: z.boolean(),
    })
    .optional(),
});

type ArtificialAnalysisModel = z.infer<typeof ArtificialAnalysisModelSchema>;
