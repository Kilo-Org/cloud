import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  AUTO_MODEL_ALLOWLIST,
  estimateShadowMetrics,
  PRODUCTION_AGGREGATE_COLUMNS,
  productionAggregateQuery,
  ShadowDecisionGroupSchema,
  shadowOutcomesQuery,
} from './production';
import { ProdMetricsSchema, ShadowMetricsSchema, ShadowOutcomesSchema } from './schema';

const window = {
  start: '2026-01-01T00:00:00.000Z',
  end: '2026-01-02T00:00:00.000Z',
};
const group = {
  n: 1,
  sampled: true,
  differs: false,
  sessionId: 'fixture-session',
  decidedModel: 'fixture/model',
};

describe('estimateShadowMetrics', () => {
  it('weights sampled decisions without overweighting always-logged switches', () => {
    const metrics = estimateShadowMetrics(
      [group, { ...group, n: 2, sampled: false, differs: true }],
      0.1
    );
    expect(metrics.observedDecisions).toBe(3);
    expect(metrics.differsRate).toBeCloseTo(2 / 12);
    expect(metrics.outcomesByDecidedModel).toBeNull();
    expect(ShadowMetricsSchema.parse(metrics)).toEqual(metrics);
    expect(JSON.stringify(metrics)).not.toContain(group.sessionId);
  });

  it('reports unavailable divergence for no observations', () => {
    expect(estimateShadowMetrics([], 0.1)).toEqual({
      observedDecisions: 0,
      differsRate: null,
      outcomesByDecidedModel: null,
    });
  });

  it('supports complete and disabled success sampling without nonfinite rates', () => {
    const groups = [group, { ...group, sampled: false, differs: true }];
    expect(estimateShadowMetrics(groups, 1).differsRate).toBe(0.5);
    expect(estimateShadowMetrics(groups, 0).differsRate).toBeNull();
    expect(estimateShadowMetrics([group], 0).differsRate).toBeNull();
  });

  it('requires a boolean divergence so missing or failed shadow evaluations are not counted', () => {
    expect(ShadowDecisionGroupSchema.safeParse({ ...group, differs: null }).success).toBe(false);
    expect(ShadowDecisionGroupSchema.safeParse({ ...group, differs: undefined }).success).toBe(
      false
    );
  });
});

describe('shadowOutcomesQuery', () => {
  it('joins distinct sessions and decided models within both usage and metadata windows', () => {
    const sql = shadowOutcomesQuery(window, [group, group]);
    expect(sql).toContain('BEGIN READ ONLY;');
    expect(sql).toContain('SELECT DISTINCT "sessionId", "decidedModel"');
    expect(sql).toContain(
      `FROM jsonb_to_recordset('[{"sessionId":"fixture-session","decidedModel":"fixture/model"},{"sessionId":"fixture-session","decidedModel":"fixture/model"}]'::jsonb) AS d("sessionId" text, "decidedModel" text)`
    );
    expect(sql).not.toContain("jsonb_to_recordset(''");
    expect(sql).toContain('meta.session_id = d."sessionId"');
    expect(sql).toContain('JOIN auto_model am ON am.auto_model_id = meta.auto_model_id');
    expect(sql).toContain('usage.id = meta.id AND usage.model = d."decidedModel"');
    expect(sql).toContain("am.auto_model IN ('kilo-auto/efficient', 'kilo-auto/balanced')");
    for (const table of ['meta', 'usage']) {
      expect(sql).toContain(`${table}.created_at >= '${window.start}'::timestamptz`);
      expect(sql).toContain(`${table}.created_at < '${window.end}'::timestamptz`);
    }
    expect(sql).toContain('avg((meta.status_code >= 400)::int)');
    expect(sql).toContain('avg(meta.cancelled::int)');
    expect(sql).toContain('avg(usage.input_tokens)');
    expect(sql).toContain('avg(usage.output_tokens)');
    expect(sql).toContain('avg(usage.cache_hit_tokens)');
    expect(sql).toContain('avg(usage.cost)::double precision / 1000000');
    expect(sql).toContain("jsonb_object_agg(model, to_jsonb(outcomes) - 'model')");
    expect(sql.trim()).toMatch(/ROLLBACK;$/);
    const resultSelect = sql.slice(sql.lastIndexOf('SELECT'));
    expect(resultSelect).not.toContain('sessionId');
  });

  it('excludes unjoinable sessions and safely quotes session/model input', () => {
    const sql = shadowOutcomesQuery(window, [
      { ...group, sessionId: null },
      { ...group, decidedModel: null },
      { ...group, sessionId: '' },
      { ...group, sessionId: "session'); DROP TABLE usage; --", decidedModel: "fixture/'quoted" },
    ]);
    expect(sql).toContain('SET LOCAL standard_conforming_strings=on;');
    expect(sql).toContain("session''); DROP TABLE usage; --");
    expect(sql).toContain("fixture/''quoted");
    expect(sql).not.toContain('"sessionId":null');
    expect(sql).not.toContain('"decidedModel":null');
    expect(sql).not.toContain('"sessionId":""');
  });

  it('exposes only model-level aggregate outcomes in the validated report', () => {
    const outcomes = ShadowOutcomesSchema.parse({
      'fixture/model': {
        requests: 4,
        errorRate: 0.25,
        abortRate: null,
        inputTokensPerRequest: 10,
        outputTokensPerRequest: 2,
        cacheReadTokensPerRequest: 5,
        costUsdPerRequest: 0.01,
        sessionId: 'must-not-escape',
      },
    });
    expect(JSON.stringify(outcomes)).not.toContain('must-not-escape');
    expect(
      ShadowOutcomesSchema.safeParse({
        'fixture/model': { ...outcomes['fixture/model'], errorRate: 2 },
      }).success
    ).toBe(false);
  });
});

