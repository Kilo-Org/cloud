import { describe, expect, it } from 'vitest';
import {
  InternalReadProxyAeSqlRequestSchema,
  InternalReadProxyAeSqlResultSchema,
} from './internal-read-proxy-analytics-engine';

const sql = 'SELECT blob1 FROM o11y_api_metrics';

describe('Analytics Engine SQL contracts', () => {
  it('trims SQL and accepts omitted options or the allowed option endpoints', () => {
    expect(InternalReadProxyAeSqlRequestSchema.parse({ sql: ` ${sql}\n` })).toEqual({ sql });
    for (const options of [
      { maxRows: 1, timeoutMs: 1_000 },
      { maxRows: 1_000, timeoutMs: 30_000 },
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
    { sql, maxRows: 1_001 },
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
});
