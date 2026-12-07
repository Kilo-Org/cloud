import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import {
  api_kind,
  auto_model,
  byok_api_keys,
  editor_name,
  enkrypt_usage_decision,
  enkrypt_usage_detector,
  enkrypt_usage_guardrail,
  enkrypt_usage_v2,
  feature,
  finish_reason,
  http_user_agent,
  inference_region,
  kilocode_users,
  microdollar_usage,
  microdollar_usage_metadata,
  mode,
  organizations,
  reasoning_setting,
  routing_model,
  routing_table_version,
  routing_variant,
  usage_model,
  usage_session,
} from '@kilocode/db/schema';
import {
  isByokPrivateProviderId,
  type EnkryptDetectorId,
  type EnkryptGuardrailDecision,
} from '@kilocode/db/schema-types';
import {
  ClassifierSubtaskTypeSchema,
  ClassifierTaskTypeSchema,
} from '@kilocode/auto-routing-contracts';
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
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  OrganizationIdInputSchema,
  organizationBillingProcedure,
} from '@kilocode/web-shared/routers/organizations/utils';
import { TRPCError } from '@trpc/server';
import { and, asc, desc, eq, gt, inArray, lte, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import * as z from 'zod';
import {
  ENKRYPT_USAGE_OUTCOMES,
  ENKRYPT_USAGE_WINDOW_HOURS,
  REQUEST_LOGS_LIMIT,
  REQUEST_LOGS_MODEL_PREFIX_MAX_LENGTH,
  REQUEST_LOGS_PROJECT_ID_MAX_LENGTH,
  REQUEST_LOGS_START_TIME_MAX_AGE_DAYS,
  REQUEST_LOGS_WINDOW_HOURS,
  RequestLogAutoModelSchema,
  isRequestLogStartTimeInBounds,
  type EnkryptUsageOutcome,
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

/** The names of the organization's private providers that served the given rows, by provider id. */
async function loadPrivateProviderNames(
  organizationId: string,
  inferenceProviders: ReadonlyArray<string | null>
): Promise<Map<string, string>> {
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
        eq(byok_api_keys.organization_id, organizationId),
        inArray(byok_api_keys.provider_id, providerIds)
      )
    );
  return new Map(keys.flatMap(({ provider_id, name }) => (name ? [[provider_id, name]] : [])));
}

const freshPickModel = alias(routing_model, 'fresh_pick_model');
const freshPickVariant = alias(routing_variant, 'fresh_pick_variant');

const StartTimeSchema = z.iso
  .datetime({ offset: true })
  .refine(value => isRequestLogStartTimeInBounds(Date.parse(value), Date.now()), {
    message: `Start time must be within the past ${REQUEST_LOGS_START_TIME_MAX_AGE_DAYS} days and not in the future.`,
  });

const RequestLogsListInputSchema = OrganizationIdInputSchema.extend({
  startTime: StartTimeSchema.optional(),
  userId: z.string().min(1).max(256).optional(),
  modelPrefix: z.string().trim().max(REQUEST_LOGS_MODEL_PREFIX_MAX_LENGTH).optional(),
  projectId: z
    .string()
    .min(1)
    .max(REQUEST_LOGS_PROJECT_ID_MAX_LENGTH)
    .refine(value => value.isWellFormed() && !value.includes('\0'))
    .optional(),
  autoModel: RequestLogAutoModelSchema.optional(),
  taskType: ClassifierTaskTypeSchema.optional(),
  subtask: ClassifierSubtaskTypeSchema.optional(),
});

const EnkryptUsageListInputSchema = OrganizationIdInputSchema.extend({
  startTime: StartTimeSchema.optional(),
  userId: z.string().min(1).max(256).optional(),
  outcome: z.enum(ENKRYPT_USAGE_OUTCOMES).optional(),
  guardrail: z.enum(['input', 'output']).optional(),
});

type RequestLogMetadata =
  | { status: 'available'; routing: RequestLogRoutingDetails }
  | { status: 'not-found' | 'not-configured' | 'unreadable' };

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

/** Sorted by detector so the order is stable. An empty array when none fired. */
const firedDetectors = sql<EnkryptDetectorId[]>`array(
  select ${enkrypt_usage_detector.detector} from ${enkrypt_usage_detector}
  where ${enkrypt_usage_detector.detector_id} = any(${enkrypt_usage_v2.fired_detector_ids})
  order by ${enkrypt_usage_detector.detector}
)`;

/** `fired_detector_ids` is null when none fired. */
const hasFiredDetectors = sql`coalesce(cardinality(${enkrypt_usage_v2.fired_detector_ids}), 0) > 0`;

