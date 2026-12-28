import { describe, expect, test } from '@jest/globals';
import {
  ByokUnservableReasonSchema,
  RouteFailoverAttemptSchema,
  RoutingDecisionByokCandidateSchema,
  RoutingDecisionResultSchema,
  RoutingDecisionStepSchema,
} from '@kilocode/web-shared/lib/ai-gateway/providers/routing-decision-schemas';
import { parseRoutingDetails, requestNotSentReason } from './routing-details';

const productionRecord = `{"schema_version":1,"usage_id":"00000000-0000-4000-8000-000000000001","created_at":"2026-11-04T13:32:13.604Z","requested_model":"anthropic/claude-haiku-4.5","api_kind":"chat_completions","owner_type":"organization","steps":[{"step":"custom-llm","outcome":"skipped","reason":"no-match"},{"step":"direct-byok-model","outcome":"skipped","reason":"no-match"},{"step":"byok-key","outcome":"skipped","reason":"no-candidates"},{"step":"kilo","outcome":"selected","gateway":"vercel","bounded_spending":false,"organization_disabled_vercel_ai_gateway":false,"kilo_ignored_providers":[]}],"byok_candidates":[],"result":{"kind":"provider","route":"kilo","provider_type":"vercel","byok_provider_ids":[],"payer":"kilo","is_free":false},"vercel":{"metadata":{"anthropic":{"usage":{"input_tokens":9}},"gateway":{"routing":{"originalModelId":"anthropic/claude-haiku-4.5","resolvedProvider":"bedrock","fallbacksAvailable":["vertexAnthropic"],"planningReasoning":"BYOK credentials available for: bedrock, vertexAnthropic. System credentials planned for: bedrock, vertexAnthropic. Total execution order: bedrock(BYOK) → vertexAnthropic(BYOK) → bedrock(system) → vertexAnthropic(system)","canonicalSlug":"anthropic/claude-haiku-4.5","finalProvider":"bedrock","modelAttemptCount":1,"modelAttempts":[{"canonicalSlug":"anthropic/claude-haiku-4.5","success":true,"providerAttemptCount":1,"providerAttempts":[{"provider":"bedrock","credentialType":"byok","success":true,"startTime":1793799527929,"endTime":1793799528567,"providerRequestId":"04e8455b","statusCode":200,"inferenceEndpoint":{"slug":"eu-central-1","scope":"specific","geoRegion":"eu","providerRegion":"eu-central-1"}}]}],"totalProviderAttemptCount":1,"affinity":{"outcome":"skipped_below_min_prefix"},"clientSessionId":"secret-session","clientSessionIdSource":"fingerprint"},"cost":"0","marketCost":"0.0000979","generationId":"gen_01M6KCH7EPQKNJCFMF37V2P1KN"}}},"enkrypt":{"settings":{"status":"ready","scan_tool_results":true,"detectors":[{"detector":"injection_attack","action":"block"},{"detector":"pii","action":"log","pii_groups":["api_key","credentials"]}]},"verdict":"block","unavailable_reason":null,"added_latency_ms":191,"scans":[{"scan":"blocking","part":"conversation","detectors_enabled":["injection_attack"],"detectors_blocking":["injection_attack"],"verdict_cache":"miss","total_characters":148,"total_segments":1,"cached_characters":0,"cached_segments":0,"omitted_attachments":0,"scanned_characters":148,"decision":"blocked","error":null,"detectors_fired":["injection_attack"],"attempts":1,"credits_cost":2,"latency_ms":197,"verdict_cache_write":"skipped","chunks":1}]}}`;

const expectedSteps = [
  { step: 'custom-llm', outcome: 'skipped', reason: 'no-match' },
  { step: 'direct-byok-model', outcome: 'skipped', reason: 'no-match' },
  { step: 'byok-key', outcome: 'skipped', reason: 'no-candidates' },
  {
    step: 'kilo',
    outcome: 'selected',
    gateway: 'vercel',
    bounded_spending: false,
    kilo_ignored_providers: [],
  },
];

