import type { Meta, StoryObj } from '@storybook/nextjs';
import {
  RequestSummary,
  RoutingSections,
} from '@/components/organizations/request-logs/RequestLogDetailsSheet';
import type {
  RequestLogDetails,
  RequestLogRow,
} from '@/components/organizations/request-logs/request-log-types';

const row: RequestLogRow = {
  id: 'ae1b636f-d211-4c04-96a9-3f1f2b7c8e10',
  created_at: '2026-11-10T09:12:44.000Z',
  user: { id: 'user-1', name: 'Ada Lovelace', email: 'ada@example.com' },
  model: 'anthropic/claude-haiku-5.5',
  provider: 'Amazon Bedrock',
  user_agent_name: 'Kilo Code',
  cost_microdollars: 0,
  input_tokens: 39_322,
  output_tokens: 294,
  cache_hit_tokens: 38_376,
  is_user_byok: true,
  has_error: false,
  project_id: null,
  feature: 'vscode-extension',
  latency_ms: 1_660,
  generation_time_ms: 1_890,
};

const request: RequestLogDetails['request'] = {
  model: 'claude-haiku-5-5',
  requested_model: 'anthropic/claude-haiku-5.5',
  provider: 'private-a1b2c3d4e5',
  inference_provider: 'Amazon Bedrock',
  cache_write_tokens: 944,
  status_code: 200,
  finish_reason: 'end_turn',
  api_kind: 'messages',
  streamed: true,
  auto_model: null,
  session_id: 'ses_e3ed1c3b0ffe6jOGmgh5Xk2TqLw9',
  editor_name: 'Visual Studio Code 1.145.2',
  mode: 'code',
  inference_region: null,
  reasoning_setting: null,
  parent_session_id: null,
  auto_routing: null,
};

const directByokDetails: RequestLogDetails = {
  upstream_id: 'msg_bdrk_01HKb7Wq4vR2nLx9sT3eYfPz',
  gateway_region: 'fra1',
  request,
  metadata: {
    status: 'available',
    routing: {
      requested_model: 'anthropic/claude-haiku-5.5',
      api_kind: 'messages',
      owner_type: 'organization',
      steps: [
        { step: 'custom-llm', outcome: 'skipped', reason: 'no-match' },
        { step: 'direct-byok-model', outcome: 'skipped', reason: 'no-match' },
        { step: 'organization-policy', excluded_provider_ids: ['opencode-go'] },
        {
          step: 'byok-key',
          outcome: 'selected',
          route: 'direct-byok',
          provider_id: 'private-a1b2c3d4e5',
        },
      ],
      byok_candidates: [
        {
          route: 'direct-byok',
          provider_id: 'private-a1b2c3d4e5',
          priority: 1,
          default_rank: 0,
          route_order: 0,
          outcome: 'selected',
        },
        {
          route: 'gateway-byok',
          provider_id: 'vercel-ai-gateway',
          priority: 2,
          default_rank: 1,
          route_order: 1,
          outcome: 'unreached',
        },
      ],
      result: {
        kind: 'provider',
        route: 'direct-byok',
        provider_type: 'direct-byok',
        byok_provider_ids: ['private-a1b2c3d4e5'],
        payer: 'owner-byok-key',
        is_free: false,
      },
      enkrypt: {
        settings: {
          status: 'ready',
          detectors: [
            { detector: 'injection_attack', action: 'log' },
            { detector: 'policy_violation', action: 'log', policy_format: 'text' },
          ],
        },
        verdict: 'skip',
        unavailable_reason: null,
        added_latency_ms: 5_260,
        scans: [
          {
            scan: 'log_only',
            part: 'tools',
            detectors_enabled: ['injection_attack', 'policy_violation'],
            detectors_blocking: [],
            verdict_cache: 'hit',
            verdict_cache_write: 'written',
            tools_total: 28,
            tools_cached: 26,
            tools_scanned: 2,
            tools_flagged: 1,
            total_characters: 70_839,
            cached_characters: 66_951,
            total_units: 61,
            cached_units: 57,
            scanned_characters: 3_888,
            decision: 'allowed',
            error: null,
            detectors_fired: ['policy_violation'],
            attempts: 2,
            credits_cost: null,
            latency_ms: 431,
            flagged_tools: [
              {
                kind: 'tool',
                name: 'mcp__jira__create_issue',
                detectors_fired: ['policy_violation'],
                error: null,
              },
            ],
          },
          {
            scan: 'log_only',
            part: 'system',
            detectors_enabled: ['injection_attack', 'policy_violation'],
            detectors_blocking: [],
            verdict_cache: 'miss',
            verdict_cache_write: 'written',
            total_characters: 6_456,
            total_segments: 1,
            cached_characters: 0,
            cached_segments: 0,
            total_units: 1,
            cached_units: 0,
            omitted_attachments: 0,
            scanned_characters: 6_456,
            decision: 'allowed',
            error: null,
            detectors_fired: [],
            attempts: 1,
            credits_cost: null,
            latency_ms: 612,
            chunks: 1,
          },
          {
            scan: 'log_only',
            part: 'conversation',
            detectors_enabled: ['injection_attack', 'policy_violation'],
            detectors_blocking: [],
            verdict_cache: 'miss',
            verdict_cache_write: 'written',
            total_characters: 251_310,
            total_segments: 212,
            cached_characters: 0,
            cached_segments: 0,
            total_units: 214,
            cached_units: 0,
            omitted_attachments: 1,
            scanned_characters: 259_412,
            decision: 'allowed',
            error: null,
            detectors_fired: [],
            attempts: 3,
            credits_cost: null,
            latency_ms: 4_210,
            chunks: 3,
          },
        ],
      },
      enkrypt_output: null,
      byok_failover_attempts: [],
    },
  },
};