function withinEnkryptUsageWindow(startTime: string | undefined) {
  const windowEnd = startTime === undefined ? sql`NOW()` : sql`${startTime}::timestamptz`;
  return and(
    lte(enkrypt_usage_v2.created_at, windowEnd),
    gt(
      enkrypt_usage_v2.created_at,
      sql`${windowEnd} - make_interval(hours => ${ENKRYPT_USAGE_WINDOW_HOURS})`
    )
  );
}

/** Calls of the organization, resolved to its numeric id once, so the ledger index serves it. */
function enkryptUsageOfOrganization(organizationId: string): SQL {
  return eq(
    enkrypt_usage_v2.organization_numeric_id,
    sql`(select ${organizations.organization_numeric_id} from ${organizations} where ${organizations.id} = ${organizationId})`
  );
}

function enkryptUsageOfUser(kiloUserId: string): SQL {
  return eq(
    enkrypt_usage_v2.user_numeric_id,
    sql`(select ${kilocode_users.user_numeric_id} from ${kilocode_users} where ${kilocode_users.id} = ${kiloUserId})`
  );
}

function enkryptOutcomeFilter(outcome: EnkryptUsageOutcome | undefined): SQL | undefined {
  switch (outcome) {
    case undefined:
      return undefined;
    case 'allowed':
      return and(eq(enkrypt_usage_decision.decision, 'allowed'), sql`not ${hasFiredDetectors}`);
    case 'flagged':
      return and(eq(enkrypt_usage_decision.decision, 'allowed'), hasFiredDetectors);
    case 'blocked':
    case 'error':
      return eq(enkrypt_usage_decision.decision, outcome);
  }
}

function enkryptOutcome(
  decision: EnkryptGuardrailDecision,
  detectors: EnkryptDetectorId[]
): EnkryptUsageOutcome {
  return decision === 'allowed' && detectors.length > 0 ? 'flagged' : decision;
}

/**
 * Guardrail calls with their user. Joining `microdollar_usage` for the model made cold replica
 * reads slow enough to hit the statement timeout, so each call carries its requested model and the
 * request sheet loads the rest.
 */
function selectEnkryptCalls(tx: typeof readDb, where: SQL | undefined) {
  return (
    tx
      .select({
        id: enkrypt_usage_v2.id,
        created_at: enkrypt_usage_v2.created_at,
        kilo_user_id: kilocode_users.id,
        user_name: kilocode_users.google_user_name,
        user_email: kilocode_users.google_user_email,
        session_id: usage_session.session_id,
        request_id: enkrypt_usage_v2.microdollar_usage_id,
        requested_model: usage_model.usage_model,
        decision: enkrypt_usage_decision.decision,
        fired_detectors: firedDetectors,
        guardrail: enkrypt_usage_guardrail.guardrail,
        charged_microdollars: enkrypt_usage_v2.charged_microdollars,
        latency_ms: enkrypt_usage_v2.latency_ms,
      })
      .from(enkrypt_usage_v2)
      .innerJoin(
        enkrypt_usage_decision,
        eq(enkrypt_usage_decision.decision_id, enkrypt_usage_v2.decision_id)
      )
      .innerJoin(
        enkrypt_usage_guardrail,
        eq(enkrypt_usage_guardrail.guardrail_id, enkrypt_usage_v2.guardrail_id)
      )
      // Users are only ever soft-deleted, so every ledger row has its user.
      .innerJoin(
        kilocode_users,
        eq(kilocode_users.user_numeric_id, enkrypt_usage_v2.user_numeric_id)
      )
      .leftJoin(
        usage_session,
        eq(usage_session.session_numeric_id, enkrypt_usage_v2.session_numeric_id)
      )
      .leftJoin(usage_model, eq(usage_model.usage_model_id, enkrypt_usage_v2.requested_model_id))
      .where(where)
  );
}

type EnkryptCallRow = Awaited<ReturnType<typeof selectEnkryptCalls>>[number];

function toEnkryptCall(row: EnkryptCallRow) {
  return {
    id: row.id,
    created_at: toIsoTimestamp(row.created_at),
    user: { id: row.kilo_user_id, name: row.user_name, email: row.user_email },
    session_id: row.session_id,
    request_id: row.request_id,
    requested_model: row.requested_model,
    outcome: enkryptOutcome(row.decision, row.fired_detectors),
    fired_detectors: row.fired_detectors,
    guardrail: row.guardrail,
    charged_microdollars: row.charged_microdollars,
    latency_ms: row.latency_ms,
  };
}

