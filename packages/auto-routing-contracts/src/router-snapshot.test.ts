import { describe, expect, it } from 'vitest';
import {
  CLASSIFIER_MODEL_CONFIG_KEY,
  CLASSIFIER_WINNER_KV_KEY,
  MODEL_CAPABILITIES_KV_KEY,
  ROUTING_TABLE_KV_KEY,
  FRONTIER_ROUTING_TABLE_KV_KEY,
  resolveRouterSnapshot,
  routingTableKvKey,
} from './index';

const candidate = (model: string, fields: Record<string, unknown> = {}) => ({
  model,
  accuracy: 0.9,
  avgCostUsd: 0,
  meetsThreshold: true,
  ...fields,
});

const table = (version: string, rows: unknown[]) => ({
  version,
  generatedAt: '2026-01-01T00:00:00.000Z',
  minAccuracy: 0.7,
  switchCostFactor: 3,
  source: 'benchmark',
  routes: { 'implementation/code_generation': rows },
});

const capabilities = {
  'x/y': { inputModalities: ['text'], contextLength: 1000 },
  'z/w': { inputModalities: ['text'], contextLength: 1000, absent: true },
  'fallback/model': { inputModalities: ['text'], contextLength: null },
};

const winner = (model = 'winner/model') => ({
  engine: 'system-one',
  model,
  runId: 'run-1',
  accuracy: 0.9,
  p95LatencyMs: null,
  generatedAt: '2026-01-01T00:00:00.000Z',
});

const defaultBaselineKv = (): Record<string, string> => ({
  [MODEL_CAPABILITIES_KV_KEY]: JSON.stringify(capabilities),
  [ROUTING_TABLE_KV_KEY]: JSON.stringify(
    table('eff-v1', [
      candidate('x/y', { variant: 'low' }),
      candidate('z/w', { reasoningEffort: 'high' }),
      candidate('fallback/model'),
    ])
  ),
  [FRONTIER_ROUTING_TABLE_KV_KEY]: JSON.stringify(
    table('front-v1', [candidate('x/y', { variant: 'low' })])
  ),
  [CLASSIFIER_WINNER_KV_KEY]: JSON.stringify(winner()),
});

const snapshot = (
  overrides: {
    baseline?: Partial<Record<string, string | null>>;
    candidate?: Partial<Record<string, string | null>>;
  } = {}
) => {
  const baseline = defaultBaselineKv();
  const candidateKv = defaultBaselineKv();
  for (const [key, value] of Object.entries(overrides.baseline ?? {})) {
    if (value === null) delete baseline[key];
    else if (value !== undefined) baseline[key] = value;
  }
  for (const [key, value] of Object.entries(overrides.candidate ?? {})) {
    if (value === null) delete candidateKv[key];
    else if (value !== undefined) candidateKv[key] = value;
  }
  return { baseline: { kv: baseline }, candidate: { kv: candidateKv } };
};

