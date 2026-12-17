import {
  api_kind,
  auto_model,
  byok_api_keys,
  editor_name,
  feature,
  finish_reason,
  http_user_agent,
  inference_region,
  kilocode_users,
  microdollar_usage,
  microdollar_usage_metadata,
  mode,
  reasoning_setting,
  routing_model,
  routing_table_version,
  routing_variant,
} from '@kilocode/db/schema';
import { isByokPrivateProviderId } from '@kilocode/db/schema-types';
import {
  CLASSIFICATION_SOURCE_CODES,
  CONTEXT_COMPLEXITY_CODES,
  EXECUTION_MODE_CODES,
  REASONING_COMPLEXITY_CODES,
  RISK_LEVEL_CODES,
  ROUTING_MODE_CODES,
  ROUTING_MODE_OVERRIDE_CODES,
  ROUTING_MODE_SOURCE_CODES,
  ROUTING_OUTCOME_CODES,
  SUBTASK_TYPE_CODES,
  SWITCH_REASON_CODES,
  TASK_TYPE_CODES,
} from '@kilocode/usage-contracts';
import { CLAUDE_BILLING_PROVIDER_ID } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/provider-id';
import { OPENAI_CHATGPT_PROVIDER_ID } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/provider-id';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { readAiProviderMetadata } from '@kilocode/web-shared/lib/r2/ai-provider-metadata-bucket';
import { archivedKiloFacts, isUpstreamIdRecord } from '@kilocode/web-shared/lib/r2/upstream-id';
import { and, desc, eq, gt, inArray, isNull, lte, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  REQUEST_LOG_AUTO_MODELS,
  REQUEST_LOGS_LIMIT,
  REQUEST_LOGS_WINDOW_HOURS,
  type RequestLogListFilters,
} from '@/lib/request-logs/filters';
import { microdollarUsageModelStartsWith } from '@/lib/request-logs/model-prefix';
import { formatRequestLogProvider } from '@/lib/request-logs/provider-label';
import {
  parseRoutingDetails,
  type RequestLogRoutingDetails,
} from '@/lib/request-logs/routing-details';
import { timedUsageQuery } from '@/lib/usage-query';
import { getUserAgentName } from '@/lib/user-agent';

const LOG_SOURCE = 'request-logs';

/** Whose requests a request log shows: an organization's, or a user's own personal requests. */
export type RequestLogScope =
  | { kind: 'organization'; organizationId: string }
  | { kind: 'personal'; kiloUserId: string };

export type RequestLogMetadata =
  | { status: 'available'; routing: RequestLogRoutingDetails }
  | { status: 'not-found' | 'not-configured' | 'unreadable' };

/** Personal requests are the user's requests made outside any organization. */
function requestsInScope(scope: RequestLogScope): SQL | undefined {
  return scope.kind === 'organization'
    ? eq(microdollar_usage.organization_id, scope.organizationId)
    : and(
        eq(microdollar_usage.kilo_user_id, scope.kiloUserId),
        isNull(microdollar_usage.organization_id)
      );
}

/** The names of the organization's private providers that served the given rows, by provider id. */
export async function loadPrivateProviderNames(
  scope: RequestLogScope,
  inferenceProviders: ReadonlyArray<string | null>
): Promise<Map<string, string>> {
  // Private providers belong to organizations.
  if (scope.kind !== 'organization') return new Map();
  const providerIds = [...new Set(inferenceProviders.filter(isByokPrivateProviderId))];
  if (providerIds.length === 0) return new Map();
  const keys = await readDb
    .select({
      provider_id: byok_api_keys.provider_id,
      name: sql<string | null>`${byok_api_keys.settings}->'private_provider'->>'name'`,
    })
    .from(byok_api_keys)
    .where(
      and(
        eq(byok_api_keys.organization_id, scope.organizationId),
        inArray(byok_api_keys.provider_id, providerIds)
      )
    );
  return new Map(keys.flatMap(({ provider_id, name }) => (name ? [[provider_id, name]] : [])));
}

const freshPickModel = alias(routing_model, 'fresh_pick_model');
const freshPickVariant = alias(routing_variant, 'fresh_pick_variant');

/** The table lists newest first, so the window covers the hour leading up to the start time. */
function withinRequestLogWindow(startTime: string | undefined) {
  const windowEnd = startTime === undefined ? sql`NOW()` : sql`${startTime}::timestamptz`;
  return and(
    lte(microdollar_usage.created_at, windowEnd),
    gt(
      microdollar_usage.created_at,
      sql`${windowEnd} - make_interval(hours => ${REQUEST_LOGS_WINDOW_HOURS})`
    )
  );
}

export function toIsoTimestamp(value: string): string {
  return new Date(value).toISOString();
}

