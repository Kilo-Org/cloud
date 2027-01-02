/**
 * Query helpers for Analytics Engine SQL API.
 *
 * All queries target the `o11y_api_metrics` dataset and use
 * `_sample_interval` weighting for correct results under AE sampling.
 */

import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { z } from 'zod';
import {
  ALERTING_MODEL_ID_MAX_LENGTH,
  AlertingModelIdSchema,
  API_METRICS_BLOB_COLUMNS,
  API_METRICS_DOUBLE_COLUMNS,
} from '@kilocode/app-shared/observability';
import { O11Y_API_METRICS_DATASET } from '@kilocode/sts-contracts';
import { readO11yAnalyticsToken, type O11ySecretsEnv } from '../secrets';

export { AlertingModelIdSchema as ModelIdSchema } from '@kilocode/app-shared/observability';

const BLOB = API_METRICS_BLOB_COLUMNS;
const DOUBLE = API_METRICS_DOUBLE_COLUMNS;

export type AeQueryEnv = O11ySecretsEnv & {
  O11Y_CF_ACCOUNT_ID: string;
};

const WeightedCount = z
  .union([
    z.number(),
    z
      .string()
      .regex(/^\d+(?:\.\d+)?$/)
      .transform(Number),
  ])
  .pipe(z.number().nonnegative());

const WeightedDimension = z.object({
  provider: z.string(),
  model: z.string(),
  client_name: z.string(),
  weighted_total: WeightedCount,
});

const ErrorRateRowSchema = WeightedDimension.extend({ weighted_errors: WeightedCount });
const ErrorRateWindowRowSchema = ErrorRateRowSchema.extend({
  short_weighted_errors: WeightedCount,
  short_weighted_total: WeightedCount,
});
const TtfbExceedRowSchema = WeightedDimension.extend({ weighted_slow: WeightedCount });
const TtfbExceedWindowRowSchema = TtfbExceedRowSchema.extend({
  short_weighted_slow: WeightedCount,
  short_weighted_total: WeightedCount,
});
const ErrorRateBaselineRowSchema = z.object({
  weighted_total_1d: WeightedCount,
  weighted_errors_1d: WeightedCount,
  weighted_total_3d: WeightedCount,
  weighted_errors_3d: WeightedCount,
  weighted_total_7d: WeightedCount,
  weighted_errors_7d: WeightedCount,
});
const TtfbBaseline3dRowSchema = z.object({
  p50_ttfb: WeightedCount,
  p95_ttfb: WeightedCount,
  p99_ttfb: WeightedCount,
  weighted_total: WeightedCount,
});

export type ErrorRateRow = {
  provider: string;
  model: string;
  client_name: string;
  weighted_errors: number;
  weighted_total: number;
};

export type ErrorRateWindowRow = ErrorRateRow & {
  short_weighted_errors: number;
  short_weighted_total: number;
};

export type ErrorRateBaselineRow = {
  weighted_total_1d: number;
  weighted_errors_1d: number;
  weighted_total_3d: number;
  weighted_errors_3d: number;
  weighted_total_7d: number;
  weighted_errors_7d: number;
};

// _sample_interval scales rows back to full volume when AE sampling is enabled.
// https://developers.cloudflare.com/analytics/analytics-engine/sql-api/#sampling

async function queryAnalyticsEngine(
  sql: string,
  env: AeQueryEnv,
  ctx?: SecretsExecutionContext
): Promise<Record<string, unknown>[]> {
  const apiToken = await readO11yAnalyticsToken(env, ctx);
  const url = `https://api.cloudflare.com/client/v4/accounts/${env.O11Y_CF_ACCOUNT_ID}/analytics_engine/sql`;

  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiToken}` },
    body: sql,
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Analytics Engine query failed (${response.status}): ${text}`);
  }

  const { data } = z
    .object({ data: z.array(z.record(z.string(), z.unknown())) })
    .parse(await response.json());
  return data;
}

const MAX_REPORTED_ROW_ISSUES = 10;

type RowValidationIssue = { path: string; code: string };

async function queryWeightedRows<T>(
  sql: string,
  queryName: string,
  schema: z.ZodType<T>,
  env: AeQueryEnv,
  ctx?: SecretsExecutionContext
): Promise<T[]> {
  const rows = await queryAnalyticsEngine(sql, env, ctx);
  const result: T[] = [];
  const issues: RowValidationIssue[] = [];
  const seenIssues = new Set<string>();
  let droppedRows = 0;
  for (const row of rows) {
    const sample = schema.safeParse(row);
    if (sample.success) {
      result.push(sample.data);
      continue;
    }
    droppedRows++;
    for (const issue of sample.error.issues) {
      if (issues.length >= MAX_REPORTED_ROW_ISSUES) break;
      const path = issue.path.map(segment => String(segment)).join('.');
      const key = `${path}:${issue.code}`;
      if (seenIssues.has(key)) continue;
      seenIssues.add(key);
      issues.push({ path, code: issue.code });
    }
  }
  if (droppedRows > 0) {
    console.warn(
      JSON.stringify({
        event: 'o11y_ae_query_rows_dropped',
        query: queryName,
        totalRows: rows.length,
        validRows: result.length,
        droppedRows,
        issues,
      })
    );
  }
  return result;
}

