import { describe, expect, it } from 'vitest';
import {
  AutoRoutingRecordSchema,
  MAX_ROUTING_RECORD_CANDIDATES,
  rankCandidates,
} from '@kilocode/auto-routing-contracts';
import type {
  CandidatePricing,
  ClassifierOutput,
  RankedCandidate,
  RoutingTable,
} from '@kilocode/auto-routing-contracts';
import {
  computeDecision,
  computeShadowDecision,
  type DecisionIncumbent,
  type DecisionSelection,
} from './decision-engine';
import type { ModelCapabilities, ModelCapabilitiesMap } from './model-capabilities';
import { switchedFromIncumbent, withRoutingRecord } from './routing-record';

function makeCaps(
  rows: Record<
    string,
    { inputModalities?: string[]; contextLength?: number | null; isActive?: boolean | null }
  >
): ModelCapabilitiesMap {
  const map = new Map<string, ModelCapabilities>();
  for (const [id, row] of Object.entries(rows)) {
    map.set(id, {
      inputModalities: new Set(row.inputModalities ?? []),
      contextLength: row.contextLength ?? null,
      isActive: row.isActive ?? true,
    });
  }
  return map;
}

function inc(model: string | null, variant: string | null = null): DecisionIncumbent | null {
  return model === null ? null : { model, variant };
}

const classification: ClassifierOutput = {
  taskType: 'implementation',
  subtaskType: 'code_generation',
  contextComplexity: 'small',
  reasoningComplexity: 'low',
  riskLevel: 'low',
  executionMode: 'answer_only',
  requiresTools: false,
  confidence: 0.9,
};

const table: RoutingTable = {
  version: 'run-1',
  generatedAt: '2026-06-11T00:00:00.000Z',
  minAccuracy: 0.7,
  accuracyNoiseBand: 0.05,
  switchCostFactor: 3,
  bestAccuracySwitchThreshold: 0.05,
  source: 'benchmark',
  routes: {
    'implementation/code_generation': [
      {
        model: 'cheap/chat',
        accuracy: 0.85,
        avgCostUsd: 0.002,
        meetsThreshold: true,
      },
      {
        model: 'mid/chat',
        accuracy: 0.8,
        avgCostUsd: 0.005,
        meetsThreshold: true,
        reasoningEffort: 'medium',
      },
      {
        model: 'pricey/chat',
        accuracy: 0.9,
        avgCostUsd: 0.02,
        meetsThreshold: true,
      },
      {
        model: 'weak/chat',
        accuracy: 0.5,
        avgCostUsd: 0.003,
        meetsThreshold: false,
      },
    ],
    'debugging/bug_fixing': [
      {
        model: 'mid/chat',
        accuracy: 0.8,
        avgCostUsd: 0.01,
        meetsThreshold: true,
      },
    ],
    'planning_design/system_design': [
      {
        model: 'big/chat',
        accuracy: 0.9,
        avgCostUsd: 0.1,
        meetsThreshold: true,
      },
    ],
  },
};

describe('complexity effort selection', () => {
  const route = 'implementation/code_generation';
  const effortTable: RoutingTable = {
    ...table,
    routes: {
      [route]: [
        {
          model: 'shared/chat',
          variant: 'low',
          accuracy: 1,
          avgCostUsd: 0.001,
          meetsThreshold: true,
        },
        { model: 'shared/chat', variant: 'high', accuracy: 1, avgCostUsd: 1, meetsThreshold: true },
        {
          model: 'other/chat',
          variant: 'other-high',
          accuracy: 1,
          avgCostUsd: 2,
          meetsThreshold: true,
        },
      ],
    },
    effortByComplexity: { [route]: { 'shared/chat': { low: 'low', high: 'high' } } },
  };

  it('changes only the picked model variant for a fresh classification', () => {
    expect(
      computeDecision({ ...classification, reasoningComplexity: 'high' }, effortTable, null)
    ).toMatchObject({ model: 'shared/chat', variant: 'high', switchReason: null });
  });

  it('changes a sticky incumbent effort without triggering a model cost switch', () => {
    expect(
      computeDecision(
        { ...classification, reasoningComplexity: 'high' },
        effortTable,
        inc('shared/chat', 'low')
      )
    ).toMatchObject({ model: 'shared/chat', variant: 'high', sticky: true, switchReason: null });
    expect(computeDecision(classification, effortTable, inc('shared/chat', 'high'))).toMatchObject({
      model: 'shared/chat',
      variant: 'low',
      sticky: true,
      switchReason: null,
    });
  });

  it.each([false, true])(
    'uses the served variant cost when deciding a cross-model switch (horizon=%s)',
    horizon => {
      const pricing = {
        promptUsdPerToken: 0.0001,
        completionUsdPerToken: 0.0001,
        cacheReadUsdPerToken: 0.0001,
      };
      const mappedTable: RoutingTable = {
        ...effortTable,
        ...(horizon ? { switchHorizonTurns: 3 } : {}),
        routes: {
          [route]: [
            {
              model: 'shared/chat',
              variant: 'low',
              accuracy: 1,
              avgCostUsd: 0.001,
              estimatedRequestCostUsd: 0.001,
              pricing,
              meetsThreshold: true,
            },
            {
              model: 'other/chat',
              variant: 'other-high',
              accuracy: 0.95,
              avgCostUsd: 0.5,
              estimatedRequestCostUsd: 0.5,
              pricing,
              meetsThreshold: true,
            },
            {
              model: 'shared/chat',
              variant: 'high',
              accuracy: 1,
              avgCostUsd: 1,
              estimatedRequestCostUsd: 1,
              pricing,
              meetsThreshold: true,
            },
          ],
        },
      };
      expect(
        computeDecision(
          { ...classification, reasoningComplexity: 'high' },
          mappedTable,
          inc('other/chat', 'other-high'),
          new Set(),
          'cost_per_accuracy',
          { contextTokens: 1000 }
        )
      ).toMatchObject({
        model: 'other/chat',
        variant: 'other-high',
        sticky: true,
        switchReason: null,
      });
    }
  );

  it('compares served-variant accuracy instead of switching to a less accurate effort', () => {
    const mappedTable: RoutingTable = {
      ...effortTable,
      routes: {
        [route]: [
          {
            model: 'shared/chat',
            variant: 'low',
            accuracy: 1,
            avgCostUsd: 0.001,
            meetsThreshold: true,
          },
          {
            model: 'other/chat',
            variant: 'other-high',
            accuracy: 0.95,
            avgCostUsd: 0.5,
            meetsThreshold: true,
          },
          {
            model: 'shared/chat',
            variant: 'high',
            accuracy: 0.8,
            avgCostUsd: 1,
            meetsThreshold: true,
          },
        ],
      },
    };
    // The incumbent pair wins the final-pair accuracy competition itself,
    // so this is the fresh pick, not a sticky retention.
    expect(
      computeDecision(
        { ...classification, reasoningComplexity: 'high' },
        mappedTable,
        inc('other/chat', 'other-high'),
        new Set(),
        'best_accuracy'
      )
    ).toMatchObject({
      model: 'other/chat',
      variant: 'other-high',
      sticky: false,
      switchReason: null,
    });
  });

  it('compares against the incumbent variant that would actually be retained', () => {
    const mappedTable: RoutingTable = {
      ...effortTable,
      routes: {
        [route]: [
          {
            model: 'shared/chat',
            variant: 'low',
            accuracy: 1,
            avgCostUsd: 0.1,
            meetsThreshold: true,
          },
          {
            model: 'other/chat',
            variant: 'other-high',
            accuracy: 0.95,
            avgCostUsd: 1,
            meetsThreshold: true,
          },
          {
            model: 'other/chat',
            variant: 'other-low',
            accuracy: 0.8,
            avgCostUsd: 0.01,
            meetsThreshold: true,
          },
        ],
      },
      effortByComplexity: { [route]: { 'other/chat': { low: 'other-low' } } },
    };
    expect(
      computeDecision(classification, mappedTable, inc('other/chat', 'other-high'))
    ).toMatchObject({
      model: 'other/chat',
      variant: 'other-low',
      sticky: true,
      switchReason: null,
    });
  });

  it('applies the incumbent model mapping after a different fresh model loses sticky switching', () => {
    const stickyTable: RoutingTable = {
      ...effortTable,
      routes: {
        [route]: [
          {
            model: 'other/chat',
            variant: 'other-high',
            accuracy: 1,
            avgCostUsd: 0.4,
            meetsThreshold: true,
          },
          ...(effortTable.routes[route] ?? []),
        ],
      },
    };
    expect(computeDecision(classification, stickyTable, inc('shared/chat', 'high'))).toMatchObject({
      model: 'shared/chat',
      variant: 'low',
      sticky: true,
      switchReason: null,
    });
  });

  it.each(['missing', 'other-high'])('skips an unavailable same-model pair (%s)', variant => {
    const invalid: RoutingTable = {
      ...effortTable,
      effortByComplexity: { [route]: { 'shared/chat': { low: variant } } },
    };
    expect(computeDecision(classification, invalid, null)).toMatchObject({
      model: 'shared/chat',
      variant: 'low',
    });
  });

  it('never restores denied or inactive mapped candidates', () => {
    const decision = computeDecision(
      { ...classification, reasoningComplexity: 'high' },
      effortTable,
      null,
      new Set(['shared/chat'])
    );
    expect(decision).toMatchObject({ model: 'other/chat', variant: 'other-high' });
    const filtered = computeDecision(
      { ...classification, reasoningComplexity: 'high' },
      effortTable,
      null,
      new Set(),
      'cost_per_accuracy',
      { failClosedOnInactive: true, capabilityMap: makeCaps({ 'other/chat': {} }) }
    );
    expect(filtered).toMatchObject({ model: 'other/chat', variant: 'other-high' });
  });

  it('keeps behavior unchanged without a mapping or bucket', () => {
    const { effortByComplexity, ...withoutMapping } = effortTable;
    expect(effortByComplexity).toBeDefined();
    const { reasoningComplexity, ...withoutBucket } = classification;
    expect(reasoningComplexity).toBe('low');
    const decisions = [
      computeDecision(classification, withoutMapping, null),
      computeDecision({ ...classification, reasoningComplexity: 'medium' }, effortTable, null),
      computeDecision(withoutBucket as ClassifierOutput, effortTable, null),
    ];
    for (const decision of decisions) {
      if (decision?.source !== 'benchmark') throw new Error('Expected a benchmark decision');
      expect(decision.variant).toBe('low');
    }
  });

  it('preserves the incumbent variant on sticky-immediate turns', () => {
    expect(
      computeDecision(
        classification,
        effortTable,
        inc('shared/chat', 'high'),
        new Set(),
        'cost_per_accuracy',
        { preserveIncumbentVariant: true }
      )
    ).toMatchObject({ model: 'shared/chat', variant: 'high', sticky: true, switchReason: null });
  });

  it('does not mark an unchanged incumbent pair sticky merely to preserve its variant', () => {
    expect(
      computeDecision(
        classification,
        effortTable,
        inc('shared/chat', 'low'),
        new Set(),
        'cost_per_accuracy',
        { preserveIncumbentVariant: true }
      )
    ).toMatchObject({ model: 'shared/chat', variant: 'low', sticky: false, switchReason: null });
  });
});

