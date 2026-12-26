import {
  ABUSE_CLASSIFICATION,
  CLASSIFICATION_SOURCE_CODES,
  CONTEXT_COMPLEXITY_CODES,
  EXECUTION_MODE_CODES,
  GatewayApiKindSchema,
  isUsageIngestPublishPath,
  REASONING_COMPLEXITY_CODES,
  RISK_LEVEL_CODES,
  ROUTING_CANDIDATE_MODEL_MAX_LENGTH,
  ROUTING_CANDIDATES_MAX_LENGTH,
  ROUTING_CANDIDATE_VARIANT_MAX_LENGTH,
  ROUTING_MODE_CODES,
  ROUTING_MODE_OVERRIDE_CODES,
  ROUTING_MODE_SOURCE_CODES,
  ROUTING_OUTCOME_CODES,
  SUBTASK_TYPE_CODES,
  SWITCH_REASON_CODES,
  TASK_TYPE_CODES,
  USAGE_INGEST_ENKRYPT_USAGE_PATH,
  USAGE_INGEST_EXA_USAGE_PATH,
  USAGE_INGEST_USAGE_PATH,
  UsageRecordRequestSchema,
  toUsageRecordWireBody,
  type BouncerUsageEventEnqueue,
  type EnkryptUsageBatchQueueMessage,
  type EnkryptUsageQueueMessage,
  type ExaUsageQueueMessage,
  type LlmUsageQueueMessage,
  type UsageQueueMessage,
  type UsageRecordRequest,
} from '@kilocode/usage-contracts';
import { logSafely, queueMetrics } from './diagnostics';
import {
  authorizePublish,
  publishResourceMetadata,
  type PublishAuthEnv,
  type PublishAuthFields,
} from './publish-auth';
import { handlePublishEnkryptUsage } from './publish-enkrypt-usage';
import { handlePublishExaUsage } from './publish-exa-usage';
import { errorName, errorResponse, readBoundedJsonBody } from './publish-body';
import { schemaRejectionDetails } from './rejection-diagnostics';
import { RESOURCE_METADATA_PATH } from './sts';
import {
  parseTraceContext,
  toQueueTraceCarrier,
  type QueueTraceCarrier,
  type TraceContext,
} from './trace';

export type Env = Omit<
  CloudflareEnv,
  | 'USAGE_INGEST_QUEUE'
  | 'USAGE_INGEST_HEDGE_QUEUE'
  | 'USAGE_INGEST_ENKRYPT_QUEUE'
  | 'USAGE_WRITER_URL'
  // `StsEnv` (sts.ts) types the STS binding and vars, `StsCanaryEnv` (sts-canary.ts) the canary's.
  | 'INTERNAL_AUTH_COUNTER'
  | 'STS'
  | 'STS_URL'
  | 'STS_ENVIRONMENT'
  | 'WEB_STS_CANARY_URL'
> &
  PublishAuthEnv & {
    USAGE_INGEST_QUEUE: Queue<UsageQueueMessage>;
    USAGE_INGEST_HEDGE_QUEUE?: Queue<UsageQueueMessage>;
    /** Enkrypt usage and Exa fallback usage; the name predates Exa joining it. */
    USAGE_INGEST_ENKRYPT_QUEUE: Queue<
      EnkryptUsageQueueMessage | EnkryptUsageBatchQueueMessage | ExaUsageQueueMessage
    >;
    USAGE_WRITER_URL?: string;
    USAGE_WRITER_PROTECTION_BYPASS?: string;
  };

// Queues allow 128,000 bytes including internal metadata; leave 8,000 bytes of headroom.
export const MAX_USAGE_BYTES = 120_000;

// Leave headroom for bounded schema expansion (Zod defaults and canonical number formatting).
const FAST_PATH_MAX_RAW_BYTES = Math.floor(MAX_USAGE_BYTES / 2);

const HEDGE_DELAY_MS = 1000;

const RETIRED_CORE_WIRE_FIELDS = {
  cache_discount: null,
  abuse_classification: ABUSE_CLASSIFICATION.NOT_CLASSIFIED,
} as const;

const RETIRED_METADATA_WIRE_FIELDS = {
  http_x_vercel_ip_latitude: null,
  http_x_vercel_ip_longitude: null,
  has_middle_out_transform: null,
  upstream_id: null,
  moderation_latency: null,
  system_prompt_length: null,
  max_tokens: null,
  message_id: '<missing>',
} as const;

