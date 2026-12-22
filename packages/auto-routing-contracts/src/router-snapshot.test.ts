import { describe, expect, it } from 'vitest';
import {
  CLASSIFIER_MODEL_CONFIG_KEY,
  CLASSIFIER_WINNER_KV_KEY,
  DEFAULT_CLASSIFIER_MODEL,
  MODEL_CAPABILITIES_KV_KEY,
  resolveClassifierModel,
  resolveRouterSnapshot,
  resolveSnapshotClassifierModel,
} from './index';
import { DEFAULT_CLASSIFIER_MODEL as CLASSIFIER_DEFAULT_MODEL } from './classifier';
import { routingTableKvKey } from './routing-table';

const WINNER = {
  engine: 'system-one' as const,
  model: 'winner/model',
  runId: 'run-1',
  accuracy: 0.9,
  p95LatencyMs: null,
  generatedAt: '2026-06-11T00:00:00.000Z',
};

const CAPABILITIES = {
  'x/y': { inputModalities: ['text'], contextLength: 128000, isActive: true },
  'z/w': { inputModalities: ['text'], contextLength: 128000, absent: true },
};

function table(model: string, version = 'table-v1') {
  return {
    version,
    generatedAt: '2026-06-11T00:00:00.000Z',
    minAccuracy: 0.7,
    switchCostFactor: 1.5,
    source: 'benchmark',
    routes: {
      'implementation/code_generation': [
        { model, accuracy: 0.9, avgCostUsd: 0.01, meetsThreshold: true, variant: 'low' },
      ],
    },
  };
}

function kv(overrides: Partial<Record<string, string>> = {}): Record<string, string> {
  const values: Record<string, string> = {
    [MODEL_CAPABILITIES_KV_KEY]: JSON.stringify(CAPABILITIES),
    [routingTableKvKey('efficient')]: JSON.stringify(table('x/y')),
    [routingTableKvKey('frontier')]: JSON.stringify(table('z/w')),
    [CLASSIFIER_WINNER_KV_KEY]: JSON.stringify(WINNER),
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete values[key];
    } else {
      values[key] = value;
    }
  }
  return values;
}

function snapshot(overrides: Partial<Record<string, string>> = {}) {
  const values = kv(overrides);
  return { baseline: { kv: values }, candidate: { kv: { ...values } } };
}