describe('resolveRouterSnapshot', () => {
  it('resolves versions, classifier precedence, router summaries, tombstones and pairs', () => {
    const raw = snapshot({
      candidate: {
        [ROUTING_TABLE_KV_KEY]: JSON.stringify(
          table('eff-v2', [candidate('x/y', { variant: 'max' }), candidate('fallback/model')])
        ),
        [FRONTIER_ROUTING_TABLE_KV_KEY]: JSON.stringify(
          table('front-v2', [candidate('z/w', { reasoningEffort: 'high' })])
        ),
      },
    });
    const resolved = resolveRouterSnapshot(raw);

    expect(resolved.baseline).toMatchObject({
      classifierModel: 'winner/model',
      classifierModelSource: CLASSIFIER_WINNER_KV_KEY,
      tombstonedModels: ['z/w'],
      routers: {
        efficient: {
          tableVersion: 'eff-v1',
          models: 3,
          pairs: [
            ['fallback/model', 'effort='],
            ['x/y', 'variant=low'],
            ['z/w', 'effort=high'],
          ],
        },
        frontier: {
          tableVersion: 'front-v1',
          models: 1,
          pairs: [['x/y', 'variant=low']],
        },
      },
    });
    expect(resolved.candidate.routers.efficient).toMatchObject({
      tableVersion: 'eff-v2',
      models: 2,
      pairs: [
        ['fallback/model', 'effort='],
        ['x/y', 'variant=max'],
      ],
    });
    expect(resolved.candidate.tombstonedModels).toEqual(['z/w']);
    expect(resolved.pairs).toEqual([
      ['fallback/model', 'effort='],
      ['x/y', 'variant=low'],
      ['x/y', 'variant=max'],
      ['z/w', 'effort=high'],
    ]);
  });

  it('trims a non-empty classifier override and treats whitespace as absent', () => {
    const trimmed = resolveRouterSnapshot(
      snapshot({ baseline: { [CLASSIFIER_MODEL_CONFIG_KEY]: '  custom/classifier-x  ' } })
    );
    expect(trimmed.baseline.classifierModel).toBe('custom/classifier-x');
    expect(trimmed.baseline.classifierModelSource).toBe(CLASSIFIER_MODEL_CONFIG_KEY);

    const whitespace = resolveRouterSnapshot(
      snapshot({ baseline: { [CLASSIFIER_MODEL_CONFIG_KEY]: '   ' } })
    );
    expect(whitespace.baseline.classifierModel).toBe('winner/model');
    expect(whitespace.baseline.classifierModelSource).toBe(CLASSIFIER_WINNER_KV_KEY);
  });

  it('rejects missing and malformed classifier winners consistently', () => {
    const missing = snapshot({ baseline: { [CLASSIFIER_WINNER_KV_KEY]: null } });
    expect(() => resolveRouterSnapshot(missing)).toThrow(/classifier_system_one_winner missing/);

    const missingWithOverride = snapshot({
      baseline: {
        [CLASSIFIER_WINNER_KV_KEY]: null,
        [CLASSIFIER_MODEL_CONFIG_KEY]: 'custom/classifier-x',
      },
    });
    expect(() => resolveRouterSnapshot(missingWithOverride)).toThrow(
      /classifier_system_one_winner missing/
    );

    const malformedWinner: Record<string, unknown> = winner();
    delete malformedWinner.engine;
    const malformed = snapshot({
      baseline: { [CLASSIFIER_WINNER_KV_KEY]: JSON.stringify(malformedWinner) },
    });
    expect(() => resolveRouterSnapshot(malformed)).toThrow(/fails ClassifierWinnerSchema/);

    const blankModel = snapshot({
      baseline: { [CLASSIFIER_WINNER_KV_KEY]: JSON.stringify(winner('   ')) },
    });
    expect(() => resolveRouterSnapshot(blankModel)).toThrow(/fails ClassifierWinnerSchema/);
  });

  it('rejects virtual auto models and moving aliases in both snapshot versions and router tables', () => {
    const invalidModelIds = ['kilo-auto/efficient', '~provider/model'];
    const versions = ['baseline', 'candidate'] as const;
    const tableKeys = [ROUTING_TABLE_KV_KEY, FRONTIER_ROUTING_TABLE_KV_KEY];

    for (const version of versions) {
      for (const tableKey of tableKeys) {
        for (const model of invalidModelIds) {
          const raw = snapshot({
            [version]: {
              [MODEL_CAPABILITIES_KV_KEY]: JSON.stringify({
                ...capabilities,
                [model]: { inputModalities: ['text'], contextLength: 1000 },
              }),
              [tableKey]: JSON.stringify(table('v1', [candidate(model)])),
            },
          });
          expect(() => resolveRouterSnapshot(raw)).toThrow(/not an exact concrete model/);
        }
      }
    }
  });

  it('validates exact router keys, capability coverage, table schemas and concrete pairs', () => {
    expect(() =>
      resolveRouterSnapshot(snapshot({ baseline: { [FRONTIER_ROUTING_TABLE_KV_KEY]: null } }))
    ).toThrow(new RegExp(`${routingTableKvKey('frontier')} missing`));

    expect(() =>
      resolveRouterSnapshot(
        snapshot({
          baseline: {
            [MODEL_CAPABILITIES_KV_KEY]: JSON.stringify({
              'x/y': { inputModalities: ['text'], contextLength: 1000 },
            }),
            [ROUTING_TABLE_KV_KEY]: JSON.stringify(table('eff-v1', [candidate('missing/model')])),
          },
        })
      )
    ).toThrow(/lack capability rows/);

    expect(() =>
      resolveRouterSnapshot(
        snapshot({
          baseline: { [ROUTING_TABLE_KV_KEY]: JSON.stringify({ version: 'bad' }) },
        })
      )
    ).toThrow(/fails RoutingTableSchema/);

    expect(() =>
      resolveRouterSnapshot(
        snapshot({
          baseline: {
            [ROUTING_TABLE_KV_KEY]: JSON.stringify(
              table('eff-v1', [candidate('provider:model', { variant: 'low' })])
            ),
          },
        })
      )
    ).toThrow(/not an exact concrete model/);

    expect(() =>
      resolveRouterSnapshot(
        snapshot({
          baseline: {
            [MODEL_CAPABILITIES_KV_KEY]: JSON.stringify({
              'x/y': { inputModalities: 'text', contextLength: 1000 },
            }),
          },
        })
      )
    ).toThrow(/row x\/y is invalid/);

    expect(() =>
      resolveRouterSnapshot(
        snapshot({
          baseline: {
            [MODEL_CAPABILITIES_KV_KEY]: JSON.stringify({
              '': { inputModalities: ['text'], contextLength: 1000 },
            }),
          },
        })
      )
    ).toThrow(/empty model id/);

    expect(() =>
      resolveRouterSnapshot(
        snapshot({
          baseline: { [CLASSIFIER_WINNER_KV_KEY]: '{not-json' },
        })
      )
    ).toThrow(/not valid JSON/);

    expect(() =>
      resolveRouterSnapshot({
        baseline: { kv: { [ROUTING_TABLE_KV_KEY]: 42 } },
        candidate: { kv: {} },
      })
    ).toThrow(/Snapshot is invalid/);
  });
});
