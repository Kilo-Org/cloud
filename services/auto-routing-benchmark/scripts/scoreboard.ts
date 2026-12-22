import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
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
import { createWranglerD1 } from '../src/scoreboard/wrangler-d1';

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
          ? loadLiveTable(createWranglerD1())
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
