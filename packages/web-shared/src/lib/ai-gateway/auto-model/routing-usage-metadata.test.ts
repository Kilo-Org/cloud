import {
  MAX_ROUTING_RECORD_CANDIDATES,
  AutoRoutingDecisionResponseSchema,
} from '@kilocode/auto-routing-contracts';
import {
  ROUTING_CANDIDATES_MAX_LENGTH,
  RoutingUsageMetadataSchema,
} from '@kilocode/usage-contracts';
import {
  KILO_AUTO_EFFICIENT_MODEL,
  KILO_AUTO_FRONTIER_MODEL,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import { toRoutingUsageMetadata } from '@kilocode/web-shared/lib/ai-gateway/auto-model/routing-usage-metadata';

const decision = {
  model: 'vendor/picked',
  taskType: 'debugging',
  subtaskType: 'bug_fixing',
  source: 'benchmark',
  tableVersion: 'snapshot-7',
  variant: 'high',
  routing: { labelSource: 'fresh', switched: false },
};
const classifierResult = {
  classification: {
    taskType: 'debugging',
    subtaskType: 'bug_fixing',
    contextComplexity: 'large',
    reasoningComplexity: 'high',
    riskLevel: 'medium',
    executionMode: 'code_change',
    requiresTools: false,
    confidence: 0.9,
  },
  normalized: {
    apiKind: 'chat_completions',
    requestedModel: 'kilo-auto/efficient',
    systemPromptPrefix: 'PRIVATE-SYSTEM',
    userPromptPrefix: 'PRIVATE-USER',
    messageCount: 2,
    hasTools: true,
    stream: true,
    providerHints: { provider: { private: 'PRIVATE-PROVIDER' }, providerOptions: null },
  },
};
function response(overrides: Record<string, unknown> = {}) {
  return AutoRoutingDecisionResponseSchema.parse({
    cost: 1,
    decision,
    classifierResult,
    ...overrides,
  });
}
function empty() {
  const { routing_outcome, parent_session_id, ...fields } = RoutingUsageMetadataSchema.parse({});
  expect(routing_outcome).toBeNull();
  expect(parent_session_id).toBeNull();
  return fields;
}

describe('routing usage metadata projection', () => {
  test.each(['kilo-auto/efficient', 'kilo-auto/frontier'])(
    'maps reportable decision and classifier fields for %s',
    tier => {
      const parsed = response();
      const before = structuredClone(parsed);
      const fields = toRoutingUsageMetadata(tier, parsed);
      expect(fields).toEqual({
        ...empty(),
        task_type: 2,
        subtask_type: 4,
        context_complexity: 3,
        reasoning_complexity: 3,
        risk_level: 2,
        execution_mode: 2,
        requires_tools: false,
        classification_source: 1,
        model_switched: false,
        switch_reason: null,
        picked_model: 'vendor/picked',
        picked_variant: 'high',
        routing_table_version: 'snapshot-7',
      });
      expect(parsed).toEqual(before);
      expect(JSON.stringify(fields)).not.toContain('PRIVATE-');
      expect(fields).not.toHaveProperty('normalized');
      expect(fields).not.toHaveProperty('confidence');
      expect(fields).not.toHaveProperty('routing_outcome');
      expect(fields).not.toHaveProperty('parent_session_id');
      expect(fields).not.toHaveProperty('sticky');
    }
  );
  test.each(['fresh', 'cached', 'sticky'] as const)(
    'maps %s label source without inferring a switch',
    labelSource => {
      const parsed = response({
        decision: { ...decision, routing: { labelSource, switched: null } },
      });
      const fields = toRoutingUsageMetadata('kilo-auto/frontier', parsed);
      expect(fields.classification_source).toBe({ fresh: 1, cached: 2, sticky: 3 }[labelSource]);
      expect(fields.model_switched).toBeNull();
      if (labelSource === 'sticky') {
        expect(fields.task_type).toBe(2);
        expect(fields.context_complexity).toBeNull();
        expect(fields.requires_tools).toBeNull();
      }
    }
  );
  test.each([true, false, null])('keeps switched=%s and switch reason independently', switched => {
    const fields = toRoutingUsageMetadata(
      'kilo-auto/efficient',
      response({
        decision: {
          ...decision,
          routing: { labelSource: 'cached', switched },
          switchReason: 'capability',
        },
      })
    );
    expect(fields.model_switched).toBe(switched);
    expect(fields.switch_reason).toBe(3);
  });
  test('reads older responses without the routing extension without guessing new facts', () => {
    const { routing, ...oldDecision } = decision;
    expect(routing.labelSource).toBe('fresh');
    const fields = toRoutingUsageMetadata(
      'kilo-auto/efficient',
      response({ decision: oldDecision })
    );
    expect(fields.task_type).toBe(2);
    expect(fields.requires_tools).toBe(false);
    expect(fields.classification_source).toBeNull();
    expect(fields.model_switched).toBeNull();
  });
  test('a retained incumbent can still have a fresh classification', () => {
    const fields = toRoutingUsageMetadata(
      'kilo-auto/efficient',
      response({
        decision: { ...decision, sticky: true, routing: { labelSource: 'fresh', switched: false } },
      })
    );
    expect(fields.classification_source).toBe(1);
    expect(fields.model_switched).toBe(false);
    expect(fields.context_complexity).toBe(3);
    expect(fields.requires_tools).toBe(false);
  });
  test('retains old sticky labels without inventing classifier attributes or provenance', () => {
    const { routing, ...oldDecision } = decision;
    expect(routing).toBeDefined();
    const fields = toRoutingUsageMetadata(
      'kilo-auto/efficient',
      response({
        decision: { ...oldDecision, sticky: true },
        classifierResult: null,
      })
    );
    expect(fields.task_type).toBe(2);
    expect(fields.classification_source).toBeNull();
    expect(fields.model_switched).toBeNull();
    expect(fields.requires_tools).toBeNull();
  });
  test('keeps independently parsed invalid extension fields unknown', () => {
    const fields = toRoutingUsageMetadata(
      'kilo-auto/efficient',
      response({
        decision: { ...decision, routing: { labelSource: 'invalid', switched: false } },
      })
    );
    expect(fields.classification_source).toBeNull();
    expect(fields.model_switched).toBe(false);
  });
  test('retains classifier labels without claiming there was a routed pick', () => {
    const fields = toRoutingUsageMetadata('kilo-auto/efficient', response({ decision: null }));
    expect(fields.task_type).toBe(2);
    expect(fields.requires_tools).toBe(false);
    expect(fields.picked_model).toBeNull();
    expect(fields.classification_source).toBeNull();
  });
  test('no response or classification yields only unknowns', () => {
    expect(toRoutingUsageMetadata('kilo-auto/efficient', null)).toEqual(empty());
    expect(
      toRoutingUsageMetadata(
        'kilo-auto/frontier',
        response({ decision: null, classifierResult: null })
      )
    ).toEqual(empty());
  });
  test('uses the original picked variant, including legacy effort-only decisions', () => {
    expect(
      toRoutingUsageMetadata(
        'kilo-auto/efficient',
        response({
          decision: { ...decision, variant: undefined, reasoningEffort: 'medium' },
        })
      ).picked_variant
    ).toBe('medium');
    expect(
      toRoutingUsageMetadata(
        'kilo-auto/efficient',
        response({
          decision: { ...decision, variant: null },
        })
      ).picked_variant
    ).toBeNull();
  });
  test.each(['kilo-auto/custom/org/pool', 'kilo-auto/balanced', 'kilo-auto/free', 'vendor/manual'])(
    'excludes out-of-scope selection %s',
    id => expect(toRoutingUsageMetadata(id, response())).toEqual(empty())
  );
  test('follows the catalog ids rather than duplicated literal aliases', () => {
    const efficientId = KILO_AUTO_EFFICIENT_MODEL.id;
    const frontierId = KILO_AUTO_FRONTIER_MODEL.id;
    try {
      KILO_AUTO_EFFICIENT_MODEL.id = 'kilo-auto/efficient-drifted';
      KILO_AUTO_FRONTIER_MODEL.id = 'kilo-auto/frontier-drifted';
      expect(toRoutingUsageMetadata('kilo-auto/efficient-drifted', response()).picked_model).toBe(
        'vendor/picked'
      );
      expect(toRoutingUsageMetadata('kilo-auto/frontier-drifted', response()).picked_model).toBe(
        'vendor/picked'
      );
      expect(toRoutingUsageMetadata(efficientId, response()).picked_model).toBeNull();
      expect(toRoutingUsageMetadata(frontierId, response()).picked_model).toBeNull();
    } finally {
      KILO_AUTO_EFFICIENT_MODEL.id = efficientId;
      KILO_AUTO_FRONTIER_MODEL.id = frontierId;
    }
  });
  test('excludes custom pool entries even under a mislabeled platform selection', () => {
    expect(
      toRoutingUsageMetadata(
        'kilo-auto/efficient',
        response({
          decision: { ...decision, entry: { kind: 'gateway', model: decision.model } },
        })
      )
    ).toEqual(empty());
  });
  test('snapshot values do not change when the response is later changed by background work', () => {
    const parsed = response({
      decision: { ...decision, routing: { labelSource: 'sticky', switched: false } },
      classifierResult: null,
    });
    const fields = toRoutingUsageMetadata('kilo-auto/efficient', parsed);
    parsed.classifierResult = response().classifierResult;
    expect(fields.classification_source).toBe(3);
    expect(fields.requires_tools).toBeNull();
    expect(fields.model_switched).toBe(false);
  });
});

describe('fresh ranking projection from real T1 responses', () => {
  const candidates = [
    {
      model: 'vendor/fresh',
      variant: 'low',
      accuracy: 0.9,
      avgCostUsd: 0.03,
      estimatedRequestCostUsd: 0,
    },
    {
      model: 'vendor/incumbent',
      variant: null,
      accuracy: 0,
      avgCostUsd: 0,
      estimatedRequestCostUsd: null,
    },
  ];
  const ranking = {
    labelSource: 'fresh',
    switched: false,
    mode: {
      configured: 'cheapest',
      source: 'org',
      effective: 'best_accuracy',
      override: 'low_confidence',
    },
    freshPick: { model: 'vendor/fresh', variant: 'low' },
    candidates,
    candidateCount: 17,
  };
  function map(routing: unknown) {
    return toRoutingUsageMetadata(
      'kilo-auto/efficient',
      response({ decision: { ...decision, routing } })
    );
  }
  test('pins the shared candidate cap and keeps fresh ranking apart from the retained model', () => {
    expect(ROUTING_CANDIDATES_MAX_LENGTH).toBe(MAX_ROUTING_RECORD_CANDIDATES);
    expect(map(ranking)).toMatchObject({
      fresh_pick_mode: 2,
      routing_mode_setting: 3,
      routing_mode_source: 1,
      routing_mode_override: 1,
      fresh_pick_model: 'vendor/fresh',
      fresh_pick_variant: 'low',
      picked_model: 'vendor/picked',
      routing_candidates: candidates,
      routing_candidate_count: 17,
      model_switched: false,
      classification_source: 1,
      context_complexity: 3,
    });
  });
  const invalidCandidate = { ...candidates[0], accuracy: 2 };
  test.each(['avgCostUsd', 'estimatedRequestCostUsd'] as const)(
    'drops only the candidate with a non-finite %s at the usage boundary',
    field => {
      const parsed = response({ decision: { ...decision, routing: ranking } });
      const candidate = parsed.decision?.routing?.candidates?.[0];
      if (!candidate) throw new Error('Expected a parsed ranking candidate');
      candidate[field] = Infinity;

      expect(toRoutingUsageMetadata('kilo-auto/efficient', parsed)).toEqual({
        ...map(ranking),
        routing_candidates: [candidates[1]],
      });
    }
  );
  test.each([
    { input: [candidates[0], invalidCandidate], expected: [candidates[0]] },
    {
      input: [candidates[1], invalidCandidate, candidates[0]],
      expected: [candidates[1], candidates[0]],
    },
  ])(
    'retains valid candidates in engine order when an entry fails storage validation ($#)',
    ({ input, expected }) => {
      const candidateCount = input.length;
      const parsed = response({
        decision: { ...decision, routing: { ...ranking, candidates: input, candidateCount } },
      });
      expect(parsed.decision?.routing?.candidates).toEqual(input);
      expect(toRoutingUsageMetadata('kilo-auto/efficient', parsed)).toEqual({
        ...map(ranking),
        routing_candidates: expected,
        routing_candidate_count: candidateCount,
      });
    }
  );
  test.each([
    { name: 'explicitly empty', input: [], expected: [] },
    { name: 'all invalid', input: [invalidCandidate], expected: null },
    {
      name: 'over the reporting cap',
      input: [
        ...candidates,
        ...Array.from({ length: ROUTING_CANDIDATES_MAX_LENGTH - 1 }, () => invalidCandidate),
      ],
      expected: null,
    },
  ])('keeps other usage fields when candidates are $name', ({ input, expected }) => {
    expect(map({ ...ranking, candidates: input })).toEqual({
      ...map(ranking),
      routing_candidates: expected,
    });
  });
  test.each([
    ['cost_per_accuracy', 'user', 'cost_per_accuracy', null, 1, 2, 1, null],
    ['cheapest', 'default', 'best_accuracy', 'no_candidate_meets_threshold', 3, 3, 2, 2],
    ['best_accuracy', 'org', 'best_accuracy', null, 2, 1, 2, null],
  ])(
    'maps setting %s, source %s and actual mode %s independently',
    (configured, source, effective, override, settingCode, sourceCode, modeCode, overrideCode) => {
      expect(map({ ...ranking, mode: { configured, source, effective, override } })).toMatchObject({
        routing_mode_setting: settingCode,
        routing_mode_source: sourceCode,
        fresh_pick_mode: modeCode,
        routing_mode_override: overrideCode,
      });
    }
  );
  test('keeps each malformed field unknown while retaining valid siblings and billing-independent labels', () => {
    expect(
      map({
        ...ranking,
        mode: {
          configured: 'future',
          source: 'user',
          effective: 'best_accuracy',
          override: 'future',
        },
        freshPick: { model: 'x'.repeat(513), variant: null },
        candidateCount: 2147483648,
      })
    ).toMatchObject({
      routing_mode_setting: null,
      routing_mode_source: 2,
      fresh_pick_mode: 2,
      routing_mode_override: null,
      fresh_pick_model: null,
      routing_candidate_count: null,
      routing_candidates: candidates,
      task_type: 2,
    });
    for (const value of [
      undefined,
      {},
      [null],
      Array.from({ length: 11 }, () => candidates[0]),
      [{ ...candidates[0], accuracy: 2 }],
      [{ ...candidates[0], avgCostUsd: -1 }],
      [{ ...candidates[0], model: 'bad\0id' }],
    ]) {
      expect(map({ ...ranking, candidates: value })).toMatchObject({
        routing_candidates: null,
        routing_candidate_count: 17,
        fresh_pick_mode: 2,
      });
    }
  });
  test('keeps a sticky decision ranking without inventing classifier confidence', () => {
    expect(
      map({
        ...ranking,
        labelSource: 'sticky',
        mode: {
          configured: 'best_accuracy',
          source: 'default',
          effective: 'best_accuracy',
          override: null,
        },
      })
    ).toMatchObject({
      classification_source: 3,
      context_complexity: null,
      fresh_pick_mode: 2,
      routing_mode_override: null,
      routing_candidates: candidates,
    });
  });
  test('does not report any ranking context for custom pools', () => {
    expect(
      toRoutingUsageMetadata(
        'custom/pool',
        response({ decision: { ...decision, routing: ranking } })
      )
    ).toEqual(empty());
  });
});

describe('independent fresh-pick members from partial and legacy T1 responses', () => {
  test.each([
    [{ model: 'vendor/fresh', variant: 'low' }, 'vendor/fresh', 'low'],
    [{ model: 'vendor/fresh', variant: null }, 'vendor/fresh', null],
    [{ model: 'vendor/fresh', variant: '' }, 'vendor/fresh', null],
    [{ model: 'vendor/fresh', variant: 123 }, 'vendor/fresh', null],
    [{ model: 'vendor/fresh' }, 'vendor/fresh', null],
    [{ model: '', variant: 'low' }, null, 'low'],
    [{ model: 123, variant: 'low' }, null, 'low'],
    [{ variant: 'low' }, null, 'low'],
    [{ model: null, variant: 'low' }, null, 'low'],
    [{}, null, null],
    [null, null, null],
    [undefined, null, null],
    ['invalid', null, null],
    [[], null, null],
  ])('preserves valid siblings for freshPick=%j', (freshPick, model, variant) => {
    const parsed = response({
      decision: { ...decision, routing: { ...decision.routing, freshPick } },
    });
    const before = structuredClone(parsed);
    const fields = toRoutingUsageMetadata('kilo-auto/efficient', parsed);
    expect(fields).toMatchObject({
      fresh_pick_model: model,
      fresh_pick_variant: variant,
      picked_model: 'vendor/picked',
      picked_variant: 'high',
      task_type: 2,
      classification_source: 1,
      model_switched: false,
    });
    expect(parsed).toEqual(before);
  });
  test('keeps both fresh fields unknown on legacy responses without routing', () => {
    const { routing, ...legacyDecision } = decision;
    expect(routing).toBeDefined();
    expect(
      toRoutingUsageMetadata('kilo-auto/frontier', response({ decision: legacyDecision }))
    ).toMatchObject({
      fresh_pick_model: null,
      fresh_pick_variant: null,
      picked_model: 'vendor/picked',
      model_switched: null,
    });
  });
});