const expectedResult = {
  kind: 'provider',
  route: 'kilo',
  provider_type: 'vercel',
  byok_provider_ids: [],
  payer: 'kilo',
  is_free: false,
};

const expectedEnkrypt = {
  settings: {
    status: 'ready',
    detectors: [
      { detector: 'injection_attack', action: 'block' },
      { detector: 'pii', action: 'log', pii_groups: ['api_key', 'credentials'] },
    ],
  },
  verdict: 'block',
  unavailable_reason: null,
  added_latency_ms: 191,
  scans: [
    {
      scan: 'blocking',
      part: 'conversation',
      detectors_enabled: ['injection_attack'],
      detectors_blocking: ['injection_attack'],
      verdict_cache: 'miss',
      total_characters: 148,
      total_segments: 1,
      cached_characters: 0,
      cached_segments: 0,
      omitted_attachments: 0,
      scanned_characters: 148,
      decision: 'blocked',
      error: null,
      detectors_fired: ['injection_attack'],
      attempts: 1,
      credits_cost: 2,
      latency_ms: 197,
      verdict_cache_write: 'skipped',
      chunks: 1,
    },
  ],
};

describe('parseRoutingDetails', () => {
  test('discards arbitrary provider text in the final error code without losing the route', () => {
    const details = parseRoutingDetails(
      JSON.stringify({
        upstream_error_code: 'Provider message with request content',
        result: expectedResult,
      })
    );
    expect(details?.upstream_error_code).toBeUndefined();
    expect(details?.result).toEqual(expectedResult);
  });

  test('summarizes a production record', () => {
    expect(parseRoutingDetails(productionRecord)).toEqual({
      requested_model: 'anthropic/claude-haiku-4.5',
      api_kind: 'chat_completions',
      owner_type: 'organization',
      steps: expectedSteps,
      byok_candidates: [],
      result: expectedResult,
      enkrypt: expectedEnkrypt,
      enkrypt_output: null,
      byok_failover_attempts: [],
    });
  });

  test('keeps an Enkrypt report whose scan failed open', () => {
    const record = JSON.parse(productionRecord) as Record<string, unknown>;
    const failedOpen = {
      ...expectedEnkrypt,
      verdict: 'fail_open',
      scans: [
        {
          ...expectedEnkrypt.scans[0],
          decision: 'error_fail_open',
          error: 'http_503',
          detectors_fired: [],
          credits_cost: null,
        },
      ],
    };

    const parsed = parseRoutingDetails(JSON.stringify({ ...record, enkrypt: failedOpen }));

    expect(parsed?.enkrypt).toEqual(failedOpen);
  });

  test('drops an Enkrypt report from before scans were split into parts', () => {
    const record = JSON.parse(productionRecord) as Record<string, unknown>;
    const scan: Record<string, unknown> = { ...expectedEnkrypt.scans[0] };
    delete scan.part;
    delete scan.omitted_attachments;

    const parsed = parseRoutingDetails(
      JSON.stringify({ ...record, enkrypt: { ...expectedEnkrypt, scans: [scan] } })
    );

    expect(parsed?.enkrypt).toBeNull();
    expect(parsed?.result).toEqual(expectedResult);
  });

  test('drops a system or conversation scan from before scans were chunked and keeps the rest', () => {
    const record = JSON.parse(productionRecord) as Record<string, unknown>;
    const scan: Record<string, unknown> = { ...expectedEnkrypt.scans[0] };
    delete scan.chunks;

    const parsed = parseRoutingDetails(
      JSON.stringify({ ...record, enkrypt: { ...expectedEnkrypt, scans: [scan] } })
    );

    expect(parsed?.enkrypt).toBeNull();
    expect(parsed?.requested_model).toBe('anthropic/claude-haiku-4.5');
    expect(parsed?.api_kind).toBe('chat_completions');
    expect(parsed?.owner_type).toBe('organization');
    expect(parsed?.steps).toEqual(expectedSteps);
    expect(parsed?.byok_candidates).toEqual([]);
    expect(parsed?.result).toEqual(expectedResult);
  });

  test('returns a chunked system or conversation scan with its chunk count', () => {
    const chunkedScans = [
      { ...expectedEnkrypt.scans[0], part: 'system', total_characters: 40_000, chunks: 3 },
      {
        ...expectedEnkrypt.scans[0],
        part: 'conversation',
        total_characters: 9_000,
        cached_characters: 9_000,
        scanned_characters: 0,
        verdict_cache: 'hit',
        chunks: 0,
      },
    ];
    const record = JSON.parse(productionRecord) as Record<string, unknown>;

    const parsed = parseRoutingDetails(
      JSON.stringify({ ...record, enkrypt: { ...expectedEnkrypt, scans: chunkedScans } })
    );

    expect(parsed?.enkrypt?.scans).toEqual(chunkedScans);
  });

  test('returns an aggregated tools scan with its flagged tools and round-trips it', () => {
    const toolsScan = {
      scan: 'blocking',
      part: 'tools',
      detectors_enabled: ['injection_attack'],
      detectors_blocking: ['injection_attack'],
      verdict_cache: 'hit',
      total_characters: 320,
      cached_characters: 120,
      scanned_characters: 200,
      decision: 'blocked',
      error: null,
      detectors_fired: ['injection_attack'],
      attempts: 1,
      credits_cost: 2,
      latency_ms: 85,
      verdict_cache_write: 'written',
      tools_total: 3,
      tools_cached: 1,
      tools_scanned: 2,
      tools_flagged: 1,
      flagged_tools: [
        { kind: 'tool', name: 'read', detectors_fired: ['injection_attack'], error: null },
      ],
    };
    const record = JSON.parse(productionRecord) as Record<string, unknown>;
    const body = JSON.stringify({
      ...record,
      enkrypt: { ...expectedEnkrypt, scans: [toolsScan] },
    });

    const parsed = parseRoutingDetails(body);

    expect(parsed?.enkrypt?.scans).toEqual([toolsScan]);
    expect(parsed?.enkrypt?.verdict).toBe('block');
    expect(parseRoutingDetails(JSON.stringify(parsed))).toEqual(parsed);
  });

  test('drops a tools scan in the per-part shape from before tools were aggregated', () => {
    const record = JSON.parse(productionRecord) as Record<string, unknown>;
    const scan = {
      ...expectedEnkrypt.scans[0],
      part: 'tools',
      total_characters: 320,
      total_segments: 3,
      cached_characters: 120,
      cached_segments: 1,
      omitted_attachments: 0,
      scanned_characters: 200,
    };

    const parsed = parseRoutingDetails(
      JSON.stringify({ ...record, enkrypt: { ...expectedEnkrypt, scans: [scan] } })
    );

    expect(parsed?.enkrypt).toBeNull();
    expect(parsed?.result).toEqual(expectedResult);
  });

  test('strips provider response and client session identifiers from the output', () => {
    const serialized = JSON.stringify(parseRoutingDetails(productionRecord));

    for (const privateValue of [
      'secret-session',
      'clientSessionId',
      'providerRequestId',
      '04e8455b',
      'marketCost',
      '0.0000979',
      'planningReasoning',
      'BYOK credentials available',
      'usage_id',
      '00000000-0000-4000-8000-000000000001',
    ]) {
      expect(serialized).not.toContain(privateValue);
    }
    expect(parseRoutingDetails(productionRecord)).not.toHaveProperty('vercel');
  });

  test('parses an older record without newer fields as null for absent parts', () => {
    const olderRecord = JSON.stringify({
      schema_version: 1,
      requested_model: 'openai/gpt-4o-mini',
      api_kind: 'chat_completions',
      owner_type: 'personal',
      steps: [
        {
          step: 'kilo',
          outcome: 'selected',
          gateway: 'openrouter',
          bounded_spending: false,
          kilo_ignored_providers: [],
        },
      ],
      byok_candidates: [],
      result: {
        kind: 'provider',
        route: 'kilo',
        provider_type: 'openrouter',
        byok_provider_ids: [],
        payer: 'kilo',
        is_free: false,
      },
    });

    expect(parseRoutingDetails(olderRecord)).toEqual({
      requested_model: 'openai/gpt-4o-mini',
      api_kind: 'chat_completions',
      owner_type: 'personal',
      steps: [
        {
          step: 'kilo',
          outcome: 'selected',
          gateway: 'openrouter',
          bounded_spending: false,
          kilo_ignored_providers: [],
        },
      ],
      byok_candidates: [],
      result: {
        kind: 'provider',
        route: 'kilo',
        provider_type: 'openrouter',
        byok_provider_ids: [],
        payer: 'kilo',
        is_free: false,
      },
      enkrypt: null,
      enkrypt_output: null,
      byok_failover_attempts: [],
    });
  });

  test('drops malformed steps and keeps the valid ones', () => {
    const body = JSON.stringify({
      requested_model: 'anthropic/claude-haiku-4.5',
      steps: [
        { outcome: 'selected' },
        42,
        null,
        { step: 'kilo', outcome: 'selected', gateway: 'vercel' },
      ],
      byok_candidates: [],
      result: { kind: 'provider', route: 'kilo' },
    });

    expect(parseRoutingDetails(body)).toMatchObject({
      requested_model: 'anthropic/claude-haiku-4.5',
      steps: [{ step: 'kilo', outcome: 'selected', gateway: 'vercel' }],
    });
  });

  test('drops malformed BYOK candidates and keeps the valid ones', () => {
    const body = JSON.stringify({
      steps: [],
      byok_candidates: [
        { route: 'byok', outcome: 'considered' },
        'bedrock',
        { route: 'byok', provider_id: 'bedrock', outcome: 'considered', priority: 1 },
      ],
      result: { kind: 'provider', route: 'kilo' },
    });

    expect(parseRoutingDetails(body)?.byok_candidates).toEqual([
      { route: 'byok', provider_id: 'bedrock', outcome: 'considered', priority: 1 },
    ]);
  });

  test('drops an unreadable optional field but keeps the step', () => {
    const body = JSON.stringify({
      steps: [{ step: 'kilo', outcome: 7, gateway: 'vercel' }],
      byok_candidates: [],
      result: { kind: 'provider', route: 'kilo' },
    });

    expect(parseRoutingDetails(body)?.steps).toEqual([{ step: 'kilo', gateway: 'vercel' }]);
  });

  test('returns a null enkrypt report when it is malformed and keeps the rest', () => {
    const body = JSON.stringify({
      requested_model: 'anthropic/claude-haiku-4.5',
      steps: [{ step: 'kilo', outcome: 'selected' }],
      byok_candidates: [],
      result: { kind: 'provider', route: 'kilo' },
      vercel: {
        metadata: {
          gateway: { routing: { finalProvider: 'bedrock' }, generationId: 'gen_1' },
        },
      },
      enkrypt: { settings: null, verdict: 'maybe', added_latency_ms: null, scans: [] },
    });

    expect(parseRoutingDetails(body)).toEqual({
      requested_model: 'anthropic/claude-haiku-4.5',
      api_kind: null,
      owner_type: null,
      steps: [{ step: 'kilo', outcome: 'selected' }],
      byok_candidates: [],
      result: { kind: 'provider', route: 'kilo' },
      enkrypt: null,
      enkrypt_output: null,
      byok_failover_attempts: [],
    });
  });

  test('returns the Enkrypt output guardrail report and drops a malformed one', () => {
    const outputReport = {
      settings: {
        status: 'ready',
        detectors: [{ detector: 'toxicity', action: 'block' }],
      },
      held_back: true,
      held_bytes: 2048,
      held_ms: 1200,
      upstream_read_failed: false,
      output_characters: 512,
      not_scanned_reason: null,
      verdict: 'allow',
      unavailable_reason: null,
      added_latency_ms: 140,
      scans: [
        {
          scan: 'blocking',
          part: 'response',
          detectors_enabled: ['toxicity'],
          detectors_blocking: ['toxicity'],
          verdict_cache: 'off',
          total_characters: 512,
          total_segments: 1,
          cached_characters: 0,
          cached_segments: 0,
          omitted_attachments: 0,
          scanned_characters: 512,
          decision: 'allowed',
          error: null,
          detectors_fired: [],
          attempts: 1,
          credits_cost: 1,
          latency_ms: 140,
        },
      ],
    };
    const record = JSON.parse(productionRecord) as Record<string, unknown>;

    expect(
      parseRoutingDetails(JSON.stringify({ ...record, enkrypt_output: outputReport }))
        ?.enkrypt_output
    ).toEqual(outputReport);
    const malformed = parseRoutingDetails(
      JSON.stringify({ ...record, enkrypt_output: { ...outputReport, verdict: 'maybe' } })
    );
    expect(malformed?.enkrypt_output).toBeNull();
    expect(malformed?.enkrypt).toEqual(expectedEnkrypt);
  });

  test('returns the route failover attempts in order', () => {
    const attempts = [
      {
        provider_type: 'vercel',
        byok_provider_ids: ['openai'],
        status: 429,
        error_code: 'insufficient_quota',
        duration_ms: 1_204,
        outcome: 'failed-over',
      },
      {
        provider_type: 'openrouter',
        byok_provider_ids: ['openrouter'],
        status: 200,
        duration_ms: 846,
        outcome: 'served',
      },
    ];
    const record = JSON.parse(productionRecord) as Record<string, unknown>;

    expect(
      parseRoutingDetails(JSON.stringify({ ...record, byok_failover_attempts: attempts }))
        ?.byok_failover_attempts
    ).toEqual(attempts);
  });

  test('drops malformed route failover attempts and unreadable optional fields', () => {
    const body = JSON.stringify({
      steps: [],
      byok_candidates: [],
      byok_failover_attempts: [
        null,
        'openai',
        { provider_type: 'vercel', byok_provider_ids: ['openai'], status: 429 },
        { provider_type: 'vercel', byok_provider_ids: ['openai'], status: 429, outcome: 7 },
        {
          provider_type: 42,
          byok_provider_ids: 'anthropic',
          status: '503',
          error_code: { code: 'upstream_disconnect' },
          duration_ms: 'slow',
          outcome: 'failed-over',
          message: 'leaked upstream message',
        },
        { outcome: 'failed', status: 502 },
      ],
    });

    const parsed = parseRoutingDetails(body);
    expect(parsed?.byok_failover_attempts).toEqual([
      { byok_provider_ids: [], outcome: 'failed-over' },
      { byok_provider_ids: [], outcome: 'failed', status: 502 },
    ]);
    expect(JSON.stringify(parsed)).not.toContain('leaked upstream message');
  });

  test.each([
    { name: 'missing', value: undefined },
    { name: 'null', value: null },
    { name: 'not an array', value: { outcome: 'served' } },
  ])('returns no route failover attempts when the field is $name', ({ value }) => {
    const record = JSON.parse(productionRecord) as Record<string, unknown>;

    expect(
      parseRoutingDetails(JSON.stringify({ ...record, byok_failover_attempts: value }))
        ?.byok_failover_attempts
    ).toEqual([]);
  });

  test.each(['', 'not json', '{"steps":', '[]', '"x"', 'null', '42', 'true'])(
    'returns null for a body that is not a JSON object: %j',
    body => {
      expect(parseRoutingDetails(body)).toBeNull();
    }
  );

  test('returns a null result when the result is missing', () => {
    const parsed = parseRoutingDetails(
      JSON.stringify({
        requested_model: 'anthropic/claude-haiku-4.5',
        steps: [],
        byok_candidates: [],
      })
    );

    expect(parsed).not.toBeNull();
    expect(parsed?.result).toBeNull();
    expect(parsed?.steps).toEqual([]);
  });

  test('returns a null result when the result is malformed', () => {
    const parsed = parseRoutingDetails(
      JSON.stringify({ steps: [], byok_candidates: [], result: 'provider' })
    );

    expect(parsed?.result).toBeNull();
  });
});