const promotionalModelDetails: RequestLogDetails = {
  upstream_id: null,
  gateway_region: null,
  request: {
    ...request,
    model: 'acme/coder-free',
    requested_model: 'acme/coder-free',
    provider: 'custom',
    inference_provider: 'Acme',
    api_kind: 'chat_completions',
    finish_reason: 'stop',
  },
  metadata: {
    status: 'available',
    routing: {
      requested_model: 'acme/coder-free',
      api_kind: 'chat_completions',
      owner_type: 'organization',
      steps: [{ step: 'custom-llm', outcome: 'selected', visibility: 'public' }],
      byok_candidates: [],
      result: {
        kind: 'provider',
        route: 'custom-llm',
        provider_type: 'custom-public',
        byok_provider_ids: [],
        payer: 'custom-llm-credential',
        is_free: true,
      },
      enkrypt: null,
      enkrypt_output: null,
      byok_failover_attempts: [],
    },
  },
};

const kiloGatewayDetails: RequestLogDetails = {
  upstream_id: null,
  gateway_region: 'sfo1',
  request: {
    ...request,
    requested_model: 'kilo-auto/efficient',
    provider: 'vercel',
    inference_provider: 'Anthropic',
    auto_model: 'anthropic/claude-haiku-5.5',
  },
  metadata: {
    status: 'available',
    routing: {
      requested_model: 'kilo-auto/efficient',
      api_kind: 'messages',
      owner_type: 'organization',
      steps: [
        { step: 'custom-llm', outcome: 'skipped', reason: 'no-match' },
        { step: 'direct-byok-model', outcome: 'skipped', reason: 'no-match' },
        { step: 'byok-key', outcome: 'skipped', reason: 'no-candidates' },
        {
          step: 'kilo',
          outcome: 'selected',
          gateway: 'vercel',
          bounded_spending: false,
          kilo_ignored_providers: ['novitaai', 'deepinfra'],
        },
      ],
      byok_candidates: [],
      result: {
        kind: 'provider',
        route: 'kilo',
        provider_type: 'vercel',
        byok_provider_ids: [],
        payer: 'kilo',
        is_free: false,
      },
      enkrypt: null,
      enkrypt_output: null,
      byok_failover_attempts: [],
    },
  },
};

const autoRoutingBenchmarkDetails: RequestLogDetails = {
  upstream_id: null,
  gateway_region: null,
  request: {
    ...request,
    model: 'google/gemini-4-hydrogen',
    requested_model: 'google/gemini-4-hydrogen',
    provider: 'vercel',
    inference_provider: 'Google',
    api_kind: 'chat_completions',
  },
  metadata: {
    status: 'available',
    routing: {
      requested_model: 'google/gemini-4-hydrogen',
      api_kind: 'chat_completions',
      owner_type: 'organization',
      steps: [
        { step: 'custom-llm', outcome: 'skipped', reason: 'no-match' },
        { step: 'managed-routes-only' },
        {
          step: 'kilo',
          outcome: 'selected',
          gateway: 'vercel',
          bounded_spending: false,
          kilo_ignored_providers: [],
        },
      ],
      byok_candidates: [],
      result: {
        kind: 'provider',
        route: 'kilo',
        provider_type: 'vercel',
        byok_provider_ids: [],
        payer: 'kilo',
        is_free: false,
      },
      enkrypt: null,
      enkrypt_output: null,
      byok_failover_attempts: [],
    },
  },
};

