import { describe, expect, test } from 'vitest';
import {
  CLASSIFIER_AXIS_VALUES,
  CLASSIFIER_SUBTASK_TYPES,
  CLASSIFIER_TASK_TYPES,
} from '@kilocode/auto-routing-contracts';
import * as routing from './routing-metadata';

describe('stable routing codes', () => {
  test('TASK_TYPE keeps its published mapping', () => {
    expect(routing.TASK_TYPE_CODES).toEqual({
      implementation: 1,
      debugging: 2,
      refactoring: 3,
      planning_design: 4,
      investigation: 5,
      agentic_execution: 6,
    });
  });
  test('SUBTASK_TYPE keeps its published mapping', () => {
    expect(routing.SUBTASK_TYPE_CODES).toEqual({
      feature_development: 1,
      code_generation: 2,
      test_creation: 3,
      bug_fixing: 4,
      test_repair: 5,
      root_cause_analysis: 6,
      code_cleanup: 7,
      architecture_improvement: 8,
      migration: 9,
      architecture_design: 10,
      technical_planning: 11,
      system_design: 12,
      repo_exploration: 13,
      codebase_understanding: 14,
      external_research: 15,
      tool_usage: 16,
      terminal_operations: 17,
      multi_step_execution: 18,
    });
  });
  test('CONTEXT_COMPLEXITY keeps its published mapping', () => {
    expect(routing.CONTEXT_COMPLEXITY_CODES).toEqual({ small: 1, medium: 2, large: 3 });
  });
  test('REASONING_COMPLEXITY keeps its published mapping', () => {
    expect(routing.REASONING_COMPLEXITY_CODES).toEqual({ low: 1, medium: 2, high: 3 });
  });
  test('RISK_LEVEL keeps its published mapping', () => {
    expect(routing.RISK_LEVEL_CODES).toEqual({ low: 1, medium: 2, high: 3 });
  });
  test('EXECUTION_MODE keeps its published mapping', () => {
    expect(routing.EXECUTION_MODE_CODES).toEqual({
      answer_only: 1,
      code_change: 2,
      command_execution: 3,
      multi_step_project: 4,
    });
  });
  test('ROUTING_OUTCOME keeps its published mapping', () => {
    expect(routing.ROUTING_OUTCOME_CODES).toEqual({ auto: 1, fallback: 2, unavailable: 3 });
  });
  test('CLASSIFICATION_SOURCE keeps its published mapping', () => {
    expect(routing.CLASSIFICATION_SOURCE_CODES).toEqual({ fresh: 1, cache: 2, sticky: 3 });
  });
  test('SWITCH_REASON keeps its published mapping', () => {
    expect(routing.SWITCH_REASON_CODES).toEqual({ threshold: 1, cost: 2, capability: 3 });
  });
  test('task and subtask labels list every code in code order', () => {
    expect(routing.TASK_TYPE_LABELS.map(label => routing.TASK_TYPE_CODES[label])).toEqual([
      1, 2, 3, 4, 5, 6,
    ]);
    expect(routing.SUBTASK_TYPE_LABELS.map(label => routing.SUBTASK_TYPE_CODES[label])).toEqual(
      Array.from({ length: 18 }, (_, index) => index + 1)
    );
  });
  test('task, subtask, and axis code maps align with the canonical classifier taxonomy', () => {
    expect(routing.TASK_TYPE_LABELS).toEqual(CLASSIFIER_TASK_TYPES);
    expect(routing.SUBTASK_TYPE_LABELS).toEqual(CLASSIFIER_SUBTASK_TYPES);
    expect(Object.keys(routing.CONTEXT_COMPLEXITY_CODES)).toEqual(
      CLASSIFIER_AXIS_VALUES.contextComplexity
    );
    expect(Object.keys(routing.REASONING_COMPLEXITY_CODES)).toEqual(
      CLASSIFIER_AXIS_VALUES.reasoningComplexity
    );
    expect(Object.keys(routing.RISK_LEVEL_CODES)).toEqual(CLASSIFIER_AXIS_VALUES.riskLevel);
    expect(Object.keys(routing.EXECUTION_MODE_CODES)).toEqual(CLASSIFIER_AXIS_VALUES.executionMode);
  });
});