describe('requestNotSentReason', () => {
  test('reads a request the Enkrypt input guardrail blocked as not sent', () => {
    const routing = parseRoutingDetails(productionRecord);

    expect(routing && requestNotSentReason(routing)).toBe('enkrypt-block');
  });

  test.each([
    ['block', 191, 'enkrypt-block'],
    ['unavailable', 5_000, 'enkrypt-unavailable'],
    ['fail_open', 5_000, null],
    ['allow', 191, null],
    ['skip', 0, null],
    ['allow', null, 'rejected-before-guardrail'],
    ['block', null, 'rejected-before-guardrail'],
    ['skip', null, 'rejected-before-guardrail'],
  ] as const)('reads verdict %s after waiting %p ms as %p', (verdict, addedLatencyMs, reason) => {
    const enkrypt = parseRoutingDetails(productionRecord)?.enkrypt;
    if (!enkrypt) throw new Error('expected the production record to hold an Enkrypt report');

    expect(
      requestNotSentReason({
        enkrypt: { ...enkrypt, verdict, added_latency_ms: addedLatencyMs },
      })
    ).toBe(reason);
  });

  test('treats a request without the input guardrail as sent', () => {
    expect(requestNotSentReason({ enkrypt: null })).toBeNull();
  });
});

describe('parseRoutingDetails for a partner', () => {
  const record = (steps: unknown[]) =>
    JSON.stringify({
      schema_version: 1,
      usage_id: '00000000-0000-4000-8000-000000000001',
      created_at: '2026-11-04T13:32:13.604Z',
      requested_model: 'moonshotai/kimi-k2.6',
      api_kind: 'chat_completions',
      owner_type: 'user',
      steps,
      byok_candidates: [],
      result: {
        kind: 'provider',
        route: 'kilo',
        provider_type: 'partner',
        byok_provider_ids: [],
        payer: 'kilo',
        is_free: false,
      },
    });

  test('keeps the partner fields on the kilo and partner steps', () => {
    const steps = [
      {
        step: 'partner',
        outcome: 'skipped',
        partner_inference_provider: 'acme-ai',
        reason: 'provider-settings',
      },
      {
        step: 'kilo',
        outcome: 'selected',
        gateway: 'vercel',
        bounded_spending: false,
        kilo_ignored_providers: [],
        partner_inference_provider: 'acme-ai',
      },
    ];

    expect(parseRoutingDetails(record(steps))?.steps).toEqual(steps);
    expect(parseRoutingDetails(record(steps))?.result).toMatchObject({ provider_type: 'partner' });
  });
});