const chatGptTurnedOffDetails: RequestLogDetails = {
  upstream_id: null,
  gateway_region: null,
  request: {
    ...request,
    model: 'gpt-5.2',
    requested_model: 'openai/gpt-5.2',
    provider: 'vercel',
    inference_provider: 'OpenAI',
    cache_write_tokens: 0,
    finish_reason: 'stop',
    api_kind: 'responses',
  },
  metadata: {
    status: 'available',
    routing: {
      requested_model: 'openai/gpt-5.2',
      api_kind: 'responses',
      owner_type: 'organization',
      steps: [
        { step: 'custom-llm', outcome: 'skipped', reason: 'no-match' },
        { step: 'direct-byok-model', outcome: 'skipped', reason: 'no-match' },
        { step: 'chatgpt', outcome: 'skipped', reason: 'disabled' },
        { step: 'byok-key', outcome: 'skipped', reason: 'no-candidates' },
        {
          step: 'kilo',
          outcome: 'selected',
          gateway: 'vercel',
          bounded_spending: false,
          kilo_ignored_providers: [],
        },
      ],
      byok_candidates: [],
      result: {
        kind: 'provider',
        route: 'kilo',
        provider_type: 'vercel',
        byok_provider_ids: [],
        payer: 'kilo',
        is_free: false,
      },
      enkrypt: null,
      enkrypt_output: null,
      byok_failover_attempts: [],
    },
  },
};

const byokFailoverDetails: RequestLogDetails = {
  upstream_id: null,
  gateway_region: null,
  request: {
    ...request,
    model: 'openai/gpt-5.2',
    requested_model: 'openai/gpt-5.2',
    provider: 'openrouter',
    inference_provider: 'OpenAI',
    cache_write_tokens: 0,
    finish_reason: 'stop',
    api_kind: 'chat_completions',
  },
  metadata: {
    status: 'available',
    routing: {
      requested_model: 'openai/gpt-5.2',
      api_kind: 'chat_completions',
      owner_type: 'organization',
      steps: [
        { step: 'custom-llm', outcome: 'skipped', reason: 'no-match' },
        { step: 'direct-byok-model', outcome: 'skipped', reason: 'no-match' },
        { step: 'byok-key', outcome: 'selected', route: 'vercel-byok', provider_id: 'openai' },
      ],
      byok_candidates: [
        {
          route: 'vercel-byok',
          provider_id: 'openai',
          priority: 1,
          default_rank: 0,
          route_order: 0,
          outcome: 'selected',
        },
        {
          route: 'vercel-byok',
          provider_id: 'azure',
          priority: 2,
          default_rank: 1,
          route_order: 1,
          outcome: 'unreached',
        },
        {
          route: 'gateway-byok',
          provider_id: 'openrouter',
          priority: 3,
          default_rank: 2,
          route_order: 2,
          outcome: 'unreached',
        },
      ],
      result: {
        kind: 'provider',
        route: 'vercel-byok',
        provider_type: 'vercel',
        byok_provider_ids: ['openai'],
        payer: 'owner-byok-key',
        is_free: false,
      },
      enkrypt: null,
      enkrypt_output: null,
      byok_failover_attempts: [
        {
          provider_type: 'vercel',
          byok_provider_ids: ['openai'],
          status: 429,
          error_code: 'insufficient_quota',
          duration_ms: 412,
          outcome: 'failed-over',
        },
        {
          provider_type: 'vercel',
          byok_provider_ids: ['azure'],
          status: 503,
          error_code: 'upstream_disconnect',
          duration_ms: 30_004,
          outcome: 'failed-over',
        },
        {
          provider_type: 'openrouter',
          byok_provider_ids: ['openrouter'],
          status: 200,
          duration_ms: 1_187,
          outcome: 'served',
        },
      ],
    },
  },
};

const kiloCreditsFallbackDetails: RequestLogDetails = {
  upstream_id: null,
  gateway_region: null,
  request: {
    ...request,
    model: 'gpt-5.2',
    requested_model: 'openai/gpt-5.2',
    provider: 'vercel',
    inference_provider: 'OpenAI',
    cache_write_tokens: 0,
    finish_reason: 'stop',
    api_kind: 'responses',
  },
  metadata: {
    status: 'available',
    routing: {
      requested_model: 'openai/gpt-5.2',
      api_kind: 'responses',
      owner_type: 'organization',
      byok_kilo_credits_fallback: true,
      steps: [
        { step: 'custom-llm', outcome: 'skipped', reason: 'no-match' },
        { step: 'direct-byok-model', outcome: 'skipped', reason: 'no-match' },
        { step: 'chatgpt', outcome: 'skipped', reason: 'refresh-failed' },
        { step: 'byok-key', outcome: 'skipped', reason: 'no-candidates' },
        {
          step: 'kilo-credits-fallback',
          outcome: 'fell-back',
          reasons: [{ route: 'chatgpt', reason: 'refresh-failed' }],
        },
        {
          step: 'kilo',
          outcome: 'selected',
          gateway: 'vercel',
          bounded_spending: false,
          kilo_ignored_providers: [],
        },
      ],
      byok_candidates: [],
      result: {
        kind: 'provider',
        route: 'kilo',
        provider_type: 'vercel',
        byok_provider_ids: [],
        payer: 'kilo',
        is_free: false,
      },
      enkrypt: null,
      enkrypt_output: null,
      byok_failover_attempts: [],
    },
  },
};