describe('router snapshot contract', () => {
  it('resolves the classifier model from one canonical rule', () => {
    expect(DEFAULT_CLASSIFIER_MODEL).toBe(CLASSIFIER_DEFAULT_MODEL);
    expect(resolveClassifierModel('  override/model  ', WINNER)).toEqual({
      model: 'override/model',
      override: 'override/model',
      benchmarkWinner: WINNER.model,
    });
    expect(resolveClassifierModel(null, WINNER).model).toBe(WINNER.model);
    expect(resolveClassifierModel('   ', WINNER).model).toBe(WINNER.model);
    expect(resolveClassifierModel(null, null).model).toBe(DEFAULT_CLASSIFIER_MODEL);

    expect(
      resolveSnapshotClassifierModel({
        baseline: { kv: { [CLASSIFIER_MODEL_CONFIG_KEY]: '  custom/classifier-x  ' } },
      })
    ).toBe('custom/classifier-x');
    expect(
      resolveSnapshotClassifierModel({
        baseline: { kv: { [CLASSIFIER_WINNER_KV_KEY]: JSON.stringify(WINNER) } },
      })
    ).toBe(WINNER.model);
    expect(
      resolveSnapshotClassifierModel({
        baseline: {
          kv: { [CLASSIFIER_WINNER_KV_KEY]: JSON.stringify({ model: 'invalid/winner' }) },
        },
      })
    ).toBe(DEFAULT_CLASSIFIER_MODEL);
    expect(resolveSnapshotClassifierModel({ baseline: { kv: {} } })).toBe(DEFAULT_CLASSIFIER_MODEL);
    expect(() => resolveSnapshotClassifierModel({ baseline: {} })).toThrow(
      'Snapshot lacks baseline KV for the classifier model'
    );
  });

  it('resolves validated baseline and candidate version summaries', () => {
    const resolved = resolveRouterSnapshot(snapshot());
    expect(resolved.versions).toEqual({
      baseline: {
        classifierModel: WINNER.model,
        classifierModelSource: CLASSIFIER_WINNER_KV_KEY,
        routers: {
          efficient: { tableVersion: 'table-v1', models: 1 },
          frontier: { tableVersion: 'table-v1', models: 1 },
        },
        tombstonedModels: ['z/w'],
      },
      candidate: {
        classifierModel: WINNER.model,
        classifierModelSource: CLASSIFIER_WINNER_KV_KEY,
        routers: {
          efficient: { tableVersion: 'table-v1', models: 1 },
          frontier: { tableVersion: 'table-v1', models: 1 },
        },
        tombstonedModels: ['z/w'],
      },
    });
    expect(Object.keys(resolved.tables.baseline).sort()).toEqual(['efficient', 'frontier']);
    expect(resolved.tables.baseline.efficient.routes).toEqual(table('x/y').routes);

    const overridden = resolveRouterSnapshot(
      snapshot({ [CLASSIFIER_MODEL_CONFIG_KEY]: '  override/model  ' })
    );
    expect(overridden.versions.baseline.classifierModel).toBe('override/model');
    expect(overridden.versions.baseline.classifierModelSource).toBe(CLASSIFIER_MODEL_CONFIG_KEY);
  });

  it('ignores unrelated KV keys instead of treating them as routing tables', () => {
    const resolved = resolveRouterSnapshot(
      snapshot({
        routing_table_legacy: '{not-json',
        routing_table_extra: JSON.stringify(table('foreign/model')),
      })
    );
    expect(Object.keys(resolved.tables.baseline).sort()).toEqual(['efficient', 'frontier']);
  });

  it('rejects snapshots runtime rejects', () => {
    const invalid = {
      missingCapabilities: snapshot({
        [MODEL_CAPABILITIES_KV_KEY]: undefined as unknown as string,
      }),
      malformedCapabilities: snapshot({ [MODEL_CAPABILITIES_KV_KEY]: '{not-json' }),
      invalidCapabilityRow: snapshot({
        [MODEL_CAPABILITIES_KV_KEY]: JSON.stringify({
          'x/y': { inputModalities: ['text'] },
          'z/w': CAPABILITIES['z/w'],
        }),
      }),
      missingRouterTable: snapshot({
        [routingTableKvKey('frontier')]: undefined as unknown as string,
      }),
      invalidRouterTable: snapshot({
        [routingTableKvKey('efficient')]: JSON.stringify({
          version: 'table-v1',
          generatedAt: '2026-06-11T00:00:00.000Z',
          minAccuracy: 0.7,
          switchCostFactor: 1.5,
          source: 'benchmark',
          routes: { 'implementation/code_generation': [{ model: 'x/y' }] },
        }),
      }),
      missingCapabilityCoverage: snapshot({
        [MODEL_CAPABILITIES_KV_KEY]: JSON.stringify({ 'x/y': CAPABILITIES['x/y'] }),
      }),
      missingWinner: snapshot({ [CLASSIFIER_WINNER_KV_KEY]: undefined as unknown as string }),
      invalidWinner: snapshot({
        [CLASSIFIER_WINNER_KV_KEY]: JSON.stringify({ model: 'invalid/winner' }),
      }),
      nonStringValue: snapshot({ [routingTableKvKey('efficient')]: 1 as unknown as string }),
    };
    for (const [name, value] of Object.entries(invalid)) {
      expect(() => resolveRouterSnapshot(value), name).toThrow();
    }
    expect(() =>
      resolveRouterSnapshot({
        ...snapshot(),
        candidate: { kv: { ...kv(), classifier_model: 1 as unknown as string } },
      })
    ).toThrow();
    expect(() => resolveRouterSnapshot({ baseline: { kv: {} } })).toThrow(/Snapshot is invalid/);
  });
});