/**
 * Build an Analytics Engine SQL predicate restricting rows to the given models.
 * Returns an empty string when `models` is omitted, and `null` when it is
 * provided but empty (callers then skip the query entirely).
 */
function buildModelFilterSql(models?: Iterable<string>): string | null {
  if (models === undefined) return '';
  const seen = new Set<string>();
  const values: string[] = [];
  for (const model of models) {
    const validated = parseModelId(model);
    if (seen.has(validated)) continue;
    seen.add(validated);
    values.push(escapeSqlString(validated));
  }
  if (values.length === 0) return null;
  if (values.length === 1) return `AND ${BLOB.resolvedModel} = '${values[0]}'`;
  return `AND ${BLOB.resolvedModel} IN (${values.map(value => `'${value}'`).join(', ')})`;
}

function validateWindowRange(longWindowMinutes: number, shortWindowMinutes: number): void {
  if (
    !Number.isFinite(shortWindowMinutes) ||
    shortWindowMinutes <= 0 ||
    !Number.isFinite(longWindowMinutes) ||
    shortWindowMinutes > longWindowMinutes
  ) {
    throw new Error(
      `Invalid window range: short ${shortWindowMinutes}m, long ${longWindowMinutes}m`
    );
  }
}

/**
 * Query error rates grouped by provider, model, and client for a given time window.
 */
export async function queryErrorRates(
  windowMinutes: number,
  minRequests: number,
  env: AeQueryEnv,
  ctx?: SecretsExecutionContext,
  models?: Iterable<string>
): Promise<ErrorRateRow[]> {
  const modelFilter = buildModelFilterSql(models);
  if (modelFilter === null) return [];
  const sql = `
		SELECT
			${BLOB.provider} AS provider,
			${BLOB.resolvedModel} AS model,
			${BLOB.clientName} AS client_name,
			SUM(_sample_interval * IF(${BLOB.isError} = '1', 1, 0)) AS weighted_errors,
			SUM(_sample_interval) AS weighted_total
		FROM ${O11Y_API_METRICS_DATASET}
		WHERE timestamp > NOW() - INTERVAL '${windowMinutes}' MINUTE
			AND ${BLOB.userByok} = '0'
			${modelFilter}
		GROUP BY provider, model, client_name
		HAVING weighted_total >= ${minRequests}
		FORMAT JSON
	`;
  return queryWeightedRows(sql, 'error_rates', ErrorRateRowSchema, env, ctx);
}

/**
 * Query error rates for a long window and its nested short window in one
 * conditional-aggregation scan. The outer WHERE range always covers the short
 * window.
 */
export async function queryErrorRateWindows(
  longWindowMinutes: number,
  shortWindowMinutes: number,
  minRequests: number,
  env: AeQueryEnv,
  ctx?: SecretsExecutionContext,
  models?: Iterable<string>
): Promise<ErrorRateWindowRow[]> {
  validateWindowRange(longWindowMinutes, shortWindowMinutes);
  const modelFilter = buildModelFilterSql(models);
  if (modelFilter === null) return [];
  const sql = `
		SELECT
			${BLOB.provider} AS provider,
			${BLOB.resolvedModel} AS model,
			${BLOB.clientName} AS client_name,
			SUM(_sample_interval * IF(${BLOB.isError} = '1', 1, 0)) AS weighted_errors,
			SUM(_sample_interval) AS weighted_total,
			SUM(IF(timestamp > NOW() - INTERVAL '${shortWindowMinutes}' MINUTE AND ${BLOB.isError} = '1', _sample_interval, 0)) AS short_weighted_errors,
			SUM(IF(timestamp > NOW() - INTERVAL '${shortWindowMinutes}' MINUTE, _sample_interval, 0)) AS short_weighted_total
		FROM ${O11Y_API_METRICS_DATASET}
		WHERE timestamp > NOW() - INTERVAL '${longWindowMinutes}' MINUTE
			AND ${BLOB.userByok} = '0'
			${modelFilter}
		GROUP BY provider, model, client_name
		HAVING weighted_total >= ${minRequests}
		FORMAT JSON
	`;
  return queryWeightedRows(sql, 'error_rate_windows', ErrorRateWindowRowSchema, env, ctx);
}

