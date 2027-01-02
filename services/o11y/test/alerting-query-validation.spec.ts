import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { Hono, type Hono as HonoType } from 'hono';
import {
  AlertingBaselineResponseSchema,
  TtfbBaselineResponseSchema,
} from '@kilocode/app-shared/observability';
import {
  ModelIdSchema,
  parseModelId,
  queryErrorRateBaseline,
  queryErrorRateWindows,
  queryErrorRates,
  queryTtfbBaseline,
  queryTtfbExceedRateWindowsByThresholds,
  queryTtfbExceedRatesByThresholds,
} from '../src/alerting/query';
import { registerAlertingConfigRoutes } from '../src/alerting/config-routes';
import type { AeQueryEnv } from '../src/alerting/query';
import type { Env } from '../src/index';
import { stsBundle } from './sts-bundle-fixture';
import { STS_ENV, o11yBearer, stsJwks, stsOnlyFetch } from './sts-request-auth';

function makeAeEnv(): AeQueryEnv {
  return {
    ...STS_ENV,
    O11Y_CF_ACCOUNT_ID: 'test-account-id',
    STS: stsBundle({ CF_ANALYTICS_ENGINE_TOKEN: 'test-ae-token' }),
  };
}

beforeEach(() => {
  vi.stubGlobal('fetch', stsOnlyFetch);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

let lastSqlBody = '';

function mockAeResponse(data: unknown[]): ReturnType<typeof vi.fn> {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const jwks = await stsJwks(input);
    if (jwks) return jwks;
    lastSqlBody = typeof init?.body === 'string' ? init.body : '';
    return new Response(JSON.stringify({ data }), { status: 200 });
  });
}

describe('model id validation', () => {
  it('accepts a normal model slug', () => {
    expect(parseModelId('anthropic/claude-sonnet-4.5')).toBe('anthropic/claude-sonnet-4.5');
    expect(ModelIdSchema.safeParse('openai/gpt-4o-mini').success).toBe(true);
    expect(ModelIdSchema.safeParse('~vendor/family-latest').success).toBe(true);
  });

  it('rejects a model id with a backslash', () => {
    expect(() => parseModelId('x\\')).toThrow();
    expect(ModelIdSchema.safeParse('a\\b').success).toBe(false);
  });

  it('rejects a model id with a quote', () => {
    expect(() => parseModelId("o'brien")).toThrow();
    expect(ModelIdSchema.safeParse("'").success).toBe(false);
  });

  it('rejects a model id with whitespace inside', () => {
    expect(ModelIdSchema.safeParse('model with space').success).toBe(false);
    expect(ModelIdSchema.safeParse('model\ttab').success).toBe(false);
  });

  it('rejects an over-long model id', () => {
    expect(ModelIdSchema.safeParse('a'.repeat(201)).success).toBe(false);
    expect(ModelIdSchema.safeParse('a'.repeat(200)).success).toBe(true);
  });

  it('rejects an empty id', () => {
    expect(ModelIdSchema.safeParse('').success).toBe(false);
    expect(ModelIdSchema.safeParse('   ').success).toBe(false);
  });
});