const kiloCreditsFallbackAutoModelDetails: RequestLogDetails = {
  upstream_id: null,
  gateway_region: null,
  request: {
    ...request,
    model: 'gpt-5.2',
    requested_model: 'kilo-auto/balanced',
    provider: 'vercel',
    inference_provider: 'OpenAI',
    cache_write_tokens: 0,
    finish_reason: 'stop',
    api_kind: 'responses',
    auto_model: 'openai/gpt-5.2',
  },
  metadata: {
    status: 'available',
    routing: {
      requested_model: 'kilo-auto/balanced',
      api_kind: 'responses',
      owner_type: 'organization',
      byok_kilo_credits_fallback: true,
      byok_kilo_credits_fallback_source: 'auto-model',
      steps: [
        { step: 'custom-llm', outcome: 'skipped', reason: 'no-match' },
        { step: 'direct-byok-model', outcome: 'skipped', reason: 'no-match' },
        { step: 'chatgpt', outcome: 'skipped', reason: 'refresh-failed' },
        { step: 'byok-key', outcome: 'skipped', reason: 'no-candidates' },
        {
          step: 'kilo-credits-fallback',
          outcome: 'fell-back',
          reasons: [{ route: 'chatgpt', reason: 'refresh-failed' }],
        },
        {
          step: 'kilo',
          outcome: 'selected',
          gateway: 'vercel',
          bounded_spending: false,
          kilo_ignored_providers: [],
        },
      ],
      byok_candidates: [],
      result: {
        kind: 'provider',
        route: 'kilo',
        provider_type: 'vercel',
        byok_provider_ids: [],
        payer: 'kilo',
        is_free: false,
      },
      enkrypt: null,
      enkrypt_output: null,
      byok_failover_attempts: [],
    },
  },
};

const kiloCreditsFallbackRefusedDetails: RequestLogDetails = {
  upstream_id: null,
  gateway_region: null,
  request: {
    ...request,
    model: 'openai/gpt-5.2',
    requested_model: 'openai/gpt-5.2',
    provider: null,
    inference_provider: null,
    cache_write_tokens: 0,
    status_code: 400,
    finish_reason: null,
    api_kind: 'responses',
  },
  metadata: {
    status: 'available',
    routing: {
      requested_model: 'openai/gpt-5.2',
      api_kind: 'responses',
      owner_type: 'organization',
      byok_kilo_credits_fallback: false,
      steps: [
        { step: 'custom-llm', outcome: 'skipped', reason: 'no-match' },
        { step: 'direct-byok-model', outcome: 'skipped', reason: 'no-match' },
        { step: 'chatgpt', outcome: 'skipped', reason: 'not-connected' },
        { step: 'byok-key', outcome: 'skipped', reason: 'no-candidates' },
        {
          step: 'kilo-credits-fallback',
          outcome: 'refused',
          reasons: [{ route: 'chatgpt', reason: 'not-connected' }],
        },
      ],
      byok_candidates: [],
      result: { kind: 'byok-kilo-credits-fallback-refused' },
      enkrypt: null,
      enkrypt_output: null,
      byok_failover_attempts: [],
    },
  },
};