describe('routing metadata', () => {
  test('keeps sticky source and switch reporting without a standalone sticky field', () => {
    const parsed = routing.RoutingUsageMetadataSchema.parse({
      sticky: true,
      classification_source: routing.CLASSIFICATION_SOURCE_CODES.sticky,
      switch_reason: routing.SWITCH_REASON_CODES.capability,
    });
    expect(parsed).not.toHaveProperty('sticky');
    expect(parsed.classification_source).toBe(3);
    expect(parsed.switch_reason).toBe(3);
  });
  test('legacy omissions normalize to null without inventing labels or flags', () => {
    expect(routing.RoutingUsageMetadataSchema.parse({})).toEqual({
      fresh_pick_mode: null,
      routing_mode_setting: null,
      routing_mode_source: null,
      routing_mode_override: null,
      fresh_pick_model: null,
      fresh_pick_variant: null,
      routing_candidates: null,
      routing_candidate_count: null,
      task_type: null,
      subtask_type: null,
      context_complexity: null,
      reasoning_complexity: null,
      risk_level: null,
      execution_mode: null,
      routing_outcome: null,
      classification_source: null,
      switch_reason: null,
      model_switched: null,
      requires_tools: null,
      picked_model: null,
      picked_variant: null,
      routing_table_version: null,
      parent_session_id: null,
    });
  });
  test('preserves partial sticky labels and false flags', () => {
    expect(
      routing.RoutingUsageMetadataSchema.parse({
        task_type: 2,
        subtask_type: 4,
        requires_tools: false,
      })
    ).toMatchObject({
      task_type: 2,
      subtask_type: 4,
      context_complexity: null,
      requires_tools: false,
      switch_reason: null,
    });
  });
  test('task_type survives JSON round trips and accepts explicit null', () => {
    for (const value of [1, 2, 3, 4, 5, 6, null]) {
      const parsed = routing.RoutingUsageMetadataSchema.parse({ task_type: value });
      expect(
        routing.RoutingUsageMetadataSchema.parse(JSON.parse(JSON.stringify(parsed))).task_type
      ).toBe(value);
    }
  });
  test('task_type turns unknown or malformed codes into null', () => {
    for (const value of [0, -1, 32767, 32768, 999, 1.5, '1', true, {}, []]) {
      expect(routing.RoutingUsageMetadataSchema.parse({ task_type: value }).task_type).toBeNull();
    }
  });
  test('subtask_type survives JSON round trips and accepts explicit null', () => {
    for (const value of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, null]) {
      const parsed = routing.RoutingUsageMetadataSchema.parse({ subtask_type: value });
      expect(
        routing.RoutingUsageMetadataSchema.parse(JSON.parse(JSON.stringify(parsed))).subtask_type
      ).toBe(value);
    }
  });
  test('subtask_type turns unknown or malformed codes into null', () => {
    for (const value of [0, -1, 32767, 32768, 999, 1.5, '1', true, {}, []]) {
      expect(
        routing.RoutingUsageMetadataSchema.parse({ subtask_type: value }).subtask_type
      ).toBeNull();
    }
  });
  test('context_complexity survives JSON round trips and accepts explicit null', () => {
    for (const value of [1, 2, 3, null]) {
      const parsed = routing.RoutingUsageMetadataSchema.parse({ context_complexity: value });
      expect(
        routing.RoutingUsageMetadataSchema.parse(JSON.parse(JSON.stringify(parsed)))
          .context_complexity
      ).toBe(value);
    }
  });
  test('context_complexity turns unknown or malformed codes into null', () => {
    for (const value of [0, -1, 32767, 32768, 999, 1.5, '1', true, {}, []]) {
      expect(
        routing.RoutingUsageMetadataSchema.parse({ context_complexity: value }).context_complexity
      ).toBeNull();
    }
  });
  test('reasoning_complexity survives JSON round trips and accepts explicit null', () => {
    for (const value of [1, 2, 3, null]) {
      const parsed = routing.RoutingUsageMetadataSchema.parse({ reasoning_complexity: value });
      expect(
        routing.RoutingUsageMetadataSchema.parse(JSON.parse(JSON.stringify(parsed)))
          .reasoning_complexity
      ).toBe(value);
    }
  });
  test('reasoning_complexity turns unknown or malformed codes into null', () => {
    for (const value of [0, -1, 32767, 32768, 999, 1.5, '1', true, {}, []]) {
      expect(
        routing.RoutingUsageMetadataSchema.parse({ reasoning_complexity: value })
          .reasoning_complexity
      ).toBeNull();
    }
  });
  test('risk_level survives JSON round trips and accepts explicit null', () => {
    for (const value of [1, 2, 3, null]) {
      const parsed = routing.RoutingUsageMetadataSchema.parse({ risk_level: value });
      expect(
        routing.RoutingUsageMetadataSchema.parse(JSON.parse(JSON.stringify(parsed))).risk_level
      ).toBe(value);
    }
  });
  test('risk_level turns unknown or malformed codes into null', () => {
    for (const value of [0, -1, 32767, 32768, 999, 1.5, '1', true, {}, []]) {
      expect(routing.RoutingUsageMetadataSchema.parse({ risk_level: value }).risk_level).toBeNull();
    }
  });
  test('execution_mode survives JSON round trips and accepts explicit null', () => {
    for (const value of [1, 2, 3, 4, null]) {
      const parsed = routing.RoutingUsageMetadataSchema.parse({ execution_mode: value });
      expect(
        routing.RoutingUsageMetadataSchema.parse(JSON.parse(JSON.stringify(parsed))).execution_mode
      ).toBe(value);
    }
  });
  test('execution_mode turns unknown or malformed codes into null', () => {
    for (const value of [0, -1, 32767, 32768, 999, 1.5, '1', true, {}, []]) {
      expect(
        routing.RoutingUsageMetadataSchema.parse({ execution_mode: value }).execution_mode
      ).toBeNull();
    }
  });
  test('routing_outcome survives JSON round trips and accepts explicit null', () => {
    for (const value of [1, 2, 3, null]) {
      const parsed = routing.RoutingUsageMetadataSchema.parse({ routing_outcome: value });
      expect(
        routing.RoutingUsageMetadataSchema.parse(JSON.parse(JSON.stringify(parsed))).routing_outcome
      ).toBe(value);
    }
  });
  test('routing_outcome turns unknown or malformed codes into null', () => {
    for (const value of [0, -1, 32767, 32768, 999, 1.5, '1', true, {}, []]) {
      expect(
        routing.RoutingUsageMetadataSchema.parse({ routing_outcome: value }).routing_outcome
      ).toBeNull();
    }
  });
  test('classification_source survives JSON round trips and accepts explicit null', () => {
    for (const value of [1, 2, 3, null]) {
      const parsed = routing.RoutingUsageMetadataSchema.parse({ classification_source: value });
      expect(
        routing.RoutingUsageMetadataSchema.parse(JSON.parse(JSON.stringify(parsed)))
          .classification_source
      ).toBe(value);
    }
  });
  test('classification_source turns unknown or malformed codes into null', () => {
    for (const value of [0, -1, 32767, 32768, 999, 1.5, '1', true, {}, []]) {
      expect(
        routing.RoutingUsageMetadataSchema.parse({ classification_source: value })
          .classification_source
      ).toBeNull();
    }
  });
  test('switch_reason survives JSON round trips and accepts explicit null', () => {
    for (const value of [1, 2, 3, null]) {
      const parsed = routing.RoutingUsageMetadataSchema.parse({ switch_reason: value });
      expect(
        routing.RoutingUsageMetadataSchema.parse(JSON.parse(JSON.stringify(parsed))).switch_reason
      ).toBe(value);
    }
  });
  test('switch_reason turns unknown or malformed codes into null', () => {
    for (const value of [0, -1, 32767, 32768, 999, 1.5, '1', true, {}, []]) {
      expect(
        routing.RoutingUsageMetadataSchema.parse({ switch_reason: value }).switch_reason
      ).toBeNull();
    }
  });
  test('keeps switched, retained and unknown separate from the label source and switch reason', () => {
    for (const model_switched of [true, false, null]) {
      const parsed = routing.RoutingUsageMetadataSchema.parse({
        model_switched,
        classification_source: routing.CLASSIFICATION_SOURCE_CODES.sticky,
        switch_reason: null,
      });
      expect(
        routing.RoutingUsageMetadataSchema.parse(JSON.parse(JSON.stringify(parsed))).model_switched
      ).toBe(model_switched);
      expect(parsed.classification_source).toBe(3);
      expect(parsed.switch_reason).toBeNull();
      expect(parsed).not.toHaveProperty('sticky');
    }
  });
  test('requires_tools survives JSON round trips and accepts explicit null', () => {
    for (const value of [true, false, null]) {
      const parsed = routing.RoutingUsageMetadataSchema.parse({ requires_tools: value });
      expect(
        routing.RoutingUsageMetadataSchema.parse(JSON.parse(JSON.stringify(parsed))).requires_tools
      ).toBe(value);
    }
  });
  test('picked_model survives JSON round trips and accepts explicit null', () => {
    for (const value of ['opaque/identifier:v1', null]) {
      const parsed = routing.RoutingUsageMetadataSchema.parse({ picked_model: value });
      expect(
        routing.RoutingUsageMetadataSchema.parse(JSON.parse(JSON.stringify(parsed))).picked_model
      ).toBe(value);
    }
  });
  test('picked_variant survives JSON round trips and accepts explicit null', () => {
    for (const value of ['opaque/identifier:v1', null]) {
      const parsed = routing.RoutingUsageMetadataSchema.parse({ picked_variant: value });
      expect(
        routing.RoutingUsageMetadataSchema.parse(JSON.parse(JSON.stringify(parsed))).picked_variant
      ).toBe(value);
    }
  });
  test('routing_table_version survives JSON round trips and accepts explicit null', () => {
    for (const value of ['opaque/identifier:v1', null]) {
      const parsed = routing.RoutingUsageMetadataSchema.parse({ routing_table_version: value });
      expect(
        routing.RoutingUsageMetadataSchema.parse(JSON.parse(JSON.stringify(parsed)))
          .routing_table_version
      ).toBe(value);
    }
  });
  test('parent_session_id survives JSON round trips and accepts explicit null', () => {
    for (const value of ['opaque/identifier:v1', null]) {
      const parsed = routing.RoutingUsageMetadataSchema.parse({ parent_session_id: value });
      expect(
        routing.RoutingUsageMetadataSchema.parse(JSON.parse(JSON.stringify(parsed)))
          .parent_session_id
      ).toBe(value);
    }
  });
});

