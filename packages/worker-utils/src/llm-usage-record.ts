import { UsageRecordRequestSchema, type UsageRecordRequest } from '@kilocode/usage-contracts';

export function buildDefaultedLlmUsageRecord(input: {
  id: string;
  createdAt: string;
  costUsd: number;
  kiloUserId: string | null;
  organizationId: string | null;
  model: string;
  requestedModel: string | null;
  /** The gateway that billed Kilo; OpenRouter unless named. */
  provider?: string;
  inferenceProvider?: string | null;
  metadata?: Partial<UsageRecordRequest['metadata']>;
  bouncerUsageEvent?: UsageRecordRequest['bouncer_usage_event'];
}): UsageRecordRequest {
  const cost = Math.round(input.costUsd * 1_000_000);
  return UsageRecordRequestSchema.parse({
    core: {
      id: input.id,
      kilo_user_id: input.kiloUserId,
      cost,
      input_tokens: 0,
      output_tokens: 0,
      cache_write_tokens: 0,
      cache_hit_tokens: 0,
      created_at: input.createdAt,
      provider: input.provider ?? 'openrouter',
      model: input.model,
      requested_model: input.requestedModel,
      has_error: false,
      organization_id: input.organizationId,
      inference_provider: input.inferenceProvider ?? null,
      project_id: null,
    },
    metadata: {
      id: input.id,
      created_at: input.createdAt,
      http_x_forwarded_for: null,
      http_x_vercel_ip_city: null,
      http_x_vercel_ip_country: null,
      http_x_vercel_ja4_digest: null,
      http_user_agent: null,
      status_code: 200,
      finish_reason: null,
      latency: null,
      generation_time: null,
      is_byok: false,
      is_user_byok: false,
      streamed: false,
      cancelled: false,
      editor_name: null,
      api_kind: 'systemone',
      has_tools: false,
      machine_id: null,
      feature: null,
      session_id: null,
      mode: null,
      auto_model: null,
      reasoning_setting: null,
      inference_region: null,
      market_cost: cost,
      non_inference_cost: null,
      is_free: false,
      system_prompt_kind: null,
      ...input.metadata,
    },
    prior_microdollar_usage: 0,
    posthog_distinct_id: null,
    ...(input.bouncerUsageEvent === undefined
      ? {}
      : { bouncer_usage_event: input.bouncerUsageEvent }),
  });
}