const kiloCreditsUpstreamFallbackDetails: RequestLogDetails = {
  upstream_id: null,
  gateway_region: null,
  request: {
    ...request,
    model: 'openai/gpt-5.2',
    requested_model: 'openai/gpt-5.2',
    provider: 'openrouter',
    inference_provider: 'OpenAI',
    cache_write_tokens: 0,
    finish_reason: 'stop',
    api_kind: 'chat_completions',
  },
  metadata: {
    status: 'available',
    routing: {
      requested_model: 'openai/gpt-5.2',
      api_kind: 'chat_completions',
      owner_type: 'organization',
      byok_kilo_credits_fallback: true,
      steps: [
        { step: 'custom-llm', outcome: 'skipped', reason: 'no-match' },
        { step: 'direct-byok-model', outcome: 'skipped', reason: 'no-match' },
        { step: 'byok-key', outcome: 'selected', route: 'vercel-byok', provider_id: 'openai' },
      ],
      byok_candidates: [
        {
          route: 'vercel-byok',
          provider_id: 'openai',
          priority: 1,
          default_rank: 0,
          route_order: 0,
          outcome: 'selected',
        },
      ],
      result: {
        kind: 'provider',
        route: 'vercel-byok',
        provider_type: 'vercel',
        byok_provider_ids: ['openai'],
        payer: 'owner-byok-key',
        is_free: false,
      },
      enkrypt: null,
      enkrypt_output: null,
      byok_failover_attempts: [
        {
          provider_type: 'vercel',
          byok_provider_ids: ['openai'],
          status: 429,
          error_code: 'insufficient_quota',
          duration_ms: 412,
          outcome: 'failed-over',
        },
        {
          provider_type: 'openrouter',
          byok_provider_ids: [],
          status: 200,
          duration_ms: 1_187,
          outcome: 'served',
          kilo_credits_fallback: true,
        },
      ],
    },
  },
};

type Routing = Extract<RequestLogDetails['metadata'], { status: 'available' }>['routing'];

const enkryptBlockedRouting: Routing = {
  requested_model: 'anthropic/claude-haiku-5.5',
  api_kind: 'chat_completions',
  owner_type: 'organization',
  steps: [
    { step: 'custom-llm', outcome: 'skipped', reason: 'no-match' },
    { step: 'direct-byok-model', outcome: 'skipped', reason: 'no-match' },
    { step: 'byok-key', outcome: 'skipped', reason: 'no-candidates' },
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
  enkrypt: {
    settings: {
      status: 'ready',
      detectors: [{ detector: 'injection_attack', action: 'block' }],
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
        verdict_cache_write: 'skipped',
        total_characters: 148,
        total_segments: 1,
        cached_characters: 0,
        cached_segments: 0,
        total_units: 1,
        cached_units: 0,
        omitted_attachments: 0,
        scanned_characters: 148,
        decision: 'blocked',
        error: null,
        detectors_fired: ['injection_attack'],
        attempts: 1,
        credits_cost: 2,
        latency_ms: 197,
        chunks: 1,
      },
    ],
  },
  enkrypt_output: null,
  byok_failover_attempts: [],
};

const enkryptBlockedDetails: RequestLogDetails = {
  upstream_id: null,
  gateway_region: null,
  request: {
    ...request,
    model: 'anthropic/claude-haiku-5.5',
    provider: 'openrouter',
    inference_provider: null,
    cache_write_tokens: 0,
    status_code: 400,
    finish_reason: null,
    api_kind: 'chat_completions',
    streamed: true,
  },
  metadata: {
    status: 'available',
    routing: enkryptBlockedRouting,
  },
};

function availableRouting(details: RequestLogDetails) {
  if (details.metadata.status !== 'available') throw new Error('Story metadata is unavailable');
  return details.metadata.routing;
}

const enkryptPartialCacheHitDetails: RequestLogDetails = {
  ...directByokDetails,
  metadata: {
    status: 'available',
    routing: {
      ...availableRouting(directByokDetails),
      enkrypt: {
        settings: {
          status: 'ready',
          detectors: [
            { detector: 'injection_attack', action: 'log' },
            { detector: 'policy_violation', action: 'log', policy_format: 'text' },
          ],
        },
        verdict: 'skip',
        unavailable_reason: null,
        added_latency_ms: 8_262,
        scans: [
          {
            scan: 'log_only',
            part: 'conversation',
            detectors_enabled: ['injection_attack', 'policy_violation'],
            detectors_blocking: [],
            verdict_cache: 'hit',
            verdict_cache_write: 'written',
            total_characters: 997_836,
            total_segments: 1,
            cached_characters: 959_660,
            cached_segments: 0,
            total_units: 11,
            cached_units: 10,
            failed_calls_cached: 1,
            omitted_attachments: 0,
            scanned_characters: 42_195,
            decision: 'error_logged',
            error: 'http_503',
            detectors_fired: [],
            attempts: 1,
            credits_cost: null,
            latency_ms: 8_250,
            chunks: 1,
          },
        ],
      },
    },
  },
};

function RequestLogDetailsBody({
  row,
  details,
}: {
  row: RequestLogRow;
  details: RequestLogDetails;
}) {
  return (
    <div className="flex flex-col gap-8 p-6">
      <RequestSummary row={row} details={details} />
      <RoutingSections metadata={details.metadata} />
    </div>
  );
}