function escapeSqlString(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll("'", "''");
}

/**
 * Returns the model id when it is safe to interpolate into an Analytics Engine
 * SQL string literal; throws otherwise. Quotes, whitespace, and backslashes are
 * rejected outright.
 */
export function parseModelId(value: string): string {
  const parsed = AlertingModelIdSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`Invalid model id: ${value.slice(0, ALERTING_MODEL_ID_MAX_LENGTH + 1)}`);
  }
  return parsed.data;
}

export async function queryErrorRateBaseline(
  model: string,
  env: AeQueryEnv,
  ctx?: SecretsExecutionContext
): Promise<ErrorRateBaselineRow | null> {
  const modelValue = escapeSqlString(parseModelId(model));
  const sql = `
		SELECT
			SUM(IF(timestamp > NOW() - INTERVAL '1' DAY, _sample_interval, 0)) AS weighted_total_1d,
			SUM(IF(timestamp > NOW() - INTERVAL '1' DAY AND ${BLOB.isError} = '1', _sample_interval, 0)) AS weighted_errors_1d,
			SUM(IF(timestamp > NOW() - INTERVAL '3' DAY, _sample_interval, 0)) AS weighted_total_3d,
			SUM(IF(timestamp > NOW() - INTERVAL '3' DAY AND ${BLOB.isError} = '1', _sample_interval, 0)) AS weighted_errors_3d,
			SUM(IF(timestamp > NOW() - INTERVAL '7' DAY, _sample_interval, 0)) AS weighted_total_7d,
			SUM(IF(timestamp > NOW() - INTERVAL '7' DAY AND ${BLOB.isError} = '1', _sample_interval, 0)) AS weighted_errors_7d
		FROM ${O11Y_API_METRICS_DATASET}
		WHERE ${BLOB.resolvedModel} = '${modelValue}' AND timestamp > NOW() - INTERVAL '7' DAY
		FORMAT JSON
	`;

  const rows = await queryWeightedRows(
    sql,
    'error_rate_baseline',
    ErrorRateBaselineRowSchema,
    env,
    ctx
  );
  return rows[0] ?? null;
}

// --- TTFB queries ---

export type TtfbExceedRow = {
  provider: string;
  model: string;
  client_name: string;
  weighted_slow: number;
  weighted_total: number;
};

export type TtfbExceedWindowRow = TtfbExceedRow & {
  short_weighted_slow: number;
  short_weighted_total: number;
};

function buildTtfbSlowPredicate(
  thresholdGroups: Iterable<[number, Iterable<string>]>
): { allModels: string[]; slowPredicate: string } | null {
  const groups: Array<{ thresholdMs: number; models: string[] }> = [];
  const allModels: string[] = [];
  const seenModels = new Set<string>();

  for (const [thresholdMs, models] of thresholdGroups) {
    if (!Number.isFinite(thresholdMs) || thresholdMs <= 0) {
      throw new Error(`Invalid TTFB threshold: ${thresholdMs}`);
    }
    const validatedModels: string[] = [];
    for (const model of models) {
      const validated = parseModelId(model);
      if (seenModels.has(validated)) continue;
      seenModels.add(validated);
      allModels.push(validated);
      validatedModels.push(escapeSqlString(validated));
    }
    if (validatedModels.length > 0) {
      groups.push({ thresholdMs, models: validatedModels });
    }
  }

  if (allModels.length === 0) return null;

  const predicates = groups.map(({ thresholdMs, models }) => {
    const modelPredicate =
      models.length === 1
        ? `${BLOB.resolvedModel} = '${models[0]}'`
        : `${BLOB.resolvedModel} IN (${models.map(value => `'${value}'`).join(', ')})`;
    return `(${modelPredicate} AND ${DOUBLE.ttfbMs} > ${thresholdMs})`;
  });
  const slowPredicate = predicates.length === 1 ? predicates[0] : `(${predicates.join(' OR ')})`;
  return { allModels, slowPredicate };
}

/**
 * Query TTFB exceed rates for many models at once, each evaluated against its
 * own threshold. Threshold groups share one Analytics Engine query: models are
 * combined into a single slow-request predicate and one model filter.
 *
 * Thresholds must be finite positive numbers and model ids must be valid before
 * any request is issued.
 */
