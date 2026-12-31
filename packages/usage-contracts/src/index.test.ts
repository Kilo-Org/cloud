import { describe, expect, test } from 'vitest';
import { z } from 'zod';

import { GATEWAY_HEADER_VALUE_MAX_LENGTH as AUTO_ROUTING_HEADER_VALUE_MAX_LENGTH } from '@kilocode/auto-routing-contracts';
import { ABUSE_CLASSIFICATION, type KiloOrganizationId } from './schema-types';
import {
  GATEWAY_HEADER_VALUE_MAX_LENGTH,
  LLM_USAGE_WRITE_PATH,
  RoutingUsageMetadataSchema,
  USAGE_CLASS_LIMIT_HEADER,
  USAGE_CLASS_LIMIT_NON_LLM,
  USAGE_WRITE_SOURCE_HEADER,
  USAGE_WRITE_SOURCES,
  USAGE_WRITER_TELEMETRY,
  UsageRecordRequestSchema,
  UsageRecordResponseSchema,
  isUsageWriteSource,
  parseUsageRecordWireBody,
  toUsageRecordWireBody,
} from './index';

const RETIRED_METADATA_KEYS = [
  'user_prompt_prefix',
  'system_prompt_prefix',
  'abuse_delay',
  'abuse_downgraded_from',
] as const;

const RETIRED_CORE_KEYS = ['cache_discount', 'abuse_classification'] as const;
const RETIRED_USAGE_METADATA_KEYS = [
  'http_x_vercel_ip_latitude',
  'http_x_vercel_ip_longitude',
  'has_middle_out_transform',
  'upstream_id',
  'moderation_latency',
  'system_prompt_length',
  'max_tokens',
  'message_id',
] as const;

const SYNTHETIC_UUID = '00000000-0000-4000-8000-000000000001';
const NON_RFC_GUID = SYNTHETIC_UUID.replace('4000', '0000');
const INVALID_VARIANT_UUID = SYNTHETIC_UUID.replace('8000', '0000');

function validCore() {
  return {
    id: '3f2504e0-4f89-11d3-9a0c-0305e82c3301',
    kilo_user_id: 'user-1',
    cost: 1234,
    input_tokens: 10,
    output_tokens: 20,
    cache_write_tokens: 0,
    cache_hit_tokens: 0,
    created_at: '2026-08-05T10:11:12.945Z',
    provider: 'openrouter',
    model: 'anthropic/claude-opus-5',
    requested_model: 'anthropic/claude-opus-5',
    has_error: false,
    // Typed wider than the literal so tests can exercise accepted and rejected
    // organization_id shapes.
    organization_id: null as KiloOrganizationId | null,
    inference_provider: null,
    project_id: null,
  };
}

function validMetadata(): Record<string, unknown> {
  return {
    id: '3f2504e0-4f89-11d3-9a0c-0305e82c3301',
    created_at: '2026-08-05T10:11:12.945Z',
    http_x_forwarded_for: null,
    http_x_vercel_ip_city: null,
    http_x_vercel_ip_country: null,
    http_x_vercel_ja4_digest: null,
    http_user_agent: null,
    status_code: 200,
    finish_reason: 'stop',
    latency: null,
    generation_time: null,
    is_byok: null,
    is_user_byok: false,
    streamed: null,
    cancelled: null,
    editor_name: null,
    api_kind: 'chat_completions',
    has_tools: null,
    machine_id: null,
    feature: null,
    session_id: null,
    client_request_id: null,
    mode: null,
    auto_model: null,
    reasoning_setting: null as string | null,
    market_cost: null,
    is_free: null,
    system_prompt_kind: null,
  };
}

function validRequest() {
  return {
    core: validCore(),
    metadata: validMetadata(),
    prior_microdollar_usage: 0,
    posthog_distinct_id: null,
  };
}