function routingLabel<Label extends string>(
  codes: Readonly<Record<Label, number>>,
  code: number | null
): Label | null {
  for (const label in codes) {
    if (codes[label] === code) return label;
  }
  return null;
}

function nullIfBlank(value: string | null): string | null {
  return value?.trim() ? value : null;
}

/**
 * Whether the user paid for the request with their own key or subscription. Their upstream ids are
 * shown even when the upstream account is Kilo's, as with Vercel and the ChatGPT and Claude
 * subscriptions, so they can quote them in support requests.
 */
function isUserByokRequest(provider: string | null, isUserByok: boolean | null) {
  return (
    provider === OPENAI_CHATGPT_PROVIDER_ID ||
    provider === CLAUDE_BILLING_PROVIDER_ID ||
    isUserByok === true
  );
}

type ArchivedRequestLog = {
  metadata: RequestLogMetadata;
  upstreamId: string | null;
  /** The region the gateway function ran in, such as `fra1`. */
  gatewayRegion: string | null;
};

/** The routing details and Kilo's own facts archived for a request. */
async function readArchivedRequestLog(usageId: string): Promise<ArchivedRequestLog> {
  try {
    const object = await readAiProviderMetadata(usageId, LOG_SOURCE);
    if (object.status !== 'found') {
      return { metadata: { status: object.status }, upstreamId: null, gatewayRegion: null };
    }
    const kilo = archivedKiloFacts(object.body);
    const facts = {
      upstreamId: kilo?.upstream_id || null,
      gatewayRegion: kilo?.vercel_region || null,
    };
    // Requests without a routing decision, such as embeddings, archive only their upstream id.
    if (isUpstreamIdRecord(object.body)) return { metadata: { status: 'not-found' }, ...facts };
    const routing = parseRoutingDetails(object.body);
    return {
      metadata: routing ? { status: 'available', routing } : { status: 'unreadable' },
      ...facts,
    };
  } catch (error) {
    console.error(`[${LOG_SOURCE}] failed to read AI provider metadata`, {
      usageId,
      errorType: error instanceof Error ? error.name : 'unknown',
    });
    return { metadata: { status: 'unreadable' }, upstreamId: null, gatewayRegion: null };
  }
}

export async function readRequestLogMetadata(usageId: string): Promise<RequestLogMetadata> {
  return (await readArchivedRequestLog(usageId)).metadata;
}