describe('final pair competition and request pricing', () => {
  const route = 'implementation/code_generation';
  const pairCandidate = (
    model: string,
    variant: string | null,
    accuracy: number,
    avgCostUsd: number,
    extra: Partial<RankedCandidate> = {}
  ): RankedCandidate => ({
    model,
    variant,
    accuracy,
    avgCostUsd,
    meetsThreshold: true,
    cases: 30,
    p50LatencyMs: 10_000,
    ...extra,
  });

  it('ranks mapped final pairs instead of substituting effort after picking a model', () => {
    const finalPairTable: RoutingTable = {
      ...table,
      minAccuracy: 0.9,
      routes: {
        [route]: [
          pairCandidate('model-a', 'low', 0.96, 0.001),
          pairCandidate('model-b', 'low', 0.98, 0.002),
          pairCandidate('model-a', 'high', 0.99, 0.005),
        ],
      },
      effortByComplexity: {
        [route]: { 'model-a': { high: 'high' }, 'model-b': { high: 'low' } },
      },
    };
    expect(
      computeDecision({ ...classification, reasoningComplexity: 'high' }, finalPairTable, null)
    ).toMatchObject({ model: 'model-b', variant: 'low', sticky: false, switchReason: null });
    expect(
      computeDecision({ ...classification, reasoningComplexity: 'low' }, finalPairTable, null)
    ).toMatchObject({ model: 'model-a', variant: 'low' });
  });

  it('compares final costs when latency evidence is unavailable', () => {
    const finalPairTable: RoutingTable = {
      ...table,
      minAccuracy: 0.9,
      routes: {
        [route]: rankCandidates(
          [
            pairCandidate('model-a', 'low', 0.96, 0.001),
            pairCandidate('model-b', 'low', 0.98, 0.002),
            pairCandidate('model-a', 'high', 0.99, 0.005),
          ].map(candidate => ({
            ...candidate,
            p50LatencyMs: null,
            pricing: {
              promptUsdPerToken: 0.00000001,
              completionUsdPerToken: 0.00000001,
              cacheReadUsdPerToken: null,
            },
          })),
          0.9
        ),
      },
      effortByComplexity: {
        [route]: { 'model-a': { high: 'high' }, 'model-b': { high: 'low' } },
      },
    };
    expect(
      computeDecision(
        { ...classification, reasoningComplexity: 'high' },
        finalPairTable,
        null,
        new Set(),
        'cost_per_accuracy',
        { contextTokens: 100 }
      )
    ).toMatchObject({ model: 'model-b', variant: 'low' });
  });

  it('preserves the published quality band during request repricing', () => {
    const pricing: CandidatePricing = {
      promptUsdPerToken: 0.000001,
      completionUsdPerToken: 0.000001,
      cacheReadUsdPerToken: null,
    };
    const strictTable: RoutingTable = {
      ...table,
      minAccuracy: 0.95,
      accuracyNoiseBand: 0,
      routes: {
        [route]: [
          pairCandidate('economical', null, 0.91, 0.001, { pricing }),
          pairCandidate('accurate', null, 0.99, 0.01, { pricing }),
        ],
      },
    };
    expect(
      computeDecision(classification, strictTable, null, new Set(), 'cost_per_accuracy', {
        contextTokens: 100,
      })
    ).toMatchObject({ model: 'accurate' });
  });

  it('picks the best final pair in the low-confidence accuracy branch', () => {
    const finalPairTable: RoutingTable = {
      ...table,
      minAccuracy: 0.9,
      lowConfidenceThreshold: 0.8,
      routes: {
        [route]: [
          pairCandidate('model-a', 'low', 1, 0.001),
          pairCandidate('model-b', 'low', 0.98, 0.002),
          pairCandidate('model-a', 'high', 0.97, 0.005),
        ],
      },
      effortByComplexity: {
        [route]: { 'model-a': { high: 'high' }, 'model-b': { high: 'low' } },
      },
    };
    expect(
      computeDecision(
        { ...classification, reasoningComplexity: 'high' },
        finalPairTable,
        null,
        new Set(),
        'cost_per_accuracy',
        { confidence: 0.5 }
      )
    ).toMatchObject({ model: 'model-b', variant: 'low', sticky: false });
  });

  it('honours an explicit null mapping as the final pair', () => {
    const nullTable: RoutingTable = {
      ...table,
      minAccuracy: 0.9,
      routes: {
        [route]: [
          pairCandidate('model-a', 'high', 0.99, 0.001),
          pairCandidate('model-b', 'low', 0.98, 0.002),
          pairCandidate('model-a', null, 0.99, 0.05),
        ],
      },
      effortByComplexity: { [route]: { 'model-a': { low: null, high: 'high' } } },
    };
    expect(computeDecision(classification, nullTable, null)).toMatchObject({
      model: 'model-b',
      variant: 'low',
    });
    expect(
      computeDecision({ ...classification, reasoningComplexity: 'high' }, nullTable, null)
    ).toMatchObject({ model: 'model-a', variant: 'high' });
  });

  it('does not retain a remapped incumbent pair that loses the cost switch', () => {
    const incumbentTable: RoutingTable = {
      ...table,
      minAccuracy: 0.9,
      routes: {
        [route]: [
          pairCandidate('model-a', 'low', 0.96, 0.001),
          pairCandidate('model-b', 'low', 0.98, 0.002),
          pairCandidate('model-a', 'high', 0.99, 0.01),
        ],
      },
      effortByComplexity: {
        [route]: { 'model-a': { high: 'high' }, 'model-b': { high: 'low' } },
      },
    };
    expect(
      computeDecision(
        { ...classification, reasoningComplexity: 'high' },
        incumbentTable,
        inc('model-a', 'low')
      )
    ).toMatchObject({ model: 'model-b', variant: 'low', sticky: false, switchReason: 'cost' });
  });

  it('keeps the exact-pair incumbent when its final pair is within the switch factor', () => {
    const incumbentTable: RoutingTable = {
      ...table,
      minAccuracy: 0.9,
      routes: {
        [route]: [
          pairCandidate('model-a', 'low', 0.96, 0.001),
          pairCandidate('model-b', 'low', 0.98, 0.002),
          pairCandidate('model-a', 'high', 0.99, 0.005),
        ],
      },
      effortByComplexity: {
        [route]: { 'model-a': { high: 'high' }, 'model-b': { high: 'low' } },
      },
    };
    expect(
      computeDecision(
        { ...classification, reasoningComplexity: 'high' },
        incumbentTable,
        inc('model-b', 'low')
      )
    ).toMatchObject({ model: 'model-b', variant: 'low', sticky: false });
    expect(
      computeDecision(
        { ...classification, reasoningComplexity: 'high' },
        incumbentTable,
        inc('model-a', 'high')
      )
    ).toMatchObject({ model: 'model-a', variant: 'high', sticky: true, switchReason: null });
  });

  it('does not let a mapping resurrect a capability-filtered model', () => {
    const filteredTable: RoutingTable = {
      ...table,
      minAccuracy: 0.9,
      routes: {
        [route]: [
          pairCandidate('model-a', 'low', 0.96, 0.001),
          pairCandidate('model-a', 'high', 0.99, 0.0015),
          pairCandidate('model-b', 'low', 0.98, 0.002),
        ],
      },
      effortByComplexity: { [route]: { 'model-a': { high: 'high' } } },
    };
    const decision = computeDecision(
      { ...classification, reasoningComplexity: 'high' },
      filteredTable,
      null,
      new Set(),
      'cost_per_accuracy',
      {
        constraints: { requiredInputModalities: ['image'] },
        capabilityMap: makeCaps({
          'model-a': { inputModalities: ['text'] },
          'model-b': { inputModalities: ['image'] },
        }),
      }
    );
    expect(decision).toMatchObject({ model: 'model-b', variant: 'low' });
  });

  it('changes the fresh pick when cold request pricing reverses value ordering', () => {
    const pricedTable: RoutingTable = {
      ...table,
      minAccuracy: 0.9,
      routes: {
        [route]: [
          pairCandidate('benchmark-cheap', 'low', 0.98, 0.001, {
            estimatedRequestCostUsd: 0.001,
            pricing: {
              promptUsdPerToken: 0.00001,
              completionUsdPerToken: 0.00001,
              cacheReadUsdPerToken: 0.0000001,
            },
          }),
          pairCandidate('prompt-cheap', 'low', 0.98, 0.002, {
            estimatedRequestCostUsd: 0.002,
            pricing: {
              promptUsdPerToken: 0.000001,
              completionUsdPerToken: 0.00001,
              cacheReadUsdPerToken: 0.00001,
            },
          }),
        ],
      },
    };
    expect(computeDecision(classification, pricedTable, null)).toMatchObject({
      model: 'benchmark-cheap',
    });
    expect(
      computeDecision(classification, pricedTable, null, new Set(), 'cost_per_accuracy', {
        constraints: { promptTokensEstimate: 100 },
      })
    ).toMatchObject({ model: 'benchmark-cheap' });
    expect(
      computeDecision(classification, pricedTable, null, new Set(), 'cost_per_accuracy', {
        constraints: { promptTokensEstimate: 100_000 },
      })
    ).toMatchObject({ model: 'prompt-cheap', variant: 'low' });
    expect(
      computeDecision(classification, pricedTable, null, new Set(), 'cheapest', {
        contextTokens: 100_000,
      })
    ).toMatchObject({ model: 'prompt-cheap', variant: 'low' });
  });

  it('keeps the published pick without pricing or without a request size', () => {
    const publishedTable: RoutingTable = {
      ...table,
      minAccuracy: 0.9,
      routes: {
        [route]: [
          pairCandidate('published-first', 'low', 0.98, 0.002, {
            estimatedRequestCostUsd: 0.002,
          }),
          pairCandidate('benchmark-cheap', 'low', 0.98, 0.001, {
            estimatedRequestCostUsd: 0.001,
          }),
        ],
      },
    };
    expect(
      computeDecision(classification, publishedTable, null, new Set(), 'cost_per_accuracy', {
        constraints: { promptTokensEstimate: 100_000 },
      })
    ).toMatchObject({ model: 'published-first' });
    const pricedTable: RoutingTable = {
      ...publishedTable,
      routes: {
        [route]: (publishedTable.routes[route] ?? []).map(c => ({
          ...c,
          pricing: {
            promptUsdPerToken: c.model === 'published-first' ? 0.001 : 0.000001,
            completionUsdPerToken: 0.00001,
            cacheReadUsdPerToken: null,
          },
        })),
      },
    };
    expect(computeDecision(classification, pricedTable, null)).toMatchObject({
      model: 'published-first',
    });
  });
  it('retains unknown-price estimates when effort mapping changes the final set', () => {
    const unpricedTable: RoutingTable = {
      ...table,
      minAccuracy: 0.9,
      routes: {
        [route]: [
          pairCandidate('model-b', null, 0.98, 0.01, { estimatedRequestCostUsd: 0.01 }),
          pairCandidate('model-a', 'high', 0.98, 0.0005, { estimatedRequestCostUsd: 0.25 }),
          pairCandidate('model-a', 'low', 0.98, 0.001, { estimatedRequestCostUsd: 0.5 }),
        ],
      },
      effortByComplexity: { [route]: { 'model-a': { low: 'low' } } },
    };
    expect(
      computeDecision(classification, unpricedTable, null, new Set(), 'cost_per_accuracy', {
        contextTokens: 100,
      })
    ).toMatchObject({ model: 'model-b' });
  });
  it.each([
    { accuracyNoiseBand: undefined, expected: 'published-first' },
    { accuracyNoiseBand: 0, expected: 'prompt-cheap' },
  ])(
    'reprices a published request only with known band $accuracyNoiseBand',
    ({ accuracyNoiseBand, expected }) => {
      const publishedTable: RoutingTable = {
        ...table,
        accuracyNoiseBand,
        routes: {
          [route]: [
            pairCandidate('published-first', null, 0.99, 0.001, {
              pricing: {
                promptUsdPerToken: 0.0001,
                completionUsdPerToken: 0.000001,
                cacheReadUsdPerToken: null,
              },
            }),
            pairCandidate('prompt-cheap', null, 0.99, 0.002, {
              pricing: {
                promptUsdPerToken: 0.000001,
                completionUsdPerToken: 0.000001,
                cacheReadUsdPerToken: null,
              },
            }),
          ],
        },
      };
      expect(
        computeDecision(classification, publishedTable, null, new Set(), 'cost_per_accuracy', {
          contextTokens: 100_000,
        })
      ).toMatchObject({ model: expected });
    }
  );
});