type CoreUsage = UsageRecordRequest['core'];
type MetadataUsage = UsageRecordRequest['metadata'];
type ApiKind = NonNullable<MetadataUsage['api_kind']>;
type RoutingCandidate = NonNullable<MetadataUsage['routing_candidates']>[number];
type QueueUsage = LlmUsageQueueMessage & QueueTraceCarrier;

type CoreUsageWithWireFields = CoreUsage & Partial<typeof RETIRED_CORE_WIRE_FIELDS>;
type MetadataUsageWithWireFields = MetadataUsage & Partial<typeof RETIRED_METADATA_WIRE_FIELDS>;

const EMPTY_WIRE_FIELDS = {} as const;

const UUID_PATTERN =
  /^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;
const GUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const UTC_DATETIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?Z$/;

const GATEWAY_API_KINDS: ReadonlySet<string> = new Set(GatewayApiKindSchema.options);

function codeSet<Codes extends object>(
  codes: Codes
): ReadonlySet<Extract<Codes[keyof Codes], number>> {
  return new Set<Extract<Codes[keyof Codes], number>>(
    Object.values(codes) as Extract<Codes[keyof Codes], number>[]
  );
}

const ROUTING_MODE_VALUES = codeSet(ROUTING_MODE_CODES);
const ROUTING_MODE_SOURCE_VALUES = codeSet(ROUTING_MODE_SOURCE_CODES);
const ROUTING_MODE_OVERRIDE_VALUES = codeSet(ROUTING_MODE_OVERRIDE_CODES);
const TASK_TYPE_VALUES = codeSet(TASK_TYPE_CODES);
const SUBTASK_TYPE_VALUES = codeSet(SUBTASK_TYPE_CODES);
const CONTEXT_COMPLEXITY_VALUES = codeSet(CONTEXT_COMPLEXITY_CODES);
const REASONING_COMPLEXITY_VALUES = codeSet(REASONING_COMPLEXITY_CODES);
const RISK_LEVEL_VALUES = codeSet(RISK_LEVEL_CODES);
const EXECUTION_MODE_VALUES = codeSet(EXECUTION_MODE_CODES);
const ROUTING_OUTCOME_VALUES = codeSet(ROUTING_OUTCOME_CODES);
const CLASSIFICATION_SOURCE_VALUES = codeSet(CLASSIFICATION_SOURCE_CODES);
const SWITCH_REASON_VALUES = codeSet(SWITCH_REASON_CODES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isNullableBoolean(value: unknown): value is boolean | null {
  return value === null || typeof value === 'boolean';
}

function isNullableFiniteNumber(value: unknown): value is number | null {
  return value === null || isFiniteNumber(value);
}

function isNullableSafeInteger(value: unknown): value is number | null {
  return value === null || isSafeInteger(value);
}

function isNullableApiKind(value: unknown): value is ApiKind | null {
  return value === null || (typeof value === 'string' && GATEWAY_API_KINDS.has(value));
}

function isWellFormedBoundedString(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLength &&
    value.isWellFormed() &&
    !value.includes('\0')
  );
}

function isIsoUtcDatetime(value: string): boolean {
  const match = UTC_DATETIME_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
  let maxDay = 31;
  if (month === 2) {
    const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    maxDay = leapYear ? 29 : 28;
  } else if (month === 4 || month === 6 || month === 9 || month === 11) {
    maxDay = 30;
  }
  return day >= 1 && day <= maxDay;
}

function codeOrNull<Code extends number>(value: unknown, allowed: ReadonlySet<Code>): Code | null {
  if (typeof value !== 'number') return null;
  return allowed.has(value as Code) ? (value as Code) : null;
}