export async function listRequestLogs(
  scope: RequestLogScope,
  filters: RequestLogListFilters,
  route: string
) {
  const rows = await timedUsageQuery(
    {
      db: readDb,
      route,
      queryLabel: scope.kind === 'organization' ? 'org_latest_requests' : 'user_latest_requests',
      scope: scope.kind === 'organization' ? 'org' : 'user',
      period: `${REQUEST_LOGS_WINDOW_HOURS}h`,
      omitErrorMessage: true,
    },
    tx =>
      tx
        .select({
          id: microdollar_usage.id,
          created_at: microdollar_usage.created_at,
          kilo_user_id: microdollar_usage.kilo_user_id,
          user_name: kilocode_users.google_user_name,
          user_email: kilocode_users.google_user_email,
          model: microdollar_usage.model,
          requested_model: microdollar_usage.requested_model,
          auto_model: auto_model.auto_model,
          mode: mode.mode,
          task_type: microdollar_usage_metadata.task_type,
          subtask_type: microdollar_usage_metadata.subtask_type,
          provider: microdollar_usage.provider,
          inference_provider: microdollar_usage.inference_provider,
          user_agent: http_user_agent.http_user_agent,
          cost: microdollar_usage.cost,
          input_tokens: microdollar_usage.input_tokens,
          output_tokens: microdollar_usage.output_tokens,
          cache_hit_tokens: microdollar_usage.cache_hit_tokens,
          is_user_byok: microdollar_usage_metadata.is_user_byok,
          has_error: microdollar_usage.has_error,
          project_id: microdollar_usage.project_id,
          feature: feature.feature,
          latency: microdollar_usage_metadata.latency,
          generation_time: microdollar_usage_metadata.generation_time,
        })
        .from(microdollar_usage)
        .leftJoin(
          microdollar_usage_metadata,
          eq(microdollar_usage_metadata.id, microdollar_usage.id)
        )
        .leftJoin(
          http_user_agent,
          eq(http_user_agent.http_user_agent_id, microdollar_usage_metadata.http_user_agent_id)
        )
        .leftJoin(feature, eq(feature.feature_id, microdollar_usage_metadata.feature_id))
        .leftJoin(mode, eq(mode.mode_id, microdollar_usage_metadata.mode_id))
        .leftJoin(
          auto_model,
          eq(auto_model.auto_model_id, microdollar_usage_metadata.auto_model_id)
        )
        .leftJoin(kilocode_users, eq(kilocode_users.id, microdollar_usage.kilo_user_id))
        .where(
          and(
            requestsInScope(scope),
            withinRequestLogWindow(filters.startTime),
            filters.userId === undefined
              ? undefined
              : eq(microdollar_usage.kilo_user_id, filters.userId),
            filters.modelPrefix ? microdollarUsageModelStartsWith(filters.modelPrefix) : undefined,
            filters.projectId === undefined
              ? undefined
              : eq(microdollar_usage.project_id, filters.projectId),
            filters.autoModel !== undefined
              ? eq(
                  microdollar_usage_metadata.auto_model_id,
                  tx
                    .select({ id: auto_model.auto_model_id })
                    .from(auto_model)
                    .where(eq(auto_model.auto_model, filters.autoModel))
                )
              : filters.autoOnly
                ? inArray(
                    microdollar_usage_metadata.auto_model_id,
                    tx
                      .select({ id: auto_model.auto_model_id })
                      .from(auto_model)
                      .where(inArray(auto_model.auto_model, [...REQUEST_LOG_AUTO_MODELS]))
                  )
                : undefined,
            filters.taskType === undefined
              ? undefined
              : eq(microdollar_usage_metadata.task_type, TASK_TYPE_CODES[filters.taskType]),
            filters.subtask === undefined
              ? undefined
              : eq(microdollar_usage_metadata.subtask_type, SUBTASK_TYPE_CODES[filters.subtask])
          )
        )
        .orderBy(desc(microdollar_usage.created_at))
        .limit(REQUEST_LOGS_LIMIT)
  );

  const privateProviderNames = await loadPrivateProviderNames(
    scope,
    rows.map(row => row.inference_provider)
  );
  return rows.map(row => ({
    id: row.id,
    created_at: toIsoTimestamp(row.created_at),
    user: { id: row.kilo_user_id, name: row.user_name, email: row.user_email },
    model: row.requested_model ?? row.model,
    served_model: row.model,
    auto_model: row.auto_model,
    mode: row.mode,
    task_type: routingLabel(TASK_TYPE_CODES, row.task_type),
    subtask_type: routingLabel(SUBTASK_TYPE_CODES, row.subtask_type),
    provider: formatRequestLogProvider(row.inference_provider, privateProviderNames),
    user_agent_name: getUserAgentName(row.user_agent),
    cost_microdollars: row.cost,
    input_tokens: row.input_tokens,
    output_tokens: row.output_tokens,
    cache_hit_tokens: row.cache_hit_tokens,
    // Null stays null so a request without metadata shows as unknown rather than not BYOK.
    is_user_byok: isUserByokRequest(row.provider, row.is_user_byok) ? true : row.is_user_byok,
    has_error: row.has_error,
    project_id: row.project_id,
    feature: row.feature,
    latency_ms: row.latency,
    generation_time_ms: row.generation_time,
  }));
}