describe('computeDecision', () => {
  it('picks the first candidate of the classifier taxonomy route', () => {
    const decision = computeDecision(classification, table, null);
    expect(decision).toEqual({
      model: 'cheap/chat',
      taskType: 'implementation',
      subtaskType: 'code_generation',
      source: 'benchmark',
      tableVersion: 'run-1',
      reasoningEffort: null,
      sticky: false,
      switchReason: null,
    });
  });
  it('defaults to the best accuracy per dollar candidate', () => {
    const decision = computeDecision(classification, table, null);
    expect(decision?.model).toBe('cheap/chat');
  });
  it('picks the most accurate candidate when best accuracy mode is selected', () => {
    const decision = computeDecision(classification, table, null, new Set(), 'best_accuracy');
    expect(decision).toEqual({
      model: 'pricey/chat',
      taskType: 'implementation',
      subtaskType: 'code_generation',
      source: 'benchmark',
      tableVersion: 'run-1',
      reasoningEffort: null,
      sticky: false,
      switchReason: null,
    });
  });
  describe('cheapest mode', () => {
    const route = 'implementation/code_generation';
    const withRoute = (candidates: RankedCandidate[]): RoutingTable => ({
      ...table,
      routes: { ...table.routes, [route]: candidates },
    });
    const candidate = (
      model: string,
      accuracy: number,
      avgCostUsd: number,
      meetsThreshold: boolean
    ): RankedCandidate => ({ model, accuracy, avgCostUsd, meetsThreshold });

    it('picks the lowest-cost candidate that meets the threshold, skipping cheaper failures', () => {
      const cheapestTable = withRoute([
        candidate('value/chat', 0.9, 0.01, true),
        candidate('thrifty/chat', 0.75, 0.004, true),
        candidate('failing/chat', 0.5, 0.001, false),
      ]);
      expect(
        computeDecision(classification, cheapestTable, null, new Set(), 'cheapest')
      ).toMatchObject({
        model: 'thrifty/chat',
        sticky: false,
      });
    });

    it('ranks by estimated request cost when present, breaking ties by accuracy', () => {
      const cheapestTable = withRoute([
        { ...candidate('low-avg/chat', 0.8, 0.001, true), estimatedRequestCostUsd: 0.05 },
        { ...candidate('high-avg/chat', 0.8, 0.5, true), estimatedRequestCostUsd: 0.02 },
        { ...candidate('tie-better/chat', 0.9, 0.5, true), estimatedRequestCostUsd: 0.02 },
      ]);
      expect(
        computeDecision(classification, cheapestTable, null, new Set(), 'cheapest')
      ).toMatchObject({
        model: 'tie-better/chat',
      });
    });

    it('falls back to the most accurate candidate when none meets the threshold', () => {
      const cheapestTable = withRoute([
        candidate('cheap-weak/chat', 0.4, 0.001, false),
        candidate('best-weak/chat', 0.6, 0.02, false),
      ]);
      expect(
        computeDecision(classification, cheapestTable, null, new Set(), 'cheapest')
      ).toMatchObject({
        model: 'best-weak/chat',
      });
    });

    it('keeps a passing incumbent unless switching is cost-worthwhile', () => {
      const cheapestTable = withRoute([
        candidate('fresh/chat', 0.8, 0.002, true),
        candidate('incumbent/chat', 0.8, 0.005, true),
      ]);
      expect(
        computeDecision(classification, cheapestTable, inc('incumbent/chat'), new Set(), 'cheapest')
      ).toMatchObject({ model: 'incumbent/chat', sticky: true });
      const pricey = withRoute([
        candidate('fresh/chat', 0.8, 0.002, true),
        candidate('incumbent/chat', 0.8, 0.02, true),
      ]);
      expect(
        computeDecision(classification, pricey, inc('incumbent/chat'), new Set(), 'cheapest')
      ).toMatchObject({ model: 'fresh/chat', sticky: false, switchReason: 'cost' });
    });

    it('ejects an incumbent below the strict threshold despite a small accuracy gap', () => {
      const cheapestTable = withRoute([
        candidate('passing/chat', 0.7, 0.01, true),
        candidate('incumbent/chat', 0.69, 0.009, false),
      ]);
      expect(
        computeDecision(classification, cheapestTable, inc('incumbent/chat'), new Set(), 'cheapest')
      ).toMatchObject({ model: 'passing/chat', sticky: false, switchReason: 'threshold' });
    });

    it('keeps the cheapest passing variant instead of applying a complexity override', () => {
      const cheapestTable: RoutingTable = {
        ...withRoute([
          { ...candidate('variant/chat', 0.8, 0.002, true), variant: 'low' },
          { ...candidate('variant/chat', 0.6, 0.02, false), variant: 'high' },
        ]),
        effortByComplexity: { [route]: { 'variant/chat': { low: 'high' } } },
      };
      expect(
        computeDecision(classification, cheapestTable, null, new Set(), 'cheapest')
      ).toMatchObject({ model: 'variant/chat', variant: 'low' });
    });

    it('reuses the best-accuracy safety override for low-confidence classification', () => {
      const cheapestTable: RoutingTable = {
        ...withRoute([
          candidate('cheap/chat', 0.7, 0.002, true),
          { ...candidate('accurate/chat', 0.9, 0.02, true), variant: 'high' },
          { ...candidate('accurate/chat', 0.85, 0.01, true), variant: 'low' },
        ]),
        lowConfidenceThreshold: 0.8,
        effortByComplexity: { [route]: { 'accurate/chat': { low: 'low' } } },
      };
      expect(
        computeDecision(classification, cheapestTable, null, new Set(), 'cheapest', {
          confidence: 0.5,
        })
      ).toMatchObject({ model: 'accurate/chat', variant: 'low' });
    });
  });
  describe('low-confidence fallback', () => {
    const configuredTable: RoutingTable = { ...table, lowConfidenceThreshold: 0.8 };

    it('picks the most accurate eligible candidate below the threshold', () => {
      const decision = computeDecision(
        classification,
        configuredTable,
        null,
        new Set(),
        'cost_per_accuracy',
        { confidence: 0.79 }
      );
      expect(decision).toMatchObject({ model: 'pricey/chat', source: 'benchmark', sticky: false });
    });

    it.each([0.8, 0.81])('keeps the value pick at confidence %s', confidence => {
      const decision = computeDecision(
        classification,
        configuredTable,
        null,
        new Set(),
        'cost_per_accuracy',
        { confidence }
      );
      expect(decision?.model).toBe('cheap/chat');
    });

    it.each([null, undefined])('keeps the value pick with threshold %s', lowConfidenceThreshold => {
      const decision = computeDecision(
        classification,
        { ...table, lowConfidenceThreshold },
        null,
        new Set(),
        'cost_per_accuracy',
        { confidence: 0.1 }
      );
      expect(decision?.model).toBe('cheap/chat');
    });

    it('does not use synthetic confidence when no classifier confidence is supplied', () => {
      const decision = computeDecision({ ...classification, confidence: 0 }, configuredTable, null);
      expect(decision?.model).toBe('cheap/chat');
    });

    it('excludes denied candidates before the accuracy pick', () => {
      const decision = computeDecision(
        classification,
        configuredTable,
        null,
        new Set(['pricey/chat']),
        'cost_per_accuracy',
        { confidence: 0.1 }
      );
      expect(decision?.model).toBe('cheap/chat');
    });

    it.each(['image', 'file'] as const)(
      'excludes candidates that lack the required %s modality',
      modality => {
        const decision = computeDecision(
          classification,
          configuredTable,
          null,
          new Set(),
          'cost_per_accuracy',
          {
            confidence: 0.1,
            constraints: { requiredInputModalities: [modality] },
            capabilityMap: makeCaps({
              'cheap/chat': { inputModalities: [modality] },
              'mid/chat': { inputModalities: [modality] },
              'pricey/chat': { inputModalities: ['text'] },
            }),
          }
        );
        expect(decision?.model).toBe('cheap/chat');
      }
    );

    it('excludes candidates whose known context cannot fit the prompt', () => {
      const decision = computeDecision(
        classification,
        configuredTable,
        null,
        new Set(),
        'cost_per_accuracy',
        {
          confidence: 0.1,
          constraints: { promptTokensEstimate: 100 },
          capabilityMap: makeCaps({
            'cheap/chat': { contextLength: 200 },
            'mid/chat': { contextLength: 200 },
            'pricey/chat': { contextLength: 50 },
          }),
        }
      );
      expect(decision?.model).toBe('cheap/chat');
    });

    it('excludes inactive candidates in a custom pool', () => {
      const decision = computeDecision(
        classification,
        configuredTable,
        null,
        new Set(),
        'cost_per_accuracy',
        {
          confidence: 0.1,
          failClosedOnInactive: true,
          capabilityMap: makeCaps({
            'cheap/chat': {},
            'mid/chat': {},
            'pricey/chat': { isActive: false },
          }),
        }
      );
      expect(decision?.model).toBe('cheap/chat');
    });

    it('uses the existing lower-cost tie-break for equally accurate candidates', () => {
      const tiedTable: RoutingTable = {
        ...configuredTable,
        routes: {
          'implementation/code_generation': [
            { model: 'value/chat', accuracy: 0.8, avgCostUsd: 0.001, meetsThreshold: true },
            { model: 'expensive/chat', accuracy: 0.9, avgCostUsd: 0.03, meetsThreshold: true },
            { model: 'accurate/chat', accuracy: 0.9, avgCostUsd: 0.02, meetsThreshold: true },
          ],
        },
      };
      const decision = computeDecision(
        classification,
        tiedTable,
        null,
        new Set(),
        'cost_per_accuracy',
        { confidence: 0.1 }
      );
      expect(decision?.model).toBe('accurate/chat');
    });

    it('still applies cost-mode stickiness after the fresh accuracy pick', () => {
      const decision = computeDecision(
        classification,
        configuredTable,
        inc('cheap/chat'),
        new Set(),
        'cost_per_accuracy',
        { confidence: 0.1 }
      );
      expect(decision).toMatchObject({ model: 'cheap/chat', sticky: true, switchReason: null });
    });

    it('returns no decision when filters exclude every candidate', () => {
      const decision = computeDecision(
        classification,
        configuredTable,
        null,
        new Set(),
        'cost_per_accuracy',
        {
          confidence: 0.1,
          constraints: { requiredInputModalities: ['image'] },
          capabilityMap: makeCaps({
            'cheap/chat': { inputModalities: ['text'] },
            'mid/chat': { inputModalities: ['text'] },
            'pricey/chat': { inputModalities: ['text'] },
            'weak/chat': { inputModalities: ['text'] },
          }),
        }
      );
      expect(decision).toBeNull();
    });

    it('does not retain an incumbent excluded by fallback filters', () => {
      const decision = computeDecision(
        classification,
        configuredTable,
        inc('pricey/chat'),
        new Set(['pricey/chat', 'cheap/chat']),
        'cost_per_accuracy',
        { confidence: 0.1 }
      );
      expect(decision).toMatchObject({
        model: 'mid/chat',
        sticky: false,
        switchReason: 'threshold',
      });
    });
  });
  it('does not keep a lower-accuracy incumbent in best accuracy mode', () => {
    const decision = computeDecision(
      classification,
      table,
      inc('mid/chat'),
      new Set(),
      'best_accuracy'
    );
    expect(decision).toMatchObject({ model: 'pricey/chat', sticky: false, switchReason: 'cost' });
  });
  it('keeps a best-accuracy incumbent when the fresh pick is less than five points better', () => {
    const nearTieTable: RoutingTable = {
      ...table,
      bestAccuracySwitchThreshold: 0.05,
      routes: {
        ...table.routes,
        'implementation/code_generation': [
          {
            model: 'incumbent/chat',
            accuracy: 0.91,
            avgCostUsd: 0.002,
            meetsThreshold: true,
          },
          {
            model: 'fresh/chat',
            accuracy: 0.95,
            avgCostUsd: 0.02,
            meetsThreshold: true,
          },
        ],
      },
    };

    const decision = computeDecision(
      classification,
      nearTieTable,
      inc('incumbent/chat'),
      new Set(),
      'best_accuracy'
    );
    expect(decision).toMatchObject({ model: 'incumbent/chat', sticky: true });
  });
  it('switches best-accuracy mode when the fresh pick clears the accuracy threshold', () => {
    const betterTable: RoutingTable = {
      ...table,
      bestAccuracySwitchThreshold: 0.05,
      routes: {
        ...table.routes,
        'implementation/code_generation': [
          {
            model: 'incumbent/chat',
            accuracy: 0.89,
            avgCostUsd: 0.002,
            meetsThreshold: true,
          },
          {
            model: 'fresh/chat',
            accuracy: 0.95,
            avgCostUsd: 0.02,
            meetsThreshold: true,
          },
        ],
      },
    };

    const decision = computeDecision(
      classification,
      betterTable,
      inc('incumbent/chat'),
      new Set(),
      'best_accuracy'
    );
    expect(decision).toMatchObject({ model: 'fresh/chat', sticky: false });
  });
  it('uses the classifier task type and subtype directly', () => {
    const debugging: ClassifierOutput = {
      ...classification,
      taskType: 'debugging',
      subtaskType: 'bug_fixing',
    };
    expect(computeDecision(debugging, table, null)?.model).toBe('mid/chat');
  });
  it('returns null when there is no routing table', () => {
    expect(computeDecision(classification, null, null)).toBeNull();
  });
  it('skips denied fresh candidates', () => {
    const decision = computeDecision(classification, table, null, new Set(['cheap/chat']));
    expect(decision).toEqual({
      model: 'mid/chat',
      taskType: 'implementation',
      subtaskType: 'code_generation',
      source: 'benchmark',
      tableVersion: 'run-1',
      reasoningEffort: 'medium',
      sticky: false,
      switchReason: null,
    });
  });
  it('skips virtual auto-model candidates', () => {
    const pollutedTable: RoutingTable = {
      ...table,
      routes: {
        ...table.routes,
        'implementation/code_generation': [
          {
            model: 'kilo-auto/efficient',
            accuracy: 1,
            avgCostUsd: 0.001,
            meetsThreshold: true,
          },
          {
            model: 'concrete/chat',
            accuracy: 0.9,
            avgCostUsd: 0.002,
            meetsThreshold: true,
          },
        ],
      },
    };

    const decision = computeDecision(classification, pollutedTable, null);

    expect(decision).toMatchObject({ model: 'concrete/chat', sticky: false });
  });
  it('returns null when every route candidate is denied', () => {
    const decision = computeDecision(
      classification,
      table,
      null,
      new Set(['cheap/chat', 'mid/chat', 'pricey/chat', 'weak/chat'])
    );
    expect(decision).toBeNull();
  });

  describe('session stickiness', () => {
    it('keeps the incumbent on route changes when it is within the switch-cost factor', () => {
      // Fresh pick cheap/chat at 0.002; mid/chat at 0.005 is not cheaper by
      // more than 3x (0.002 * 3 = 0.006 >= 0.005), so the session stays put.
      const decision = computeDecision(classification, table, inc('mid/chat'));
      expect(decision).toEqual({
        model: 'mid/chat',
        taskType: 'implementation',
        subtaskType: 'code_generation',
        source: 'benchmark',
        tableVersion: 'run-1',
        // The incumbent's benchmarked effort, not the fresh pick's.
        reasoningEffort: 'medium',
        sticky: true,
        switchReason: null,
      });
    });
    it('keeps the incumbent at the exact switch-cost boundary', () => {
      // Strict comparison: switch only when fresh * factor < incumbent.
      // Integer costs avoid float noise on the equality case (1 * 3 === 3).
      const boundaryTable: RoutingTable = {
        ...table,
        routes: {
          ...table.routes,
          'implementation/code_generation': [
            {
              ...table.routes['implementation/code_generation'][0]!,
              model: 'fresh/chat',
              avgCostUsd: 1,
            },
            {
              ...table.routes['implementation/code_generation'][1]!,
              model: 'incumbent/chat',
              avgCostUsd: 3,
            },
          ],
        },
      };
      const decision = computeDecision(classification, boundaryTable, inc('incumbent/chat'));
      expect(decision).toMatchObject({ model: 'incumbent/chat', sticky: true });
    });
    it('switches when the fresh pick is cheaper by more than the factor', () => {
      // pricey/chat at 0.02 vs fresh 0.002 * 3 = 0.006: switch pays off.
      const decision = computeDecision(classification, table, inc('pricey/chat'));
      expect(decision).toMatchObject({ model: 'cheap/chat', sticky: false, switchReason: 'cost' });
    });
    describe('cache-aware switching', () => {
      const pricing: CandidatePricing = {
        promptUsdPerToken: 3,
        completionUsdPerToken: 1,
        cacheReadUsdPerToken: 1,
      };
      const fresh: RankedCandidate = {
        model: 'fresh/synthetic',
        accuracy: 0.9,
        meetsThreshold: true,
        avgCostUsd: 1,
        estimatedRequestCostUsd: 2,
        pricing,
      };
      const incumbent: RankedCandidate = {
        ...fresh,
        model: 'incumbent/synthetic',
        avgCostUsd: 4,
        estimatedRequestCostUsd: 4,
      };
      const cacheAwareTable: RoutingTable = {
        ...table,
        switchHorizonTurns: 5,
        routes: { 'implementation/code_generation': [fresh, incumbent] },
      };

      it.each([
        { contextTokens: 6, model: incumbent.model, sticky: true, switchReason: null },
        { contextTokens: 5, model: incumbent.model, sticky: true, switchReason: null },
        { contextTokens: 4, model: fresh.model, sticky: false, switchReason: 'cost' },
        { contextTokens: 0, model: fresh.model, sticky: false, switchReason: 'cost' },
      ])('accounts for cache loss with $contextTokens context tokens', expected => {
        const decision = computeDecision(
          classification,
          cacheAwareTable,
          inc(incumbent.model),
          new Set(),
          'cost_per_accuracy',
          { contextTokens: expected.contextTokens }
        );
        expect(decision).toMatchObject({
          model: expected.model,
          sticky: expected.sticky,
          switchReason: expected.switchReason,
        });
      });

      it.each([
        'horizon',
        'context',
        'fresh pricing',
        'incumbent pricing',
        'fresh estimate',
        'incumbent estimate',
      ])('falls back to the factor rule when missing %s', missing => {
        for (const avgCostUsd of [3, 4]) {
          const fallbackTable: RoutingTable = {
            ...cacheAwareTable,
            switchHorizonTurns: missing === 'horizon' ? null : 5,
            routes: {
              'implementation/code_generation': [
                {
                  ...fresh,
                  pricing:
                    missing === 'fresh pricing'
                      ? null
                      : missing === 'incumbent pricing'
                        ? { ...pricing, promptUsdPerToken: 0 }
                        : pricing,
                  estimatedRequestCostUsd: missing === 'fresh estimate' ? null : 2,
                },
                {
                  ...incumbent,
                  avgCostUsd,
                  pricing: missing === 'incumbent pricing' ? null : pricing,
                  estimatedRequestCostUsd: missing === 'incumbent estimate' ? null : 4,
                },
              ],
            },
          };
          const decision = computeDecision(
            classification,
            fallbackTable,
            inc(incumbent.model),
            new Set(),
            'cost_per_accuracy',
            { contextTokens: missing === 'context' ? undefined : 6 }
          );
          expect(decision).toMatchObject(
            avgCostUsd === 3
              ? { model: incumbent.model, sticky: true, switchReason: null }
              : { model: fresh.model, sticky: false, switchReason: 'cost' }
          );
        }
      });

      it('uses the incumbent prompt price when its cache-read price is unknown', () => {
        const noCachePriceTable: RoutingTable = {
          ...cacheAwareTable,
          routes: {
            'implementation/code_generation': [
              fresh,
              { ...incumbent, pricing: { ...pricing, cacheReadUsdPerToken: null } },
            ],
          },
        };
        const decision = computeDecision(
          classification,
          noCachePriceTable,
          inc(incumbent.model),
          new Set(),
          'cost_per_accuracy',
          { contextTokens: 6 }
        );
        expect(decision).toMatchObject({ model: fresh.model, sticky: false, switchReason: 'cost' });
      });

      it('does not change best-accuracy switching when cache-loss data is present', () => {
        const decision = computeDecision(
          classification,
          cacheAwareTable,
          inc(incumbent.model),
          new Set(),
          'best_accuracy',
          { contextTokens: 0 }
        );
        expect(decision).toMatchObject({
          model: incumbent.model,
          sticky: true,
          switchReason: null,
        });
      });

      it('forces threshold switches even when cache loss exceeds the expected saving', () => {
        const belowThresholdTable: RoutingTable = {
          ...cacheAwareTable,
          routes: {
            'implementation/code_generation': [
              fresh,
              { ...incumbent, accuracy: 0.5, meetsThreshold: false },
            ],
          },
        };
        const decision = computeDecision(
          classification,
          belowThresholdTable,
          inc(incumbent.model),
          new Set(),
          'cost_per_accuracy',
          { contextTokens: 6 }
        );
        expect(decision).toMatchObject({
          model: fresh.model,
          sticky: false,
          switchReason: 'threshold',
        });
      });
    });
    it('does not keep a denied incumbent', () => {
      const decision = computeDecision(
        classification,
        table,
        inc('mid/chat'),
        new Set(['mid/chat'])
      );
      expect(decision).toMatchObject({
        model: 'cheap/chat',
        sticky: false,
        switchReason: 'threshold',
      });
    });
    it('switches when the incumbent no longer meets the route threshold', () => {
      const decision = computeDecision(classification, table, inc('weak/chat'));
      expect(decision).toMatchObject({
        model: 'cheap/chat',
        sticky: false,
        switchReason: 'threshold',
      });
    });
    it('serves the fresh pick when the incumbent is not in the route', () => {
      const decision = computeDecision(classification, table, inc('gone/model'));
      expect(decision).toMatchObject({
        model: 'cheap/chat',
        sticky: false,
        switchReason: 'threshold',
      });
    });
    it('is not sticky when the incumbent is the fresh pick', () => {
      const decision = computeDecision(classification, table, inc('cheap/chat'));
      expect(decision).toMatchObject({ model: 'cheap/chat', sticky: false, switchReason: null });
    });
  });

  describe('benchmark noise band', () => {
    // Every fixture below is taken verbatim from the live routing table
    // (decider-2026-07-22T10-51-06-305Z, minAccuracy 0.95): accuracies are the
    // published k/30 roundings and costs the published avgCostUsd. In
    // cost_per_accuracy mode the fresh pick is candidates[0] after filtering,
    // so each route array lists the named fresh pick first.
    const liveClassification = (
      taskType: ClassifierOutput['taskType'],
      subtaskType: ClassifierOutput['subtaskType']
    ): ClassifierOutput => ({ ...classification, taskType, subtaskType });

    it('keeps the incumbent on a zero-passer route when it sits inside the band', () => {
      // investigation/codebase_understanding has no threshold-meeting
      // candidate. kimi-k2.7-code is less accurate AND ~1.16x more expensive
      // per benchmark case than the fresh pick, yet it is kept: 0.8667 clears
      // the 0.85 band floor, and 0.01094 * 3 is not less than 0.01272, so the
      // cost condition does not fire either.
      const zeroPasserTable: RoutingTable = {
        ...table,
        minAccuracy: 0.95,
        routes: {
          'investigation/codebase_understanding': [
            {
              model: 'moonshotai/kimi-k3',
              accuracy: 0.9333,
              avgCostUsd: 0.01094,
              meetsThreshold: false,
            },
            {
              model: 'moonshotai/kimi-k2.7-code',
              accuracy: 0.8667,
              avgCostUsd: 0.01272,
              meetsThreshold: false,
            },
          ],
        },
      };
      const decision = computeDecision(
        liveClassification('investigation', 'codebase_understanding'),
        zeroPasserTable,
        inc('moonshotai/kimi-k2.7-code')
      );
      expect(decision).toMatchObject({
        model: 'moonshotai/kimi-k2.7-code',
        sticky: true,
        switchReason: null,
      });
    });

    it('keeps an in-band incumbent when the route’s sole passer is far more expensive', () => {
      // planning_design/technical_planning has exactly one passer,
      // claude-sonnet-5 at $0.0394/case. Keeping inkling (0.9333, $0.0061)
      // gives up +0.033 accuracy — one graded case out of thirty — and the
      // cost escape cannot help here: 0.0394 * 3 = 0.1182 is not less than
      // 0.0061, so the band is the only thing preventing the switch onto a
      // model 6.5x more expensive.
      const solePasserTable: RoutingTable = {
        ...table,
        minAccuracy: 0.95,
        routes: {
          'planning_design/technical_planning': [
            {
              model: 'anthropic/claude-sonnet-5',
              accuracy: 0.9667,
              avgCostUsd: 0.0394,
              meetsThreshold: true,
            },
            {
              model: 'thinkingmachines/inkling',
              accuracy: 0.9333,
              avgCostUsd: 0.0061,
              meetsThreshold: false,
            },
          ],
        },
      };
      const decision = computeDecision(
        liveClassification('planning_design', 'technical_planning'),
        solePasserTable,
        inc('thinkingmachines/inkling')
      );
      expect(decision).toMatchObject({
        model: 'thinkingmachines/inkling',
        sticky: true,
        switchReason: null,
      });
    });

    it('keeps a below-bar incumbent over a threshold-clearing fresh pick when the gap is 2/30 graded cases', () => {
      // debugging/root_cause_analysis, the modal live case: the fresh pick
      // clears the bar and costs the same to four decimal places
      // ($0.00274548 vs $0.00274055), so the entire benefit of keeping
      // kimi-k2.7-code is prompt-cache continuity. At n=10 distinct graded
      // cases, 27/30 vs 29/30 is a difference the benchmark cannot resolve.
      const modalTable: RoutingTable = {
        ...table,
        minAccuracy: 0.95,
        routes: {
          'debugging/root_cause_analysis': [
            {
              model: 'minimax/minimax-m3',
              accuracy: 0.9667,
              avgCostUsd: 0.00275,
              meetsThreshold: true,
            },
            {
              model: 'moonshotai/kimi-k2.7-code',
              accuracy: 0.9,
              avgCostUsd: 0.00274,
              meetsThreshold: false,
            },
          ],
        },
      };
      const decision = computeDecision(
        liveClassification('debugging', 'root_cause_analysis'),
        modalTable,
        inc('moonshotai/kimi-k2.7-code')
      );
      expect(decision).toMatchObject({
        model: 'moonshotai/kimi-k2.7-code',
        sticky: true,
        switchReason: null,
      });
    });

    it("labels an in-band incumbent's cost-driven ejection as switchReason 'cost', not 'threshold'", () => {
      // planning_design/architecture_design: the incumbent is inside the
      // band, so the old code would have ejected it as 'threshold'; the band
      // makes it eligible, and the ejection is then caused by the unchanged
      // cost condition: 0.00660620 * 3 = 0.01981860 < 0.03943792. Telemetry
      // must therefore read 'cost' — otherwise the before/after measurement
      // of this change reads its own relabels backwards.
      const relabelTable: RoutingTable = {
        ...table,
        minAccuracy: 0.95,
        routes: {
          'planning_design/architecture_design': [
            {
              model: 'thinkingmachines/inkling',
              accuracy: 0.9,
              avgCostUsd: 0.0066062,
              meetsThreshold: false,
            },
            {
              model: 'anthropic/claude-sonnet-5',
              accuracy: 0.9,
              avgCostUsd: 0.03943792,
              meetsThreshold: false,
            },
          ],
        },
      };
      const decision = computeDecision(
        liveClassification('planning_design', 'architecture_design'),
        relabelTable,
        inc('anthropic/claude-sonnet-5')
      );
      expect(decision).toMatchObject({
        model: 'thinkingmachines/inkling',
        sticky: false,
        switchReason: 'cost',
      });
    });

    it('best_accuracy mode still ejects an in-band incumbent below the threshold', () => {
      // Same route and incumbent as the sole-passer keep case above, with
      // the mode flipped and the outcome inverted: the accuracy gap is
      // 0.0334, below the 0.05 bestAccuracySwitchThreshold, so the gap
      // condition alone would keep inkling — only best_accuracy still
      // requiring meetsThreshold can eject it.
      const solePasserTable: RoutingTable = {
        ...table,
        minAccuracy: 0.95,
        routes: {
          'planning_design/technical_planning': [
            {
              model: 'anthropic/claude-sonnet-5',
              accuracy: 0.9667,
              avgCostUsd: 0.0394,
              meetsThreshold: true,
            },
            {
              model: 'thinkingmachines/inkling',
              accuracy: 0.9333,
              avgCostUsd: 0.0061,
              meetsThreshold: false,
            },
          ],
        },
      };
      const decision = computeDecision(
        liveClassification('planning_design', 'technical_planning'),
        solePasserTable,
        inc('thinkingmachines/inkling'),
        new Set(),
        'best_accuracy'
      );
      expect(decision).toMatchObject({
        model: 'anthropic/claude-sonnet-5',
        sticky: false,
        switchReason: 'threshold',
      });
    });
  });

  describe('capability filters', () => {
    const visionTable: RoutingTable = {
      ...table,
      routes: {
        ...table.routes,
        'implementation/code_generation': [
          {
            model: 'text-only/chat',
            accuracy: 0.95,
            avgCostUsd: 0.001,
            meetsThreshold: true,
          },
          {
            model: 'vision/chat',
            accuracy: 0.85,
            avgCostUsd: 0.002,
            meetsThreshold: true,
          },
          {
            model: 'premium-vision/chat',
            accuracy: 0.92,
            avgCostUsd: 0.005,
            meetsThreshold: true,
          },
        ],
      },
    };

    it('skips a non-vision top-ranked candidate when an image is required', () => {
      const caps = makeCaps({
        'text-only/chat': { inputModalities: [] },
        'vision/chat': { inputModalities: ['image'] },
        'premium-vision/chat': { inputModalities: ['image'] },
      });
      const decision = computeDecision(
        classification,
        visionTable,
        null,
        new Set(),
        'cost_per_accuracy',
        {
          constraints: { requiredInputModalities: ['image'] },
          capabilityMap: caps,
        }
      );
      expect(decision).toMatchObject({ model: 'vision/chat', sticky: false });
    });

    it('accepts a candidate whose capability map lists the image modality (folding happens upstream)', () => {
      // Synonym folding (`image_url` -> `image`) lives in
      // `model-capabilities.ts` and is tested there; here the engine just
      // sees an already-folded capability set and accepts the candidate.
      const caps = makeCaps({
        'text-only/chat': { inputModalities: [] },
        'vision/chat': { inputModalities: ['image'] },
      });
      const decision = computeDecision(
        classification,
        visionTable,
        null,
        new Set(),
        'cost_per_accuracy',
        {
          constraints: { requiredInputModalities: ['image'] },
          capabilityMap: caps,
        }
      );
      expect(decision).toMatchObject({ model: 'vision/chat', sticky: false });
    });

    it('ignores a required modality outside ENFORCED_MODALITIES instead of failing closed', () => {
      // 'audio' is not in ENFORCED_MODALITIES; the modality filter is a
      // no-op for it, so every candidate still passes the modality check.
      const caps = makeCaps({
        'text-only/chat': { inputModalities: [] },
        'vision/chat': { inputModalities: ['image'] },
      });
      const decision = computeDecision(
        classification,
        visionTable,
        null,
        new Set(),
        'cost_per_accuracy',
        {
          constraints: { requiredInputModalities: ['audio'] },
          capabilityMap: caps,
        }
      );
      expect(decision).toMatchObject({ model: 'text-only/chat', sticky: false });
    });

    it('fails closed when every candidate is missing the required image modality', () => {
      const caps = makeCaps({
        'text-only/chat': { inputModalities: [] },
        'vision/chat': { inputModalities: [] },
      });
      const decision = computeDecision(
        classification,
        visionTable,
        null,
        new Set(),
        'cost_per_accuracy',
        {
          constraints: { requiredInputModalities: ['image'] },
          capabilityMap: caps,
        }
      );
      expect(decision).toBeNull();
    });

    it('fails closed when capabilityMap is missing and a required modality is set', () => {
      const decision = computeDecision(
        classification,
        visionTable,
        null,
        new Set(),
        'cost_per_accuracy',
        {
          constraints: { requiredInputModalities: ['image'] },
        }
      );
      expect(decision).toBeNull();
    });

    it('replaces a non-vision sticky incumbent when the request gains an image requirement', () => {
      // The text-only incumbent would normally be kept (cheap + accurate),
      // but it lacks the image modality required by the new constraints, so
      // the engine must pick a fresh vision candidate.
      const caps = makeCaps({
        'text-only/chat': { inputModalities: [] },
        'vision/chat': { inputModalities: ['image'] },
        'premium-vision/chat': { inputModalities: ['image'] },
      });
      const decision = computeDecision(
        classification,
        visionTable,
        inc('text-only/chat'),
        new Set(),
        'cost_per_accuracy',
        {
          constraints: { requiredInputModalities: ['image'] },
          capabilityMap: caps,
        }
      );
      expect(decision).toMatchObject({
        model: 'vision/chat',
        sticky: false,
        switchReason: 'capability',
      });
    });

    it('a fitting lower-ranked candidate wins over a provably-too-small top candidate', () => {
      const sizedTable: RoutingTable = {
        ...table,
        routes: {
          ...table.routes,
          'implementation/code_generation': [
            { model: 'tiny/chat', accuracy: 0.95, avgCostUsd: 0.001, meetsThreshold: true },
            { model: 'large/chat', accuracy: 0.7, avgCostUsd: 0.003, meetsThreshold: true },
          ],
        },
      };
      const caps = makeCaps({
        'tiny/chat': { inputModalities: [], contextLength: 4_000 },
        'large/chat': { inputModalities: [], contextLength: 1_000_000 },
      });
      const decision = computeDecision(
        classification,
        sizedTable,
        null,
        new Set(),
        'cost_per_accuracy',
        {
          constraints: { promptTokensEstimate: 50_000 },
          capabilityMap: caps,
        }
      );
      expect(decision).toMatchObject({ model: 'large/chat', sticky: false });
    });

    it('keeps an unknown-context top candidate over a known-fitting lower candidate (no regression)', () => {
      const sizedTable: RoutingTable = {
        ...table,
        routes: {
          ...table.routes,
          'implementation/code_generation': [
            { model: 'unknown-ctx/chat', accuracy: 0.95, avgCostUsd: 0.001, meetsThreshold: true },
            { model: 'large/chat', accuracy: 0.7, avgCostUsd: 0.003, meetsThreshold: true },
          ],
        },
      };
      const caps = makeCaps({
        'unknown-ctx/chat': { inputModalities: [], contextLength: null },
        'large/chat': { inputModalities: [], contextLength: 1_000_000 },
      });
      const decision = computeDecision(
        classification,
        sizedTable,
        null,
        new Set(),
        'cost_per_accuracy',
        {
          constraints: { promptTokensEstimate: 50_000 },
          capabilityMap: caps,
        }
      );
      expect(decision).toMatchObject({ model: 'unknown-ctx/chat', sticky: false });
    });

    it('replaces a provably-too-small sticky incumbent with a fresh eligible pick', () => {
      const sizedTable: RoutingTable = {
        ...table,
        routes: {
          ...table.routes,
          'implementation/code_generation': [
            { model: 'large/chat', accuracy: 0.9, avgCostUsd: 0.002, meetsThreshold: true },
            { model: 'huge/chat', accuracy: 0.7, avgCostUsd: 0.003, meetsThreshold: true },
          ],
        },
      };
      const caps = makeCaps({
        'large/chat': { inputModalities: [], contextLength: 4_000 },
        'huge/chat': { inputModalities: [], contextLength: 1_000_000 },
      });
      const decision = computeDecision(
        classification,
        sizedTable,
        inc('large/chat'),
        new Set(),
        'cost_per_accuracy',
        {
          constraints: { promptTokensEstimate: 50_000 },
          capabilityMap: caps,
        }
      );
      expect(decision).toMatchObject({
        model: 'huge/chat',
        sticky: false,
        switchReason: 'capability',
      });
    });

    it('falls back to the max-known-context candidate when every known context is too small', () => {
      const sizedTable: RoutingTable = {
        ...table,
        routes: {
          ...table.routes,
          'implementation/code_generation': [
            { model: 'small/chat', accuracy: 0.95, avgCostUsd: 0.001, meetsThreshold: true },
            { model: 'medium/chat', accuracy: 0.9, avgCostUsd: 0.002, meetsThreshold: true },
            { model: 'unknown-ctx/chat', accuracy: 0.7, avgCostUsd: 0.003, meetsThreshold: true },
          ],
        },
      };
      const caps = makeCaps({
        'small/chat': { inputModalities: [], contextLength: 4_000 },
        'medium/chat': { inputModalities: [], contextLength: 8_000 },
        'unknown-ctx/chat': { inputModalities: [], contextLength: null },
      });
      // 50k tokens is bigger than even the largest known context; the
      // unknown-context candidate keeps its rank (it is not provably too
      // small) so it wins.
      const decision = computeDecision(
        classification,
        sizedTable,
        null,
        new Set(),
        'cost_per_accuracy',
        {
          constraints: { promptTokensEstimate: 50_000 },
          capabilityMap: caps,
        }
      );
      expect(decision).toMatchObject({ model: 'unknown-ctx/chat', sticky: false });
    });

    it('falls back to the max-known-context candidate when every known context is too small AND no unknown exists', () => {
      const sizedTable: RoutingTable = {
        ...table,
        routes: {
          ...table.routes,
          'implementation/code_generation': [
            { model: 'small/chat', accuracy: 0.95, avgCostUsd: 0.001, meetsThreshold: true },
            { model: 'medium/chat', accuracy: 0.9, avgCostUsd: 0.002, meetsThreshold: true },
            { model: 'largest/chat', accuracy: 0.7, avgCostUsd: 0.003, meetsThreshold: true },
          ],
        },
      };
      const caps = makeCaps({
        'small/chat': { inputModalities: [], contextLength: 4_000 },
        'medium/chat': { inputModalities: [], contextLength: 8_000 },
        'largest/chat': { inputModalities: [], contextLength: 32_000 },
      });
      const decision = computeDecision(
        classification,
        sizedTable,
        null,
        new Set(),
        'cost_per_accuracy',
        {
          constraints: { promptTokensEstimate: 50_000 },
          capabilityMap: caps,
        }
      );
      expect(decision).toMatchObject({ model: 'largest/chat', sticky: false });
    });

    it('preserves existing ranking and sticky behaviour when all contexts are unknown', () => {
      const sizedTable: RoutingTable = {
        ...table,
        routes: {
          ...table.routes,
          'implementation/code_generation': [
            { model: 'a/chat', accuracy: 0.95, avgCostUsd: 0.001, meetsThreshold: true },
            { model: 'b/chat', accuracy: 0.9, avgCostUsd: 0.002, meetsThreshold: true },
          ],
        },
      };
      const caps = makeCaps({
        'a/chat': { inputModalities: [], contextLength: null },
        'b/chat': { inputModalities: [], contextLength: null },
      });
      const decision = computeDecision(
        classification,
        sizedTable,
        inc('b/chat'),
        new Set(),
        'cost_per_accuracy',
        {
          constraints: { promptTokensEstimate: 50_000 },
          capabilityMap: caps,
        }
      );
      // b/chat is the incumbent but is more expensive than a/chat by less
      // than 3x, so the sticky rule keeps it.
      expect(decision).toMatchObject({ model: 'b/chat', sticky: true });
    });

    it('a fitting text-only request with only a token estimate preserves the no-constraints winner', () => {
      const caps = makeCaps({
        'cheap/chat': { inputModalities: [], contextLength: 1_000_000 },
        'mid/chat': { inputModalities: [], contextLength: 1_000_000 },
        'pricey/chat': { inputModalities: [], contextLength: 1_000_000 },
      });
      const noConstraints = computeDecision(classification, table, null);
      const withConstraints = computeDecision(
        classification,
        table,
        null,
        new Set(),
        'cost_per_accuracy',
        {
          constraints: { promptTokensEstimate: 1_000 },
          capabilityMap: caps,
        }
      );
      expect(withConstraints?.model).toBe(noConstraints?.model);
      expect(withConstraints?.sticky).toBe(false);
    });

    it('a fitting text-only request with only a token estimate preserves the no-constraints winner in best_accuracy mode', () => {
      const caps = makeCaps({
        'pricey/chat': { inputModalities: [], contextLength: 1_000_000 },
      });
      const noConstraints = computeDecision(
        classification,
        table,
        null,
        new Set(),
        'best_accuracy'
      );
      const withConstraints = computeDecision(
        classification,
        table,
        null,
        new Set(),
        'best_accuracy',
        {
          constraints: { promptTokensEstimate: 1_000 },
          capabilityMap: caps,
        }
      );
      expect(withConstraints?.model).toBe(noConstraints?.model);
    });

    it('treats constraints with no fields set as a no-op filter (regression guarantee)', () => {
      // Spec: "if [constraints is] present with genuinely no fields set,
      // behaviour should still reduce to a no-op filter per the no-op
      // rules above".
      const noConstraints = computeDecision(classification, table, null);
      const emptyConstraints = computeDecision(
        classification,
        table,
        null,
        new Set(),
        'cost_per_accuracy',
        {
          constraints: {},
        }
      );
      expect(emptyConstraints).toEqual(noConstraints);
    });
  });

  describe('exact-pair stickiness and variant emission', () => {
    const variantTable: RoutingTable = {
      ...table,
      routes: {
        'implementation/code_generation': [
          {
            model: 'shared/chat',
            accuracy: 0.9,
            avgCostUsd: 0.002,
            meetsThreshold: true,
            variant: 'instant',
          },
          {
            model: 'shared/chat',
            accuracy: 0.85,
            avgCostUsd: 0.005,
            meetsThreshold: true,
            variant: 'thinking',
          },
          {
            model: 'other/chat',
            accuracy: 0.8,
            avgCostUsd: 0.01,
            meetsThreshold: true,
            variant: null,
          },
        ],
      },
    };

    it('keeps an exact-pair incumbent over a cheaper different variant of the same model', () => {
      const decision = computeDecision(
        classification,
        variantTable,
        inc('shared/chat', 'thinking')
      );
      expect(decision).toMatchObject({
        model: 'shared/chat',
        variant: 'thinking',
        sticky: true,
      });
      expect(decision).not.toHaveProperty('reasoningEffort');
    });

    it('switches when the exact-pair incumbent was removed from the candidate set', () => {
      const decision = computeDecision(
        classification,
        variantTable,
        inc('shared/chat', 'gone-variant')
      );
      expect(decision).toMatchObject({
        model: 'shared/chat',
        variant: 'instant',
        sticky: false,
        switchReason: 'threshold',
      });
    });

    it('legacy model-only sticky matches a single candidate with that model', () => {
      // Fresh pick is cheaper but not by more than switchCostFactor (3x), so
      // the unique model-only sticky match is kept.
      const singleVariantTable: RoutingTable = {
        ...table,
        routes: {
          'implementation/code_generation': [
            {
              model: 'fresh/chat',
              accuracy: 0.9,
              avgCostUsd: 0.002,
              meetsThreshold: true,
              variant: null,
            },
            {
              model: 'only/chat',
              accuracy: 0.85,
              avgCostUsd: 0.005,
              meetsThreshold: true,
              variant: 'max',
            },
          ],
        },
      };
      const decision = computeDecision(classification, singleVariantTable, inc('only/chat', null));
      expect(decision).toMatchObject({
        model: 'only/chat',
        variant: 'max',
        sticky: true,
      });
    });

    it('legacy model-only sticky is ignored when two variants of the model are candidates', () => {
      const decision = computeDecision(classification, variantTable, inc('shared/chat', null));
      // No unique model match → no incumbent → fresh pick
      expect(decision).toMatchObject({
        model: 'shared/chat',
        variant: 'instant',
        sticky: false,
        switchReason: null,
      });
    });

    it('emits variant without reasoningEffort for new-style candidates', () => {
      const decision = computeDecision(classification, variantTable, null);
      expect(decision).toEqual({
        model: 'shared/chat',
        taskType: 'implementation',
        subtaskType: 'code_generation',
        source: 'benchmark',
        tableVersion: 'run-1',
        variant: 'instant',
        sticky: false,
        switchReason: null,
      });
    });

    it('emits reasoningEffort without variant for legacy candidates', () => {
      const decision = computeDecision(classification, table, null, new Set(['cheap/chat']));
      expect(decision).toEqual({
        model: 'mid/chat',
        taskType: 'implementation',
        subtaskType: 'code_generation',
        source: 'benchmark',
        tableVersion: 'run-1',
        reasoningEffort: 'medium',
        sticky: false,
        switchReason: null,
      });
    });

    it('resolves an explicit null variant with legacy reasoningEffort as the effort identity', () => {
      const mixedTable: RoutingTable = {
        ...table,
        routes: {
          ...table.routes,
          'implementation/code_generation': [
            {
              model: 'mixed/chat',
              accuracy: 0.9,
              avgCostUsd: 0.002,
              meetsThreshold: true,
              variant: null,
              reasoningEffort: 'medium',
            },
          ],
        },
      };
      const decision = computeDecision(classification, mixedTable, null);
      expect(decision).toMatchObject({
        model: 'mixed/chat',
        reasoningEffort: 'medium',
        sticky: false,
      });
      expect(decision).not.toHaveProperty('variant');
    });
  });

  describe('custom fail-closed on inactive', () => {
    const activeTable: RoutingTable = {
      ...table,
      routes: {
        'implementation/code_generation': [
          {
            model: 'inactive/chat',
            accuracy: 0.95,
            avgCostUsd: 0.001,
            meetsThreshold: true,
            variant: 'max',
          },
          {
            model: 'active/chat',
            accuracy: 0.85,
            avgCostUsd: 0.002,
            meetsThreshold: true,
            variant: 'max',
          },
        ],
      },
    };

    it('drops missing-row and isActive !== true candidates when failClosedOnInactive', () => {
      const caps = makeCaps({
        'inactive/chat': { inputModalities: [], isActive: false },
        'active/chat': { inputModalities: [], isActive: true },
      });
      const decision = computeDecision(
        classification,
        activeTable,
        null,
        new Set(),
        'cost_per_accuracy',
        { capabilityMap: caps, failClosedOnInactive: true }
      );
      expect(decision).toMatchObject({ model: 'active/chat', variant: 'max' });
    });

    it('returns null when every custom candidate is inactive or missing', () => {
      const caps = makeCaps({
        'inactive/chat': { inputModalities: [], isActive: false },
      });
      const decision = computeDecision(
        classification,
        activeTable,
        null,
        new Set(),
        'cost_per_accuracy',
        { capabilityMap: caps, failClosedOnInactive: true }
      );
      expect(decision).toBeNull();
    });

    it('does not drop inactive candidates on the platform path', () => {
      const caps = makeCaps({
        'inactive/chat': { inputModalities: [], isActive: false },
        'active/chat': { inputModalities: [], isActive: true },
      });
      const decision = computeDecision(
        classification,
        activeTable,
        null,
        new Set(),
        'cost_per_accuracy',
        { capabilityMap: caps }
      );
      expect(decision).toMatchObject({ model: 'inactive/chat' });
    });
  });
});