describe('productionAggregateQuery', () => {
  it('shares the auto-model allowlist joins and window predicates with shadow outcomes', () => {
    expect(AUTO_MODEL_ALLOWLIST).toEqual(['kilo-auto/efficient', 'kilo-auto/balanced']);
    const shadowSql = shadowOutcomesQuery(window, [group]);
    const aggregateSql = productionAggregateQuery(window);
    const sharedPredicates = [
      'JOIN auto_model am ON am.auto_model_id = meta.auto_model_id',
      'JOIN microdollar_usage usage ON usage.id = meta.id',
      "am.auto_model IN ('kilo-auto/efficient', 'kilo-auto/balanced')",
    ];
    for (const predicate of sharedPredicates) {
      expect(shadowSql).toContain(predicate);
      expect(aggregateSql).toContain(predicate);
    }
    for (const table of ['meta', 'usage']) {
      const lowerBound = `${table}.created_at >= '${window.start}'::timestamptz`;
      const upperBound = `${table}.created_at < '${window.end}'::timestamptz`;
      expect(shadowSql).toContain(lowerBound);
      expect(aggregateSql).toContain(lowerBound);
      expect(shadowSql).toContain(upperBound);
      expect(aggregateSql).toContain(upperBound);
    }
    expect(aggregateSql).toContain('BEGIN READ ONLY;');
    expect(aggregateSql).toContain('avg(usage.cost)::double precision / 1000000 AS mean_usd');
    expect(aggregateSql).toContain(
      'sum(usage.cache_hit_tokens)::double precision / nullif(sum(usage.input_tokens), 0) AS cache_share'
    );
    expect(aggregateSql.trim()).toMatch(/ROLLBACK;$/);
  });

  it('emits SELECT aliases matching the canonical aggregate column order', () => {
    const aggregateSql = productionAggregateQuery(window);
    const selectBlock = aggregateSql.slice(
      aggregateSql.indexOf('SELECT\n'),
      aggregateSql.indexOf('\nFROM microdollar_usage_metadata')
    );
    const aliases = [...selectBlock.matchAll(/ AS (\w+)(?:,|\n|$)/g)].map(match => match[1]);
    expect(aliases).toEqual([...PRODUCTION_AGGREGATE_COLUMNS]);
  });

  it('keeps SQL string quoting and escaping for window bounds unchanged', () => {
    const quoted = productionAggregateQuery({
      start: "2026-01-01T00:00:00.000'Z",
      end: "2026-01-02T00:00:00.000'Z",
    });
    expect(quoted).toContain("meta.created_at >= '2026-01-01T00:00:00.000''Z'::timestamptz");
    expect(quoted).toContain("meta.created_at < '2026-01-02T00:00:00.000''Z'::timestamptz");
  });

  it('derives the auto-model allowlist and SQL predicates from the shared tier table', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/app-shared/organizations/model-access', () => ({
      KILO_AUTO_MODEL_TIERS: {
        efficient: { id: 'kilo-auto/test-efficient' },
        balanced: { id: 'kilo-auto/test-balanced' },
      },
    }));
    try {
      const production = await import('./production');
      expect(production.AUTO_MODEL_ALLOWLIST).toEqual([
        'kilo-auto/test-efficient',
        'kilo-auto/test-balanced',
      ]);
      const predicate = "am.auto_model IN ('kilo-auto/test-efficient', 'kilo-auto/test-balanced')";
      expect(production.autoModelAllowlistPredicateSql()).toBe(predicate);
      expect(production.productionAggregateQuery(window)).toContain(predicate);
      expect(production.shadowOutcomesQuery(window, [group])).toContain(predicate);
    } finally {
      vi.doUnmock('@kilocode/app-shared/organizations/model-access');
      vi.resetModules();
    }
  });
});

