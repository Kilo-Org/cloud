import {
  ABUSE_CLASSIFICATION,
  GatewayApiKindSchema,
  type GatewayApiKind,
  type KiloOrganizationId,
} from './schema-types';
import {
  CLASSIFICATION_SOURCE_CODES,
  CONTEXT_COMPLEXITY_CODES,
  EXECUTION_MODE_CODES,
  REASONING_COMPLEXITY_CODES,
  RISK_LEVEL_CODES,
  ROUTING_CANDIDATE_MODEL_MAX_LENGTH,
  ROUTING_CANDIDATE_VARIANT_MAX_LENGTH,
  ROUTING_CANDIDATES_MAX_LENGTH,
  ROUTING_MODE_CODES,
  ROUTING_MODE_OVERRIDE_CODES,
  ROUTING_MODE_SOURCE_CODES,
  ROUTING_OUTCOME_CODES,
  SUBTASK_TYPE_CODES,
  SWITCH_REASON_CODES,
  TASK_TYPE_CODES,
  type RoutingCandidate,
  type RoutingUsageMetadata,
} from './routing-metadata';

/** Keys retired from the schema that older receivers still require. */
export const RETIRED_USAGE_KEYS = {
  core: { cache_discount: null, abuse_classification: ABUSE_CLASSIFICATION.NOT_CLASSIFIED },
  metadata: {
    http_x_vercel_ip_latitude: null,
    http_x_vercel_ip_longitude: null,
    has_middle_out_transform: null,
    upstream_id: null,
    moderation_latency: null,
    system_prompt_length: null,
    max_tokens: null,
    // A string, unlike the null keys above: older receivers declare `message_id: z.string()`, so
    // null would fail their parse.
    message_id: '<missing>',
  },
} as const;

export type CoreUsageWireBody = {
  id: string;
  kilo_user_id: string;
  cost: number;
  input_tokens: number;
  output_tokens: number;
  cache_write_tokens: number;
  cache_hit_tokens: number;
  created_at: string;
  provider: string | null;
  model: string | null;
  requested_model: string | null;
  has_error: boolean;
  organization_id: KiloOrganizationId | null;
  inference_provider: string | null;
  project_id: string | null;
  cache_discount: typeof RETIRED_USAGE_KEYS.core.cache_discount;
  abuse_classification: typeof RETIRED_USAGE_KEYS.core.abuse_classification;
};

export type UsageMetadataWireBody = RoutingUsageMetadata & {
  id: string;
  created_at: string;
  http_x_forwarded_for: string | null;
  http_x_vercel_ip_city: string | null;
  http_x_vercel_ip_country: string | null;
  http_x_vercel_ja4_digest: string | null;
  http_user_agent: string | null;
  status_code: number | null;
  finish_reason: string | null;
  latency: number | null;
  generation_time: number | null;
  is_byok: boolean | null;
  is_user_byok: boolean;
  streamed: boolean | null;
  cancelled: boolean | null;
  editor_name: string | null;
  api_kind: GatewayApiKind | null;
  has_tools: boolean | null;
  machine_id: string | null;
  feature: string | null;
  session_id: string | null;
  client_request_id: string | null;
  mode: string | null;
  auto_model: string | null;
  reasoning_setting: string | null;
  inference_region: string | null;
  market_cost: number | null;
  non_inference_cost: number | null;
  is_free: boolean | null;
  system_prompt_kind: string | null;
  http_x_vercel_ip_latitude: typeof RETIRED_USAGE_KEYS.metadata.http_x_vercel_ip_latitude;
  http_x_vercel_ip_longitude: typeof RETIRED_USAGE_KEYS.metadata.http_x_vercel_ip_longitude;
  has_middle_out_transform: typeof RETIRED_USAGE_KEYS.metadata.has_middle_out_transform;
  upstream_id: typeof RETIRED_USAGE_KEYS.metadata.upstream_id;
  moderation_latency: typeof RETIRED_USAGE_KEYS.metadata.moderation_latency;
  system_prompt_length: typeof RETIRED_USAGE_KEYS.metadata.system_prompt_length;
  max_tokens: typeof RETIRED_USAGE_KEYS.metadata.max_tokens;
  message_id: typeof RETIRED_USAGE_KEYS.metadata.message_id;
};

export type UsageRecordWireBody = {
  core: CoreUsageWireBody;
  metadata: UsageMetadataWireBody;
  prior_microdollar_usage: number;
  posthog_distinct_id: string | null;
  bouncer_usage_event?: null;
};