describe('fresh ranking reporting', () => {
  const candidate = {
    model: 'vendor/model',
    variant: null,
    accuracy: 0.85,
    avgCostUsd: 0.002,
    estimatedRequestCostUsd: null,
  };
  test('pins mode, setting source and override codes independently', () => {
    expect(routing.ROUTING_MODE_CODES).toEqual({
      cost_per_accuracy: 1,
      best_accuracy: 2,
      cheapest: 3,
    });
    expect(routing.ROUTING_MODE_SOURCE_CODES).toEqual({ org: 1, user: 2, default: 3 });
    expect(routing.ROUTING_MODE_OVERRIDE_CODES).toEqual({
      low_confidence: 1,
      no_candidate_meets_threshold: 2,
    });
    for (const field of [
      'fresh_pick_mode',
      'routing_mode_setting',
      'routing_mode_source',
      'routing_mode_override',
    ] as const) {
      for (const value of [0, -1, 99, '1', true, {}, 1.5]) {
        const parsed = routing.RoutingUsageMetadataSchema.parse({ [field]: value, task_type: 2 });
        expect(parsed[field]).toBeNull();
        expect(parsed.task_type).toBe(2);
      }
      expect(routing.RoutingUsageMetadataSchema.parse({ [field]: 1 })[field]).toBe(1);
    }
  });
  test('preserves absent, empty, zero and null through JSON', () => {
    expect(routing.RoutingUsageMetadataSchema.parse({}).routing_candidates).toBeNull();
    const value = routing.RoutingUsageMetadataSchema.parse({
      routing_candidates: [
        { ...candidate, accuracy: 0, avgCostUsd: 0, estimatedRequestCostUsd: 0 },
      ],
      routing_candidate_count: 0,
      fresh_pick_model: 'vendor/fresh',
      fresh_pick_variant: null,
    });
    expect(routing.RoutingUsageMetadataSchema.parse(JSON.parse(JSON.stringify(value)))).toEqual(
      value
    );
    expect(value.routing_candidates?.[0]).toMatchObject({
      accuracy: 0,
      avgCostUsd: 0,
      estimatedRequestCostUsd: 0,
    });
    expect(value.routing_candidate_count).toBe(0);
    expect(
      routing.RoutingUsageMetadataSchema.parse({ routing_candidates: [] }).routing_candidates
    ).toEqual([]);
    expect(
      routing.RoutingUsageMetadataSchema.parse({ routing_candidates: [candidate] })
        .routing_candidates?.[0]?.estimatedRequestCostUsd
    ).toBeNull();
  });
  test('bounds the list and each candidate without truncating or rejecting billing', () => {
    const max = { ...candidate, model: 'm'.repeat(512), variant: 'v'.repeat(128), accuracy: 1 };
    expect(
      routing.RoutingCandidatesSchema.parse(Array.from({ length: 10 }, () => max))
    ).toHaveLength(10);
    const invalid = [
      {},
      'bad',
      [null],
      Array.from({ length: 11 }, () => candidate),
      ...[
        { model: '' },
        { model: 'm'.repeat(513) },
        { model: 'bad\0id' },
        { model: '\ud800' },
        { variant: '\udc00' },
        { variant: '' },
        { variant: 'v'.repeat(129) },
        { variant: 'bad\0id' },
        { accuracy: -0.01 },
        { accuracy: 1.01 },
        { accuracy: Infinity },
        { accuracy: NaN },
        { avgCostUsd: -0.01 },
        { avgCostUsd: Infinity },
        { avgCostUsd: '0' },
        { estimatedRequestCostUsd: -0.01 },
        { estimatedRequestCostUsd: Infinity },
      ].map(patch => [{ ...candidate, ...patch }]),
    ];
    for (const routing_candidates of invalid) {
      const parsed = routing.RoutingUsageMetadataSchema.parse({
        routing_candidates,
        routing_candidate_count: 12,
        task_type: 2,
        model_switched: false,
      });
      expect(parsed).toMatchObject({
        routing_candidates: null,
        routing_candidate_count: 12,
        task_type: 2,
        model_switched: false,
      });
    }
  });
  test('projects only candidate report fields and bounds standalone fresh pick identifiers', () => {
    expect(
      routing.RoutingCandidatesSchema.parse([
        { ...candidate, normalized: 'private', prompt: 'secret' },
      ])
    ).toEqual([candidate]);
    for (const value of ['', 'm'.repeat(513), 'bad\0id', 123]) {
      expect(
        routing.RoutingUsageMetadataSchema.parse({ fresh_pick_model: value }).fresh_pick_model
      ).toBeNull();
    }
    for (const value of ['', 'v'.repeat(129), 'bad\0id', 123]) {
      expect(
        routing.RoutingUsageMetadataSchema.parse({ fresh_pick_variant: value }).fresh_pick_variant
      ).toBeNull();
    }
  });
  test('keeps the full candidate count independently of the capped list', () => {
    expect(
      routing.RoutingUsageMetadataSchema.parse({
        routing_candidates: [candidate],
        routing_candidate_count: 2147483647,
      }).routing_candidate_count
    ).toBe(2147483647);
    for (const value of [-1, 1.5, 2147483648, Infinity, '10']) {
      expect(
        routing.RoutingUsageMetadataSchema.parse({ routing_candidate_count: value })
          .routing_candidate_count
      ).toBeNull();
    }
  });
});

test('malformed optional scalars never discard billing or valid siblings', () => {
  for (const field of [
    'model_switched',
    'requires_tools',
    'picked_model',
    'picked_variant',
    'routing_table_version',
    'parent_session_id',
  ] as const) {
    for (const value of [123, {}, []]) {
      expect(
        routing.RoutingUsageMetadataSchema.parse({
          [field]: value,
          task_type: 2,
          routing_candidate_count: 0,
        })
      ).toMatchObject({ [field]: null, task_type: 2, routing_candidate_count: 0 });
    }
  }
});