describe('parseRoutingDetails for the Kilo credits fallback', () => {
  const fallbackRecord = (fields: Record<string, unknown>) =>
    JSON.stringify({
      schema_version: 1,
      usage_id: '00000000-0000-4000-8000-000000000001',
      created_at: '2026-11-04T13:32:13.604Z',
      requested_model: 'openai/gpt-5.2',
      api_kind: 'responses',
      owner_type: 'organization',
      steps: [],
      byok_candidates: [],
      result: { kind: 'provider', route: 'kilo' },
      ...fields,
    });

  test('reads an older record without the setting, reasons, or attempt flag', () => {
    const parsed = parseRoutingDetails(
      fallbackRecord({
        steps: [{ step: 'kilo', outcome: 'selected', gateway: 'vercel' }],
        byok_failover_attempts: [
          { provider_type: 'vercel', byok_provider_ids: ['openai'], outcome: 'served' },
        ],
      })
    );

    expect(parsed?.byok_kilo_credits_fallback).toBeUndefined();
    expect(parsed?.steps[0]).not.toHaveProperty('reasons');
    expect(parsed?.byok_failover_attempts[0]?.kilo_credits_fallback).toBeUndefined();
  });

  test('keeps the setting as applied', () => {
    expect(
      parseRoutingDetails(fallbackRecord({ byok_kilo_credits_fallback: true }))
        ?.byok_kilo_credits_fallback
    ).toBe(true);
    expect(
      parseRoutingDetails(fallbackRecord({ byok_kilo_credits_fallback: false }))
        ?.byok_kilo_credits_fallback
    ).toBe(false);
    expect(
      parseRoutingDetails(fallbackRecord({ byok_kilo_credits_fallback: 'yes' }))
        ?.byok_kilo_credits_fallback
    ).toBeUndefined();
  });

  test.each(['setting', 'auto-model'])('keeps the %s source of the setting', source => {
    expect(
      parseRoutingDetails(
        fallbackRecord({
          byok_kilo_credits_fallback: true,
          byok_kilo_credits_fallback_source: source,
        })
      )?.byok_kilo_credits_fallback_source
    ).toBe(source);
  });

  test('reads a record without the source, or with an unreadable one, as having none', () => {
    expect(
      parseRoutingDetails(fallbackRecord({ byok_kilo_credits_fallback: true }))
        ?.byok_kilo_credits_fallback_source
    ).toBeUndefined();
    expect(
      parseRoutingDetails(fallbackRecord({ byok_kilo_credits_fallback_source: 7 }))
        ?.byok_kilo_credits_fallback_source
    ).toBeUndefined();
  });

  test.each(['fell-back', 'refused'])('keeps the reasons of a %s step', outcome => {
    const reasons = [
      { route: 'byok-key', provider_id: 'anthropic', reason: 'unreadable-credential' },
      { route: 'chatgpt', reason: 'refresh-failed' },
      { route: 'claude-billing', reason: 'unavailable' },
    ];
    const step = { step: 'kilo-credits-fallback', outcome, reasons };

    expect(parseRoutingDetails(fallbackRecord({ steps: [step] }))?.steps).toEqual([step]);
  });

  test('reads an unsupported ChatGPT API kind on the routing step and fallback reason', () => {
    const steps = [
      { step: 'chatgpt', outcome: 'skipped', reason: 'unsupported-api-kind' },
      {
        step: 'kilo-credits-fallback',
        outcome: 'fell-back',
        reasons: [{ route: 'chatgpt', reason: 'unsupported-api-kind' }],
      },
    ];

    expect(
      parseRoutingDetails(fallbackRecord({ api_kind: 'chat_completions', steps }))
    ).toMatchObject({ api_kind: 'chat_completions', steps });
  });

  test('drops malformed reasons and keeps the valid ones', () => {
    const parsed = parseRoutingDetails(
      fallbackRecord({
        steps: [
          {
            step: 'kilo-credits-fallback',
            outcome: 'fell-back',
            reasons: [null, 'disabled', { route: 'chatgpt' }, { route: 'chatgpt', reason: 'x' }],
          },
          { step: 'kilo-credits-fallback', outcome: 'refused', reasons: 'disabled' },
        ],
      })
    );

    expect(parsed?.steps).toEqual([
      {
        step: 'kilo-credits-fallback',
        outcome: 'fell-back',
        reasons: [{ route: 'chatgpt', reason: 'x' }],
      },
      { step: 'kilo-credits-fallback', outcome: 'refused', reasons: [] },
    ]);
  });

  test('keeps the result kind of a refused request', () => {
    expect(
      parseRoutingDetails(
        fallbackRecord({ result: { kind: 'byok-kilo-credits-fallback-refused' } })
      )?.result
    ).toEqual({ kind: 'byok-kilo-credits-fallback-refused' });
  });

  test('keeps the flag of an attempt that ran on Kilo credits and drops an unreadable one', () => {
    const parsed = parseRoutingDetails(
      fallbackRecord({
        byok_failover_attempts: [
          { provider_type: 'vercel', byok_provider_ids: ['openai'], outcome: 'failed-over' },
          {
            provider_type: 'openrouter',
            byok_provider_ids: [],
            outcome: 'served',
            kilo_credits_fallback: true,
          },
          {
            provider_type: 'openrouter',
            byok_provider_ids: [],
            outcome: 'failed',
            kilo_credits_fallback: 'yes',
          },
        ],
      })
    );

    expect(parsed?.byok_failover_attempts.map(attempt => attempt.kilo_credits_fallback)).toEqual([
      undefined,
      true,
      undefined,
    ]);
  });
});