const GATEWAY_API_KINDS: ReadonlySet<string> = new Set(GatewayApiKindSchema.options);

const ROUTING_MODE_CODE_SET = new Set(Object.values(ROUTING_MODE_CODES));
const ROUTING_MODE_SOURCE_CODE_SET = new Set(Object.values(ROUTING_MODE_SOURCE_CODES));
const ROUTING_MODE_OVERRIDE_CODE_SET = new Set(Object.values(ROUTING_MODE_OVERRIDE_CODES));
const TASK_TYPE_CODE_SET = new Set(Object.values(TASK_TYPE_CODES));
const SUBTASK_TYPE_CODE_SET = new Set(Object.values(SUBTASK_TYPE_CODES));
const CONTEXT_COMPLEXITY_CODE_SET = new Set(Object.values(CONTEXT_COMPLEXITY_CODES));
const REASONING_COMPLEXITY_CODE_SET = new Set(Object.values(REASONING_COMPLEXITY_CODES));
const RISK_LEVEL_CODE_SET = new Set(Object.values(RISK_LEVEL_CODES));
const EXECUTION_MODE_CODE_SET = new Set(Object.values(EXECUTION_MODE_CODES));
const ROUTING_OUTCOME_CODE_SET = new Set(Object.values(ROUTING_OUTCOME_CODES));
const CLASSIFICATION_SOURCE_CODE_SET = new Set(Object.values(CLASSIFICATION_SOURCE_CODES));
const SWITCH_REASON_CODE_SET = new Set(Object.values(SWITCH_REASON_CODES));

const RFC_UUID_PATTERN =
  /^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;
const GUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isSafeIntegerOrNull(value: unknown): value is number | null {
  return value === null || isSafeInteger(value);
}

function isFiniteNumberOrNull(value: unknown): value is number | null {
  return value === null || isFiniteNumber(value);
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

function isBooleanOrNull(value: unknown): value is boolean | null {
  return value === null || typeof value === 'boolean';
}

function isRfcUuid(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 && RFC_UUID_PATTERN.test(value);
}

function isGuid(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 && GUID_PATTERN.test(value);
}

function isGuidOrNull(value: unknown): value is KiloOrganizationId | null {
  return value === null || isGuid(value);
}

function isGatewayApiKindOrNull(value: unknown): value is GatewayApiKind | null {
  return value === null || (typeof value === 'string' && GATEWAY_API_KINDS.has(value));
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function parseDigits(text: string, start: number, length: number): number {
  let value = 0;
  const end = start + length;
  for (let index = start; index < end; index++) {
    const code = text.charCodeAt(index);
    if (code < 48 || code > 57) return -1;
    value = value * 10 + (code - 48);
  }
  return value;
}

/**
 * Fast-path subset of `z.iso.datetime()`: exactly `YYYY-MM-DDTHH:mm:ss.sssZ` with calendar-day and
 * leap-year validation. Any other valid ISO 8601 form falls back to the schema.
 */
function isFastUtcTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 24) return false;
  if (
    value.charCodeAt(4) !== 45 ||
    value.charCodeAt(7) !== 45 ||
    value.charCodeAt(10) !== 84 ||
    value.charCodeAt(13) !== 58 ||
    value.charCodeAt(16) !== 58 ||
    value.charCodeAt(19) !== 46 ||
    value.charCodeAt(23) !== 90
  ) {
    return false;
  }
  const year = parseDigits(value, 0, 4);
  const month = parseDigits(value, 5, 2);
  const day = parseDigits(value, 8, 2);
  if (year < 0 || month < 1 || month > 12 || day < 1) return false;
  const maxDay = month === 2 ? (isLeapYear(year) ? 29 : 28) : (DAYS_IN_MONTH[month - 1] ?? 0);
  if (day > maxDay) return false;
  const hour = parseDigits(value, 11, 2);
  const minute = parseDigits(value, 14, 2);
  const second = parseDigits(value, 17, 2);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    return false;
  }
  return parseDigits(value, 20, 3) >= 0;
}

function optionalCatchCode<Code extends number>(
  value: unknown,
  codes: ReadonlySet<Code>
): Code | null {
  return typeof value === 'number' && codes.has(value as Code) ? (value as Code) : null;
}

function optionalCatchString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function optionalCatchBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function isRoutingModel(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= ROUTING_CANDIDATE_MODEL_MAX_LENGTH &&
    value.isWellFormed() &&
    !value.includes('\0')
  );
}

function isRoutingVariant(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= ROUTING_CANDIDATE_VARIANT_MAX_LENGTH &&
    value.isWellFormed() &&
    !value.includes('\0')
  );
}