export async function queryTtfbExceedRatesByThresholds(
  windowMinutes: number,
  minRequests: number,
  thresholdGroups: Iterable<[number, Iterable<string>]>,
  env: AeQueryEnv,
  ctx?: SecretsExecutionContext
): Promise<TtfbExceedRow[]> {
  const built = buildTtfbSlowPredicate(thresholdGroups);
  if (!built) return [];

  const modelFilter = buildModelFilterSql(built.allModels);
  if (modelFilter === null) return [];

  const sql = `
		SELECT
			${BLOB.provider} AS provider,
			${BLOB.resolvedModel} AS model,
			${BLOB.clientName} AS client_name,
			SUM(_sample_interval * IF(${built.slowPredicate}, 1, 0)) AS weighted_slow,
			SUM(_sample_interval) AS weighted_total
		FROM ${O11Y_API_METRICS_DATASET}
		WHERE timestamp > NOW() - INTERVAL '${windowMinutes}' MINUTE
			AND ${BLOB.isError} = '0'
			AND ${BLOB.userByok} = '0'
			${modelFilter}
		GROUP BY provider, model, client_name
		HAVING weighted_total >= ${minRequests}
		FORMAT JSON
	`;
  return queryWeightedRows(sql, 'ttfb_exceed_rates', TtfbExceedRowSchema, env, ctx);
}

/**
 * Query TTFB exceed rates for a long window and its nested short window in one
 * conditional-aggregation scan. The outer WHERE range always covers the short
 * window.
 */
export async function queryTtfbExceedRateWindowsByThresholds(
  longWindowMinutes: number,
  shortWindowMinutes: number,
  minRequests: number,
  thresholdGroups: Iterable<[number, Iterable<string>]>,
  env: AeQueryEnv,
  ctx?: SecretsExecutionContext
): Promise<TtfbExceedWindowRow[]> {
  validateWindowRange(longWindowMinutes, shortWindowMinutes);
  const built = buildTtfbSlowPredicate(thresholdGroups);
  if (!built) return [];

  const modelFilter = buildModelFilterSql(built.allModels);
  if (modelFilter === null) return [];

  const sql = `
		SELECT
			${BLOB.provider} AS provider,
			${BLOB.resolvedModel} AS model,
			${BLOB.clientName} AS client_name,
			SUM(_sample_interval * IF(${built.slowPredicate}, 1, 0)) AS weighted_slow,
			SUM(_sample_interval) AS weighted_total,
			SUM(IF(timestamp > NOW() - INTERVAL '${shortWindowMinutes}' MINUTE AND ${built.slowPredicate}, _sample_interval, 0)) AS short_weighted_slow,
			SUM(IF(timestamp > NOW() - INTERVAL '${shortWindowMinutes}' MINUTE, _sample_interval, 0)) AS short_weighted_total
		FROM ${O11Y_API_METRICS_DATASET}
		WHERE timestamp > NOW() - INTERVAL '${longWindowMinutes}' MINUTE
			AND ${BLOB.isError} = '0'
			AND ${BLOB.userByok} = '0'
			${modelFilter}
		GROUP BY provider, model, client_name
		HAVING weighted_total >= ${minRequests}
		FORMAT JSON
	`;
  return queryWeightedRows(sql, 'ttfb_exceed_rate_windows', TtfbExceedWindowRowSchema, env, ctx);
}

export type TtfbBaselineRow = {
  p50_ttfb_3d: number;
  p95_ttfb_3d: number;
  p99_ttfb_3d: number;
  weighted_total_3d: number;
};

/**
 * Query p50/p95/p99 TTFB baselines and request count for a model over the last 3 days.
 * Uses quantileExactWeighted for correct results under AE sampling.
 * Only considers successful requests (isError = '0').
 */
export async function queryTtfbBaseline(
  model: string,
  env: AeQueryEnv,
  ctx?: SecretsExecutionContext
): Promise<TtfbBaselineRow> {
  const modelValue = escapeSqlString(parseModelId(model));
  const sql = `
		SELECT
			quantileExactWeighted(0.50)(${DOUBLE.ttfbMs}, _sample_interval) AS p50_ttfb,
			quantileExactWeighted(0.95)(${DOUBLE.ttfbMs}, _sample_interval) AS p95_ttfb,
			quantileExactWeighted(0.99)(${DOUBLE.ttfbMs}, _sample_interval) AS p99_ttfb,
			SUM(_sample_interval) AS weighted_total
		FROM ${O11Y_API_METRICS_DATASET}
		WHERE ${BLOB.resolvedModel} = '${modelValue}' AND ${BLOB.isError} = '0'
			AND timestamp > NOW() - INTERVAL '3' DAY
		FORMAT JSON
	`;

  const rows = await queryWeightedRows(sql, 'ttfb_baseline', TtfbBaseline3dRowSchema, env, ctx);
  const row = rows[0];

  return {
    p50_ttfb_3d: row?.p50_ttfb ?? 0,
    p95_ttfb_3d: row?.p95_ttfb ?? 0,
    p99_ttfb_3d: row?.p99_ttfb ?? 0,
    weighted_total_3d: row?.weighted_total ?? 0,
  };
}