describe('baseline query builders', () => {
  it('queryErrorRateBaseline throws for an id with a backslash', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(queryErrorRateBaseline('x\\', makeAeEnv())).rejects.toThrow('Invalid model id');
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('queryTtfbBaseline throws for an id with a quote', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(queryTtfbBaseline("x'", makeAeEnv())).rejects.toThrow('Invalid model id');
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('queryErrorRateBaseline sends SQL containing the model id for a normal slug', async () => {
    const fetchSpy = mockAeResponse([]);
    const row = await queryErrorRateBaseline('anthropic/claude-sonnet-4.5', makeAeEnv());

    expect(row).toBeNull();
    expect(lastSqlBody).toContain('FROM o11y_api_metrics');
    expect(lastSqlBody).toContain("'anthropic/claude-sonnet-4.5'");
    fetchSpy.mockRestore();
  });

  it('queryTtfbBaseline sends SQL containing the model id for a normal slug', async () => {
    const fetchSpy = mockAeResponse([
      { p50_ttfb: 100, p95_ttfb: 200, p99_ttfb: 300, weighted_total: 5 },
    ]);
    const row = await queryTtfbBaseline('openai/gpt-4o-mini', makeAeEnv());

    expect(row.p50_ttfb_3d).toBe(100);
    expect(lastSqlBody).toContain('FROM o11y_api_metrics');
    expect(lastSqlBody).toContain("'openai/gpt-4o-mini'");
    fetchSpy.mockRestore();
  });

  it('queryErrorRateBaseline returns null when the baseline row is malformed', async () => {
    const fetchSpy = mockAeResponse([
      {
        weighted_total_1d: 10,
        weighted_errors_1d: 'not-a-number',
        weighted_total_3d: 20,
        weighted_errors_3d: 2,
        weighted_total_7d: 30,
        weighted_errors_7d: 3,
      },
    ]);
    const row = await queryErrorRateBaseline('anthropic/claude-sonnet-4.5', makeAeEnv());

    expect(row).toBeNull();
    fetchSpy.mockRestore();
  });

  it('queryTtfbBaseline returns a zero-filled baseline when the row is malformed', async () => {
    const fetchSpy = mockAeResponse([
      { p50_ttfb: 'bad', p95_ttfb: 200, p99_ttfb: 300, weighted_total: 5 },
    ]);
    const row = await queryTtfbBaseline('openai/gpt-4o-mini', makeAeEnv());

    expect(row).toEqual({
      p50_ttfb_3d: 0,
      p95_ttfb_3d: 0,
      p99_ttfb_3d: 0,
      weighted_total_3d: 0,
    });
    fetchSpy.mockRestore();
  });

  it('queryErrorRateBaseline parses decimal numeric strings', async () => {
    const fetchSpy = mockAeResponse([
      {
        weighted_total_1d: '10.5',
        weighted_errors_1d: '1.25',
        weighted_total_3d: 20,
        weighted_errors_3d: 2,
        weighted_total_7d: 30,
        weighted_errors_7d: 3,
      },
    ]);
    const row = await queryErrorRateBaseline('anthropic/claude-sonnet-4.5', makeAeEnv());

    expect(row).toEqual({
      weighted_total_1d: 10.5,
      weighted_errors_1d: 1.25,
      weighted_total_3d: 20,
      weighted_errors_3d: 2,
      weighted_total_7d: 30,
      weighted_errors_7d: 3,
    });
    fetchSpy.mockRestore();
  });
});

describe('model-filtered alert queries', () => {
  it('queryErrorRates emits a deduplicated IN predicate for multiple models', async () => {
    const fetchSpy = mockAeResponse([]);

    const rows = await queryErrorRates(5, 1, makeAeEnv(), undefined, ['gpt-4', 'gpt-4o', 'gpt-4']);

    expect(rows).toEqual([]);
    expect(lastSqlBody).toContain('FROM o11y_api_metrics');
    expect(lastSqlBody).toContain("AND blob2 IN ('gpt-4', 'gpt-4o')");
    expect(lastSqlBody.match(/blob2 IN/g)).toHaveLength(1);
    fetchSpy.mockRestore();
  });

  it('queryErrorRates emits an equality predicate for one model', async () => {
    const fetchSpy = mockAeResponse([]);

    await queryErrorRates(5, 1, makeAeEnv(), undefined, ['gpt-4']);

    expect(lastSqlBody).toContain("AND blob2 = 'gpt-4'");
    fetchSpy.mockRestore();
  });

  it('queryErrorRates leaves the SQL unfiltered when models is omitted', async () => {
    const fetchSpy = mockAeResponse([]);

    await queryErrorRates(5, 1, makeAeEnv());

    expect(lastSqlBody).not.toContain('blob2 =');
    expect(lastSqlBody).not.toContain('blob2 IN');
    fetchSpy.mockRestore();
  });

  it('queryErrorRates returns [] without fetching when models is empty', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const rows = await queryErrorRates(5, 1, makeAeEnv(), undefined, []);

    expect(rows).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('queryErrorRates rejects an invalid model id before fetching', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    await expect(
      queryErrorRates(5, 1, makeAeEnv(), undefined, ['gpt-4', 'bad model'])
    ).rejects.toThrow('Invalid model id');
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('queryTtfbExceedRatesByThresholds combines threshold predicates into one query', async () => {
    const fetchSpy = mockAeResponse([]);

    await queryTtfbExceedRatesByThresholds(
      5,
      1,
      new Map([
        [2000, ['gpt-4']],
        [1000, ['gpt-4o', 'gpt-4']],
      ]),
      makeAeEnv()
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(lastSqlBody).toContain('FROM o11y_api_metrics');
    expect(lastSqlBody).toContain("(blob2 = 'gpt-4' AND double1 > 2000)");
    expect(lastSqlBody).toContain("(blob2 = 'gpt-4o' AND double1 > 1000)");
    expect(lastSqlBody).toContain("AND blob2 IN ('gpt-4', 'gpt-4o')");
    expect(lastSqlBody.match(/double1 >/g)).toHaveLength(2);
    fetchSpy.mockRestore();
  });

  it('queryTtfbExceedRatesByThresholds validates thresholds and models before fetching', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    await expect(
      queryTtfbExceedRatesByThresholds(5, 1, [[Number.NaN, ['gpt-4']]], makeAeEnv())
    ).rejects.toThrow('Invalid TTFB threshold');
    await expect(
      queryTtfbExceedRatesByThresholds(5, 1, [[0, ['gpt-4']]], makeAeEnv())
    ).rejects.toThrow('Invalid TTFB threshold');
    await expect(
      queryTtfbExceedRatesByThresholds(5, 1, [[Number.POSITIVE_INFINITY, ['gpt-4']]], makeAeEnv())
    ).rejects.toThrow('Invalid TTFB threshold');
    await expect(
      queryTtfbExceedRatesByThresholds(5, 1, [[1000, ['bad model']]], makeAeEnv())
    ).rejects.toThrow('Invalid model id');
    await expect(queryTtfbExceedRatesByThresholds(5, 1, [], makeAeEnv())).resolves.toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('queryTtfbExceedRatesByThresholds accepts positive fractional thresholds', async () => {
    const fetchSpy = mockAeResponse([]);

    await queryTtfbExceedRatesByThresholds(5, 1, [[1000.5, ['gpt-4']]], makeAeEnv());

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(lastSqlBody).toContain("(blob2 = 'gpt-4' AND double1 > 1000.5)");
    fetchSpy.mockRestore();
  });
});

describe('combined window alert queries', () => {
  it('queryErrorRateWindows scans both windows in one conditional-aggregation query', async () => {
    const fetchSpy = mockAeResponse([
      {
        provider: 'openai',
        model: 'gpt-4',
        client_name: 'kilo-gateway',
        weighted_errors: 10,
        weighted_total: 100,
        short_weighted_errors: '2',
        short_weighted_total: '50',
      },
    ]);

    const rows = await queryErrorRateWindows(5, 1, 1, makeAeEnv(), undefined, [
      'gpt-4',
      'gpt-4o',
      'gpt-4',
    ]);

    expect(rows).toEqual([
      {
        provider: 'openai',
        model: 'gpt-4',
        client_name: 'kilo-gateway',
        weighted_errors: 10,
        weighted_total: 100,
        short_weighted_errors: 2,
        short_weighted_total: 50,
      },
    ]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(lastSqlBody).toContain('FROM o11y_api_metrics');
    expect(lastSqlBody).toContain("WHERE timestamp > NOW() - INTERVAL '5' MINUTE");
    expect(lastSqlBody).toContain(
      "SUM(IF(timestamp > NOW() - INTERVAL '1' MINUTE AND blob4 = '1', _sample_interval, 0)) AS short_weighted_errors"
    );
    expect(lastSqlBody).toContain(
      "SUM(IF(timestamp > NOW() - INTERVAL '1' MINUTE, _sample_interval, 0)) AS short_weighted_total"
    );
    expect(lastSqlBody).toContain("AND blob2 IN ('gpt-4', 'gpt-4o')");
    expect(lastSqlBody).toContain('HAVING weighted_total >= 1');
    fetchSpy.mockRestore();
  });

  it('queryErrorRateWindows validates the short window and model filters before fetching', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    await expect(queryErrorRateWindows(5, Number.NaN, 1, makeAeEnv())).rejects.toThrow(
      'Invalid window range'
    );
    await expect(queryErrorRateWindows(5, 0, 1, makeAeEnv())).rejects.toThrow(
      'Invalid window range'
    );
    await expect(queryErrorRateWindows(5, -1, 1, makeAeEnv())).rejects.toThrow(
      'Invalid window range'
    );
    await expect(
      queryErrorRateWindows(5, Number.POSITIVE_INFINITY, 1, makeAeEnv())
    ).rejects.toThrow('Invalid window range');
    await expect(queryErrorRateWindows(5, 6, 1, makeAeEnv())).rejects.toThrow(
      'Invalid window range'
    );
    await expect(
      queryErrorRateWindows(5, 1, 1, makeAeEnv(), undefined, ['bad model'])
    ).rejects.toThrow('Invalid model id');
    await expect(queryErrorRateWindows(5, 1, 1, makeAeEnv(), undefined, [])).resolves.toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('queryTtfbExceedRateWindowsByThresholds shares threshold predicates across both windows', async () => {
    const fetchSpy = mockAeResponse([
      {
        provider: 'openai',
        model: 'gpt-4',
        client_name: 'kilo-gateway',
        weighted_slow: '20',
        weighted_total: 100,
        short_weighted_slow: 3,
        short_weighted_total: '40',
      },
    ]);

    const rows = await queryTtfbExceedRateWindowsByThresholds(
      5,
      1,
      1,
      new Map([
        [2000, ['gpt-4']],
        [1000, ['gpt-4o', 'gpt-4']],
      ]),
      makeAeEnv()
    );

    expect(rows).toEqual([
      {
        provider: 'openai',
        model: 'gpt-4',
        client_name: 'kilo-gateway',
        weighted_slow: 20,
        weighted_total: 100,
        short_weighted_slow: 3,
        short_weighted_total: 40,
      },
    ]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(lastSqlBody).toContain("WHERE timestamp > NOW() - INTERVAL '5' MINUTE");
    expect(lastSqlBody).toContain("INTERVAL '1' MINUTE AND ((blob2 = 'gpt-4' AND double1 > 2000)");
    expect(lastSqlBody).toContain(
      "SUM(IF(timestamp > NOW() - INTERVAL '1' MINUTE, _sample_interval, 0)) AS short_weighted_total"
    );
    expect(lastSqlBody).toContain("AND blob2 IN ('gpt-4', 'gpt-4o')");
    expect(lastSqlBody.match(/double1 >/g)).toHaveLength(4);
    fetchSpy.mockRestore();
  });

  it('queryTtfbExceedRateWindowsByThresholds validates before fetching', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    await expect(
      queryTtfbExceedRateWindowsByThresholds(5, 6, 1, [[2000, ['gpt-4']]], makeAeEnv())
    ).rejects.toThrow('Invalid window range');
    await expect(
      queryTtfbExceedRateWindowsByThresholds(5, 1, 1, [[Number.NaN, ['gpt-4']]], makeAeEnv())
    ).rejects.toThrow('Invalid TTFB threshold');
    await expect(
      queryTtfbExceedRateWindowsByThresholds(5, 1, 1, [[1000, ['bad model']]], makeAeEnv())
    ).rejects.toThrow('Invalid model id');
    await expect(queryTtfbExceedRateWindowsByThresholds(5, 1, 1, [], makeAeEnv())).resolves.toEqual(
      []
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('drops and logs malformed combined window rows', async () => {
    const warnings: Array<Record<string, unknown>> = [];
    vi.spyOn(console, 'warn').mockImplementation((message: unknown) => {
      warnings.push(JSON.parse(String(message)) as Record<string, unknown>);
    });
    const validRow = {
      provider: 'openai',
      model: 'gpt-4',
      client_name: 'kilo-gateway',
      weighted_errors: 1,
      weighted_slow: 2,
      weighted_total: 10,
      short_weighted_errors: 1,
      short_weighted_slow: 2,
      short_weighted_total: 10,
    };
    const malformedRow = { ...validRow, short_weighted_total: 'bad' };
    const fetchSpy = mockAeResponse([validRow, malformedRow]);

    const errorRows = await queryErrorRateWindows(5, 1, 1, makeAeEnv());
    const ttfbRows = await queryTtfbExceedRateWindowsByThresholds(
      5,
      1,
      1,
      [[1000, ['gpt-4']]],
      makeAeEnv()
    );

    expect(errorRows).toHaveLength(1);
    expect(ttfbRows).toHaveLength(1);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatchObject({
      event: 'o11y_ae_query_rows_dropped',
      query: 'error_rate_windows',
      totalRows: 2,
      validRows: 1,
      droppedRows: 1,
    });
    expect(warnings[1]).toMatchObject({
      event: 'o11y_ae_query_rows_dropped',
      query: 'ttfb_exceed_rate_windows',
      totalRows: 2,
      validRows: 1,
      droppedRows: 1,
    });
    fetchSpy.mockRestore();
  });
});

describe('dropped-row diagnostics', () => {
  function captureWarnings(): Array<Record<string, unknown>> {
    const warnings: Array<Record<string, unknown>> = [];
    vi.spyOn(console, 'warn').mockImplementation((message: unknown) => {
      warnings.push(JSON.parse(String(message)) as Record<string, unknown>);
    });
    return warnings;
  }

  const validErrorRateRow = {
    provider: 'openai',
    model: 'gpt-4o',
    client_name: 'cli',
    weighted_errors: 1,
    weighted_total: 10,
  };

  it('does not warn when all rows pass validation', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchSpy = mockAeResponse([validErrorRateRow]);

    const rows = await queryErrorRates(5, 1, makeAeEnv());

    expect(rows).toEqual([
      {
        provider: 'openai',
        model: 'gpt-4o',
        client_name: 'cli',
        weighted_errors: 1,
        weighted_total: 10,
      },
    ]);
    expect(warnSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('emits one structured warning when some rows fail validation', async () => {
    const warnings = captureWarnings();
    const fetchSpy = mockAeResponse([
      validErrorRateRow,
      { provider: 'openai', model: 'gpt-4o', client_name: 'cli', weighted_errors: 'bad' },
    ]);

    const rows = await queryErrorRates(5, 1, makeAeEnv());

    expect(rows).toHaveLength(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      event: 'o11y_ae_query_rows_dropped',
      query: 'error_rates',
      totalRows: 2,
      validRows: 1,
      droppedRows: 1,
    });
    expect(JSON.stringify(warnings[0])).not.toContain('bad');
    fetchSpy.mockRestore();
  });

  it('emits a warning when all rows are dropped across query entry points', async () => {
    const warnings = captureWarnings();
    const fetchSpy = mockAeResponse([{ p50_ttfb: 'bad', p95_ttfb: 2, p99_ttfb: 3 }]);

    await queryTtfbBaseline('openai/gpt-4o', makeAeEnv());

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      event: 'o11y_ae_query_rows_dropped',
      query: 'ttfb_baseline',
      totalRows: 1,
      validRows: 0,
      droppedRows: 1,
    });
    fetchSpy.mockRestore();
  });

  it('reports each query name for baseline and TTFB entries', async () => {
    const warnings = captureWarnings();
    const fetchSpy = mockAeResponse([
      {
        weighted_total_1d: 'bad',
        weighted_errors_1d: 1,
        weighted_total_3d: 2,
        weighted_errors_3d: 3,
        weighted_total_7d: 4,
        weighted_errors_7d: 5,
      },
    ]);

    await queryErrorRateBaseline('openai/gpt-4o', makeAeEnv());
    await queryTtfbExceedRatesByThresholds(5, 1, [[1000, ['openai/gpt-4o']]], makeAeEnv());

    expect(warnings.map(warning => warning.query)).toEqual([
      'error_rate_baseline',
      'ttfb_exceed_rates',
    ]);
    fetchSpy.mockRestore();
  });

  it('bounds and deduplicates issue attribution under many invalid rows', async () => {
    const warnings = captureWarnings();
    const invalidRows = Array.from({ length: 50 }, () => ({
      provider: 'openai',
      model: 'gpt-4o',
      client_name: 'cli',
      weighted_errors: 'bad',
      weighted_total: 'bad',
    }));
    const fetchSpy = mockAeResponse(invalidRows);

    const rows = await queryErrorRates(5, 1, makeAeEnv());

    expect(rows).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      event: 'o11y_ae_query_rows_dropped',
      query: 'error_rates',
      totalRows: 50,
      validRows: 0,
      droppedRows: 50,
    });
    const issues = warnings[0]?.issues as Array<{ path: string; code: string }>;
    expect(issues.length).toBeGreaterThan(0);
    expect(issues.length).toBeLessThanOrEqual(10);
    expect(new Set(issues.map(issue => `${issue.path}:${issue.code}`)).size).toBe(issues.length);
    fetchSpy.mockRestore();
  });
});

describe('baseline route validation', () => {
  function makeApp(): HonoType<{ Bindings: Env }> {
    const app = new Hono<{ Bindings: Env }>();
    registerAlertingConfigRoutes(app);
    return app;
  }

  function makeRouteEnv(): Env {
    return {
      ...STS_ENV,
      O11Y_CF_ACCOUNT_ID: 'test-account-id',
      STS: stsBundle({
        CF_ANALYTICS_ENGINE_TOKEN: 'test-ae-token',
      }),
    };
  }

  async function get(url: string): Promise<Response> {
    const app = makeApp();
    return app.request(
      url,
      {
        headers: { authorization: `Bearer ${await o11yBearer('alertingRead')}` },
      },
      makeRouteEnv(),
      { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext
    );
  }

  it('returns 400 for a model with a backslash on the baseline route', async () => {
    const response = await get('/alerting/baseline?model=' + encodeURIComponent('x\\'));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ success: false });
  });

  it('returns 400 for a model with a quote on the ttfb-baseline route', async () => {
    const response = await get('/alerting/ttfb-baseline?model=' + encodeURIComponent("x'"));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ success: false });
  });

  it('returns 400 for a model with whitespace', async () => {
    const response = await get(
      '/alerting/baseline?model=' + encodeURIComponent('model with space')
    );
    expect(response.status).toBe(400);
  });

  it('returns 400 for an over-long model', async () => {
    const response = await get('/alerting/baseline?model=' + 'a'.repeat(201));
    expect(response.status).toBe(400);
  });

  it('returns 400 for a missing model', async () => {
    const response = await get('/alerting/ttfb-baseline');
    expect(response.status).toBe(400);
  });

  it('runs the query for a normal slug on the baseline route', async () => {
    const fetchSpy = mockAeResponse([
      {
        weighted_total_1d: 10,
        weighted_errors_1d: 1,
        weighted_total_3d: 20,
        weighted_errors_3d: 2,
        weighted_total_7d: 30,
        weighted_errors_7d: 3,
      },
    ]);
    const response = await get('/alerting/baseline?model=anthropic%2Fclaude-sonnet-4.5');

    expect(response.status).toBe(200);
    const json: unknown = await response.json();
    const parsed = AlertingBaselineResponseSchema.parse(json);
    expect(parsed).toEqual(json);
    expect(parsed.baseline?.model).toBe('anthropic/claude-sonnet-4.5');
    expect(lastSqlBody).toContain("'anthropic/claude-sonnet-4.5'");
    fetchSpy.mockRestore();
  });

  it('returns a TTFB baseline conforming to the shared response contract', async () => {
    const fetchSpy = mockAeResponse([
      {
        p50_ttfb: 500,
        p95_ttfb: 1800,
        p99_ttfb: 3200,
        weighted_total: 40,
      },
    ]);
    const response = await get('/alerting/ttfb-baseline?model=anthropic%2Fclaude-sonnet-4.5');

    expect(response.status).toBe(200);
    const json: unknown = await response.json();
    const parsed = TtfbBaselineResponseSchema.parse(json);
    expect(parsed).toEqual(json);
    expect(parsed.baseline).toMatchObject({
      model: 'anthropic/claude-sonnet-4.5',
      p50Ttfb3d: 500,
      p95Ttfb3d: 1800,
      p99Ttfb3d: 3200,
      requests3d: 40,
    });
    fetchSpy.mockRestore();
  });
});