type SchemaDef = {
  type: string;
  shape?: Record<string, unknown>;
  options?: readonly Schema[];
  innerType?: Schema;
  element?: Schema;
  values?: readonly unknown[];
  entries?: Record<string, unknown>;
};
type Schema = { def: SchemaDef };

function variants(schema: Schema): Schema[] {
  return schema.def.type === 'union' ? (schema.def.options ?? []).flatMap(variants) : [schema];
}

function sample(schema: Schema): unknown {
  const def = schema.def;
  if (def.type === 'object') {
    return Object.fromEntries(
      Object.entries(def.shape ?? {}).map(([key, field]) => [key, sample(field as Schema)])
    );
  }
  if (def.type === 'array') return [sample(def.element!)];
  if (def.type === 'nullable') return null;
  if (def.type === 'optional') return sample(def.innerType!);
  if (def.type === 'union') return sample(def.options![0]!);
  if (def.type === 'literal') return def.values?.[0];
  if (def.type === 'enum') return Object.values(def.entries ?? {})[0];
  if (def.type === 'number' || def.type === 'int') return 1;
  if (def.type === 'boolean') return true;
  return 'legacy-value';
}

describe('parseRoutingDetails canonical drift', () => {
  const asSchema = (schema: unknown) => schema as Schema;

  test.each(
    variants(asSchema(RoutingDecisionStepSchema)).map((variant, i) => [i, sample(variant)] as const)
  )('preserves every field of canonical routing step variant %i', (_index, step) => {
    const parsed = parseRoutingDetails(JSON.stringify({ steps: [step], byok_candidates: [] }));
    expect(parsed?.steps).toEqual([step]);
  });

  test.each(
    variants(asSchema(ByokUnservableReasonSchema)).map(
      (variant, i) => [i, sample(variant)] as const
    )
  )('preserves every field of canonical fallback reason variant %i', (_index, reason) => {
    const step = { step: 'kilo-credits-fallback', outcome: 'fell-back', reasons: [reason] };
    const parsed = parseRoutingDetails(JSON.stringify({ steps: [step], byok_candidates: [] }));
    expect(parsed?.steps).toEqual([step]);
  });

  test('preserves every canonical BYOK candidate field', () => {
    const candidate = sample(asSchema(RoutingDecisionByokCandidateSchema));
    const parsed = parseRoutingDetails(JSON.stringify({ byok_candidates: [candidate] }));
    expect(parsed?.byok_candidates).toEqual([candidate]);
  });

  test.each(
    variants(asSchema(RoutingDecisionResultSchema)).map(
      (variant, i) => [i, sample(variant)] as const
    )
  )('preserves every field of canonical routing result variant %i', (_index, result) => {
    const parsed = parseRoutingDetails(JSON.stringify({ result }));
    expect(parsed?.result).toEqual(result);
  });

  test('preserves every canonical failover attempt field', () => {
    const attempt = sample(asSchema(RouteFailoverAttemptSchema));
    const parsed = parseRoutingDetails(JSON.stringify({ byok_failover_attempts: [attempt] }));
    expect(parsed?.byok_failover_attempts).toEqual([attempt]);
  });

  test('preserves null on canonical nullable fields across nested union variants', () => {
    const steps = [
      {
        step: 'direct-byok-model',
        outcome: 'rejected',
        provider_id: 'anthropic',
        reason: 'catalog-only',
        catalog_model_id: null,
      },
    ];
    const byokCandidates = [
      {
        route: 'direct-byok',
        provider_id: 'anthropic',
        priority: null,
        default_rank: 1,
        route_order: 1,
        outcome: 'selected',
      },
    ];
    const result = {
      kind: 'provider',
      route: null,
      provider_type: 'vercel',
      byok_provider_ids: [],
      payer: null,
      is_free: false,
    };
    const parsed = parseRoutingDetails(
      JSON.stringify({ steps, byok_candidates: byokCandidates, result })
    );

    expect(parsed?.steps).toEqual(steps);
    expect(parsed?.byok_candidates).toEqual(byokCandidates);
    expect(parsed?.result).toEqual(result);
  });
});