describe('computeShadowDecision', () => {
  it('does no decision computation when the shadow table is absent', () => {
    const unreadableClassification = new Proxy(classification, {
      get() {
        throw new Error('classification must not be read');
      },
    });
    expect(computeShadowDecision(null, unreadableClassification, null, null)).toBeNull();
  });

  it('ignores a failed shadow computation without mutating the live decision', () => {
    const live = computeDecision(classification, table, null);
    const original = structuredClone(live);
    const brokenTable: RoutingTable = {
      ...table,
      get routes(): RoutingTable['routes'] {
        throw new Error('shadow computation failed');
      },
    };
    expect(computeShadowDecision(live, classification, brokenTable, null)).toBeNull();
    expect(live).toEqual(original);
  });

  it('compares model and variant rather than table versions', () => {
    const live = computeDecision(classification, table, null);
    expect(
      computeShadowDecision(live, classification, { ...table, version: 'shadow' }, null)
    ).toEqual({ shadowModel: 'cheap/chat', shadowVariant: null, shadowDiffers: false });
    const variantTable: RoutingTable = {
      ...table,
      routes: {
        'implementation/code_generation': [
          {
            model: 'cheap/chat',
            variant: 'reasoning',
            accuracy: 1,
            avgCostUsd: 0.01,
            meetsThreshold: true,
          },
        ],
      },
    };
    expect(computeShadowDecision(live, classification, variantTable, null)).toEqual({
      shadowModel: 'cheap/chat',
      shadowVariant: 'reasoning',
      shadowDiffers: true,
    });
  });

  it('distinguishes a candidate with no eligible route from no shadow evaluation', () => {
    const live = computeDecision(classification, table, null);
    expect(computeShadowDecision(live, classification, { ...table, routes: {} }, null)).toEqual({
      shadowModel: null,
      shadowVariant: null,
      shadowDiffers: true,
    });
    expect(computeShadowDecision(null, classification, { ...table, routes: {} }, null)).toEqual({
      shadowModel: null,
      shadowVariant: null,
      shadowDiffers: false,
    });
  });

  it('uses identical incumbent, denied models, mode, and capability constraints', () => {
    const denied = new Set(['weak/chat']);
    const incumbent = inc('mid/chat', 'medium');
    const options = {
      constraints: { requiredInputModalities: ['image'], promptTokensEstimate: 100 },
      capabilityMap: makeCaps({
        'cheap/chat': { inputModalities: ['text'], contextLength: 1000 },
        'mid/chat': { inputModalities: ['image'], contextLength: 1000 },
        'pricey/chat': { inputModalities: ['image'], contextLength: 50 },
      }),
      failClosedOnInactive: true,
    };
    const live = computeDecision(
      classification,
      table,
      incumbent,
      denied,
      'best_accuracy',
      options
    );
    const original = structuredClone(table);
    expect(
      computeShadowDecision(
        live,
        classification,
        table,
        incumbent,
        denied,
        'best_accuracy',
        options
      )
    ).toEqual({ shadowModel: 'mid/chat', shadowVariant: 'medium', shadowDiffers: false });
    expect(table).toEqual(original);
  });
});