type ScoreboardRun = { code: number | null; stdout: string; stderr: string };

async function runScoreboardProd(psqlOutput: string) {
  const fixtureDir = await mkdtemp(join(tmpdir(), 'scoreboard-prod-'));
  try {
    const binDir = join(fixtureDir, 'bin');
    const outFile = join(fixtureDir, 'prod.json');
    const psqlPath = join(binDir, 'psql');
    await mkdir(binDir, { recursive: true });
    await writeFile(
      psqlPath,
      `#!/bin/sh\ncat >/dev/null\ncat <<'PSQL_OUTPUT'\n${psqlOutput}\nPSQL_OUTPUT\n`
    );
    await chmod(psqlPath, 0o755);
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith('AXIOM_'))
    );
    env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ''}`;
    env.READ_REPLICA_URL = 'postgres://localhost:5432/scoreboard';
    const packageRoot = fileURLToPath(new URL('../..', import.meta.url).href);
    const result = await new Promise<ScoreboardRun>((resolve, reject) => {
      const child = spawn(
        'pnpm',
        ['run', 'scoreboard:prod', '--since', '1', '--out', outFile, '--sample-rate', '1'],
        {
          cwd: packageRoot,
          env: env as NodeJS.ProcessEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 30_000,
        }
      );
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.on('error', reject);
      child.on('close', code => resolve({ code, stdout, stderr }));
    });
    const metrics = JSON.parse(await readFile(outFile, 'utf8')) as unknown;
    return { ...result, metrics };
  } finally {
    await rm(fixtureDir, { recursive: true, force: true });
  }
}

describe('scoreboard-prod Postgres metrics', () => {
  it('parses valid aggregate CSV into latency, cost, and cache share without warning', async () => {
    const result = await runScoreboardProd(
      ['n,p50,p90,p99,mean_usd,p50_usd,cache_share', '120,180,420,900,0.0123,0.01,0.42'].join('\n')
    );
    expect(result.code).toBe(0);
    expect(result.stderr).not.toContain('Warning: Postgres:');
    expect(result.metrics).toMatchObject({
      kind: 'prod',
      modelTtftMs: { n: 120, p50: 180, p90: 420, p99: 900 },
      prodPerRequestUsd: { mean: 0.0123, p50: 0.01 },
      prodCacheReadShare: 0.42,
    });
    expect(ProdMetricsSchema.parse(result.metrics).modelTtftMs).toEqual({
      n: 120,
      p50: 180,
      p90: 420,
      p99: 900,
    });
  });

  it('reports null latency for a zero-count row without warning', async () => {
    const result = await runScoreboardProd(
      ['n,p50,p90,p99,mean_usd,p50_usd,cache_share', '0,,,,,,'].join('\n')
    );
    expect(result.code).toBe(0);
    expect(result.stderr).not.toContain('Warning: Postgres:');
    expect(result.metrics).toMatchObject({
      modelTtftMs: null,
      prodPerRequestUsd: { mean: null, p50: null },
      prodCacheReadShare: null,
    });
  });

  it('warns and keeps Postgres metrics null for malformed CSV output', async () => {
    const result = await runScoreboardProd('not,a,valid,header\n1,2');
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('Warning: Postgres:');
    expect(result.metrics).toMatchObject({
      modelTtftMs: null,
      prodPerRequestUsd: { mean: null, p50: null },
      prodCacheReadShare: null,
    });
  });
});

it('reads an earlier production snapshot with shadow metrics unavailable', () => {
  const metrics = ProdMetricsSchema.parse({
    kind: 'prod',
    window,
    gatewayDecideMs: null,
    workerDecideMs: null,
    workerPhasesMs: null,
    cacheHitRate: null,
    classifierPerRequestUsd: null,
    switchRate: null,
    routeMix: {},
    modelTtftMs: null,
    prodPerRequestUsd: { mean: null, p50: null },
    prodCacheReadShare: null,
  });
  expect(metrics.shadow).toBeNull();
});