function booleanOrNull(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function boundedReportStringOrNull(value: unknown, maxLength: number): string | null {
  return isWellFormedBoundedString(value, maxLength) ? value : null;
}

function routingCandidateCountOrNull(value: unknown): number | null {
  return isSafeInteger(value) && value >= 0 && value <= 2147483647 ? value : null;
}

function parseRoutingCandidates(value: unknown): RoutingCandidate[] | null {
  if (!Array.isArray(value) || value.length > ROUTING_CANDIDATES_MAX_LENGTH) return null;
  const items: unknown[] = value;
  const candidates: RoutingCandidate[] = [];
  for (let index = 0; index < items.length; index++) {
    const raw = items[index];
    if (!isRecord(raw)) return null;
    const model = raw.model;
    if (!isWellFormedBoundedString(model, ROUTING_CANDIDATE_MODEL_MAX_LENGTH)) return null;
    const rawVariant = raw.variant;
    let variant: string | null;
    if (rawVariant === undefined || rawVariant === null) {
      variant = null;
    } else if (isWellFormedBoundedString(rawVariant, ROUTING_CANDIDATE_VARIANT_MAX_LENGTH)) {
      variant = rawVariant;
    } else {
      return null;
    }
    const accuracy = raw.accuracy;
    if (!isFiniteNumber(accuracy) || accuracy < 0 || accuracy > 1) return null;
    const avgCostUsd = raw.avgCostUsd;
    if (!isFiniteNumber(avgCostUsd) || avgCostUsd < 0) return null;
    let estimatedRequestCostUsd: number | null;
    const rawEstimated = raw.estimatedRequestCostUsd;
    if (rawEstimated === undefined || rawEstimated === null) {
      estimatedRequestCostUsd = null;
    } else if (isFiniteNumber(rawEstimated) && rawEstimated >= 0) {
      estimatedRequestCostUsd = rawEstimated;
    } else {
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

function parseBouncerUsageEvent(value: unknown): BouncerUsageEventEnqueue | null {
  if (!isRecord(value)) return null;
  const requestId = value.request_id;
  if (typeof requestId !== 'string' || requestId.length === 0) return null;
  const payload = value.payload;
  if (!isRecord(payload) || Object.hasOwn(payload, '__proto__')) return null;
  return { request_id: requestId, payload };
}

function parseCoreUsage(
  value: unknown,
  includeWireFields: boolean
): CoreUsageWithWireFields | null {
  if (!isRecord(value)) return null;
  const id = value.id;
  if (typeof id !== 'string' || !UUID_PATTERN.test(id)) return null;
  const kiloUserId = value.kilo_user_id;
  if (typeof kiloUserId !== 'string') return null;
  const cost = value.cost;
  if (!isSafeInteger(cost)) return null;
  const inputTokens = value.input_tokens;
  if (!isSafeInteger(inputTokens)) return null;
  const outputTokens = value.output_tokens;
  if (!isSafeInteger(outputTokens)) return null;
  const cacheWriteTokens = value.cache_write_tokens;
  if (!isSafeInteger(cacheWriteTokens)) return null;
  const cacheHitTokens = value.cache_hit_tokens;
  if (!isSafeInteger(cacheHitTokens)) return null;
  const createdAt = value.created_at;
  if (typeof createdAt !== 'string' || !isIsoUtcDatetime(createdAt)) return null;
  const provider = value.provider;
  if (!isNullableString(provider)) return null;
  const model = value.model;
  if (!isNullableString(model)) return null;
  const requestedModel = value.requested_model;
  if (!isNullableString(requestedModel)) return null;
  const hasError = value.has_error;
  if (typeof hasError !== 'boolean') return null;
  const organizationId = value.organization_id;
  if (organizationId !== null) {
    if (typeof organizationId !== 'string' || !GUID_PATTERN.test(organizationId)) {
      return null;
    }
  }
  const inferenceProvider = value.inference_provider;
  if (!isNullableString(inferenceProvider)) return null;
  const projectId = value.project_id;
  if (!isNullableString(projectId)) return null;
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
    ...(includeWireFields ? RETIRED_CORE_WIRE_FIELDS : EMPTY_WIRE_FIELDS),
  };
}

function parseMetadataUsage(
  value: unknown,
  includeWireFields: boolean
): MetadataUsageWithWireFields | null {
  if (!isRecord(value)) return null;

  const freshPickMode = codeOrNull(value.fresh_pick_mode, ROUTING_MODE_VALUES);
  const routingModeSetting = codeOrNull(value.routing_mode_setting, ROUTING_MODE_VALUES);
  const routingModeSource = codeOrNull(value.routing_mode_source, ROUTING_MODE_SOURCE_VALUES);
  const routingModeOverride = codeOrNull(value.routing_mode_override, ROUTING_MODE_OVERRIDE_VALUES);
  const freshPickModel = boundedReportStringOrNull(
    value.fresh_pick_model,
    ROUTING_CANDIDATE_MODEL_MAX_LENGTH
  );
  const freshPickVariant = boundedReportStringOrNull(
    value.fresh_pick_variant,
    ROUTING_CANDIDATE_VARIANT_MAX_LENGTH
  );
  const routingCandidates = parseRoutingCandidates(value.routing_candidates);
  const routingCandidateCount = routingCandidateCountOrNull(value.routing_candidate_count);
  const taskType = codeOrNull(value.task_type, TASK_TYPE_VALUES);
  const subtaskType = codeOrNull(value.subtask_type, SUBTASK_TYPE_VALUES);
  const contextComplexity = codeOrNull(value.context_complexity, CONTEXT_COMPLEXITY_VALUES);
  const reasoningComplexity = codeOrNull(value.reasoning_complexity, REASONING_COMPLEXITY_VALUES);
  const riskLevel = codeOrNull(value.risk_level, RISK_LEVEL_VALUES);
  const executionMode = codeOrNull(value.execution_mode, EXECUTION_MODE_VALUES);
  const routingOutcome = codeOrNull(value.routing_outcome, ROUTING_OUTCOME_VALUES);
  const classificationSource = codeOrNull(
    value.classification_source,
    CLASSIFICATION_SOURCE_VALUES
  );
  const switchReason = codeOrNull(value.switch_reason, SWITCH_REASON_VALUES);
  const modelSwitched = booleanOrNull(value.model_switched);
  const requiresTools = booleanOrNull(value.requires_tools);
  const pickedModel = stringOrNull(value.picked_model);
  const pickedVariant = stringOrNull(value.picked_variant);
  const routingTableVersion = stringOrNull(value.routing_table_version);
  const parentSessionId = stringOrNull(value.parent_session_id);

  const id = value.id;
  if (typeof id !== 'string') return null;
  const createdAt = value.created_at;
  if (typeof createdAt !== 'string' || !isIsoUtcDatetime(createdAt)) return null;
  const httpXForwardedFor = value.http_x_forwarded_for;
  if (!isNullableString(httpXForwardedFor)) return null;
  const httpXVercelIpCity = value.http_x_vercel_ip_city;
  if (!isNullableString(httpXVercelIpCity)) return null;
  const httpXVercelIpCountry = value.http_x_vercel_ip_country;
  if (!isNullableString(httpXVercelIpCountry)) return null;
  const httpXVercelIpJa4Digest = value.http_x_vercel_ja4_digest;
  if (!isNullableString(httpXVercelIpJa4Digest)) return null;
  const httpUserAgent = value.http_user_agent;
  if (!isNullableString(httpUserAgent)) return null;
  const statusCode = value.status_code;
  if (!isNullableSafeInteger(statusCode)) return null;
  const finishReason = value.finish_reason;
  if (!isNullableString(finishReason)) return null;
  const latency = value.latency;
  if (!isNullableFiniteNumber(latency)) return null;
  const generationTime = value.generation_time;
  if (!isNullableFiniteNumber(generationTime)) return null;
  const isByok = value.is_byok;
  if (!isNullableBoolean(isByok)) return null;
  const isUserByok = value.is_user_byok;
  if (typeof isUserByok !== 'boolean') return null;
  const streamed = value.streamed;
  if (!isNullableBoolean(streamed)) return null;
  const cancelled = value.cancelled;
  if (!isNullableBoolean(cancelled)) return null;
  const editorName = value.editor_name;
  if (!isNullableString(editorName)) return null;
  const apiKind = value.api_kind;
  if (!isNullableApiKind(apiKind)) return null;
  const hasTools = value.has_tools;
  if (!isNullableBoolean(hasTools)) return null;
  const machineId = value.machine_id;
  if (!isNullableString(machineId)) return null;
  const feature = value.feature;
  if (!isNullableString(feature)) return null;
  const sessionId = value.session_id;
  if (!isNullableString(sessionId)) return null;
  const clientRequestId = value.client_request_id;
  if (clientRequestId !== undefined && !isNullableString(clientRequestId)) return null;
  const mode = value.mode;
  if (!isNullableString(mode)) return null;
  const autoModel = value.auto_model;
  if (!isNullableString(autoModel)) return null;
  const reasoningSetting = value.reasoning_setting;
  if (reasoningSetting !== undefined && !isNullableString(reasoningSetting)) return null;
  const inferenceRegion = value.inference_region;
  if (inferenceRegion !== undefined && !isNullableString(inferenceRegion)) return null;
  const marketCost = value.market_cost;
  if (!isNullableSafeInteger(marketCost)) return null;
  const nonInferenceCost = value.non_inference_cost;
  if (nonInferenceCost !== undefined && !isNullableSafeInteger(nonInferenceCost)) return null;
  const isFree = value.is_free;
  if (!isNullableBoolean(isFree)) return null;
  const systemPromptKind = value.system_prompt_kind;
  if (systemPromptKind !== undefined && !isNullableString(systemPromptKind)) return null;

  return {
    fresh_pick_mode: freshPickMode,
    routing_mode_setting: routingModeSetting,
    routing_mode_source: routingModeSource,
    routing_mode_override: routingModeOverride,
    fresh_pick_model: freshPickModel,
    fresh_pick_variant: freshPickVariant,
    routing_candidates: routingCandidates,
    routing_candidate_count: routingCandidateCount,
    task_type: taskType,
    subtask_type: subtaskType,
    context_complexity: contextComplexity,
    reasoning_complexity: reasoningComplexity,
    risk_level: riskLevel,
    execution_mode: executionMode,
    routing_outcome: routingOutcome,
    classification_source: classificationSource,
    switch_reason: switchReason,
    model_switched: modelSwitched,
    requires_tools: requiresTools,
    picked_model: pickedModel,
    picked_variant: pickedVariant,
    routing_table_version: routingTableVersion,
    parent_session_id: parentSessionId,
    id,
    created_at: createdAt,
    http_x_forwarded_for: httpXForwardedFor,
    http_x_vercel_ip_city: httpXVercelIpCity,
    http_x_vercel_ip_country: httpXVercelIpCountry,
    http_x_vercel_ja4_digest: httpXVercelIpJa4Digest,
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
    client_request_id: clientRequestId ?? null,
    mode,
    auto_model: autoModel,
    reasoning_setting: reasoningSetting ?? null,
    inference_region: inferenceRegion ?? null,
    market_cost: marketCost,
    non_inference_cost: nonInferenceCost ?? null,
    is_free: isFree,
    system_prompt_kind: systemPromptKind ?? null,
    ...(includeWireFields ? RETIRED_METADATA_WIRE_FIELDS : EMPTY_WIRE_FIELDS),
  };
}

function queueTraceContext(trace: TraceContext): { traceparent: string; tracestate?: string } {
  return trace.tracestate === undefined
    ? { traceparent: trace.traceparent }
    : { traceparent: trace.traceparent, tracestate: trace.tracestate };
}

function buildQueueMessage(
  core: CoreUsageWithWireFields,
  metadata: MetadataUsageWithWireFields,
  priorMicrodollarUsage: number,
  posthogDistinctId: string | null,
  bouncerUsageEvent: BouncerUsageEventEnqueue | null | undefined,
  trace: TraceContext | undefined
): QueueUsage {
  if (bouncerUsageEvent === undefined) {
    if (trace === undefined) {
      return {
        core,
        metadata,
        prior_microdollar_usage: priorMicrodollarUsage,
        posthog_distinct_id: posthogDistinctId,
      };
    }
    return {
      core,
      metadata,
      prior_microdollar_usage: priorMicrodollarUsage,
      posthog_distinct_id: posthogDistinctId,
      trace_context: queueTraceContext(trace),
    };
  }
  if (trace === undefined) {
    return {
      core,
      metadata,
      prior_microdollar_usage: priorMicrodollarUsage,
      posthog_distinct_id: posthogDistinctId,
      bouncer_usage_event: bouncerUsageEvent,
    };
  }
  return {
    core,
    metadata,
    prior_microdollar_usage: priorMicrodollarUsage,
    posthog_distinct_id: posthogDistinctId,
    bouncer_usage_event: bouncerUsageEvent,
    trace_context: queueTraceContext(trace),
  };
}

function attachTraceContext(usage: QueueTraceCarrier, trace: TraceContext | undefined): void {
  if (trace !== undefined) usage.trace_context = queueTraceContext(trace);
}

export function parseUsageRecordFast(
  raw: unknown,
  wireReady: boolean,
  trace: TraceContext | undefined
): QueueUsage | null {
  if (!isRecord(raw)) return null;
  const core = parseCoreUsage(raw.core, wireReady);
  if (core === null) return null;
  const metadata = parseMetadataUsage(raw.metadata, wireReady);
  if (metadata === null) return null;
  const priorMicrodollarUsage = raw.prior_microdollar_usage;
  if (!isSafeInteger(priorMicrodollarUsage)) return null;
  const posthogDistinctId = raw.posthog_distinct_id;
  if (!isNullableString(posthogDistinctId)) return null;

  let bouncerUsageEvent: BouncerUsageEventEnqueue | null | undefined;
  if (Object.hasOwn(raw, 'bouncer_usage_event')) {
    const rawBouncerUsageEvent = raw.bouncer_usage_event;
    if (rawBouncerUsageEvent === null) {
      bouncerUsageEvent = null;
    } else {
      const parsedBouncerUsageEvent = parseBouncerUsageEvent(rawBouncerUsageEvent);
      if (parsedBouncerUsageEvent === null) return null;
      bouncerUsageEvent = parsedBouncerUsageEvent;
    }
  }

  return buildQueueMessage(
    core,
    metadata,
    priorMicrodollarUsage,
    posthogDistinctId,
    bouncerUsageEvent,
    wireReady ? trace : undefined
  );
}

/** Exact UTF-8 byte length check without allocating an encoded buffer. */
function exceedsUtf8ByteLimit(text: string, limit: number): boolean {
  // UTF-8 encodes every UTF-16 code unit in at least one byte.
  if (text.length > limit) return true;
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
    if (bytes > limit) return true;
  }
  return false;
}

async function handlePublishUsage(
  request: Request,
  env: Env,
  entryAtMs: number,
  ctx?: ExecutionContext
): Promise<Response> {
  const auth = await authorizePublish(request, env, USAGE_INGEST_USAGE_PATH, ctx);
  if (auth instanceof Response) return auth;

  const trace = parseTraceContext(request.headers);

  const body = await readBoundedJsonBody(request, MAX_USAGE_BYTES, category =>
    logSafely('warn', () => ({ event: 'usage_ingest_rejected', category }))
  );
  if (!body.ok) return body.response;
  const rawBouncerUsageEvent = isRecord(body.value) ? body.value.bouncer_usage_event : undefined;
  const fastPath = body.byteLength <= FAST_PATH_MAX_RAW_BYTES && rawBouncerUsageEvent == null;
  const parsed = parseUsageRecordFast(body.value, fastPath, trace);
  if (parsed === null) {
    const result = UsageRecordRequestSchema.safeParse(body.value);
    if (!result.success) {
      logSafely('warn', () => ({
        event: 'usage_ingest_rejected',
        category: 'schema_failure',
        ...schemaRejectionDetails(result.error, body.value),
      }));
      return errorResponse('Invalid usage payload', 400);
    }

    const needsSerializationCheck =
      body.byteLength > FAST_PATH_MAX_RAW_BYTES || result.data.bouncer_usage_event != null;
    if (needsSerializationCheck) {
      try {
        if (exceedsUtf8ByteLimit(JSON.stringify(result.data), MAX_USAGE_BYTES)) {
          return errorResponse('Usage payload too large', 413);
        }
      } catch {
        return errorResponse('Usage payload too large', 413);
      }
    }

    // The queued body, with the retired usage keys, so a rolled-back consumer still accepts it.
    // They are measured outside the limit: their fixed size fits the queue headroom, and counting
    // them could reject a record that fit before the padding.
    const fallbackUsage: LlmUsageQueueMessage = {
      ...toUsageRecordWireBody(result.data),
      ...toQueueTraceCarrier(trace),
    };
    return publishWithHedge(fallbackUsage, env, entryAtMs, auth, trace?.traceId, ctx);
  }

  if (!fastPath) {
    try {
      if (exceedsUtf8ByteLimit(JSON.stringify(parsed), MAX_USAGE_BYTES)) {
        return errorResponse('Usage payload too large', 413);
      }
    } catch {
      return errorResponse('Usage payload too large', 413);
    }
    Object.assign(parsed.core, RETIRED_CORE_WIRE_FIELDS);
    Object.assign(parsed.metadata, RETIRED_METADATA_WIRE_FIELDS);
    attachTraceContext(parsed, trace);
  }

  return publishWithHedge(parsed, env, entryAtMs, auth, trace?.traceId, ctx);
}

type StartedSend = {
  pending: Promise<unknown>;
  sendStartedAt: number;
  accepted: Promise<boolean>;
  traceId?: string;
};

function logEnqueueUnavailable(usageId: string, sendStartedAt: number, traceId?: string): void {
  logSafely('warn', () => ({
    event: 'usage_ingest_enqueue',
    usage_id: usageId,
    outcome: 'unavailable',
    after_send_at_ms: Date.now(),
    send_duration_ms: Math.round(performance.now() - sendStartedAt),
    ...(traceId === undefined ? {} : { trace_id: traceId }),
  }));
}

function startSend(
  usage: LlmUsageQueueMessage,
  env: Env,
  entryAtMs: number,
  auth: PublishAuthFields,
  traceId: string | undefined,
  ctx: ExecutionContext | undefined
): StartedSend | Response {
  const beforeSendAtMs = Date.now();
  logSafely('info', () => ({
    event: 'usage_ingest_enqueue_start',
    usage_id: usage.core.id,
    publisher_entry_at_ms: entryAtMs,
    before_send_at_ms: beforeSendAtMs,
    ...(traceId === undefined ? {} : { trace_id: traceId }),
    ...auth,
  }));
  const sendStartedAt = performance.now();
  let pending: Promise<unknown>;
  try {
    pending = env.USAGE_INGEST_QUEUE.send(usage satisfies LlmUsageQueueMessage, {
      contentType: 'json',
    });
  } catch {
    logEnqueueUnavailable(usage.core.id, sendStartedAt, traceId);
    return errorResponse('Queue unavailable', 503);
  }
  const usageId = usage.core.id;
  const accepted = pending.then(
    response => {
      logSafely('info', () => ({
        event: 'usage_ingest_enqueue',
        usage_id: usageId,
        outcome: 'accepted',
        publisher_entry_at_ms: entryAtMs,
        before_send_at_ms: beforeSendAtMs,
        after_send_at_ms: Date.now(),
        send_duration_ms: Math.round(performance.now() - sendStartedAt),
        ...(traceId === undefined ? {} : { trace_id: traceId }),
        ...queueMetrics(response),
      }));
      return true;
    },
    () => {
      if (ctx) {
        logSafely('warn', () => ({
          event: 'usage_ingest_enqueue_observed',
          usage_id: usageId,
          outcome: 'unavailable',
          send_duration_ms: Math.round(performance.now() - sendStartedAt),
        }));
      }
      return false;
    }
  );
  if (ctx) {
    try {
      ctx.waitUntil(accepted);
    } catch {
      // The response path still awaits the same observation when registration fails.
      logSafely('warn', () => ({
        event: 'usage_ingest_enqueue_observation_unregistered',
        usage_id: usageId,
      }));
    }
  }
  return { pending, sendStartedAt, accepted, traceId };
}

async function finishSend(send: StartedSend, usageId: string): Promise<Response> {
  if (await send.accepted) return new Response(null, { status: 202 });
  logEnqueueUnavailable(usageId, send.sendStartedAt, send.traceId);
  return errorResponse('Queue unavailable', 503);
}

type SendOutcome = 'accepted' | 'unavailable' | 'not_configured' | 'unregistered';
type SendResult = { outcome: SendOutcome; durationMs?: number; errorName?: string };
type Winner = 'main' | 'hedge' | 'none';

function unavailable(startedAt: number, error: unknown): SendResult {
  return {
    outcome: 'unavailable',
    durationMs: Math.round(performance.now() - startedAt),
    errorName: errorName(error),
  };
}

function settleSend(pending: Promise<unknown>, startedAt: number): Promise<SendResult> {
  return pending.then(
    () => ({ outcome: 'accepted', durationMs: Math.round(performance.now() - startedAt) }),
    (error: unknown) => unavailable(startedAt, error)
  );
}

function keepAlive(
  work: Promise<unknown>,
  ctx: ExecutionContext | undefined,
  usageId: string,
  stage: 'hedge_send' | 'hedge_summary'
): boolean {
  if (!ctx) return false;
  try {
    ctx.waitUntil(work);
    return true;
  } catch (error) {
    logSafely('warn', () => ({
      event: 'usage_ingest_hedge_unregistered',
      usage_id: usageId,
      stage,
      error_name: errorName(error),
    }));
    return false;
  }
}

/**
 * The hedge send is never retried and never rejects. Without a registered request lifetime it
 * is not sent, so the request keeps waiting on the main send exactly as without a hedge.
 */
function startHedgeSend(
  usage: LlmUsageQueueMessage,
  env: Env,
  ctx: ExecutionContext | undefined
): Promise<SendResult> {
  const queue = env.USAGE_INGEST_HEDGE_QUEUE;
  if (!queue) return Promise.resolve({ outcome: 'not_configured' });
  const lifetime = Promise.withResolvers<void>();
  if (!keepAlive(lifetime.promise, ctx, usage.core.id, 'hedge_send')) {
    return Promise.resolve({ outcome: 'unregistered' });
  }
  const startedAt = performance.now();
  let result: Promise<SendResult>;
  try {
    result = settleSend(
      queue.send(usage satisfies LlmUsageQueueMessage, { contentType: 'json' }),
      startedAt
    );
  } catch (error) {
    result = Promise.resolve(unavailable(startedAt, error));
  }
  return result.then(settled => {
    lifetime.resolve();
    return settled;
  });
}

/** A failure on one side never decides the response while the other side can still accept. */
async function firstAcceptance(
  main: Promise<SendResult>,
  hedge: Promise<SendResult>
): Promise<Winner> {
  const first = await Promise.race([
    main.then(result => ({ side: 'main' as const, result })),
    hedge.then(result => ({ side: 'hedge' as const, result })),
  ]);
  if (first.result.outcome === 'accepted') return first.side;
  const otherSide = first.side === 'main' ? 'hedge' : 'main';
  const other = await (otherSide === 'main' ? main : hedge);
  return other.outcome === 'accepted' ? otherSide : 'none';
}

function logHedge(
  usageId: string,
  delayMs: number,
  winner: Winner,
  main: SendResult,
  hedge: SendResult
): void {
  logSafely(winner === 'none' ? 'warn' : 'info', () => ({
    event: 'usage_ingest_hedge',
    usage_id: usageId,
    hedge_delay_ms: delayMs,
    winner,
    main_outcome: main.outcome,
    ...(main.durationMs === undefined ? {} : { main_send_duration_ms: main.durationMs }),
    ...(main.errorName === undefined ? {} : { main_error_name: main.errorName }),
    hedge_outcome: hedge.outcome,
    ...(hedge.durationMs === undefined ? {} : { hedge_send_duration_ms: hedge.durationMs }),
    ...(hedge.errorName === undefined ? {} : { hedge_error_name: hedge.errorName }),
  }));
}

async function publishWithHedge(
  usage: LlmUsageQueueMessage,
  env: Env,
  entryAtMs: number,
  auth: PublishAuthFields,
  traceId: string | undefined,
  ctx: ExecutionContext | undefined
): Promise<Response> {
  const usageId = usage.core.id;
  const send = startSend(usage, env, entryAtMs, auth, traceId, ctx);
  if (send instanceof Response) return send;
  const delayMs = HEDGE_DELAY_MS;
  const main = settleSend(send.pending, send.sendStartedAt);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hedgeDue = new Promise<'hedge_due'>(resolve => {
    timer = setTimeout(() => resolve('hedge_due'), delayMs);
  });
  const beforeHedge = await Promise.race([main, hedgeDue]);
  clearTimeout(timer);
  if (beforeHedge !== 'hedge_due') return finishSend(send, usageId);

  const hedge = startHedgeSend(usage, env, ctx);
  const winner = await firstAcceptance(main, hedge);
  let response: Response;
  let mainLogged: Promise<unknown>;
  if (winner === 'hedge') {
    response = new Response(null, { status: 202 });
    mainLogged = finishSend(send, usageId);
  } else {
    response = await finishSend(send, usageId);
    mainLogged = Promise.resolve();
  }
  const summary = Promise.all([main, hedge, mainLogged]).then(([mainResult, hedgeResult]) =>
    logHedge(usageId, delayMs, winner, mainResult, hedgeResult)
  );
  keepAlive(summary, ctx, usageId, 'hedge_summary');
  return response;
}

export async function handleFetch(
  request: Request,
  env: Env,
  ctx?: ExecutionContext
): Promise<Response> {
  const entryAtMs = Date.now();
  const pathname = new URL(request.url).pathname;
  if (pathname === RESOURCE_METADATA_PATH) {
    const metadata = publishResourceMetadata(env);
    if (metadata !== null) {
      if (request.method !== 'GET') {
        return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET' } });
      }
      return metadata;
    }
  }
  if (!isUsageIngestPublishPath(pathname)) {
    return new Response('Not Found', { status: 404 });
  }
  if (request.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
  }
  switch (pathname) {
    case USAGE_INGEST_USAGE_PATH:
      return handlePublishUsage(request, env, entryAtMs, ctx);
    case USAGE_INGEST_ENKRYPT_USAGE_PATH:
      return handlePublishEnkryptUsage(request, env, entryAtMs, ctx);
    case USAGE_INGEST_EXA_USAGE_PATH:
      return handlePublishExaUsage(request, env, entryAtMs, ctx);
    default: {
      const unreachable: never = pathname;
      void unreachable;
      return new Response('Not Found', { status: 404 });
    }
  }
}
