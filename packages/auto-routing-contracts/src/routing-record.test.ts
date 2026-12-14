import { describe, expect, it } from 'vitest';
import {
  AutoRoutingDecisionSchema,
  AutoRoutingRecordSchema,
  CustomRouterFallbackRecordSchema,
  MAX_ROUTING_RECORD_CANDIDATES,
  OptionalAutoRoutingRecordSchema,
} from './index';

const candidate = {
  model: 'vendor/first',
  variant: null,
  accuracy: 0.9,
  avgCostUsd: 0,
  estimatedRequestCostUsd: 0,
};
const sibling = { ...candidate, model: 'vendor/second', variant: 'high' };
const routing = {
  labelSource: 'fresh',
  switched: null,
  mode: {
    configured: 'cost_per_accuracy',
    source: 'default',
    effective: 'cost_per_accuracy',
    override: null,
  },
  freshPick: { model: candidate.model, variant: null },
  candidates: [candidate, sibling],
  candidateCount: 14,
};
const decision = {
  model: candidate.model,
  variant: null,
  taskType: 'implementation',
  subtaskType: 'code_generation',
  source: 'benchmark',
  tableVersion: 'v1',
};

describe('routing candidate consumer recovery', () => {
  it.each([null, {}, { ...candidate, accuracy: 'invalid' }, { ...candidate, model: '' }])(
    'preserves valid siblings around a malformed entry: %j',
    malformed => {
      const mixed = { ...routing, candidates: [candidate, malformed, sibling] };
      const parsed = AutoRoutingDecisionSchema.parse({ ...decision, routing: mixed });
      expect(parsed.routing).toEqual(routing);
      expect(parsed).toMatchObject(decision);
      expect(AutoRoutingRecordSchema.safeParse(mixed).success).toBe(false);
    }
  );

  it('accepts the cap in engine order and keeps the independent total count', () => {
    const candidates = Array.from({ length: MAX_ROUTING_RECORD_CANDIDATES }, (_, i) => ({
      ...candidate,
      model: `vendor/${i}`,
    }));
    const record = { ...routing, candidates };
    expect(AutoRoutingRecordSchema.parse(record)).toEqual(record);
    expect(OptionalAutoRoutingRecordSchema.parse(record)).toEqual(record);
  });

  it.each([false, true])('rejects an over-limit list before recovery (mixed: %s)', mixed => {
    const candidates = Array.from({ length: MAX_ROUTING_RECORD_CANDIDATES + 1 }, () => candidate);
    const oversized = {
      ...routing,
      candidates: mixed ? [null, ...candidates.slice(1)] : candidates,
    };
    expect(OptionalAutoRoutingRecordSchema.parse(oversized)).toEqual({
      ...routing,
      candidates: null,
    });
    expect(AutoRoutingRecordSchema.safeParse(oversized).success).toBe(false);
  });

  it.each([undefined, null, {}, [null, {}]])('keeps unknown lists unknown: %j', candidates => {
    expect(OptionalAutoRoutingRecordSchema.parse({ ...routing, candidates })).toEqual({
      ...routing,
      candidates: null,
    });
  });

  it('preserves explicit empty and null lists separately', () => {
    for (const candidates of [[], null]) {
      const record = { ...routing, candidates };
      expect(OptionalAutoRoutingRecordSchema.parse(record)).toEqual(record);
      expect(AutoRoutingRecordSchema.parse(record)).toEqual(record);
    }
  });

  it('keeps legacy decisions, absent records and malformed records readable', () => {
    expect(AutoRoutingDecisionSchema.parse(decision)).not.toHaveProperty('routing');
    for (const value of [undefined, null, 'invalid', []]) {
      expect(
        AutoRoutingDecisionSchema.parse({ ...decision, routing: value }).routing
      ).toBeUndefined();
    }
    expect(OptionalAutoRoutingRecordSchema.parse({})).toEqual({
      labelSource: null,
      switched: null,
      mode: null,
      freshPick: null,
      candidates: null,
      candidateCount: null,
    });
  });

  it('retains field-local fresh-pick recovery independently of candidates', () => {
    expect(
      OptionalAutoRoutingRecordSchema.parse({
        ...routing,
        freshPick: { model: null, variant: 'high' },
        candidates: [candidate, {}],
      })
    ).toMatchObject({
      freshPick: { model: null, variant: 'high' },
      candidates: [candidate],
      candidateCount: 14,
    });
  });
});

describe('producer routing records', () => {
  it('requires a label source and an effective mode on a ranked record', () => {
    expect(AutoRoutingRecordSchema.parse(routing)).toEqual(routing);
    expect(AutoRoutingRecordSchema.parse({ ...routing, mode: null })).toEqual({
      ...routing,
      mode: null,
    });

    const { labelSource: _labelSource, ...withoutLabelSource } = routing;
    const { effective: _effective, ...modeWithoutEffective } = routing.mode;
    for (const record of [
      withoutLabelSource,
      { ...routing, labelSource: null },
      { ...routing, mode: modeWithoutEffective },
      { ...routing, mode: { ...routing.mode, effective: null } },
    ]) {
      expect(AutoRoutingRecordSchema.safeParse(record).success).toBe(false);
    }
  });

  it('accepts a fallback record with the pool mode and an optional label source', () => {
    const fallback = {
      labelSource: 'cached',
      mode: { configured: 'best_accuracy', source: 'org' },
    };
    expect(CustomRouterFallbackRecordSchema.parse(fallback)).toEqual(fallback);
    expect(CustomRouterFallbackRecordSchema.parse({ ...fallback, labelSource: null })).toEqual({
      ...fallback,
      labelSource: null,
    });

    for (const record of [
      { labelSource: 'cached' },
      { ...fallback, mode: null },
      { ...fallback, mode: { configured: 'best_accuracy' } },
      { ...fallback, mode: { source: 'org' } },
      { ...fallback, labelSource: 'unknown' },
    ]) {
      expect(CustomRouterFallbackRecordSchema.safeParse(record).success).toBe(false);
    }
  });
});