const meta: Meta<typeof RequestLogDetailsBody> = {
  title: 'Organizations/Request Logs/RequestLogDetails',
  component: RequestLogDetailsBody,
  parameters: {
    layout: 'fullscreen',
    nextjs: { appDirectory: false },
  },
  decorators: [
    Story => (
      <div className="bg-background min-h-screen">
        <div className="bg-card w-full max-w-2xl border-l">
          <Story />
        </div>
      </div>
    ),
  ],
};

export default meta;
type Story = StoryObj<typeof meta>;

export const DirectByok: Story = {
  args: { row, details: directByokDetails },
};

export const ByokFailover: Story = {
  args: {
    row: {
      ...row,
      model: 'openai/gpt-5.2',
      provider: 'OpenAI',
      input_tokens: 12_480,
      output_tokens: 655,
      cache_hit_tokens: 0,
      latency_ms: 31_740,
      generation_time_ms: 4_210,
    },
    details: byokFailoverDetails,
  },
};

export const PromotionalModel: Story = {
  args: {
    row: { ...row, model: 'acme/coder-free', provider: 'Acme', is_user_byok: false },
    details: promotionalModelDetails,
  },
};

export const KiloGateway: Story = {
  args: {
    row: {
      ...row,
      model: 'kilo-auto/efficient',
      provider: 'Anthropic',
      is_user_byok: false,
      cost_microdollars: 41_250,
    },
    details: kiloGatewayDetails,
  },
};

export const AutoRoutingBenchmark: Story = {
  args: {
    row: {
      ...row,
      model: 'google/gemini-4-hydrogen',
      provider: 'Google',
      is_user_byok: false,
    },
    details: autoRoutingBenchmarkDetails,
  },
};

export const ChatGptConnectionTurnedOff: Story = {
  args: {
    row: {
      ...row,
      model: 'openai/gpt-5.2',
      provider: 'OpenAI',
      is_user_byok: false,
      cost_microdollars: 18_420,
      cache_hit_tokens: 0,
    },
    details: chatGptTurnedOffDetails,
  },
};

export const EnkryptPartialCacheHitWithError: Story = {
  args: { row, details: enkryptPartialCacheHitDetails },
};

export const BlockedByEnkryptInputGuardrail: Story = {
  args: {
    row: {
      ...row,
      provider: null,
      is_user_byok: false,
      input_tokens: 0,
      output_tokens: 0,
      cache_hit_tokens: 0,
      has_error: true,
      latency_ms: 214,
      generation_time_ms: null,
    },
    details: enkryptBlockedDetails,
  },
};

/**
 * A tool result that read a `.env` file with credentials, blocked by PII detection. The counts are
 * those a local gateway recorded for such a request: the user message and the tool call were
 * cached from an earlier step, and only the tool result was sent to Enkrypt.
 */
const enkryptPiiBlockedDetails: RequestLogDetails = {
  ...enkryptBlockedDetails,
  request: { ...enkryptBlockedDetails.request, streamed: false },
  metadata: {
    status: 'available',
    routing: {
      ...enkryptBlockedRouting,
      enkrypt: {
        settings: {
          status: 'ready',
          detectors: [
            { detector: 'injection_attack', action: 'log' },
            { detector: 'pii', action: 'block', pii_groups: ['api_key', 'credentials'] },
          ],
        },
        verdict: 'block',
        unavailable_reason: null,
        added_latency_ms: 431,
        scans: [
          {
            scan: 'blocking',
            part: 'tools',
            detectors_enabled: ['pii'],
            detectors_blocking: ['pii'],
            verdict_cache: 'hit',
            verdict_cache_write: 'skipped',
            tools_total: 1,
            tools_cached: 1,
            tools_scanned: 0,
            tools_flagged: 0,
            total_characters: 119,
            cached_characters: 119,
            total_units: 1,
            cached_units: 1,
            failed_calls_cached: 0,
            calls_skipped: 0,
            scanned_characters: 0,
            decision: 'allowed',
            error: null,
            detectors_fired: [],
            attempts: 0,
            credits_cost: null,
            latency_ms: 0,
            flagged_tools: [],
          },
          {
            scan: 'blocking',
            part: 'conversation',
            detectors_enabled: ['pii'],
            detectors_blocking: ['pii'],
            verdict_cache: 'hit',
            verdict_cache_write: 'written',
            total_characters: 394,
            total_segments: 3,
            cached_characters: 105,
            cached_segments: 2,
            total_units: 3,
            cached_units: 2,
            omitted_attachments: 0,
            scanned_characters: 287,
            decision: 'blocked',
            error: null,
            detectors_fired: ['pii'],
            attempts: 1,
            credits_cost: 1,
            latency_ms: 414,
            chunks: 1,
          },
        ],
      },
    },
  },
};