describe('UsageRecordRequestSchema', () => {
  test('optional future routing codes do not reject or change the billing record', () => {
    const original = validRequest();
    const parsed = UsageRecordRequestSchema.parse({
      ...original,
      metadata: {
        ...original.metadata,
        task_type: 32767,
        subtask_type: 'future',
        risk_level: 2,
        model_switched: false,
      },
    });
    expect(parsed.core).toEqual(original.core);
    expect(parsed.metadata).toMatchObject({
      task_type: null,
      subtask_type: null,
      risk_level: 2,
      model_switched: false,
    });
    expect(UsageRecordRequestSchema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
    expect(
      UsageRecordRequestSchema.safeParse({ ...parsed, core: { ...parsed.core, cost: 'invalid' } })
        .success
    ).toBe(false);
  });
  test('malformed reporting scalars and snapshots preserve the complete billing envelope', () => {
    const original = validRequest();
    const invalid = Object.fromEntries(
      Object.keys(RoutingUsageMetadataSchema.shape).map(key => [key, {}])
    );
    const parsed = UsageRecordRequestSchema.parse({
      ...original,
      metadata: {
        ...original.metadata,
        ...invalid,
        model_switched: false,
        routing_candidate_count: 0,
      },
    });
    expect(parsed.core).toEqual(original.core);
    expect(parsed.metadata).toMatchObject({
      ...RoutingUsageMetadataSchema.parse({}),
      model_switched: false,
      routing_candidate_count: 0,
    });
    expect(UsageRecordRequestSchema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
  });
  test('preserves additive routing fields through the queue wire body', () => {
    const request = UsageRecordRequestSchema.parse({
      ...validRequest(),
      metadata: {
        ...validMetadata(),
        fresh_pick_mode: 2,
        routing_mode_setting: 3,
        routing_mode_source: 1,
        routing_mode_override: 2,
        fresh_pick_model: 'vendor/fresh',
        fresh_pick_variant: null,
        routing_candidates: [
          {
            model: 'vendor/fresh',
            variant: null,
            accuracy: 0,
            avgCostUsd: 0,
            estimatedRequestCostUsd: null,
          },
        ],
        routing_candidate_count: 12,
        model_switched: false,
        requires_tools: false,
        task_type: 2,
        subtask_type: 4,
        picked_model: 'vendor/router-pick',
        picked_variant: 'effort:high',
        routing_outcome: 2,
        parent_session_id: 'parent/task',
      },
    });
    expect(
      UsageRecordRequestSchema.parse(JSON.parse(JSON.stringify(toUsageRecordWireBody(request))))
    ).toEqual(request);
    expect(UsageRecordRequestSchema.parse(validRequest()).metadata).toMatchObject({
      task_type: null,
      routing_outcome: null,
      parent_session_id: null,
    });
  });
  test('accepts a well-formed payload', () => {
    expect(UsageRecordRequestSchema.safeParse(validRequest()).success).toBe(true);
  });

  test.each([null, 'effort:high', 'thinking:enabled:le64k'])(
    'preserves reasoning_setting %s',
    reasoningSetting => {
      const request = validRequest();
      request.metadata.reasoning_setting = reasoningSetting;
      expect(UsageRecordRequestSchema.parse(request).metadata.reasoning_setting).toBe(
        reasoningSetting
      );
    }
  );

  test('defaults absent reasoning_setting from older gateway senders to null', () => {
    const request = validRequest();
    delete (request.metadata as Record<string, unknown>).reasoning_setting;
    expect(UsageRecordRequestSchema.parse(request).metadata.reasoning_setting).toBeNull();
  });

  // Required by packages/db/AGENTS.md "Timestamp boundaries": PostgreSQL
  // timestamptz text is not strict ISO 8601, and must never enter this contract.
  test.each([
    ['production-shaped PostgreSQL timestamptz', '2026-04-29 01:16:12.945+00'],
    ['PostgreSQL timestamptz without fractional seconds', '2026-04-29 01:16:12+00'],
    ['space-separated with no offset', '2026-04-29 01:16:12'],
  ])('rejects %s in core.created_at', (_label, timestamp) => {
    const request = validRequest();
    request.core.created_at = timestamp;
    expect(UsageRecordRequestSchema.safeParse(request).success).toBe(false);
  });

  test('rejects production-shaped PostgreSQL timestamptz in metadata.created_at', () => {
    const request = validRequest();
    request.metadata.created_at = '2026-04-29 01:16:12.945+00';
    expect(UsageRecordRequestSchema.safeParse(request).success).toBe(false);
  });

  // JSON.stringify drops undefined-valued keys, so a missing key must fail rather
  // than reach the INSERT as undefined.
  test.each(['http_x_forwarded_for', 'api_kind', 'finish_reason'])(
    'rejects metadata with %s absent rather than explicitly null',
    field => {
      const request = validRequest();
      delete (request.metadata as Record<string, unknown>)[field];
      expect(UsageRecordRequestSchema.safeParse(request).success).toBe(false);
    }
  );

  test('rejects a nullable core column that is absent', () => {
    const request = validRequest();
    delete (request.core as Record<string, unknown>).inference_provider;
    expect(UsageRecordRequestSchema.safeParse(request).success).toBe(false);
  });

  test.each([
    ['null', null, null, null, null],
    ['legacy strings', '🙂 hello', 'You are helpful', 12.5, 'anthropic/claude-opus-5'],
  ])(
    'accepts and strips the retired metadata keys from an older sender with %s',
    (_label, userPromptPrefix, systemPromptPrefix, abuseDelay, abuseDowngradedFrom) => {
      const request = {
        ...validRequest(),
        metadata: {
          ...validMetadata(),
          user_prompt_prefix: userPromptPrefix,
          system_prompt_prefix: systemPromptPrefix,
          abuse_delay: abuseDelay,
          abuse_downgraded_from: abuseDowngradedFrom,
        },
      };
      const parsed = UsageRecordRequestSchema.parse(request);
      expect(parsed.metadata).toEqual(UsageRecordRequestSchema.parse(validRequest()).metadata);
      for (const key of RETIRED_METADATA_KEYS) expect(parsed.metadata).not.toHaveProperty(key);
    }
  );

  test.each([
    [
      'null',
      null,
      ABUSE_CLASSIFICATION.NOT_CLASSIFIED,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      '<missing>',
    ],
    [
      'legacy values',
      -2500,
      ABUSE_CLASSIFICATION.LIKELY_ABUSE,
      52.37,
      4.89,
      true,
      'chatcmpl-upstream',
      12.5,
      2048,
      4096,
      'gen-upstream',
    ],
  ])(
    'accepts and strips the retired usage keys from an older sender with %s',
    (
      _label,
      cacheDiscount,
      abuseClassification,
      latitude,
      longitude,
      hasMiddleOutTransform,
      upstreamId,
      moderationLatency,
      systemPromptLength,
      maxTokens,
      messageId
    ) => {
      const request = {
        ...validRequest(),
        core: {
          ...validCore(),
          cache_discount: cacheDiscount,
          abuse_classification: abuseClassification,
        },
        metadata: {
          ...validMetadata(),
          http_x_vercel_ip_latitude: latitude,
          http_x_vercel_ip_longitude: longitude,
          has_middle_out_transform: hasMiddleOutTransform,
          upstream_id: upstreamId,
          moderation_latency: moderationLatency,
          system_prompt_length: systemPromptLength,
          max_tokens: maxTokens,
          message_id: messageId,
        },
      };
      const parsed = UsageRecordRequestSchema.parse(request);
      expect(parsed).toEqual(UsageRecordRequestSchema.parse(validRequest()));
      for (const key of RETIRED_CORE_KEYS) expect(parsed.core).not.toHaveProperty(key);
      for (const key of RETIRED_USAGE_METADATA_KEYS) {
        expect(parsed.metadata).not.toHaveProperty(key);
      }
    }
  );

  describe('toUsageRecordWireBody', () => {
    // The schema before the retirement: older receivers still require these keys.
    const PreRetirementRequestSchema = UsageRecordRequestSchema.extend({
      core: UsageRecordRequestSchema.shape.core.extend({
        cache_discount: z.number().int().safe().nullable(),
        abuse_classification: z.enum(ABUSE_CLASSIFICATION),
      }),
      metadata: UsageRecordRequestSchema.shape.metadata.extend({
        http_x_vercel_ip_latitude: z.number().nullable(),
        http_x_vercel_ip_longitude: z.number().nullable(),
        has_middle_out_transform: z.boolean().nullable(),
        upstream_id: z.string().nullable(),
        moderation_latency: z.number().nullable(),
        system_prompt_length: z.number().int().nullable(),
        max_tokens: z.number().int().nullable(),
        message_id: z.string(),
      }),
    });

    test('satisfies a receiver that still requires the retired keys', () => {
      const request = UsageRecordRequestSchema.parse(validRequest());
      const body = toUsageRecordWireBody(request);
      const parsed = PreRetirementRequestSchema.safeParse(JSON.parse(JSON.stringify(body)));
      expect(parsed.success).toBe(true);
      expect(body.core).toMatchObject({
        cache_discount: null,
        abuse_classification: ABUSE_CLASSIFICATION.NOT_CLASSIFIED,
      });
      expect(body.metadata).toMatchObject({
        http_x_vercel_ip_latitude: null,
        http_x_vercel_ip_longitude: null,
        has_middle_out_transform: null,
        upstream_id: null,
        moderation_latency: null,
        system_prompt_length: null,
        max_tokens: null,
        message_id: '<missing>',
      });
    });

    test('is still accepted by the current schema, without the retired keys', () => {
      const request = UsageRecordRequestSchema.parse(validRequest());
      const parsed = UsageRecordRequestSchema.parse(toUsageRecordWireBody(request));
      expect(parsed).toEqual(request);
    });

    test('a body without the helper fails the pre-retirement schema', () => {
      expect(PreRetirementRequestSchema.safeParse(validRequest()).success).toBe(false);
    });
  });

  test('rejects a non-integer cost', () => {
    const request = validRequest();
    request.core.cost = 12.5;
    expect(UsageRecordRequestSchema.safeParse(request).success).toBe(false);
  });

  test('rejects a cost beyond safe integer range', () => {
    const request = validRequest();
    request.core.cost = Number.MAX_SAFE_INTEGER + 2;
    expect(UsageRecordRequestSchema.safeParse(request).success).toBe(false);
  });

  test('accepts negative cost, which refunds rely on', () => {
    const request = validRequest();
    request.core.cost = -500;
    expect(UsageRecordRequestSchema.safeParse(request).success).toBe(true);
  });

  test('rejects a fractional market_cost', () => {
    const request = validRequest();
    (request.metadata as Record<string, unknown>).market_cost = 12.5;
    expect(UsageRecordRequestSchema.safeParse(request).success).toBe(false);
  });

  test('rejects a market_cost beyond safe integer range', () => {
    const request = validRequest();
    (request.metadata as Record<string, unknown>).market_cost = Number.MAX_SAFE_INTEGER + 2;
    expect(UsageRecordRequestSchema.safeParse(request).success).toBe(false);
  });

  test('rejects a fractional prior_microdollar_usage', () => {
    const request = validRequest();
    request.prior_microdollar_usage = 12.5;
    expect(UsageRecordRequestSchema.safeParse(request).success).toBe(false);
  });

  test('rejects a prior_microdollar_usage beyond safe integer range', () => {
    const request = validRequest();
    request.prior_microdollar_usage = Number.MAX_SAFE_INTEGER + 2;
    expect(UsageRecordRequestSchema.safeParse(request).success).toBe(false);
  });

  test('accepts System One usage for primary-region billing', () => {
    const request = validRequest();
    request.metadata.api_kind = 'systemone';
    expect(UsageRecordRequestSchema.parse(request).metadata.api_kind).toBe('systemone');
  });

  test('rejects an unknown api_kind', () => {
    const request = validRequest();
    request.metadata.api_kind = 'not_a_real_kind';
    expect(UsageRecordRequestSchema.safeParse(request).success).toBe(false);
  });

  test('survives a JSON round trip, which is how it travels', () => {
    const request = validRequest();
    const roundTripped: unknown = JSON.parse(JSON.stringify(request));
    expect(UsageRecordRequestSchema.safeParse(roundTripped).success).toBe(true);
  });

  // `organization_id` follows the `organizations.id` column contract: every
  // stored id passes, so a stored organization whose id is column-shaped but
  // not RFC-versioned must not be rejected here.
  test('accepts a column-shaped organization_id that is not an RFC UUID', () => {
    const request = validRequest();
    request.core.organization_id = '4f4f4f4f-4f4f-4f4f-4f4f-4f4f4f4f4f4f';
    expect(UsageRecordRequestSchema.safeParse(request).success).toBe(true);
  });

  test('rejects a string that is not an 8-4-4-4-12 GUID as organization_id', () => {
    const request = validRequest();
    request.core.organization_id = 'org-456';
    expect(UsageRecordRequestSchema.safeParse(request).success).toBe(false);
  });
});

describe('parseUsageRecordWireBody', () => {
  function expectFastPathParity(input: unknown) {
    const parsed = UsageRecordRequestSchema.parse(input);
    expect(parseUsageRecordWireBody(input)).toEqual(toUsageRecordWireBody(parsed));
  }

  function metadataWith(overrides: Record<string, unknown>) {
    return { ...validMetadata(), ...overrides };
  }

  test('matches the Zod wire body for canonical and fully populated records', () => {
    expect(parseUsageRecordWireBody(validRequest())).not.toBeNull();
    expectFastPathParity(validRequest());
    expectFastPathParity(JSON.parse(JSON.stringify(validRequest())));

    const fullMetadata = metadataWith({
      fresh_pick_mode: 2,
      routing_mode_setting: 3,
      routing_mode_source: 1,
      routing_mode_override: 2,
      fresh_pick_model: 'vendor/fresh',
      fresh_pick_variant: 'effort:high',
      routing_candidates: [
        {
          model: 'vendor/fresh',
          variant: null,
          accuracy: 0,
          avgCostUsd: 0,
          estimatedRequestCostUsd: null,
          extra: 'stripped',
        },
        {
          model: 'vendor/backup',
          variant: 'effort:low',
          accuracy: 1,
          avgCostUsd: 0.0002,
          estimatedRequestCostUsd: 0.0003,
        },
      ],
      routing_candidate_count: 12,
      task_type: 2,
      subtask_type: 4,
      context_complexity: 3,
      reasoning_complexity: 2,
      risk_level: 1,
      execution_mode: 4,
      routing_outcome: 3,
      classification_source: 2,
      switch_reason: 1,
      model_switched: false,
      requires_tools: true,
      picked_model: 'vendor/router-pick',
      picked_variant: 'effort:high',
      routing_table_version: 'v1',
      parent_session_id: 'parent/task',
      status_code: 200,
      latency: 1.5,
      generation_time: 2.5,
      is_byok: true,
      streamed: false,
      cancelled: true,
      has_tools: false,
      market_cost: 99,
      non_inference_cost: 7,
      is_free: true,
      client_request_id: 'req-1',
      reasoning_setting: 'thinking:enabled:le64k',
      inference_region: 'sfo1',
      system_prompt_kind: 'default',
    });
    const input = {
      core: {
        ...validCore(),
        cost: -500,
        organization_id: NON_RFC_GUID as KiloOrganizationId,
        provider: 'p',
        model: 'm',
        requested_model: 'r',
        has_error: true,
        inference_provider: 'i',
        project_id: 'proj',
      },
      metadata: fullMetadata,
      prior_microdollar_usage: 999999,
      posthog_distinct_id: 'synthetic-user',
    };
    expectFastPathParity(input);
    expect(parseUsageRecordWireBody(input)?.metadata.routing_candidates).toEqual([
      {
        model: 'vendor/fresh',
        variant: null,
        accuracy: 0,
        avgCostUsd: 0,
        estimatedRequestCostUsd: null,
      },
      {
        model: 'vendor/backup',
        variant: 'effort:low',
        accuracy: 1,
        avgCostUsd: 0.0002,
        estimatedRequestCostUsd: 0.0003,
      },
    ]);
  });

  test('defaults additive metadata fields only when absent or undefined and falls back for invalid types', () => {
    const additiveKeys = [
      'client_request_id',
      'reasoning_setting',
      'inference_region',
      'non_inference_cost',
      'system_prompt_kind',
    ] as const;
    const omitted = validRequest();
    for (const key of additiveKeys) {
      delete (omitted.metadata as Record<string, unknown>)[key];
    }
    const omittedFast = parseUsageRecordWireBody(omitted);
    expect(omittedFast).not.toBeNull();
    expectFastPathParity(omitted);
    for (const key of additiveKeys) expect(omittedFast?.metadata[key]).toBeNull();

    const explicitUndefined = validRequest();
    for (const key of additiveKeys) {
      (explicitUndefined.metadata as Record<string, unknown>)[key] = undefined;
    }
    const undefinedFast = parseUsageRecordWireBody(explicitUndefined);
    expect(undefinedFast).not.toBeNull();
    expectFastPathParity(explicitUndefined);
    for (const key of additiveKeys) expect(undefinedFast?.metadata[key]).toBeNull();

    const invalid = validRequest();
    (invalid.metadata as Record<string, unknown>).client_request_id = 123;
    expect(parseUsageRecordWireBody(invalid)).toBeNull();
    expect(UsageRecordRequestSchema.safeParse(invalid).success).toBe(false);

    const fractionalCost = validRequest();
    (fractionalCost.metadata as Record<string, unknown>).non_inference_cost = 7.5;
    expect(parseUsageRecordWireBody(fractionalCost)).toBeNull();
    expect(UsageRecordRequestSchema.safeParse(fractionalCost).success).toBe(false);
  });

  test('mirrors routing metadata catch semantics and candidate cleanup', () => {
    const malformed = {
      ...validRequest(),
      metadata: metadataWith({
        fresh_pick_mode: 99,
        routing_mode_setting: '3',
        fresh_pick_model: '',
        fresh_pick_variant: 'x'.repeat(200),
        routing_candidates: [{ model: '', variant: null, accuracy: 0.5, avgCostUsd: 1 }],
        routing_candidate_count: -1,
        task_type: 32767,
        subtask_type: 'future',
        risk_level: 2,
        model_switched: 'false',
        requires_tools: false,
      }),
    };
    expectFastPathParity(malformed);
    expect(parseUsageRecordWireBody(malformed)).not.toBeNull();

    const defaultedCandidates = {
      ...validRequest(),
      metadata: metadataWith({
        routing_candidates: [
          { model: 'vendor/fresh', accuracy: 0.5, avgCostUsd: 0.1, extra: true },
          {
            model: 'vendor/backup',
            variant: undefined,
            accuracy: 0,
            avgCostUsd: 0,
            estimatedRequestCostUsd: undefined,
          },
        ],
      }),
    };
    expectFastPathParity(defaultedCandidates);
    expect(parseUsageRecordWireBody(defaultedCandidates)?.metadata.routing_candidates).toEqual([
      {
        model: 'vendor/fresh',
        variant: null,
        accuracy: 0.5,
        avgCostUsd: 0.1,
        estimatedRequestCostUsd: null,
      },
      {
        model: 'vendor/backup',
        variant: null,
        accuracy: 0,
        avgCostUsd: 0,
        estimatedRequestCostUsd: null,
      },
    ]);

    const collapsing: Array<Array<Record<string, unknown>>> = [
      Array.from({ length: 11 }, (_, index) => ({
        model: `vendor/${index}`,
        accuracy: 0.5,
        avgCostUsd: 1,
      })),
      [
        { model: 'vendor/fresh', accuracy: 0.5, avgCostUsd: 1 },
        { model: 'vendor/invalid', accuracy: 2, avgCostUsd: 1 },
      ],
    ];
    for (const routing_candidates of collapsing) {
      const input = {
        ...validRequest(),
        metadata: metadataWith({ routing_candidates }),
      };
      expectFastPathParity(input);
      expect(parseUsageRecordWireBody(input)?.metadata.routing_candidates).toBeNull();
    }
  });

  test('strips unknown and retired keys while emitting the retired sentinels', () => {
    const input = {
      ...validRequest(),
      extra_root: true,
      core: {
        ...validCore(),
        cache_discount: -2500,
        abuse_classification: ABUSE_CLASSIFICATION.LIKELY_ABUSE,
        extra_core: 1,
      },
      metadata: metadataWith({
        user_prompt_prefix: 'hi',
        system_prompt_prefix: 'sys',
        abuse_delay: 12.5,
        abuse_downgraded_from: 'legacy',
        http_x_vercel_ip_latitude: 52.37,
        http_x_vercel_ip_longitude: 4.89,
        has_middle_out_transform: true,
        upstream_id: 'upstream',
        moderation_latency: 12.5,
        system_prompt_length: 2048,
        max_tokens: 4096,
        message_id: 'gen-upstream',
        extra_metadata: null,
      }),
    };
    const fast = parseUsageRecordWireBody(input);
    expectFastPathParity(input);
    expect(fast?.core).toMatchObject({
      cache_discount: null,
      abuse_classification: ABUSE_CLASSIFICATION.NOT_CLASSIFIED,
    });
    expect(fast?.metadata).toMatchObject({
      http_x_vercel_ip_latitude: null,
      http_x_vercel_ip_longitude: null,
      has_middle_out_transform: null,
      upstream_id: null,
      moderation_latency: null,
      system_prompt_length: null,
      max_tokens: null,
      message_id: '<missing>',
    });
    expect(fast).not.toHaveProperty('extra_root');
    expect(fast?.core).not.toHaveProperty('extra_core');
    expect(fast?.metadata).not.toHaveProperty('extra_metadata');
  });

  test('returns null for invalid records and valid formats outside the strict timestamp subset', () => {
    const invalidCases: Array<[string, unknown]> = [
      ['fractional cost', { ...validRequest(), core: { ...validCore(), cost: 1.5 } }],
      [
        'unsafe cost',
        { ...validRequest(), core: { ...validCore(), cost: Number.MAX_SAFE_INTEGER + 2 } },
      ],
      ['fractional prior usage', { ...validRequest(), prior_microdollar_usage: 1.5 }],
      ['invalid core id', { ...validRequest(), core: { ...validCore(), id: 'org-1' } }],
      [
        'invalid uuid variant',
        {
          ...validRequest(),
          core: { ...validCore(), id: INVALID_VARIANT_UUID },
        },
      ],
      [
        'invalid organization id',
        {
          ...validRequest(),
          core: { ...validCore(), organization_id: 'org-456' as KiloOrganizationId },
        },
      ],
      [
        'database timestamp',
        {
          ...validRequest(),
          core: { ...validCore(), created_at: '2026-04-29 01:16:12.945+00' },
        },
      ],
      [
        'invalid calendar day',
        {
          ...validRequest(),
          metadata: metadataWith({ created_at: '2023-02-29T00:00:00.000Z' }),
        },
      ],
      [
        'fractional status code',
        {
          ...validRequest(),
          metadata: metadataWith({ status_code: 1.5 }),
        },
      ],
      ['unknown api kind', { ...validRequest(), metadata: metadataWith({ api_kind: 'unknown' }) }],
      [
        'missing required metadata field',
        (() => {
          const request = validRequest();
          delete (request.metadata as Record<string, unknown>).finish_reason;
          return request;
        })(),
      ],
      [
        'invalid bouncer event',
        { ...validRequest(), bouncer_usage_event: { request_id: '', payload: {} } },
      ],
    ];
    for (const [_label, input] of invalidCases) {
      expect(parseUsageRecordWireBody(input)).toBeNull();
      expect(UsageRecordRequestSchema.safeParse(input).success).toBe(false);
    }

    for (const timestamp of ['2026-08-05T10:11:12Z', '2026-08-05T10:11:12.9451Z']) {
      const alternate = {
        ...validRequest(),
        core: { ...validCore(), created_at: timestamp },
      };
      expect(UsageRecordRequestSchema.safeParse(alternate).success).toBe(true);
      expect(parseUsageRecordWireBody(alternate)).toBeNull();
    }
  });

  test('validates leap-year calendar days in the timestamp fast path', () => {
    for (const timestamp of ['2024-02-29T10:11:12.945Z', '2000-02-29T10:11:12.945Z']) {
      const input = {
        ...validRequest(),
        core: { ...validCore(), created_at: timestamp },
      };
      expect(parseUsageRecordWireBody(input)).not.toBeNull();
      expectFastPathParity(input);
    }
    for (const timestamp of ['2023-02-29T10:11:12.945Z', '1900-02-29T10:11:12.945Z']) {
      const input = {
        ...validRequest(),
        core: { ...validCore(), created_at: timestamp },
      };
      expect(parseUsageRecordWireBody(input)).toBeNull();
      expect(UsageRecordRequestSchema.safeParse(input).success).toBe(false);
    }
  });

  test('uses own required fields and falls back for inherited prototype properties', () => {
    expect(parseUsageRecordWireBody(Object.create(validRequest()))).toBeNull();

    const coreWithInheritedId = Object.assign(Object.create({ id: validCore().id }), validCore());
    delete (coreWithInheritedId as Record<string, unknown>).id;
    expect(parseUsageRecordWireBody({ ...validRequest(), core: coreWithInheritedId })).toBeNull();

    const metadataWithInheritedId = Object.assign(
      Object.create({ id: validMetadata().id }),
      validMetadata()
    );
    delete (metadataWithInheritedId as Record<string, unknown>).id;
    expect(
      parseUsageRecordWireBody({ ...validRequest(), metadata: metadataWithInheritedId })
    ).toBeNull();
  });

  test('keeps bouncer_usage_event null and omitted distinct and falls back for non-null events', () => {
    expect(parseUsageRecordWireBody(validRequest())).not.toHaveProperty('bouncer_usage_event');

    const withNull = { ...validRequest(), bouncer_usage_event: null };
    const fastNull = parseUsageRecordWireBody(withNull);
    expect(fastNull).toEqual(toUsageRecordWireBody(UsageRecordRequestSchema.parse(withNull)));
    expect(fastNull).toHaveProperty('bouncer_usage_event', null);

    const withEvent = {
      ...validRequest(),
      bouncer_usage_event: { request_id: 'synthetic', payload: { nested: 0 } },
    };
    expect(parseUsageRecordWireBody(withEvent)).toBeNull();
    expect(UsageRecordRequestSchema.safeParse(withEvent).success).toBe(true);
  });
});

function validResponse() {
  return {
    status: 'recorded',
    result: {
      usageId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
      // A DB read-back shape stays a plain string: see packages/db/AGENTS.md
      // "Timestamp boundaries".
      createdAt: '2026-08-05T10:11:12.945Z',
      newMicrodollarsUsed: 42,
    },
  };
}

describe('UsageRecordResponseSchema', () => {
  test('accepts a recorded writer reply', () => {
    expect(UsageRecordResponseSchema.parse(validResponse())).toEqual(validResponse());
  });

  test('accepts a not_recorded reply with a null result', () => {
    expect(UsageRecordResponseSchema.parse({ status: 'not_recorded', result: null })).toEqual({
      status: 'not_recorded',
      result: null,
    });
  });

  test('rejects a recorded reply with a null result', () => {
    expect(UsageRecordResponseSchema.safeParse({ status: 'recorded', result: null }).success).toBe(
      false
    );
  });

  test('rejects a duplicate reply with a null result', () => {
    expect(UsageRecordResponseSchema.safeParse({ status: 'duplicate', result: null }).success).toBe(
      false
    );
  });

  test('rejects a not_recorded reply that carries a result', () => {
    expect(
      UsageRecordResponseSchema.safeParse({
        status: 'not_recorded',
        result: validResponse().result,
      }).success
    ).toBe(false);
  });

  test('rejects a non-UUID usageId in the result', () => {
    const response = validResponse();
    response.result.usageId = 'usage-1';
    expect(UsageRecordResponseSchema.safeParse(response).success).toBe(false);
  });

  test('accepts a DB-shaped createdAt string', () => {
    const response = validResponse();
    response.result.createdAt = '2026-04-29 01:16:12.945+00';
    expect(UsageRecordResponseSchema.safeParse(response).success).toBe(true);
  });
});

describe('usage-write wire contract', () => {
  test('pins the primary LLM usage-write path', () => {
    expect(LLM_USAGE_WRITE_PATH).toBe('/api/internal/usage/record');
  });

  test('pins the usage-write class-limit header and value', () => {
    expect(USAGE_CLASS_LIMIT_HEADER).toBe('x-usage-class-limit');
    expect(USAGE_CLASS_LIMIT_NON_LLM).toBe('non_llm');
  });

  test('pins the usage-write source header and values', () => {
    expect(USAGE_WRITE_SOURCE_HEADER).toBe('x-usage-write-source');
    expect(USAGE_WRITE_SOURCES).toEqual({ QUEUE: 'queue', REGION_HANDOFF: 'region_handoff' });
  });

  test('telemetry reuses the canonical route, source, and class literals', () => {
    expect(USAGE_WRITER_TELEMETRY.route).toBe(LLM_USAGE_WRITE_PATH);
    expect(USAGE_WRITER_TELEMETRY.writerCaller.queue).toBe(USAGE_WRITE_SOURCES.QUEUE);
    expect(USAGE_WRITER_TELEMETRY.writerClass).toEqual({
      queue: 'queue',
      nonLlm: USAGE_CLASS_LIMIT_NON_LLM,
    });
  });

  test('isUsageWriteSource accepts only the known wire values', () => {
    expect(isUsageWriteSource('queue')).toBe(true);
    expect(isUsageWriteSource('region_handoff')).toBe(true);
    expect(isUsageWriteSource(null)).toBe(false);
    expect(isUsageWriteSource(undefined)).toBe(false);
    expect(isUsageWriteSource('')).toBe(false);
    expect(isUsageWriteSource('unknown')).toBe(false);
    expect(isUsageWriteSource('QUEUE')).toBe(false);
  });
});

describe('gateway header limits', () => {
  test('re-exports the canonical auto-routing header value cap', () => {
    expect(GATEWAY_HEADER_VALUE_MAX_LENGTH).toBe(AUTO_ROUTING_HEADER_VALUE_MAX_LENGTH);
  });
});
