import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import * as z from 'zod';
import {
  CandidatePricingSchema,
  ComplexityLabelsSchema,
  ProductionTokenProfileSchema,
} from '@kilocode/auto-routing-contracts';
import { BenchmarkModelCatalogSchema, catalogCandidatePrices } from '../src/platform-models';
import { buildScoreboard } from '../src/scoreboard/build';
import { compareScoreboards } from '../src/scoreboard/compare';
import { loadLiveTable } from '../src/scoreboard/live';
import {
  OfflineSweepSchema,
  ProdMetricsSchema,
  ReplayMetricsSchema,
  ScoreboardRoutingTableSchema,
  ScoreboardSchema,
} from '../src/scoreboard/schema';

const execFileAsync = promisify(execFile);
const packageDirectory = fileURLToPath(new URL('..', import.meta.url));

const pricingCatalogSchema = BenchmarkModelCatalogSchema.transform(catalog =>
  Object.fromEntries(catalogCandidatePrices(catalog))
);
const pricingSchema = z.union([pricingCatalogSchema, z.record(z.string(), CandidatePricingSchema)]);

async function loadPricing(path: string) {
  if (path !== 'live') return readJson(path, pricingSchema);
  const response = await fetch('https://app.kilo.ai/api/openrouter/models');
  if (!response.ok) throw new Error(`Pricing catalog request failed: HTTP ${response.status}`);
  return pricingCatalogSchema.parse(await response.json());
}

async function readJson<T>(path: string, schema: z.ZodType<T>): Promise<T> {
  return schema.parse(JSON.parse(await readFile(path, 'utf8')));
}

const wranglerResultSchema = z.array(
  z.object({
    success: z.literal(true),
    results: z.array(z.record(z.string(), z.unknown())),
  })
);

function sqlLiteral(value: unknown): string {
  if (value === null) return 'NULL';
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Cannot bind a non-finite D1 parameter');
    return String(value);
  }
  if (typeof value === 'string') return `'${value.replaceAll("'", "''")}'`;
  throw new Error(`Unsupported D1 bound parameter type: ${typeof value}`);
}

function interpolateParams(sql: string, params: readonly unknown[]): string {
  let out = '';
  let nextParam = 0;
  const used = new Set<number>();
  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index]!;
    if (char === "'" || char === '"' || char === '`') {
      const quote = char;
      out += char;
      index += 1;
      while (index < sql.length) {
        const current = sql[index]!;
        out += current;
        if (current === quote) {
          if (sql[index + 1] === quote) {
            out += sql[index + 1];
            index += 2;
            continue;
          }
          break;
        }
        index += 1;
      }
      continue;
    }
    if (char === '[') {
      const close = sql.indexOf(']', index + 1);
      const end = close === -1 ? sql.length : close + 1;
      out += sql.slice(index, end);
      index = end - 1;
      continue;
    }
    if (char === '-' && sql[index + 1] === '-') {
      const newline = sql.indexOf('\n', index);
      const end = newline === -1 ? sql.length : newline;
      out += sql.slice(index, end);
      index = end - 1;
      continue;
    }
    if (char === '/' && sql[index + 1] === '*') {
      const close = sql.indexOf('*/', index + 2);
      const end = close === -1 ? sql.length : close + 2;
      out += sql.slice(index, end);
      index = end - 1;
      continue;
    }
    if (char === '?') {
      let digitsEnd = index + 1;
      while (digitsEnd < sql.length && /[0-9]/.test(sql[digitsEnd]!)) digitsEnd += 1;
      if (digitsEnd > index + 1) {
        const position = Number(sql.slice(index + 1, digitsEnd));
        if (position < 1 || position > params.length) {
          throw new Error(`D1 statement placeholder ?${position} has no bound value`);
        }
        used.add(position - 1);
        out += sqlLiteral(params[position - 1]);
        index = digitsEnd - 1;
        continue;
      }
      if (nextParam >= params.length) {
        throw new Error('D1 statement has more placeholders than bound values');
      }
      used.add(nextParam);
      out += sqlLiteral(params[nextParam]);
      nextParam += 1;
      continue;
    }
    out += char;
  }
  if (nextParam !== params.length || used.size !== params.length) {
    throw new Error('D1 statement has more bound values than placeholders');
  }
  return out;
}

async function executeWranglerSql(sql: string): Promise<Record<string, unknown>[]> {
  const { stdout } = await execFileAsync(
    'pnpm',
    [
      'exec',
      'wrangler',
      'd1',
      'execute',
      'auto-routing-benchmark',
      '--remote',
      '--json',
      '--command',
      sql,
    ],
    { cwd: packageDirectory, maxBuffer: 16 * 1024 * 1024 }
  );
  const parsed = wranglerResultSchema.parse(JSON.parse(stdout));
  return parsed.flatMap(result => result.results);
}