describe('switch reporting', () => {
  it('reads a kept null-variant effort candidate as not switched, as the engine compared it', () => {
    const effortTable: RoutingTable = {
      ...table,
      routes: {
        'implementation/code_generation': [
          {
            model: 'mid/chat',
            accuracy: 0.8,
            avgCostUsd: 0.005,
            meetsThreshold: true,
            variant: null,
            reasoningEffort: 'medium',
          },
        ],
      },
    };
    const incumbent = inc('mid/chat', 'medium');
    const decision = computeDecision(classification, effortTable, incumbent);
    expect(decision).toMatchObject({ model: 'mid/chat', switchReason: null });
    expect(decision && switchedFromIncumbent(incumbent, decision)).toBe(false);
  });

  it.each([
    ['keeps the ranked pick', inc('cheap/chat'), false, null],
    ['leaves a below-threshold incumbent', inc('weak/chat'), true, 'threshold'],
    ['leaves an incumbent off the route', inc('gone/chat'), true, 'threshold'],
    ['has no incumbent', null, null, null],
  ] as const)('%s', (_, incumbent, switched, switchReason) => {
    const decision = computeDecision(classification, table, incumbent);
    expect(decision?.switchReason ?? null).toBe(switchReason);
    expect(decision && switchedFromIncumbent(incumbent, decision)).toBe(switched);
  });
});

