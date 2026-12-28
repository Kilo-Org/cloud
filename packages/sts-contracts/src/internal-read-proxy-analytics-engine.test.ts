import { describe, expect, it, vi } from 'vitest';
import { INTERNAL_READ_PROXY_MAX_RESULT_ROWS } from './internal-read-proxy';
import type * as InternalReadProxyModule from './internal-read-proxy';
import {
  AUTO_ROUTING_CLASSIFIER_METRICS_DATASET,
  INTERNAL_AUTH_ANALYTICS_DATASET,
  INTERNAL_READ_PROXY_AE_ALLOWED_DATASETS,
  InternalReadProxyAeSqlRequestSchema,
  InternalReadProxyAeSqlResultSchema,
  O11Y_API_METRICS_DATASET,
  O11Y_SESSION_METRICS_DATASET,
} from './internal-read-proxy-analytics-engine';

const sql = 'SELECT blob1 FROM o11y_api_metrics';

describe('Analytics Engine SQL contracts', () => {
  it('allows the shared internal-auth counter dataset in the query allowlist', () => {
    expect(INTERNAL_AUTH_ANALYTICS_DATASET).toBe('kilo_internal_auth');
    expect(INTERNAL_READ_PROXY_AE_ALLOWED_DATASETS).toContain(INTERNAL_AUTH_ANALYTICS_DATASET);
  });

  it('allows the shared auto-routing classifier dataset in the query allowlist', () => {
    expect(AUTO_ROUTING_CLASSIFIER_METRICS_DATASET).toBe('auto_routing_classifier_metrics_v2');
    expect(INTERNAL_READ_PROXY_AE_ALLOWED_DATASETS).toContain(
      AUTO_ROUTING_CLASSIFIER_METRICS_DATASET
    );
  });

  it('allows the shared o11y datasets in the query allowlist', () => {
    expect(O11Y_API_METRICS_DATASET).toBe('o11y_api_metrics');
    expect(O11Y_SESSION_METRICS_DATASET).toBe('o11y_session_metrics');
    expect(INTERNAL_READ_PROXY_AE_ALLOWED_DATASETS).toContain(O11Y_API_METRICS_DATASET);
    expect(INTERNAL_READ_PROXY_AE_ALLOWED_DATASETS).toContain(O11Y_SESSION_METRICS_DATASET);
  });

  it('trims SQL and accepts omitted options or the allowed option endpoints', () => {
    expect(InternalReadProxyAeSqlRequestSchema.parse({ sql: ` ${sql}\n` })).toEqual({ sql });
    for (const options of [
      { maxRows: 1, timeoutMs: 1_000 },
      { maxRows: INTERNAL_READ_PROXY_MAX_RESULT_ROWS, timeoutMs: 30_000 },
    ]) {
      expect(InternalReadProxyAeSqlRequestSchema.parse({ sql, ...options })).toEqual({
        sql,
        ...options,
      });
    }
  });

  it.each([
    { sql: ' \n ' },
    { sql: 'x'.repeat(16_385) },
    { sql, maxRows: 0 },
    { sql, maxRows: INTERNAL_READ_PROXY_MAX_RESULT_ROWS + 1 },
    { sql, maxRows: 1.5 },
    { sql, timeoutMs: 999 },
    { sql, timeoutMs: 30_001 },
    { sql, timeoutMs: '1000' },
    { sql, dataset: 'o11y_api_metrics' },
  ])('refuses invalid request fields (case %#)', body => {
    expect(InternalReadProxyAeSqlRequestSchema.safeParse(body).success).toBe(false);
  });

  it('accepts empty results and shared errors but refuses impossible result metadata', () => {
    const result = {
      status: 'ok',
      columns: [{ name: 'blob1', type: 'String' }],
      rows: [],
      rowCount: 0,
      truncated: false,
      durationMs: 1,
    };
    expect(InternalReadProxyAeSqlResultSchema.parse(result)).toEqual(result);
    expect(InternalReadProxyAeSqlResultSchema.parse({ status: 'not_configured' })).toEqual({
      status: 'not_configured',
    });
    expect(InternalReadProxyAeSqlResultSchema.safeParse({ ...result, rowCount: -1 }).success).toBe(
      false
    );
    expect(
      InternalReadProxyAeSqlResultSchema.safeParse({ ...result, durationMs: 0.1 }).success
    ).toBe(false);
  });

  it('accepts 200 columns and rejects wider results', () => {
    const column = { name: 'v', type: 'UInt64' };
    const row = Array.from({ length: 200 }, () => 1);
    const result = {
      status: 'ok',
      columns: Array.from({ length: 200 }, () => column),
      rows: [row],
      rowCount: 1,
      truncated: false,
      durationMs: 1,
    };
    expect(InternalReadProxyAeSqlResultSchema.safeParse(result).success).toBe(true);
    expect(
      InternalReadProxyAeSqlResultSchema.safeParse({
        ...result,
        columns: [...result.columns, column],
        rows: [[...row, 1]],
      }).success
    ).toBe(false);
  });

  it('bounds result rows and rowCount at the shared result-row limit', () => {
    const column = { name: 'v', type: 'UInt64' };
    const rows = Array.from({ length: INTERNAL_READ_PROXY_MAX_RESULT_ROWS }, () => [1]);
    const result = {
      status: 'ok',
      columns: [column],
      rows,
      rowCount: INTERNAL_READ_PROXY_MAX_RESULT_ROWS,
      truncated: false,
      durationMs: 1,
    };
    expect(InternalReadProxyAeSqlResultSchema.safeParse(result).success).toBe(true);
    expect(
      InternalReadProxyAeSqlResultSchema.safeParse({
        ...result,
        rows: [...rows, [1]],
        rowCount: INTERNAL_READ_PROXY_MAX_RESULT_ROWS + 1,
      }).success
    ).toBe(false);
  });

  it('derives both schema row bounds from the shared result-row constant', async () => {
    const driftedLimit = 7;
    vi.resetModules();
    vi.doMock('./internal-read-proxy', async () => {
      const actual = await vi.importActual<typeof InternalReadProxyModule>('./internal-read-proxy');
      return { ...actual, INTERNAL_READ_PROXY_MAX_RESULT_ROWS: driftedLimit };
    });
    try {
      const {
        InternalReadProxyAeSqlRequestSchema: RequestSchema,
        InternalReadProxyAeSqlResultSchema: ResultSchema,
      } = await import('./internal-read-proxy-analytics-engine');
      expect(RequestSchema.safeParse({ sql, maxRows: driftedLimit }).success).toBe(true);
      expect(RequestSchema.safeParse({ sql, maxRows: driftedLimit + 1 }).success).toBe(false);
      const result = {
        status: 'ok',
        columns: [{ name: 'v', type: 'UInt64' }],
        rows: Array.from({ length: driftedLimit }, () => [1]),
        rowCount: driftedLimit,
        truncated: false,
        durationMs: 1,
      };
      expect(ResultSchema.safeParse(result).success).toBe(true);
      expect(
        ResultSchema.safeParse({
          ...result,
          rows: [...result.rows, [1]],
          rowCount: driftedLimit + 1,
        }).success
      ).toBe(false);
    } finally {
      vi.doUnmock('./internal-read-proxy');
      vi.resetModules();
    }
  });

  it.each([
    { rows: [['one']], rowCount: 0 },
    { rows: [[]], rowCount: 1 },
    { rows: [['one', 'two']], rowCount: 1 },
  ])('refuses inconsistent row shape (case %#)', ({ rows, rowCount }) => {
    expect(
      InternalReadProxyAeSqlResultSchema.safeParse({
        status: 'ok',
        columns: [{ name: 'blob1', type: 'String' }],
        rows,
        rowCount,
        truncated: false,
        durationMs: 1,
      }).success
    ).toBe(false);
  });
});