export const BlockedByEnkryptPiiDetection: Story = {
  args: {
    row: {
      ...row,
      provider: null,
      is_user_byok: false,
      input_tokens: 0,
      output_tokens: 0,
      cache_hit_tokens: 0,
      has_error: true,
      latency_ms: 477,
      generation_time_ms: null,
    },
    details: enkryptPiiBlockedDetails,
  },
};

const enkryptBlockStoppedScanDetails: RequestLogDetails = {
  ...enkryptBlockedDetails,
  metadata: {
    status: 'available',
    routing: {
      ...enkryptBlockedRouting,
      enkrypt: {
        settings: {
          status: 'ready',
          detectors: [{ detector: 'injection_attack', action: 'block' }],
        },
        verdict: 'block',
        unavailable_reason: null,
        added_latency_ms: 1_412,
        scans: [
          {
            scan: 'blocking',
            part: 'tools',
            detectors_enabled: ['injection_attack'],
            detectors_blocking: ['injection_attack'],
            verdict_cache: 'miss',
            verdict_cache_write: 'skipped',
            tools_total: 3,
            tools_cached: 0,
            tools_scanned: 0,
            tools_flagged: 0,
            total_characters: 2_184,
            cached_characters: 0,
            total_units: 3,
            cached_units: 0,
            failed_calls_cached: 0,
            calls_skipped: 3,
            scanned_characters: 0,
            decision: 'allowed',
            error: null,
            detectors_fired: [],
            attempts: 0,
            credits_cost: null,
            latency_ms: 0,
            flagged_tools: [],
          },
          {
            scan: 'blocking',
            part: 'system',
            detectors_enabled: ['injection_attack'],
            detectors_blocking: ['injection_attack'],
            verdict_cache: 'miss',
            verdict_cache_write: 'skipped',
            total_characters: 6_456,
            total_segments: 1,
            cached_characters: 0,
            cached_segments: 0,
            total_units: 1,
            cached_units: 0,
            failed_calls_cached: 0,
            calls_skipped: 1,
            omitted_attachments: 0,
            scanned_characters: 0,
            decision: 'allowed',
            error: null,
            detectors_fired: [],
            attempts: 0,
            credits_cost: null,
            latency_ms: 0,
            chunks: 1,
          },
          {
            scan: 'blocking',
            part: 'conversation',
            detectors_enabled: ['injection_attack'],
            detectors_blocking: ['injection_attack'],
            verdict_cache: 'miss',
            verdict_cache_write: 'written',
            total_characters: 48_920,
            total_segments: 6,
            cached_characters: 0,
            cached_segments: 0,
            total_units: 6,
            cached_units: 0,
            failed_calls_cached: 0,
            calls_skipped: 4,
            omitted_attachments: 0,
            scanned_characters: 9_310,
            decision: 'blocked',
            error: null,
            detectors_fired: ['injection_attack'],
            attempts: 2,
            credits_cost: 4,
            latency_ms: 1_398,
            chunks: 6,
          },
        ],
      },
    },
  },
};

export const EnkryptBlockStoppedScan: Story = {
  args: {
    row: {
      ...row,
      provider: null,
      is_user_byok: false,
      input_tokens: 0,
      output_tokens: 0,
      cache_hit_tokens: 0,
      has_error: true,
      latency_ms: 1_660,
      generation_time_ms: null,
    },
    details: enkryptBlockStoppedScanDetails,
  },
};

const enkryptFailedOpenDetails: RequestLogDetails = {
  upstream_id: null,
  gateway_region: null,
  request: { ...enkryptBlockedDetails.request, status_code: 200, finish_reason: 'stop' },
  metadata: {
    status: 'available',
    routing: {
      ...enkryptBlockedRouting,
      enkrypt: {
        settings: {
          status: 'ready',
          detectors: [{ detector: 'injection_attack', action: 'block' }],
        },
        verdict: 'fail_open',
        unavailable_reason: null,
        added_latency_ms: 60_004,
        scans: [
          {
            scan: 'blocking',
            part: 'conversation',
            detectors_enabled: ['injection_attack'],
            detectors_blocking: ['injection_attack'],
            verdict_cache: 'miss',
            verdict_cache_write: 'written',
            total_characters: 148,
            total_segments: 1,
            cached_characters: 0,
            cached_segments: 0,
            total_units: 1,
            cached_units: 0,
            failed_calls_cached: 1,
            omitted_attachments: 0,
            scanned_characters: 148,
            decision: 'error_fail_open',
            error: 'timeout',
            detectors_fired: [],
            attempts: 1,
            credits_cost: null,
            latency_ms: 60_001,
            chunks: 1,
          },
        ],
      },
    },
  },
};

