import { describe, expect, it } from 'vitest';
import type { AutoRoutingDecision } from '@kilocode/auto-routing-contracts';
import type { DecisionSelection } from './decision-engine';
import { switchedFromIncumbent, withRoutingRecord } from './routing-record';

const decision: AutoRoutingDecision = {
  model: 'b/chat',
  taskType: 'implementation',
  subtaskType: 'feature_development',
  source: 'benchmark',
  tableVersion: 't1',
  reasoningEffort: null,
  sticky: false,
  switchReason: 'cost',
};

describe('switchedFromIncumbent', () => {
  it('is unknown without an incumbent and follows the engine reason otherwise', () => {
    expect(switchedFromIncumbent(null, decision)).toBeNull();
    expect(switchedFromIncumbent({ model: 'a/chat', variant: null }, decision)).toBe(true);
    expect(
      switchedFromIncumbent({ model: 'b/chat', variant: null }, { ...decision, switchReason: null })
    ).toBe(false);
  });
});

describe('withRoutingRecord', () => {
  const configured = { mode: 'cheapest', source: 'org' } as const;
  const selection: DecisionSelection = {
    effectiveMode: 'best_accuracy',
    modeOverride: 'no_candidate_meets_threshold',
    freshPick: { model: 'b/chat', variant: null },
    candidates: [
      {
        model: 'b/chat',
        variant: null,
        accuracy: 0.6,
        avgCostUsd: 0.01,
        estimatedRequestCostUsd: null,
      },
    ],
    candidateCount: 1,
  };

  it('reports the run that made the decision next to the configured mode', () => {
    expect(
      withRoutingRecord(
        decision,
        'cached',
        { model: 'a/chat', variant: null },
        configured,
        selection
      )
    ).toEqual({
      ...decision,
      routing: {
        labelSource: 'cached',
        switched: true,
        mode: {
          configured: 'cheapest',
          source: 'org',
          effective: 'best_accuracy',
          override: 'no_candidate_meets_threshold',
        },
        freshPick: selection.freshPick,
        candidates: selection.candidates,
        candidateCount: 1,
      },
    });
  });

  it('leaves the ranking unknown without a selection and attaches nothing to no decision', () => {
    expect(withRoutingRecord(decision, 'fresh', null, configured, null)?.routing).toEqual({
      labelSource: 'fresh',
      switched: null,
      mode: null,
      freshPick: null,
      candidates: null,
      candidateCount: null,
    });
    expect(withRoutingRecord(null, 'fresh', null, configured, selection)).toBeNull();
  });
});