function optionalCatchRoutingModel(value: unknown): string | null {
  return isRoutingModel(value) ? value : null;
}

function optionalCatchRoutingVariant(value: unknown): string | null {
  return isRoutingVariant(value) ? value : null;
}

function optionalCatchCandidateCount(value: unknown): number | null {
  return isSafeInteger(value) && value >= 0 && value <= 2147483647 ? value : null;
}

function isAccuracy(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0 && value <= 1;
}

function isNonNegativeCost(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function optionalCatchRoutingCandidates(value: unknown): RoutingCandidate[] | null {
  if (!Array.isArray(value) || value.length > ROUTING_CANDIDATES_MAX_LENGTH) return null;
  const entries: unknown[] = value;
  const candidates: RoutingCandidate[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (!isRecord(entry)) return null;
    const model = entry['model'];
    const rawVariant = entry['variant'];
    const variant = rawVariant === undefined ? null : rawVariant;
    const accuracy = entry['accuracy'];
    const avgCostUsd = entry['avgCostUsd'];
    const rawEstimatedRequestCostUsd = entry['estimatedRequestCostUsd'];
    const estimatedRequestCostUsd =
      rawEstimatedRequestCostUsd === undefined ? null : rawEstimatedRequestCostUsd;
    if (
      !isRoutingModel(model) ||
      !(variant === null || isRoutingVariant(variant)) ||
      !isAccuracy(accuracy) ||
      !isNonNegativeCost(avgCostUsd) ||
      !(estimatedRequestCostUsd === null || isNonNegativeCost(estimatedRequestCostUsd))
    ) {
      return null;
    }
    candidates.push({
      model,
      variant,
      accuracy,
      avgCostUsd,
      estimatedRequestCostUsd,
    });
  }
  return candidates;
}

function parseCore(value: unknown): CoreUsageWireBody | null {
  if (!isRecord(value)) return null;
  const id = own(value, 'id');
  const kiloUserId = own(value, 'kilo_user_id');
  const cost = own(value, 'cost');
  const inputTokens = own(value, 'input_tokens');
  const outputTokens = own(value, 'output_tokens');
  const cacheWriteTokens = own(value, 'cache_write_tokens');
  const cacheHitTokens = own(value, 'cache_hit_tokens');
  const createdAt = own(value, 'created_at');
  const provider = own(value, 'provider');
  const model = own(value, 'model');
  const requestedModel = own(value, 'requested_model');
  const hasError = own(value, 'has_error');
  const organizationId = own(value, 'organization_id');
  const inferenceProvider = own(value, 'inference_provider');
  const projectId = own(value, 'project_id');
  if (
    !isRfcUuid(id) ||
    typeof kiloUserId !== 'string' ||
    !isSafeInteger(cost) ||
    !isSafeInteger(inputTokens) ||
    !isSafeInteger(outputTokens) ||
    !isSafeInteger(cacheWriteTokens) ||
    !isSafeInteger(cacheHitTokens) ||
    !isFastUtcTimestamp(createdAt) ||
    !isStringOrNull(provider) ||
    !isStringOrNull(model) ||
    !isStringOrNull(requestedModel) ||
    !isBoolean(hasError) ||
    !isGuidOrNull(organizationId) ||
    !isStringOrNull(inferenceProvider) ||
    !isStringOrNull(projectId)
  ) {
    return null;
  }
  return {
    id,
    kilo_user_id: kiloUserId,
    cost,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_write_tokens: cacheWriteTokens,
    cache_hit_tokens: cacheHitTokens,
    created_at: createdAt,
    provider,
    model,
    requested_model: requestedModel,
    has_error: hasError,
    organization_id: organizationId,
    inference_provider: inferenceProvider,
    project_id: projectId,
    cache_discount: RETIRED_USAGE_KEYS.core.cache_discount,
    abuse_classification: RETIRED_USAGE_KEYS.core.abuse_classification,
  };
}

function parseMetadata(value: unknown): UsageMetadataWireBody | null {
  if (!isRecord(value)) return null;
  const id = own(value, 'id');
  const createdAt = own(value, 'created_at');
  const httpXForwardedFor = own(value, 'http_x_forwarded_for');
  const httpXVercelIpCity = own(value, 'http_x_vercel_ip_city');
  const httpXVercelIpCountry = own(value, 'http_x_vercel_ip_country');
  const httpXVercelJa4Digest = own(value, 'http_x_vercel_ja4_digest');
  const httpUserAgent = own(value, 'http_user_agent');
  const statusCode = own(value, 'status_code');
  const finishReason = own(value, 'finish_reason');
  const latency = own(value, 'latency');
  const generationTime = own(value, 'generation_time');
  const isByok = own(value, 'is_byok');
  const isUserByok = own(value, 'is_user_byok');
  const streamed = own(value, 'streamed');
  const cancelled = own(value, 'cancelled');
  const editorName = own(value, 'editor_name');
  const apiKind = own(value, 'api_kind');
  const hasTools = own(value, 'has_tools');
  const machineId = own(value, 'machine_id');
  const feature = own(value, 'feature');
  const sessionId = own(value, 'session_id');
  const mode = own(value, 'mode');
  const autoModel = own(value, 'auto_model');
  const marketCost = own(value, 'market_cost');
  const isFree = own(value, 'is_free');

  const rawClientRequestId = value['client_request_id'];
  const clientRequestId = rawClientRequestId === undefined ? null : rawClientRequestId;
  const rawReasoningSetting = value['reasoning_setting'];
  const reasoningSetting = rawReasoningSetting === undefined ? null : rawReasoningSetting;
  const rawInferenceRegion = value['inference_region'];
  const inferenceRegion = rawInferenceRegion === undefined ? null : rawInferenceRegion;
  const rawNonInferenceCost = value['non_inference_cost'];
  const nonInferenceCost = rawNonInferenceCost === undefined ? null : rawNonInferenceCost;
  const rawSystemPromptKind = value['system_prompt_kind'];
  const systemPromptKind = rawSystemPromptKind === undefined ? null : rawSystemPromptKind;

  if (
    typeof id !== 'string' ||
    !isFastUtcTimestamp(createdAt) ||
    !isStringOrNull(httpXForwardedFor) ||
    !isStringOrNull(httpXVercelIpCity) ||
    !isStringOrNull(httpXVercelIpCountry) ||
    !isStringOrNull(httpXVercelJa4Digest) ||
    !isStringOrNull(httpUserAgent) ||
    !isSafeIntegerOrNull(statusCode) ||
    !isStringOrNull(finishReason) ||
    !isFiniteNumberOrNull(latency) ||
    !isFiniteNumberOrNull(generationTime) ||
    !isBooleanOrNull(isByok) ||
    !isBoolean(isUserByok) ||
    !isBooleanOrNull(streamed) ||
    !isBooleanOrNull(cancelled) ||
    !isStringOrNull(editorName) ||
    !isGatewayApiKindOrNull(apiKind) ||
    !isBooleanOrNull(hasTools) ||
    !isStringOrNull(machineId) ||
    !isStringOrNull(feature) ||
    !isStringOrNull(sessionId) ||
    !isStringOrNull(mode) ||
    !isStringOrNull(autoModel) ||
    !isSafeIntegerOrNull(marketCost) ||
    !isBooleanOrNull(isFree) ||
    !isStringOrNull(clientRequestId) ||
    !isStringOrNull(reasoningSetting) ||
    !isStringOrNull(inferenceRegion) ||
    !isSafeIntegerOrNull(nonInferenceCost) ||
    !isStringOrNull(systemPromptKind)
  ) {
    return null;
  }

  return {
    fresh_pick_mode: optionalCatchCode(value['fresh_pick_mode'], ROUTING_MODE_CODE_SET),
    routing_mode_setting: optionalCatchCode(value['routing_mode_setting'], ROUTING_MODE_CODE_SET),
    routing_mode_source: optionalCatchCode(
      value['routing_mode_source'],
      ROUTING_MODE_SOURCE_CODE_SET
    ),
    routing_mode_override: optionalCatchCode(
      value['routing_mode_override'],
      ROUTING_MODE_OVERRIDE_CODE_SET
    ),
    fresh_pick_model: optionalCatchRoutingModel(value['fresh_pick_model']),
    fresh_pick_variant: optionalCatchRoutingVariant(value['fresh_pick_variant']),
    routing_candidates: optionalCatchRoutingCandidates(value['routing_candidates']),
    routing_candidate_count: optionalCatchCandidateCount(value['routing_candidate_count']),
    task_type: optionalCatchCode(value['task_type'], TASK_TYPE_CODE_SET),
    subtask_type: optionalCatchCode(value['subtask_type'], SUBTASK_TYPE_CODE_SET),
    context_complexity: optionalCatchCode(value['context_complexity'], CONTEXT_COMPLEXITY_CODE_SET),
    reasoning_complexity: optionalCatchCode(
      value['reasoning_complexity'],
      REASONING_COMPLEXITY_CODE_SET
    ),
    risk_level: optionalCatchCode(value['risk_level'], RISK_LEVEL_CODE_SET),
    execution_mode: optionalCatchCode(value['execution_mode'], EXECUTION_MODE_CODE_SET),
    routing_outcome: optionalCatchCode(value['routing_outcome'], ROUTING_OUTCOME_CODE_SET),
    classification_source: optionalCatchCode(
      value['classification_source'],
      CLASSIFICATION_SOURCE_CODE_SET
    ),
    switch_reason: optionalCatchCode(value['switch_reason'], SWITCH_REASON_CODE_SET),
    model_switched: optionalCatchBoolean(value['model_switched']),
    requires_tools: optionalCatchBoolean(value['requires_tools']),
    picked_model: optionalCatchString(value['picked_model']),
    picked_variant: optionalCatchString(value['picked_variant']),
    routing_table_version: optionalCatchString(value['routing_table_version']),
    parent_session_id: optionalCatchString(value['parent_session_id']),
    id,
    created_at: createdAt,
    http_x_forwarded_for: httpXForwardedFor,
    http_x_vercel_ip_city: httpXVercelIpCity,
    http_x_vercel_ip_country: httpXVercelIpCountry,
    http_x_vercel_ja4_digest: httpXVercelJa4Digest,
    http_user_agent: httpUserAgent,
    status_code: statusCode,
    finish_reason: finishReason,
    latency,
    generation_time: generationTime,
    is_byok: isByok,
    is_user_byok: isUserByok,
    streamed,
    cancelled,
    editor_name: editorName,
    api_kind: apiKind,
    has_tools: hasTools,
    machine_id: machineId,
    feature,
    session_id: sessionId,
    client_request_id: clientRequestId,
    mode,
    auto_model: autoModel,
    reasoning_setting: reasoningSetting,
    inference_region: inferenceRegion,
    market_cost: marketCost,
    non_inference_cost: nonInferenceCost,
    is_free: isFree,
    system_prompt_kind: systemPromptKind,
    http_x_vercel_ip_latitude: RETIRED_USAGE_KEYS.metadata.http_x_vercel_ip_latitude,
    http_x_vercel_ip_longitude: RETIRED_USAGE_KEYS.metadata.http_x_vercel_ip_longitude,
    has_middle_out_transform: RETIRED_USAGE_KEYS.metadata.has_middle_out_transform,
    upstream_id: RETIRED_USAGE_KEYS.metadata.upstream_id,
    moderation_latency: RETIRED_USAGE_KEYS.metadata.moderation_latency,
    system_prompt_length: RETIRED_USAGE_KEYS.metadata.system_prompt_length,
    max_tokens: RETIRED_USAGE_KEYS.metadata.max_tokens,
    message_id: RETIRED_USAGE_KEYS.metadata.message_id,
  };
}

/**
 * Fast-path validator and wire-body builder for a published LLM usage record.
 *
 * Returns the exact body `toUsageRecordWireBody(UsageRecordRequestSchema.parse(value))` would
 * produce for canonical records, including retired sentinel keys, additive null defaults, and
 * routing metadata catch semantics. Returns `null` for anything outside the strict subset (invalid
 * fields, non-canonical valid formats, `bouncer_usage_event`, oversized bodies handled by the
 * caller, or inherited required fields) so the caller falls back to schema parsing and its
 * rejection diagnostics.
 */
export function parseUsageRecordWireBody(value: unknown): UsageRecordWireBody | null {
  if (!isRecord(value)) return null;
  const priorMicrodollarUsage = own(value, 'prior_microdollar_usage');
  const posthogDistinctId = own(value, 'posthog_distinct_id');
  if (!isSafeInteger(priorMicrodollarUsage) || !isStringOrNull(posthogDistinctId)) return null;

  let includeBouncerNull = false;
  if ('bouncer_usage_event' in value) {
    const bouncerUsageEvent = value['bouncer_usage_event'];
    if (bouncerUsageEvent !== null) return null;
    includeBouncerNull = true;
  }

  const core = parseCore(own(value, 'core'));
  if (core === null) return null;
  const metadata = parseMetadata(own(value, 'metadata'));
  if (metadata === null) return null;

  const body: UsageRecordWireBody = {
    core,
    metadata,
    prior_microdollar_usage: priorMicrodollarUsage,
    posthog_distinct_id: posthogDistinctId,
  };
  if (includeBouncerNull) body.bouncer_usage_event = null;
  return body;
}
