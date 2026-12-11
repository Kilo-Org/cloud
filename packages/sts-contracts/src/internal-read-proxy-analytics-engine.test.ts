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