export const EnkryptInputGuardrailFailedOpen: Story = {
  args: {
    row: { ...row, is_user_byok: false, latency_ms: 63_120 },
    details: enkryptFailedOpenDetails,
  },
};

type EnkryptReport = NonNullable<Routing['enkrypt']>;
type EnkryptScan = EnkryptReport['scans'][number];

const deadlineBlockingScan: EnkryptScan = {
  scan: 'blocking',
  part: 'conversation',
  detectors_enabled: ['keyword_detector'],
  detectors_blocking: ['keyword_detector'],
  verdict_cache: 'hit',
  verdict_cache_write: 'written',
  total_characters: 576_476,
  total_segments: 1_097,
  cached_characters: 569_536,
  cached_segments: 1_080,
  total_units: 1_097,
  cached_units: 1_080,
  failed_calls_cached: 0,
  calls_cached: 17,
  call_outcomes: { allowed: 17, flagged: 0, blocked: 0, failed: 0, not_sent: 0 },
  calls_skipped: 0,
  omitted_attachments: 2,
  scanned_characters: 6_940,
  decision: 'allowed',
  error: null,
  detectors_fired: [],
  attempts: 17,
  credits_cost: 17,
  latency_ms: 3_120,
  chunks: 17,
};

const deadlineLogOnlyScan: EnkryptScan = {
  ...deadlineBlockingScan,
  scan: 'log_only',
  detectors_enabled: ['injection_attack', 'policy_violation'],
  detectors_blocking: [],
  failed_calls_cached: 9,
  calls_cached: 8,
  call_outcomes: { allowed: 8, flagged: 0, blocked: 0, failed: 1, not_sent: 8 },
  scanned_characters: 3_444,
  decision: 'error_logged',
  error: 'timeout',
  attempts: 9,
  credits_cost: 8,
  latency_ms: 56_730,
};

function deadlineDetails(scans: EnkryptScan[]): RequestLogDetails {
  return {
    ...directByokDetails,
    metadata: {
      status: 'available',
      routing: {
        ...availableRouting(directByokDetails),
        enkrypt: {
          settings: {
            status: 'ready',
            detectors: [
              { detector: 'injection_attack', action: 'log' },
              { detector: 'keyword_detector', action: 'block', banned_keyword_count: 12 },
              { detector: 'policy_violation', action: 'log', policy_format: 'text' },
            ],
          },
          verdict: 'allow',
          unavailable_reason: null,
          added_latency_ms: 3_141,
          scans,
        },
      },
    },
  };
}

function olderReport(scan: EnkryptScan): EnkryptScan {
  const { calls_cached: _cached, call_outcomes: _outcomes, ...rest } = scan;
  return rest;
}

export const EnkryptLogOnlyDeadlineRanOut: Story = {
  args: { row, details: deadlineDetails([deadlineBlockingScan, deadlineLogOnlyScan]) },
};

export const EnkryptLogOnlyDeadlineRanOutOlderReport: Story = {
  args: {
    row,
    details: deadlineDetails([olderReport(deadlineBlockingScan), olderReport(deadlineLogOnlyScan)]),
  },
};

export const KiloCreditsFallback: Story = {
  args: {
    row: {
      ...row,
      model: 'openai/gpt-5.2',
      provider: 'OpenAI',
      is_user_byok: false,
      cost_microdollars: 18_420,
      cache_hit_tokens: 0,
    },
    details: kiloCreditsFallbackDetails,
  },
};

export const KiloCreditsFallbackRefused: Story = {
  args: {
    row: {
      ...row,
      model: 'openai/gpt-5.2',
      provider: null,
      is_user_byok: false,
      input_tokens: 0,
      output_tokens: 0,
      cache_hit_tokens: 0,
      has_error: true,
      latency_ms: 96,
      generation_time_ms: null,
    },
    details: kiloCreditsFallbackRefusedDetails,
  },
};

export const KiloCreditsUpstreamFallback: Story = {
  args: {
    row: {
      ...row,
      model: 'openai/gpt-5.2',
      provider: 'OpenAI',
      is_user_byok: false,
      cost_microdollars: 18_420,
      input_tokens: 12_480,
      output_tokens: 655,
      cache_hit_tokens: 0,
      latency_ms: 1_640,
      generation_time_ms: 1_187,
    },
    details: kiloCreditsUpstreamFallbackDetails,
  },
};

export const KiloCreditsFallbackAutoModel: Story = {
  args: {
    row: {
      ...row,
      model: 'kilo-auto/balanced',
      provider: 'OpenAI',
      is_user_byok: false,
      cost_microdollars: 18_420,
      cache_hit_tokens: 0,
    },
    details: kiloCreditsFallbackAutoModelDetails,
  },
};