function wranglerD1(): D1Database {
  const prepare = (sql: string, params: readonly unknown[]): D1PreparedStatement => {
    const all = async () => {
      const results = await executeWranglerSql(interpolateParams(sql, params));
      return {
        success: true as const,
        results,
        meta: {
          duration: 0,
          size_after: 0,
          rows_read: results.length,
          rows_written: 0,
          last_row_id: 0,
          changed_db: false,
          changes: 0,
        },
      };
    };
    return {
      bind: (...values: unknown[]) => prepare(sql, values),
      all,
      async first(column?: string) {
        const { results } = await all();
        const row = results[0];
        if (!row) return null;
        return column === undefined ? row : (row[column] ?? null);
      },
      async raw(options?: { columnNames?: boolean }) {
        const { results } = await all();
        const rows = results.map(row => Object.values(row));
        if (options?.columnNames) {
          return [results[0] ? Object.keys(results[0]) : [], ...rows];
        }
        return rows;
      },
      async run() {
        return all();
      },
    } as unknown as D1PreparedStatement;
  };

  return {
    prepare: (sql: string) => prepare(sql, []),
    async batch(statements: D1PreparedStatement[]) {
      return Promise.all(statements.map(statement => statement.all()));
    },
  } as unknown as D1Database;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'build') {
    const { values, positionals } = parseArgs({
      args,
      options: {
        label: { type: 'string' },
        table: { type: 'string', default: 'live' },
        prod: { type: 'string' },
        replay: { type: 'string' },
        out: { type: 'string' },
        pricing: { type: 'string' },
        'rerank-profile': { type: 'string' },
        'cost-profile': { type: 'string' },
        sweep: { type: 'string' },
        'rebuild-from-sweep': { type: 'boolean', default: false },
        'complexity-labels': { type: 'string' },
        'accuracy-noise-band': { type: 'string' },
      },
      allowPositionals: true,
    });
    if (!values.label || !values.out || positionals.length > 0) {
      throw new Error(
        'Usage: scoreboard build --label <label> [--table live|file.json] [--pricing live|file.json] [--cost-profile file.json] [--rerank-profile file.json] [--sweep file.json] [--rebuild-from-sweep --complexity-labels labels.json] [--prod file.json] [--replay file.json] --out file.json'
      );
    }
    const tablePath = values.table ?? 'live';
    const [source, prod, replay, pricing, rerankProfile, costProfile, sweep, complexityLabels] =
      await Promise.all([
        tablePath === 'live'
          ? loadLiveTable(wranglerD1())
          : readJson(tablePath, ScoreboardRoutingTableSchema).then(table => ({
              table,
              classifierRouteAccuracy: null,
            })),
        values.prod ? readJson(values.prod, ProdMetricsSchema) : null,
        values.replay ? readJson(values.replay, ReplayMetricsSchema) : null,
        values.pricing ? loadPricing(values.pricing) : null,
        values['rerank-profile']
          ? readJson(values['rerank-profile'], ProductionTokenProfileSchema)
          : null,
        values['cost-profile']
          ? readJson(values['cost-profile'], ProductionTokenProfileSchema)
          : null,
        values.sweep ? readJson(values.sweep, OfflineSweepSchema) : null,
        values['complexity-labels']
          ? readJson(values['complexity-labels'], ComplexityLabelsSchema)
          : null,
      ]);
    if (pricing) {
      for (const candidates of Object.values(source.table.routes)) {
        for (const candidate of candidates) {
          candidate.pricing = pricing[candidate.model] ?? null;
        }
      }
    }
    const scoreboard = ScoreboardSchema.parse(
      buildScoreboard({
        label: values.label,
        ...source,
        prod,
        replay,
        rerankProfile,
        costProfile,
        sweep,
        rebuildFromSweep: values['rebuild-from-sweep'],
        complexityLabels,
        pricing,
        accuracyNoiseBand:
          values['accuracy-noise-band'] === undefined
            ? undefined
            : z.coerce.number().min(0).max(1).parse(values['accuracy-noise-band']),
        now: new Date(),
      })
    );
    await writeFile(values.out, `${JSON.stringify(scoreboard, null, 2)}\n`);
    return;
  }
  if (command === 'compare') {
    const { values, positionals } = parseArgs({
      args,
      options: { 'relative-only': { type: 'boolean', default: false } },
      allowPositionals: true,
    });
    const [basePath, headPath] = positionals;
    if (positionals.length !== 2 || !basePath || !headPath) {
      throw new Error('Usage: scoreboard compare <base.json> <head.json> [--relative-only]');
    }
    const [base, head] = await Promise.all([
      readJson(basePath, ScoreboardSchema),
      readJson(headPath, ScoreboardSchema),
    ]);
    console.log(compareScoreboards(base, head, { relativeOnly: values['relative-only'] }));
    return;
  }
  throw new Error('Usage: scoreboard <build|compare> ...');
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