/** The request's details and routing, or null when the scope has no such request. */
export async function getRequestLogDetails(scope: RequestLogScope, usageId: string) {
  const [request] = await readDb
    .select({
      model: microdollar_usage.model,
      requested_model: microdollar_usage.requested_model,
      provider: microdollar_usage.provider,
      inference_provider: microdollar_usage.inference_provider,
      is_user_byok: microdollar_usage_metadata.is_user_byok,
      cache_write_tokens: microdollar_usage.cache_write_tokens,
      status_code: microdollar_usage_metadata.status_code,
      finish_reason: finish_reason.finish_reason,
      api_kind: api_kind.api_kind,
      streamed: microdollar_usage_metadata.streamed,
      auto_model: auto_model.auto_model,
      session_id: microdollar_usage_metadata.session_id,
      editor_name: editor_name.editor_name,
      mode: mode.mode,
      inference_region: inference_region.inference_region,
      reasoning_setting: reasoning_setting.reasoning_setting,
      parent_session_id: microdollar_usage_metadata.parent_session_id,
      auto_routing: {
        task_type: microdollar_usage_metadata.task_type,
        subtask_type: microdollar_usage_metadata.subtask_type,
        context_complexity: microdollar_usage_metadata.context_complexity,
        reasoning_complexity: microdollar_usage_metadata.reasoning_complexity,
        risk_level: microdollar_usage_metadata.risk_level,
        execution_mode: microdollar_usage_metadata.execution_mode,
        requires_tools: microdollar_usage_metadata.requires_tools,
        routing_outcome: microdollar_usage_metadata.routing_outcome,
        classification_source: microdollar_usage_metadata.classification_source,
        model_switched: microdollar_usage_metadata.model_switched,
        switch_reason: microdollar_usage_metadata.switch_reason,
        picked_model: routing_model.routing_model,
        picked_variant: routing_variant.routing_variant,
        routing_table_version: routing_table_version.routing_table_version,
        fresh_pick_mode: microdollar_usage_metadata.fresh_pick_mode,
        routing_mode_setting: microdollar_usage_metadata.routing_mode_setting,
        routing_mode_source: microdollar_usage_metadata.routing_mode_source,
        routing_mode_override: microdollar_usage_metadata.routing_mode_override,
        fresh_pick_model: freshPickModel.routing_model,
        fresh_pick_variant: freshPickVariant.routing_variant,
      },
    })
    .from(microdollar_usage)
    .leftJoin(microdollar_usage_metadata, eq(microdollar_usage_metadata.id, microdollar_usage.id))
    .leftJoin(
      finish_reason,
      eq(finish_reason.finish_reason_id, microdollar_usage_metadata.finish_reason_id)
    )
    .leftJoin(api_kind, eq(api_kind.api_kind_id, microdollar_usage_metadata.api_kind_id))
    .leftJoin(
      editor_name,
      eq(editor_name.editor_name_id, microdollar_usage_metadata.editor_name_id)
    )
    .leftJoin(mode, eq(mode.mode_id, microdollar_usage_metadata.mode_id))
    .leftJoin(
      inference_region,
      eq(inference_region.inference_region_id, microdollar_usage_metadata.inference_region_id)
    )
    .leftJoin(auto_model, eq(auto_model.auto_model_id, microdollar_usage_metadata.auto_model_id))
    .leftJoin(
      reasoning_setting,
      eq(reasoning_setting.reasoning_setting_id, microdollar_usage_metadata.reasoning_setting_id)
    )
    .leftJoin(
      routing_model,
      eq(routing_model.routing_model_id, microdollar_usage_metadata.picked_model_id)
    )
    .leftJoin(
      routing_variant,
      eq(routing_variant.routing_variant_id, microdollar_usage_metadata.picked_variant_id)
    )
    .leftJoin(
      routing_table_version,
      eq(
        routing_table_version.routing_table_version_id,
        microdollar_usage_metadata.routing_table_version_id
      )
    )
    .leftJoin(
      freshPickModel,
      eq(freshPickModel.routing_model_id, microdollar_usage_metadata.fresh_pick_model_id)
    )
    .leftJoin(
      freshPickVariant,
      eq(freshPickVariant.routing_variant_id, microdollar_usage_metadata.fresh_pick_variant_id)
    )
    .where(and(eq(microdollar_usage.id, usageId), requestsInScope(scope)))
    .limit(1);
  if (!request) return null;

  const routing = request.auto_routing;
  const autoRouting = {
    ...routing,
    task_type: routingLabel(TASK_TYPE_CODES, routing.task_type),
    subtask_type: routingLabel(SUBTASK_TYPE_CODES, routing.subtask_type),
    context_complexity: routingLabel(CONTEXT_COMPLEXITY_CODES, routing.context_complexity),
    reasoning_complexity: routingLabel(REASONING_COMPLEXITY_CODES, routing.reasoning_complexity),
    risk_level: routingLabel(RISK_LEVEL_CODES, routing.risk_level),
    execution_mode: routingLabel(EXECUTION_MODE_CODES, routing.execution_mode),
    routing_outcome: routingLabel(ROUTING_OUTCOME_CODES, routing.routing_outcome),
    classification_source: routingLabel(CLASSIFICATION_SOURCE_CODES, routing.classification_source),
    switch_reason: routingLabel(SWITCH_REASON_CODES, routing.switch_reason),
    fresh_pick_mode: routingLabel(ROUTING_MODE_CODES, routing.fresh_pick_mode),
    routing_mode_setting: routingLabel(ROUTING_MODE_CODES, routing.routing_mode_setting),
    routing_mode_source: routingLabel(ROUTING_MODE_SOURCE_CODES, routing.routing_mode_source),
    routing_mode_override: routingLabel(ROUTING_MODE_OVERRIDE_CODES, routing.routing_mode_override),
    picked_model: nullIfBlank(routing.picked_model),
    picked_variant: nullIfBlank(routing.picked_variant),
    routing_table_version: nullIfBlank(routing.routing_table_version),
    fresh_pick_model: nullIfBlank(routing.fresh_pick_model),
    fresh_pick_variant: nullIfBlank(routing.fresh_pick_variant),
  };

  const { is_user_byok: isUserByok, ...requestFields } = request;
  const archived = await readArchivedRequestLog(usageId);
  return {
    request: {
      ...requestFields,
      reasoning_setting: nullIfBlank(request.reasoning_setting),
      parent_session_id: nullIfBlank(request.parent_session_id),
      auto_routing: Object.values(autoRouting).some(value => value !== null) ? autoRouting : null,
    },
    metadata: archived.metadata,
    upstream_id: isUserByokRequest(request.provider, isUserByok) ? archived.upstreamId : null,
    gateway_region: archived.gatewayRegion,
  };
}