describe('fresh selection reporting', () => {
  const selectionOf = (...args: Parameters<typeof computeDecision>) => {
    let selection: DecisionSelection | undefined;
    const [c, t, i, d, m, options] = args;
    const decision = computeDecision(c, t, i, d, m, {
      ...options,
      onSelection: run => {
        selection = run;
      },
    });
    return { decision, selection };
  };

  it('reports the configured mode when nothing overrides it', () => {
    const { decision, selection } = selectionOf(classification, table, null, new Set(), 'cheapest');
    expect(selection).toMatchObject({
      effectiveMode: 'cheapest',
      modeOverride: null,
      freshPick: { model: decision?.model, variant: null },
      candidateCount: 4,
    });
    expect(selection?.candidates[0]).toEqual({
      model: 'cheap/chat',
      variant: null,
      accuracy: 0.85,
      avgCostUsd: 0.002,
      estimatedRequestCostUsd: null,
    });
  });

  it('reports cheapest falling through to best accuracy when no candidate meets the bar', () => {
    const below: RoutingTable = {
      ...table,
      routes: {
        'implementation/code_generation': [
          { model: 'weak/chat', accuracy: 0.5, avgCostUsd: 0.001, meetsThreshold: false },
          { model: 'less-weak/chat', accuracy: 0.6, avgCostUsd: 0.004, meetsThreshold: false },
        ],
      },
    };
    const { decision, selection } = selectionOf(classification, below, null, new Set(), 'cheapest');
    expect(decision?.model).toBe('less-weak/chat');
    expect(selection).toMatchObject({
      effectiveMode: 'best_accuracy',
      modeOverride: 'no_candidate_meets_threshold',
    });
  });

  it('reports a low-confidence override to best accuracy', () => {
    const { selection } = selectionOf(
      classification,
      { ...table, lowConfidenceThreshold: 0.95 },
      null,
      new Set(),
      'cheapest',
      { confidence: 0.5 }
    );
    expect(selection).toMatchObject({
      effectiveMode: 'best_accuracy',
      modeOverride: 'low_confidence',
    });
  });

  it('separates the fresh winner from a kept incumbent', () => {
    const { decision, selection } = selectionOf(classification, table, inc('mid/chat', 'medium'));
    expect(decision).toMatchObject({ model: 'mid/chat', sticky: true });
    expect(selection?.freshPick).toEqual({ model: 'cheap/chat', variant: null });
  });

  it('reports the repriced candidates with the cost basis the engine ranked by', () => {
    const repriced: RoutingTable = {
      ...table,
      accuracyNoiseBand: 0.05,
      routes: {
        'implementation/code_generation': [
          {
            model: 'priced/chat',
            accuracy: 0.85,
            avgCostUsd: 0.001,
            meetsThreshold: true,
            pricing: {
              promptUsdPerToken: 0.000001,
              completionUsdPerToken: 0.000002,
              cacheReadUsdPerToken: null,
            },
          },
          {
            model: 'published/chat',
            accuracy: 0.85,
            avgCostUsd: 0.002,
            meetsThreshold: true,
            estimatedRequestCostUsd: 0.05,
          },
          { model: 'average/chat', accuracy: 0.85, avgCostUsd: 0.003, meetsThreshold: true },
        ],
      },
    };
    const { selection } = selectionOf(classification, repriced, null, new Set(), 'cheapest', {
      contextTokens: 1000,
    });
    const reported = new Map(
      selection?.candidates.map(c => [c.model, c.estimatedRequestCostUsd]) ?? []
    );
    expect(reported.get('priced/chat')).toBeCloseTo(0.002);
    expect(reported.get('published/chat')).toBe(0.05);
    expect(reported.get('average/chat')).toBe(0.003);
    expect(selection?.freshPick.model).toBe('priced/chat');
  });

  it('caps the repriced engine order and produces a strict routing record', () => {
    const candidates: RankedCandidate[] = Array.from(
      { length: MAX_ROUTING_RECORD_CANDIDATES + 2 },
      (_, i) => ({
        model: `m${i}/chat`,
        variant: null,
        accuracy: 0.9,
        avgCostUsd: 0.002,
        meetsThreshold: true,
        pricing: {
          promptUsdPerToken: (MAX_ROUTING_RECORD_CANDIDATES + 2 - i) * 0.000001,
          completionUsdPerToken: 0.000002,
          cacheReadUsdPerToken: null,
        },
      })
    );
    const many = { ...table, routes: { 'implementation/code_generation': candidates } };
    const { decision, selection } = selectionOf(
      classification,
      many,
      null,
      new Set(),
      'cost_per_accuracy',
      { contextTokens: 1000 }
    );
    if (!decision || !selection) throw new Error('Expected a decision and selection');
    expect(selection.candidates.map(c => c.model)).toEqual(
      candidates
        .toReversed()
        .slice(0, MAX_ROUTING_RECORD_CANDIDATES)
        .map(c => c.model)
    );
    expect(selection.candidates[0]?.estimatedRequestCostUsd).toBeCloseTo(0.003);
    expect(selection.candidateCount).toBe(candidates.length);
    expect(decision.model).toBe(`m${candidates.length - 1}/chat`);
    const reported = withRoutingRecord(
      decision,
      'fresh',
      null,
      { mode: 'cost_per_accuracy', source: 'default' },
      selection
    );
    expect(AutoRoutingRecordSchema.parse(reported?.routing)).toEqual(reported?.routing);
  });

  it('caps the reported candidates and keeps the full count', () => {
    const many: RoutingTable = {
      ...table,
      routes: {
        'implementation/code_generation': Array.from({ length: 14 }, (_, index) => ({
          model: `m${index}/chat`,
          accuracy: 0.8,
          avgCostUsd: 0.001 * (index + 1),
          meetsThreshold: true,
        })),
      },
    };
    const { selection } = selectionOf(classification, many, null);
    expect(selection?.candidates.map(c => c.model)).toEqual(
      many.routes['implementation/code_generation']
        ?.slice(0, MAX_ROUTING_RECORD_CANDIDATES)
        .map(c => c.model)
    );
    expect(selection?.candidateCount).toBe(14);
  });

  it.each(['best_accuracy', 'cheapest'] as const)(
    'keeps engine order when the %s fresh pick lies outside the report cap',
    mode => {
      const candidates = Array.from({ length: MAX_ROUTING_RECORD_CANDIDATES + 1 }, (_, i) => ({
        model: `m${i}/chat`,
        accuracy: i === MAX_ROUTING_RECORD_CANDIDATES ? 1 : 0.8,
        avgCostUsd: i === MAX_ROUTING_RECORD_CANDIDATES ? 0 : 0.002,
        meetsThreshold: true,
      }));
      const many = { ...table, routes: { 'implementation/code_generation': candidates } };
      const { decision, selection } = selectionOf(classification, many, null, new Set(), mode);
      expect(decision?.model).toBe(`m${MAX_ROUTING_RECORD_CANDIDATES}/chat`);
      expect(selection?.freshPick.model).toBe(decision?.model);
      expect(selection?.candidates.map(c => c.model)).toEqual(
        candidates.slice(0, MAX_ROUTING_RECORD_CANDIDATES).map(c => c.model)
      );
      expect(selection?.candidateCount).toBe(candidates.length);
      expect(computeDecision(classification, many, null, new Set(), mode)).toEqual(decision);
    }
  );

  it('keeps an incumbent outside the report cap without changing dispatch', () => {
    const candidates = Array.from({ length: MAX_ROUTING_RECORD_CANDIDATES + 1 }, (_, i) => ({
      model: `m${i}/chat`,
      accuracy: 0.8,
      avgCostUsd: 0.002,
      meetsThreshold: true,
    }));
    const many = { ...table, routes: { 'implementation/code_generation': candidates } };
    const incumbent = inc(`m${MAX_ROUTING_RECORD_CANDIDATES}/chat`);
    const { decision, selection } = selectionOf(classification, many, incumbent);
    expect(decision).toMatchObject({ model: incumbent?.model, sticky: true, switchReason: null });
    expect(selection?.freshPick.model).toBe('m0/chat');
    expect(selection?.candidates.map(c => c.model)).toEqual(
      candidates.slice(0, MAX_ROUTING_RECORD_CANDIDATES).map(c => c.model)
    );
    expect(selection?.candidateCount).toBe(candidates.length);
    expect(computeDecision(classification, many, incumbent)).toEqual(decision);
  });
});