function toIsoTimestamp(value: string): string {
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

async function readRequestLogMetadata(usageId: string): Promise<RequestLogMetadata> {
  try {
    const object = await readAiProviderMetadata(usageId, LOG_SOURCE);
    if (object.status !== 'found') return { status: object.status };
    const routing = parseRoutingDetails(object.body);
    return routing ? { status: 'available', routing } : { status: 'unreadable' };
  } catch (error) {
    console.error(`[${LOG_SOURCE}] failed to read AI provider metadata`, {
      usageId,
      errorType: error instanceof Error ? error.name : 'unknown',
    });
    return { status: 'unreadable' };
  }
}

export const organizationRequestLogsRouter = createTRPCRouter({
  isAvailable: organizationBillingProcedure.query(() => ({ available: true })),

  list: organizationBillingProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsAuditRead })
    .input(RequestLogsListInputSchema)
    .query(async ({ input }) => {
      const rows = await timedUsageQuery(
        {
          db: readDb,
          route: 'organizations.requestLogs.list',
          queryLabel: 'org_latest_requests',
          scope: 'org',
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
            .leftJoin(kilocode_users, eq(kilocode_users.id, microdollar_usage.kilo_user_id))
            .where(
              and(
                eq(microdollar_usage.organization_id, input.organizationId),
                withinRequestLogWindow(input.startTime),
                input.userId === undefined
                  ? undefined
                  : eq(microdollar_usage.kilo_user_id, input.userId),
                input.modelPrefix ? microdollarUsageModelStartsWith(input.modelPrefix) : undefined,
                input.projectId === undefined
                  ? undefined
                  : eq(microdollar_usage.project_id, input.projectId),
                input.autoModel === undefined
                  ? undefined
                  : eq(
                      microdollar_usage_metadata.auto_model_id,
                      tx
                        .select({ id: auto_model.auto_model_id })
                        .from(auto_model)
                        .where(eq(auto_model.auto_model, input.autoModel))
                    ),
                input.taskType === undefined
                  ? undefined
                  : eq(microdollar_usage_metadata.task_type, TASK_TYPE_CODES[input.taskType]),
                input.subtask === undefined
                  ? undefined
                  : eq(microdollar_usage_metadata.subtask_type, SUBTASK_TYPE_CODES[input.subtask])
              )
            )
            .orderBy(desc(microdollar_usage.created_at))
            .limit(REQUEST_LOGS_LIMIT)
      );

      const privateProviderNames = await loadPrivateProviderNames(
        input.organizationId,
        rows.map(row => row.inference_provider)
      );
      return rows.map(row => ({
        id: row.id,
        created_at: toIsoTimestamp(row.created_at),
        user: { id: row.kilo_user_id, name: row.user_name, email: row.user_email },
        model: row.requested_model ?? row.model,
        provider: formatRequestLogProvider(row.inference_provider, privateProviderNames),
        user_agent_name: getUserAgentName(row.user_agent),
        cost_microdollars: row.cost,
        input_tokens: row.input_tokens,
        output_tokens: row.output_tokens,
        cache_hit_tokens: row.cache_hit_tokens,
        is_user_byok:
          row.provider === OPENAI_CHATGPT_PROVIDER_ID ||
          row.provider === CLAUDE_BILLING_PROVIDER_ID ||
          row.is_user_byok,
        has_error: row.has_error,
        project_id: row.project_id,
        feature: row.feature,
        latency_ms: row.latency,
        generation_time_ms: row.generation_time,
      }));
    }),

  listEnkryptUsage: organizationBillingProcedure
    .input(EnkryptUsageListInputSchema)
    .query(async ({ input }) => {
      const rows = await timedUsageQuery(
        {
          db: readDb,
          route: 'organizations.requestLogs.listEnkryptUsage',
          queryLabel: 'org_latest_enkrypt_usage',
          scope: 'org',
          period: `${ENKRYPT_USAGE_WINDOW_HOURS}h`,
        },
        tx =>
          selectEnkryptCalls(
            tx,
            and(
              enkryptUsageOfOrganization(input.organizationId),
              withinEnkryptUsageWindow(input.startTime),
              input.userId === undefined ? undefined : enkryptUsageOfUser(input.userId),
              enkryptOutcomeFilter(input.outcome),
              input.guardrail === undefined
                ? undefined
                : eq(enkrypt_usage_guardrail.guardrail, input.guardrail)
            )
          )
            .orderBy(desc(enkrypt_usage_v2.created_at))
            .limit(REQUEST_LOGS_LIMIT)
      );
      return rows.map(toEnkryptCall);
    }),

  /** The request behind Enkrypt calls, which may have no inference usage when the guardrail blocked it. */
  getEnkryptRequestDetails: organizationBillingProcedure
    .input(OrganizationIdInputSchema.extend({ requestId: z.uuid() }))
    .query(async ({ input }) => {
      const calls = await selectEnkryptCalls(
        readDb,
        and(
          enkryptUsageOfOrganization(input.organizationId),
          eq(enkrypt_usage_v2.microdollar_usage_id, input.requestId)
        )
      ).orderBy(asc(enkrypt_usage_v2.created_at));
      if (calls.length === 0) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Request not found.' });
      }

      const [request] = await readDb
        .select({
          model: microdollar_usage.model,
          requested_model: microdollar_usage.requested_model,
          inference_provider: microdollar_usage.inference_provider,
          cost: microdollar_usage.cost,
        })
        .from(microdollar_usage)
        .where(
          and(
            eq(microdollar_usage.id, input.requestId),
            eq(microdollar_usage.organization_id, input.organizationId)
          )
        )
        .limit(1);

      return {
        calls: calls.map(toEnkryptCall),
        inference: request
          ? {
              model: request.model,
              requested_model: request.requested_model,
              provider: formatRequestLogProvider(
                request.inference_provider,
                await loadPrivateProviderNames(input.organizationId, [request.inference_provider])
              ),
              cost_microdollars: request.cost,
            }
          : null,
        metadata: await readRequestLogMetadata(input.requestId),
      };
    }),

  getDetails: organizationBillingProcedure
    .input(OrganizationIdInputSchema.extend({ usageId: z.uuid() }))
    .query(async ({ input }) => {
      const [request] = await readDb
        .select({
          model: microdollar_usage.model,
          requested_model: microdollar_usage.requested_model,
          provider: microdollar_usage.provider,
          inference_provider: microdollar_usage.inference_provider,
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
        .leftJoin(
          microdollar_usage_metadata,
          eq(microdollar_usage_metadata.id, microdollar_usage.id)
        )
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
        .leftJoin(
          auto_model,
          eq(auto_model.auto_model_id, microdollar_usage_metadata.auto_model_id)
        )
        .leftJoin(
          reasoning_setting,
          eq(
            reasoning_setting.reasoning_setting_id,
            microdollar_usage_metadata.reasoning_setting_id
          )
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
        .where(
          and(
            eq(microdollar_usage.id, input.usageId),
            eq(microdollar_usage.organization_id, input.organizationId)
          )
        )
        .limit(1);
      if (!request) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Request not found.' });
      }

      const routing = request.auto_routing;
      const autoRouting = {
        ...routing,
        task_type: routingLabel(TASK_TYPE_CODES, routing.task_type),
        subtask_type: routingLabel(SUBTASK_TYPE_CODES, routing.subtask_type),
        context_complexity: routingLabel(CONTEXT_COMPLEXITY_CODES, routing.context_complexity),
        reasoning_complexity: routingLabel(
          REASONING_COMPLEXITY_CODES,
          routing.reasoning_complexity
        ),
        risk_level: routingLabel(RISK_LEVEL_CODES, routing.risk_level),
        execution_mode: routingLabel(EXECUTION_MODE_CODES, routing.execution_mode),
        routing_outcome: routingLabel(ROUTING_OUTCOME_CODES, routing.routing_outcome),
        classification_source: routingLabel(
          CLASSIFICATION_SOURCE_CODES,
          routing.classification_source
        ),
        switch_reason: routingLabel(SWITCH_REASON_CODES, routing.switch_reason),
        fresh_pick_mode: routingLabel(ROUTING_MODE_CODES, routing.fresh_pick_mode),
        routing_mode_setting: routingLabel(ROUTING_MODE_CODES, routing.routing_mode_setting),
        routing_mode_source: routingLabel(ROUTING_MODE_SOURCE_CODES, routing.routing_mode_source),
        routing_mode_override: routingLabel(
          ROUTING_MODE_OVERRIDE_CODES,
          routing.routing_mode_override
        ),
        picked_model: nullIfBlank(routing.picked_model),
        picked_variant: nullIfBlank(routing.picked_variant),
        routing_table_version: nullIfBlank(routing.routing_table_version),
        fresh_pick_model: nullIfBlank(routing.fresh_pick_model),
        fresh_pick_variant: nullIfBlank(routing.fresh_pick_variant),
      };

      return {
        request: {
          ...request,
          reasoning_setting: nullIfBlank(request.reasoning_setting),
          parent_session_id: nullIfBlank(request.parent_session_id),
          auto_routing: Object.values(autoRouting).some(value => value !== null)
            ? autoRouting
            : null,
        },
        metadata: await readRequestLogMetadata(input.usageId),
      };
    }),
});
