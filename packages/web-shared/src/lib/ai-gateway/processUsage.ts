import {
  routingLookupCTEs,
  routingLookupFields,
  routingLookupId,
} from '@kilocode/web-shared/lib/ai-gateway/routing-usage-lookups';
import {
  resolveUsageDimensions,
  usageV2DimensionValues,
  type UsageDimensionValues,
} from '@kilocode/db/usage-dimension-resolver';
import {
  ROUTING_CANDIDATE_MODEL_MAX_LENGTH,
  ROUTING_CANDIDATE_VARIANT_MAX_LENGTH,
  RoutingUsageMetadataSchema,
  type RoutingUsageMetadata,
} from '@kilocode/usage-contracts';
import { OPENAI_CHATGPT_PROVIDER_ID } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/provider-id';
import {
  isDelegatedBillingProvider,
  isPromotionalModelProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/provider-type-predicates';
import { db, isUSRegion } from '../drizzle';
import { recordUsageInPrimaryRegion } from './usage-record-client';
import { after } from 'next/server';
import {
  enqueueUsage,
  PUBLISHER_NOT_CONFIGURED_REASON,
  type UsageEnqueueOutcome,
} from './usage-publisher';
import {
  isNothingSentOutcome,
  REGISTRATION_FAILED_REASON,
  registrationFailedOutcome,
  unexpectedRejection,
} from './usage-publication-outcome';
import {
  describeDatabaseError,
  isDependencyUnavailableError,
  isUsageRowConflict,
  observeUsageRecordCompletion,
  type UsageRecordObservationContext,
  stackFramesUnderHeader,
} from './usage-record-diagnostics';
import { microdollar_usage } from '@kilocode/db/schema';
import { microdollarUsageV2CTEs, usageMetadataReturning } from '@kilocode/db/microdollar-usage-v2';
import { getVercelExecutionRegion } from '@kilocode/worker-utils/vercel-execution-region';
import { createUsageId } from '@kilocode/worker-utils/usage-id';
import { createTimer } from '@kilocode/web-shared/lib/timer';
import { USAGE_HOURLY_START } from '@kilocode/web-shared/lib/usage-rollup';
import { isConfirmedVercelProduction } from '@kilocode/web-shared/lib/sts-deployment';
import { z } from 'zod';
import type { EventSourceMessage } from 'eventsource-parser';
import type {
  OpenRouterChatCompletionRequest,
  OpenRouterGeneration,
} from './providers/openrouter/types';
import { fetchGeneration } from './providers/upstream-request';
import { OPENROUTER } from './providers/definitions/openrouter';
import { VERCEL_AI_GATEWAY } from './providers/definitions/vercel';
import { toMicrodollars } from '@kilocode/web-shared/lib/microdollars';
import { captureException, captureMessage, startSpan, startInactiveSpan } from '@sentry/nextjs';
import type { Span } from '@sentry/nextjs';
import PostHogClient from '@kilocode/web-shared/lib/posthog';
import { hasPaymentMethod } from '@kilocode/web-shared/lib/admin-utils-serverside';
import type { SQL } from 'drizzle-orm';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  mutateOrganizationUsage,
  scheduleOrganizationLowBalanceAlert,
  scheduleOrganizationUsageAutoTopUp,
} from '@kilocode/web-shared/lib/organizations/organization-usage';
import type { OrganizationUsageMutationResult } from '@kilocode/web-shared/lib/organizations/organization-usage';
import type { DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import type { Provider, ProviderType } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { errorExceptInTest, warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { maybeIssueKiloPassBonusFromUsageThreshold } from '@kilocode/web-shared/lib/kilo-pass/usage-triggered-bonus';
import { getEffectiveKiloPassThreshold } from '@kilocode/web-shared/lib/kilo-pass/threshold';
import { usageMayAutoTopUp } from './usage-auto-topup-policy';
import {
  runBestEffortPostCommitTasks,
  type BestEffortPostCommitTask,
} from './usage-post-commit-work';
import { appendKiloPassAuditLog } from '@kilocode/web-shared/lib/kilo-pass/issuance';
import {
  KiloPassAuditLogAction,
  KiloPassAuditLogResult,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import type {
  BalanceUpdateResult,
  ChatCompletionsUsageTap,
  CoreUsage,
  CoreUsageWithMetaData,
  JustTheCostsUsageStats,
  Message,
  MicrodollarUsageContext,
  MicrodollarUsageStats,
  NotYetCostedUsageStats,
  PromptInfo,
  UsageMetaData,
  UsageRecordInsertResult,
  UsageRecordWriteOutcome,
  UsageAccountingResult,
  VercelProviderMetaData,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import {
  parseResponsesMicrodollarUsageFromStream,
  parseResponsesMicrodollarUsageFromString,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.responses';
import {
  parseMessagesMicrodollarUsageFromStream,
  parseMessagesMicrodollarUsageFromString,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.messages';
import {
  parseGenerateContentMicrodollarUsageFromStream,
  parseGenerateContentMicrodollarUsageFromString,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.generateContent';
import { OPENROUTER_BYOK_COST_MULTIPLIER } from '@kilocode/web-shared/lib/ai-gateway/processUsage.constants';
import {
  boundedMetadataValue,
  clientIpLiteral,
  GATEWAY_HEADER_VALUE_MAX_LENGTH,
} from '@kilocode/web-shared/lib/ai-gateway/header-limits';
import { isErrorFinishReason } from '@kilocode/web-shared/lib/ai-gateway/finishReason';
import { isAnonymousUserId } from '@kilocode/web-shared/lib/anonymous/ip-rate-limiter';
import {
  byokNonInferenceCost_mUsd,
  selectUsageCostFields,
  providerReportsIsByok,
  drainSseStream,
  contentPartSchema,
  arrayContainingSchema,
  nonEmptyStringSchema,
  extractVercelIsByok,
  parseUsageWithRecovery,
  isJsonResponseBody,
  reportUpstreamStreamError,
  readResponseText,
  appendResponseContent,
  describeUsageReadError,
  isResponseInterruptedError,
  reportTimeToFirstToken,
  responseTiming,
  type ResponseTiming,
  REPORTED_MODEL_MAX_LENGTH,
  usageContextReportFields,
  openRouterUsageSchema,
  upstreamStreamErrorSchema,
  vercelProviderMetadataSchema,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.shared';
import { applyUsagePricing } from '@kilocode/web-shared/lib/ai-gateway/usage-cost';
import { recordOrganizationConsumption } from '@kilocode/web-shared/lib/kilo-pass-org/consumption';
import { maybePerformAutoTopUp } from '@kilocode/web-shared/lib/autoTopUp';
import type { UserForBalance } from '@kilocode/web-shared/lib/user/balance-types';
import {
  normalizeJa4,
  reportUsageEvent,
  usageEventWireBody,
  type UsageEvent,
} from '@kilocode/web-shared/lib/bouncer/client';
import { deliverBouncerUsageEventNow } from '@kilocode/web-shared/lib/bouncer/dispatch-usage-event-outbox';
import {
  enqueueBouncerUsageEvent,
  enqueueBouncerUsageEvents,
} from '@kilocode/db/bouncer-usage-event-outbox';
import type { BouncerUsageEventEnqueue, LlmUsageQueueMessage } from '@kilocode/usage-contracts';
import type { AiProviderMetadataCapture } from '@kilocode/web-shared/lib/r2/kilo-routing-decision';
import { classifySystemPrompt } from '@kilocode/web-shared/lib/ai-gateway/system-prompt-kind';

const posthogClient = PostHogClient();

/**
 * The request fields a prompt-extraction failure reports. The body is untrusted
 * at this point, because a malformed one is what threw, so the model is read
 * through a runtime type check and its length is bounded.
 */
function promptExtractionReportFields(body: unknown) {
  if (typeof body !== 'object' || body === null || !('model' in body)) return {};
  const { model } = body;
  return typeof model === 'string' ? { model: model.slice(0, REPORTED_MODEL_MAX_LENGTH) } : {};
}

export function extractSystemPromptText(body: OpenRouterChatCompletionRequest): string {
  return (body.messages ?? [])
    .filter(m => m.role === 'system' || m.role === 'developer')
    .map(extractMessageTextContent)
    .join('\n');
}

export function extractPromptInfo(body: OpenRouterChatCompletionRequest): PromptInfo {
  try {
    return { system_prompt_kind: classifySystemPrompt(extractSystemPromptText(body)) };
  } catch (e) {
    captureException(e, {
      level: 'warning',
      tags: { source: 'prompt_extraction' },
      extra: promptExtractionReportFields(body),
    });
    return { system_prompt_kind: null };
  }
}

const extractMessageTextContent = (m: Message) =>
  typeof m.content === 'string'
    ? m.content
    : Array.isArray(m.content)
      ? m.content
          .filter((c): c is { type?: string; text?: string } => c != null && c.type === 'text')
          .map(c => c.text)
          .join('\n')
      : '';

export type UsageContextInfo = ReturnType<typeof extractUsageContextInfo>;

export function extractUsageContextInfo(usageContext: MicrodollarUsageContext) {
  // An anonymous caller's project and session ids are arbitrary header values that no reader
  // uses. The project would also add a `usage_hourly` row and a `usage_project` entry per value.
  const anonymous = isAnonymousUserId(usageContext.kiloUserId);
  return {
    id: usageContext.usageId ?? createUsageId(),
    kilo_user_id: usageContext.kiloUserId,
    organization_id: usageContext.organizationId ?? null,
    http_x_forwarded_for: usageContext.fraudHeaders.http_x_forwarded_for,
    http_x_vercel_ip_city: usageContext.fraudHeaders.http_x_vercel_ip_city,
    http_x_vercel_ip_country: usageContext.fraudHeaders.http_x_vercel_ip_country,
    http_x_vercel_ja4_digest: usageContext.fraudHeaders.http_x_vercel_ja4_digest,
    http_user_agent: usageContext.fraudHeaders.http_user_agent,
    provider: usageContext.provider,
    system_prompt_kind: usageContext.promptInfo.system_prompt_kind,
    project_id: anonymous ? null : usageContext.project_id,
    requested_model: usageContext.requested_model,
    is_free: usageContext.is_free,
    status_code: usageContext.status_code,
    editor_name: usageContext.editor_name,
    api_kind: usageContext.api_kind,
    machine_id: usageContext.machine_id,
    is_user_byok: usageContext.user_byok || isDelegatedBillingProvider(usageContext.provider),
    has_tools: usageContext.has_tools,
    feature: usageContext.feature,
    session_id: anonymous ? null : usageContext.session_id,
    client_request_id: usageContext.clientRequestId ?? null,
    mode: usageContext.mode,
    auto_model: usageContext.auto_model,
    reasoning_setting: usageContext.reasoning_setting,
    inference_region: usageContext.inference_region,
    ttfb_ms: usageContext.ttfb_ms,
    routing: {
      ...usageContext.routing_usage,
      parent_session_id: anonymous ? null : (usageContext.parent_session_id ?? null),
    } satisfies Partial<RoutingUsageMetadata>,
  };
}

/**
 * Strip NUL bytes (\u0000) in place from every string-typed field on `obj`.
 *
 * Postgres `text` columns reject NUL bytes with `22021 invalid byte sequence
 * for encoding "UTF8": 0x00`, which crashes the `microdollar_usage` CTE insert
 * and leaves the request un-billed (see Sentry KILOCODE-WEB-1G3Z).
 *
 * NULs have been observed in client-populated fields on the LLM gateway hot
 * path: HTTP headers from the VS Code extension (machine_id, session_id,
 * http_user_agent) and prompt-derived fields, which are no longer recorded. Sanitizing at the DB boundary is a safety net; once
 * the upstream source is identified via the `console.warn` in
 * `toInsertableDbUsageRecord` (queryable in Axiom), sanitize at the source
 * and remove this.
 *
 * Any sanitized field names are appended to `dirtyFields` so the caller can
 * log them for source attribution.
 */
export function stripNulBytesInPlace(obj: Record<string, unknown>, dirtyFields: string[]): void {
  for (const key of Object.keys(obj)) {
    const value = obj[key];
    if (typeof value === 'string' && value.indexOf('\u0000') >= 0) {
      // Using split/join rather than a regex avoids the no-control-regex
      // lint rule; the NUL byte is the intended match here.
      obj[key] = value.split('\u0000').join('');
      dirtyFields.push(key);
    }
  }
}

type UnrecordableMetadataValue = {
  field: 'finish_reason' | keyof RoutingUsageMetadata;
  received:
    | 'string'
    | 'number'
    | 'bigint'
    | 'boolean'
    | 'symbol'
    | 'undefined'
    | 'object'
    | 'function';
};

/**
 * `finish_reason` feeds the `finish_reason` lookup table, whose unique index cannot hold a value
 * over about 2.7 kB. An upstream the caller controls, such as an organization's private provider,
 * can return any string, so it is bounded like the header-derived lookup values: a too-long value
 * would otherwise fail the whole usage insert.
 */
function recordableFinishReason(
  value: unknown,
  unrecordable: UnrecordableMetadataValue[]
): string | null {
  if (value == null) return null;
  if (typeof value === 'string') return boundedMetadataValue(value);
  unrecordable.push({ field: 'finish_reason', received: typeof value });
  return null;
}

const ROUTING_USAGE_FIELDS = Object.keys(RoutingUsageMetadataSchema.shape) as Array<
  keyof RoutingUsageMetadata
>;

/**
 * Routing usage is optional analytics on a billing record, so each field is checked on its own
 * against the usage contract: a value outside it is recorded as null (unknown) and named in the
 * log, while the billing fields and the other routing fields are kept. Direct and queued writes
 * both take the result.
 */
function recordableRoutingUsage(
  routing: Partial<Record<keyof RoutingUsageMetadata, unknown>>,
  unrecordable: UnrecordableMetadataValue[]
): RoutingUsageMetadata {
  const recorded: Partial<Record<keyof RoutingUsageMetadata, unknown>> = {};
  for (const field of ROUTING_USAGE_FIELDS) {
    const value = routing[field];
    const parsed = RoutingUsageMetadataSchema.shape[field].safeParse(value);
    recorded[field] = parsed.success && isFaithfulText(field, parsed.data) ? parsed.data : null;
    if (value != null && recorded[field] == null) {
      unrecordable.push({ field, received: typeof value });
    }
  }
  // Every field above holds a value its own schema accepted, or null.
  return recorded as RoutingUsageMetadata;
}

/**
 * Opaque identifiers the contract leaves unbounded. Pick bounds match the fresh-pick and candidate
 * identifiers; the parent session matches the gateway's header bound.
 */
const ROUTING_TEXT_MAX_LENGTH: Partial<Record<keyof RoutingUsageMetadata, number>> = {
  picked_model: ROUTING_CANDIDATE_MODEL_MAX_LENGTH,
  picked_variant: ROUTING_CANDIDATE_VARIANT_MAX_LENGTH,
  routing_table_version: ROUTING_CANDIDATE_MODEL_MAX_LENGTH,
  parent_session_id: GATEWAY_HEADER_VALUE_MAX_LENGTH,
};

/**
 * The record's NUL stripping would turn a malformed identifier into a different one, and an
 * oversized identifier is not one the router or client produces, so routing text that cannot be
 * stored as received is unknown instead.
 */
function isFaithfulText(field: keyof RoutingUsageMetadata, value: unknown): boolean {
  if (typeof value !== 'string') return true;
  const maxLength = ROUTING_TEXT_MAX_LENGTH[field];
  return (
    value.isWellFormed() &&
    !value.includes('\0') &&
    (maxLength === undefined || value.length <= maxLength)
  );
}

export async function toInsertableDbUsageRecord(
  usageStats: MicrodollarUsageStats,
  usageContextInfo: UsageContextInfo
): Promise<CoreUsageWithMetaData> {
  const created_at = new Date().toISOString();

  const {
    id,
    kilo_user_id,
    organization_id,
    project_id,
    provider,
    ttfb_ms,
    routing,
    ...metadataFromContext
  } = usageContextInfo;

  const core: CoreUsage = {
    id,
    kilo_user_id,
    organization_id,
    provider,
    cost: usageStats.cost_mUsd,
    input_tokens: usageStats.inputTokens,
    output_tokens: usageStats.outputTokens,
    cache_write_tokens: usageStats.cacheWriteTokens,
    cache_hit_tokens: usageStats.cacheHitTokens,
    created_at,
    model: usageStats.model,
    requested_model: usageContextInfo.requested_model,
    has_error: usageStats.hasError,
    inference_provider: usageStats.inference_provider,
    project_id,
  };

  const unrecordable: UnrecordableMetadataValue[] = [];
  const metadata: UsageMetaData = {
    ...recordableRoutingUsage(routing, unrecordable),
    ...metadataFromContext,
    id,
    created_at,
    finish_reason: recordableFinishReason(usageStats.finish_reason, unrecordable),
    latency: usageStats.latency ?? ttfb_ms,
    generation_time: usageStats.generation_time,
    // Custom LLM routes supply their own upstream credentials without using a user's BYOK key.
    is_byok: isPromotionalModelProvider(provider) || provider === 'partner' || usageStats.is_byok,
    streamed: usageStats.streamed,
    cancelled: usageStats.cancelled,
    market_cost: usageStats.market_cost ?? null,
    non_inference_cost: usageStats.nonInferenceCost_mUsd ?? null,
  };

  if (unrecordable.length > 0) {
    // Field names and type labels only: never log the client or upstream value itself.
    console.warn('usage metadata value outside the usage contract; recorded as null', {
      source: 'toInsertableDbUsageRecord',
      usageId: id,
      fields: unrecordable,
      requested_model: usageContextInfo.requested_model,
      provider,
    });
  }

  // Lookup identities must become null, rather than change under the legacy sanitizer.
  Object.assign(metadata, routingLookupFields(metadata));
  // A project id with a NUL byte would otherwise be rewritten into a different
  // (possibly reserved benchmark) identifier by the sanitizer below.
  if (core.project_id?.includes('\u0000')) core.project_id = null;

  // Strip NUL bytes before returning. Postgres `text` columns reject them
  // (error 22021) and crash the microdollar_usage CTE insert, leaving the
  // request un-billed. See KILOCODE-WEB-1G3Z.
  const dirtyFields: string[] = [];
  stripNulBytesInPlace(core, dirtyFields);
  stripNulBytesInPlace(metadata, dirtyFields);
  if (dirtyFields.length > 0) {
    // Log to Axiom (not Sentry) — this is a one-off source-attribution probe,
    // not an issue to triage. Once the dominant field is identified via
    // `summarize count() by fields`, sanitize at the source and remove both
    // this log and the sanitizer above.
    console.warn('microdollar_usage string field contained NUL bytes; sanitized before insert', {
      source: 'toInsertableDbUsageRecord',
      fields: dirtyFields,
      kilo_user_id,
      requested_model: usageContextInfo.requested_model,
      provider,
    });
  }

  // The five header-derived columns below are persisted through lookup tables, so each
  // value is kept within the shared bound: the forward chain as one public IP literal,
  // and every other value at the shared maximum or the oversized sentinel. `fraudHeaders`
  // itself stays as received, because bouncer, the ja4 check and the log queries read it.
  metadata.http_x_forwarded_for = clientIpLiteral(metadata.http_x_forwarded_for);
  metadata.http_user_agent = boundedMetadataValue(metadata.http_user_agent);
  metadata.http_x_vercel_ip_country = boundedMetadataValue(metadata.http_x_vercel_ip_country);
  metadata.http_x_vercel_ip_city = boundedMetadataValue(metadata.http_x_vercel_ip_city);
  metadata.http_x_vercel_ja4_digest = boundedMetadataValue(metadata.http_x_vercel_ja4_digest);

  return { core, metadata };
}

const PUBLISHER_NOT_CONFIGURED_REPORT_INTERVAL_MS = 60_000;
let lastPublisherNotConfiguredReportAt = Number.NEGATIVE_INFINITY;

/** Every selected event fails the same way, so report once per interval per instance. */
function reportPublisherNotConfigured(usageId: string): void {
  const now = Date.now();
  if (now - lastPublisherNotConfiguredReportAt < PUBLISHER_NOT_CONFIGURED_REPORT_INTERVAL_MS) {
    return;
  }
  lastPublisherNotConfiguredReportAt = now;
  captureMessage('usage accounting queue publisher is not configured', {
    level: 'error',
    tags: { source: 'logMicrodollarUsage' },
    extra: { usageId },
  });
}

async function enqueueUsageWithinLifetime(
  payload: LlmUsageQueueMessage
): Promise<UsageEnqueueOutcome> {
  const start = Promise.withResolvers<boolean>();
  const publication = start.promise.then(async (registered): Promise<UsageEnqueueOutcome> => {
    if (!registered) return registrationFailedOutcome();
    try {
      return await enqueueUsage(payload, { retryTransientFailures: true });
    } catch (error) {
      return unexpectedRejection(error);
    }
  });
  try {
    // Track a promise even if an earlier after() callback queue has already drained.
    after(publication);
    start.resolve(true);
  } catch {
    // No request lifetime means no network I/O; let the accounting mode handle the failure.
    start.resolve(false);
  }
  return publication;
}

type UsageAccountingTransport = 'queue' | 'direct';

function usageAccountingTransport(): UsageAccountingTransport {
  return isConfirmedVercelProduction(process.env) ? 'queue' : 'direct';
}

export async function logMicrodollarUsage(
  usageStats: MicrodollarUsageStats,
  usageContext: MicrodollarUsageContext,
  bouncerUsageEvent: BouncerUsageEventEnqueue | null = null
): Promise<UsageAccountingResult | null> {
  return logMicrodollarUsageWithTransport(
    usageStats,
    usageContext,
    bouncerUsageEvent,
    usageAccountingTransport()
  );
}

async function logMicrodollarUsageWithTransport(
  usageStats: MicrodollarUsageStats,
  usageContext: MicrodollarUsageContext,
  bouncerUsageEvent: BouncerUsageEventEnqueue | null,
  transport: UsageAccountingTransport
): Promise<UsageAccountingResult | null> {
  usageContext.status_code = usageStats.status_code;
  const contextInfo = extractUsageContextInfo(usageContext);
  const { core, metadata } = await toInsertableDbUsageRecord(usageStats, contextInfo);

  const payload: LlmUsageQueueMessage = {
    core,
    metadata,
    prior_microdollar_usage: usageContext.prior_microdollar_usage,
    posthog_distinct_id: usageContext.posthog_distinct_id ?? null,
    bouncer_usage_event: bouncerUsageEvent,
  };

  if (transport === 'queue') {
    const outcome = await enqueueUsageWithinLifetime(payload);
    if (outcome.kind === 'accepted') {
      console.debug('usage accounting queued', {
        usageId: core.id,
        execution_region: getVercelExecutionRegion(),
      });
      return { status: 'queued', usageId: core.id, createdAt: core.created_at };
    }
    // Do not add status-based fallback here. See packages/web-shared/AGENTS.md, “Usage transport”.
    if (isNothingSentOutcome(outcome)) {
      if (outcome.reason === PUBLISHER_NOT_CONFIGURED_REASON) {
        reportPublisherNotConfigured(core.id);
        console.warn('usage accounting queue publisher not configured', {
          usageId: core.id,
          execution_region: getVercelExecutionRegion(),
          fallback: 'direct',
        });
        return recordUsageDirectly(core, metadata, usageContext, bouncerUsageEvent);
      }
      if (outcome.reason === REGISTRATION_FAILED_REASON) {
        // No request scope or `waitUntil`, so `after()` could not track the publication.
        console.warn('usage accounting queue unavailable without a request lifetime', {
          usageId: core.id,
          execution_region: getVercelExecutionRegion(),
          reason: outcome.reason,
          fallback: 'direct',
        });
        return recordUsageDirectly(core, metadata, usageContext, bouncerUsageEvent);
      }
      console.warn('usage accounting queue sent nothing without an STS token', {
        usageId: core.id,
        execution_region: getVercelExecutionRegion(),
        reason: outcome.reason,
        fallback: 'direct',
      });
      return recordUsageDirectly(core, metadata, usageContext, bouncerUsageEvent);
    }
    console.error('usage accounting publication failed', {
      usageId: core.id,
      execution_region: getVercelExecutionRegion(),
      reason: outcome.reason,
    });
    return null;
  }

  return recordUsageDirectly(core, metadata, usageContext, bouncerUsageEvent);
}

async function recordUsageDirectly(
  core: CoreUsage,
  metadata: UsageMetaData,
  usageContext: MicrodollarUsageContext,
  bouncerUsageEvent: BouncerUsageEventEnqueue | null
): Promise<UsageAccountingResult | null> {
  const inserted = await saveUsageRelatedData(
    core,
    metadata,
    usageContext.prior_microdollar_usage,
    usageContext.posthog_distinct_id ?? null,
    bouncerUsageEvent
  );

  // `insertUsageRecord` swallows DB errors and returns null; surface that
  // failure to callers so dependent FK writes don't dangle on a row that
  // was never persisted.
  // Use the JS-side identity values we constructed in toInsertableDbUsageRecord
  // rather than the DB-returned ones. The DB round-trip for created_at returns a
  // Postgres timestamp string (e.g. "2026-04-29 01:16:12.945+00") which is not
  // strict ISO 8601 and will fail downstream datetime validators. core.created_at
  // is always new Date().toISOString() so the format is guaranteed.
  return inserted ? { status: 'recorded', usageId: core.id, createdAt: core.created_at } : null;
}

/**
 * Direct writes only. Run multi-statement billing transactions near the primary so
 * contended payer rows aren't locked across transatlantic round trips. In Frankfurt
 * the HTTP handoff would only add a failure mode.
 */
async function saveUsageRelatedData(
  coreUsageFields: CoreUsage,
  metadataFields: UsageMetaData,
  prior_microdollar_usage: number,
  posthog_distinct_id: string | null,
  bouncer_usage_event: BouncerUsageEventEnqueue | null
): Promise<UsageRecordInsertResult | null> {
  if (isUSRegion()) {
    const outcome = await recordUsageInPrimaryRegion({
      core: coreUsageFields,
      metadata: metadataFields,
      prior_microdollar_usage,
      posthog_distinct_id,
      bouncer_usage_event,
    });
    // On `unavailable` fall through to the local write. It is slow from here,
    // but a slow billing record beats a lost one. `recordUsageInPrimaryRegion`
    // has already reported the failure.
    if (outcome.kind === 'ok') return outcome.result;
  }

  try {
    return await saveUsageRelatedDataLocally(
      coreUsageFields,
      metadataFields,
      prior_microdollar_usage,
      posthog_distinct_id,
      bouncer_usage_event,
      { entrypoint: 'gateway', writer_caller: 'unknown' }
    );
  } catch (error) {
    // Gateway accounting keeps its existing best-effort null outcome; the HTTP
    // writer endpoint surfaces the dependency failure as a retryable 503.
    if (isDependencyUnavailableError(error)) return null;
    throw error;
  }
}

/**
 * The write itself, always executed against the primary from wherever it runs.
 * Exported so `POST /api/internal/usage/record` can invoke it in Frankfurt.
 */
export async function saveUsageRelatedDataLocally(
  coreUsageFields: CoreUsage,
  metadataFields: UsageMetaData,
  prior_microdollar_usage: number,
  posthog_distinct_id: string | null,
  bouncer_usage_event: BouncerUsageEventEnqueue | null = null,
  observationContext: UsageRecordObservationContext = {
    entrypoint: 'unknown',
    writer_caller: 'unknown',
  },
  options: { onCommit?: () => void } = {}
): Promise<UsageRecordWriteOutcome | null> {
  return observeUsageRecordCompletion(
    coreUsageFields,
    async () => {
      // The insert statement itself decides `isFirstUsage`, so the events below are
      // only emitted once the insert has committed, and only by the delivery that
      // inserted the row: a redelivery no-ops on the primary key and reports false.
      const inserted = await insertUsageRecord(
        coreUsageFields,
        metadataFields,
        bouncer_usage_event,
        prior_microdollar_usage,
        { throwOnDependencyUnavailable: true, onCommit: options.onCommit }
      );
      if (!inserted) return null;
      const hasFirstUsageEvent = inserted.isFirstUsage;
      const hasFirstMicrodollarUsageEvent =
        inserted.newMicrodollarsUsed !== null &&
        Math.abs(inserted.newMicrodollarsUsed - coreUsageFields.cost) < 1;
      if (
        posthog_distinct_id &&
        !inserted.wasRedelivery &&
        (hasFirstUsageEvent || hasFirstMicrodollarUsageEvent)
      ) {
        await runOrDeferFirstUsageAnalytics(
          coreUsageFields,
          posthog_distinct_id,
          inserted.isFirstUsage,
          inserted.newMicrodollarsUsed
        );
      }
      return inserted;
    },
    observationContext,
    metadataFields
  );
}

async function runFirstUsageAnalytics(
  usage: CoreUsage,
  posthog_distinct_id: string,
  isFirstUsage: boolean,
  newMicrodollarsUsed: number | null
): Promise<void> {
  let paymentMethodPromise: Promise<boolean> | undefined;
  const userHasPaymentMethod = () => {
    paymentMethodPromise ??= hasPaymentMethod(usage.kilo_user_id);
    return paymentMethodPromise;
  };
  if (isFirstUsage) await sendFirstUsageEvent(usage, posthog_distinct_id, userHasPaymentMethod);
  await sendFirstMicrodollarUsageEventIfNeeded(
    newMicrodollarsUsed === null ? null : { newMicrodollarsUsed },
    usage,
    posthog_distinct_id,
    isFirstUsage,
    userHasPaymentMethod
  );
}

/**
 * Best-effort first-usage analytics belong after the billing response when a
 * request lifetime can track them. Outside a request scope there is no after()
 * lifetime, so they run inline rather than being dropped.
 */
async function runOrDeferFirstUsageAnalytics(
  usage: CoreUsage,
  posthog_distinct_id: string,
  isFirstUsage: boolean,
  newMicrodollarsUsed: number | null
): Promise<void> {
  const start = Promise.withResolvers<boolean>();
  const analytics = start.promise.then(() =>
    runFirstUsageAnalytics(usage, posthog_distinct_id, isFirstUsage, newMicrodollarsUsed)
  );
  let registered = false;
  try {
    after(analytics);
    registered = true;
  } catch {
    // No request scope or `waitUntil`: fall back to awaiting inline below.
  }
  start.resolve(registered);
  if (!registered) await analytics;
}

async function sendFirstUsageEvent(
  usage: CoreUsage,
  posthog_distinct_id: string,
  userHasPaymentMethod: () => Promise<boolean>
) {
  try {
    const hasPaymentMethod = await userHasPaymentMethod();
    posthogClient.capture({
      distinctId: posthog_distinct_id,
      event: 'first_usage',
      properties: {
        model: usage.model,
        cost_mUsd: usage.cost,
        has_payment_method: hasPaymentMethod,
      },
    });
    console.log('first_usage');
  } catch (e) {
    captureException(e, {
      tags: { source: 'posthog_capture' },
      extra: { usage },
    });
  }
}

async function sendFirstMicrodollarUsageEventIfNeeded(
  balanceUpdateResult: BalanceUpdateResult,
  usage: CoreUsage,
  posthog_distinct_id: string,
  isFirst: boolean,
  userHasPaymentMethod: () => Promise<boolean>
) {
  if (!balanceUpdateResult) return;
  const prior_total_usage_at_request_end = Math.abs(
    balanceUpdateResult.newMicrodollarsUsed - usage.cost
  );
  if (prior_total_usage_at_request_end >= 1) return; //already sent event.

  try {
    const hasPaymentMethod = await userHasPaymentMethod();
    posthogClient.capture({
      distinctId: posthog_distinct_id,
      event: 'first_microdollar_usage',
      properties: {
        model: usage.model,
        cost_mUsd: usage.cost,
        has_payment_method: hasPaymentMethod,
        has_prior_free_usage: !isFirst,
      },
    });
  } catch (e) {
    captureException(e, {
      tags: { source: 'posthog_capture' },
      extra: { usage },
    });
  }
}

/**
 * Creates CTE fragments for reading a metadata value's lookup row.
 *
 * For `value === null`, emits only a typed empty `{name}_cte` relation with no
 * DML target. For non-null values (including empty and whitespace strings),
 * emits `{name}_value`, `{name}_existing`, `{name}_ins`, and `{name}_cte`,
 * where `{name}_cte` contains the ID of the (possibly newly inserted) row.
 *
 * The usage writer resolves and commits dictionary rows before this statement,
 * so existing values are found without writes. `WHERE NOT EXISTS` skips the
 * INSERT in that common case, and `ON CONFLICT DO NOTHING` keeps a rare
 * concurrent insert from updating or locking an existing row.
 */
const createUpsertCTE = (metaDataKindName: SQL, value: string | null): SQL =>
  // Strictly null only: empty and whitespace strings retain their dictionary row. A null
  // needs no DML target, so emit only the final typed empty relation downstream reads.
  value === null
    ? sql`
${metaDataKindName}_cte AS (
  SELECT NULL::integer AS ${metaDataKindName}_id WHERE false
)`
    : sql`
${metaDataKindName}_value AS (
  SELECT value
  FROM (VALUES (${value})) v(value)
  WHERE value IS NOT NULL
    AND EXISTS (SELECT 1 FROM microdollar_usage_ins)
),
${metaDataKindName}_existing AS (
  SELECT ${metaDataKindName}_id
  FROM ${metaDataKindName}, ${metaDataKindName}_value
  WHERE ${metaDataKindName}.${metaDataKindName} = ${metaDataKindName}_value.value
),
${metaDataKindName}_ins AS (
  INSERT INTO ${metaDataKindName} (${metaDataKindName})
  SELECT ${metaDataKindName}_value.value FROM ${metaDataKindName}_value
  WHERE NOT EXISTS (SELECT 1 FROM ${metaDataKindName}_existing)
  ON CONFLICT (${metaDataKindName}) DO NOTHING
  RETURNING ${metaDataKindName}_id
),
${metaDataKindName}_cte AS (
  SELECT ${metaDataKindName}_id FROM ${metaDataKindName}_existing
  UNION ALL
  SELECT ${metaDataKindName}_id FROM ${metaDataKindName}_ins
)`;

/**
 * Multi-row variant of `createUpsertCTE`: every distinct non-null value for one dictionary is
 * read first and any missing value is inserted in C-collation order with `ON CONFLICT DO
 * NOTHING`, so a concurrent insert never updates an existing dictionary row. The usage writer
 * resolves dictionary rows before this statement, so warm and batch keys skip the INSERT. The
 * resulting `{name}_cte` exposes `id` and `value` for the metadata insert to join against.
 */
export const createBatchUpsertCTE = (metaDataKindName: SQL, rawValues: (string | null)[]): SQL => {
  const values = [...new Set(rawValues.filter((value): value is string => value !== null))].sort();
  if (values.length === 0) {
    return sql`
${metaDataKindName}_cte AS (
  SELECT NULL::integer AS id, NULL::text AS value WHERE false
)`;
  }
  const rows = sql.join(
    values.map(value => sql`(${value}::text)`),
    sql`, `
  );
  const idColumn = sql`${metaDataKindName}_id`;
  return sql`
${metaDataKindName}_value AS (
  SELECT DISTINCT value FROM (VALUES ${rows}) v(value) WHERE value IS NOT NULL
),
${metaDataKindName}_existing AS (
  SELECT ${idColumn} AS id, ${metaDataKindName} AS value
  FROM ${metaDataKindName}
  JOIN ${metaDataKindName}_value ON ${metaDataKindName}.${metaDataKindName} = ${metaDataKindName}_value.value
),
${metaDataKindName}_ins AS (
  INSERT INTO ${metaDataKindName} (${metaDataKindName})
  SELECT value FROM ${metaDataKindName}_value
  WHERE NOT EXISTS (
    SELECT 1 FROM ${metaDataKindName}_existing WHERE ${metaDataKindName}_existing.value = ${metaDataKindName}_value.value
  )
  ORDER BY value COLLATE "C"
  ON CONFLICT (${metaDataKindName}) DO NOTHING
  RETURNING ${idColumn} AS id, ${metaDataKindName} AS value
),
${metaDataKindName}_cte AS (
  SELECT id, value FROM ${metaDataKindName}_existing
  UNION ALL
  SELECT id, value FROM ${metaDataKindName}_ins
)`;
};

type UsageStatementExecutor = Pick<DrizzleConnection, 'execute'>;

type UsageStatementResult = UsageRecordInsertResult & {
  isFirstUsage: boolean;
  kiloPassThreshold: number | null;
  organizationUsage?: OrganizationUsageMutationResult;
  autoTopUpUser?: UserForBalance | null;
};

type UsageStatementInsertOutcome =
  | { kind: 'inserted'; inserted: UsageStatementResult }
  | { kind: 'duplicate' };

export const USAGE_TRANSACTION_IDLE_TIMEOUT_MS = 60_000;

function usageTransactionIdleTimeoutExpression(): SQL {
  return sql`pg_catalog.set_config(
    'idle_in_transaction_session_timeout',
    ${`${USAGE_TRANSACTION_IDLE_TIMEOUT_MS}ms`},
    true
  )`;
}

export function usageTransactionIdleTimeoutQuery(): SQL {
  return sql`
    SELECT pg_catalog.set_config(
      'idle_in_transaction_session_timeout',
      ${`${USAGE_TRANSACTION_IDLE_TIMEOUT_MS}ms`},
      true
    )
  `;
}

export async function setUsageTransactionIdleTimeout(tx: UsageStatementExecutor): Promise<void> {
  // This only bounds idle time between statements while the transaction is open.
  await tx.execute(usageTransactionIdleTimeoutQuery());
}

async function insertUsageTransaction(
  coreUsageFields: CoreUsage,
  metadataFields: UsageMetaData,
  bouncerUsageEvent: BouncerUsageEventEnqueue | null,
  priorMicrodollarUsage: number | null
): Promise<UsageStatementInsertOutcome> {
  const requiresTransaction =
    bouncerUsageEvent !== null ||
    (coreUsageFields.organization_id != null && coreUsageFields.cost !== 0);
  if (!requiresTransaction) {
    return insertUsageAndMetadataWithBalanceUpdate(
      db,
      coreUsageFields,
      metadataFields,
      priorMicrodollarUsage
    );
  }
  return db.transaction(async tx => {
    const outcome = await insertUsageAndMetadataWithBalanceUpdate(
      tx,
      coreUsageFields,
      metadataFields,
      priorMicrodollarUsage,
      true
    );
    if (outcome.kind === 'duplicate') return outcome;
    const { inserted } = outcome;
    // A spend-watched request's usage event commits with its billing row, so a Bouncer outage
    // cannot lose the spend it reports. A duplicate usage id inserts nothing, so this skips the
    // Bouncer enqueue and organization charge.
    if (bouncerUsageEvent) {
      await enqueueBouncerUsageEvent(tx, {
        requestId: bouncerUsageEvent.request_id,
        userId: coreUsageFields.kilo_user_id,
        payload: bouncerUsageEvent.payload,
      });
    }
    // The organization rows are the contended locks of this write, so they are taken last. For
    // an organization outside Kilo Pass, only their combined statement and COMMIT then run.
    if (coreUsageFields.organization_id) {
      if (coreUsageFields.cost > 0) {
        const consumption = await recordOrganizationConsumption(tx, {
          organizationId: coreUsageFields.organization_id,
          kiloUserId: coreUsageFields.kilo_user_id,
          amountMicrodollars: coreUsageFields.cost,
          occurredAt: coreUsageFields.created_at,
          source: 'ai-gateway',
          sourceId: coreUsageFields.id,
        });
        inserted.organizationUsage = consumption.organizationUsage;
      } else if (coreUsageFields.cost < 0) {
        inserted.organizationUsage = await mutateOrganizationUsage(tx, coreUsageFields);
      }
    }
    return outcome;
  });
}

function getPostgresErrorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  if ('code' in error && typeof error.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code)) {
    return error.code;
  }
  return 'cause' in error ? getPostgresErrorCode(error.cause) : null;
}

function reportPostCommitFailure(
  message: string,
  error: unknown,
  tags: Record<string, string>,
  usageId: string
): void {
  const databaseErrorCode = getPostgresErrorCode(error);
  console.error(message, { databaseErrorCode });
  captureException(new Error(message), {
    tags,
    extra: { usageId, databaseErrorCode },
  });
}

function organizationUsageMutationTask(
  usage: CoreUsage,
  result: UsageStatementResult
): BestEffortPostCommitTask | null {
  const organizationId = usage.organization_id;
  const organizationUsage = result.organizationUsage;
  if (!organizationId || !organizationUsage) return null;

  return {
    run: async () => scheduleOrganizationLowBalanceAlert(organizationId, organizationUsage),
    reportError: error => {
      reportPostCommitFailure(
        'post-commit organization usage mutation failed',
        error,
        { source: 'postCommitOrganizationUsageMutation' },
        usage.id
      );
    },
  };
}

function scheduleUsageAutoTopUp(usage: CoreUsage, result: UsageStatementResult): boolean {
  if (usage.cost <= 0) return false;
  // A benchmark case never initiates a purchase for its payer. The reserved project prefix is
  // stripped from a caller-supplied header (`extractFraudAndProjectHeaders`), so only the
  // authenticated benchmark assignment can produce a row under it.
  if (!usageMayAutoTopUp(usage)) return false;
  try {
    if (result.organizationUsage) {
      if (result.organizationUsage.autoTopUpOrganization == null) return false;
      scheduleOrganizationUsageAutoTopUp(result.organizationUsage);
      return true;
    }
    if (result.autoTopUpUser) {
      const user = result.autoTopUpUser;
      after(() => maybePerformAutoTopUp(user));
      return true;
    }
    return false;
  } catch {
    console.warn('usage auto-top-up unavailable', {
      usageId: usage.id,
      reason: 'registration_failed',
    });
    return false;
  }
}

function scheduleBouncerUsageEventDelivery(
  usage: CoreUsage,
  bouncerUsageEvent: BouncerUsageEventEnqueue
): void {
  const start = Promise.withResolvers<boolean>();
  const delivery = start.promise.then(async registered => {
    if (!registered) return;
    try {
      await deliverBouncerUsageEventNow(bouncerUsageEvent.request_id);
    } catch (error) {
      reportPostCommitFailure(
        'post-commit bouncer usage delivery failed',
        error,
        { source: 'postCommitBouncerUsageDelivery' },
        usage.id
      );
    }
  });
  try {
    // The committed outbox row is durable, so delivery belongs after the response. The gate keeps
    // the work from starting when there is no request lifetime to track it.
    after(delivery);
    start.resolve(true);
  } catch {
    // No request scope or `waitUntil`: leave the row pending for the cron drainer.
    start.resolve(false);
  }
}

async function runPostCommitUsageWork(
  usage: CoreUsage,
  result: UsageStatementResult,
  bouncerUsageEvent: BouncerUsageEventEnqueue | null,
  options: { onAutoTopUpCandidate?: (schedule: () => void) => void } = {}
): Promise<void> {
  if (bouncerUsageEvent) scheduleBouncerUsageEventDelivery(usage, bouncerUsageEvent);
  const tasks = [organizationUsageMutationTask(usage, result)].filter(task => task !== null);
  await runBestEffortPostCommitTasks(tasks);
  if (options.onAutoTopUpCandidate) {
    const hasSnapshot =
      result.organizationUsage?.autoTopUpOrganization != null || result.autoTopUpUser != null;
    if (usage.cost > 0 && usageMayAutoTopUp(usage) && hasSnapshot) {
      options.onAutoTopUpCandidate(() => {
        scheduleUsageAutoTopUp(usage, result);
      });
    }
    return;
  }
  scheduleUsageAutoTopUp(usage, result);
}

function scheduleKiloPassBonusIfNeeded(usage: CoreUsage, result: UsageStatementResult): boolean {
  if (result.newMicrodollarsUsed === null) return false;
  const effectiveKiloPassThreshold = getEffectiveKiloPassThreshold(result.kiloPassThreshold);
  if (
    effectiveKiloPassThreshold === null ||
    result.newMicrodollarsUsed < effectiveKiloPassThreshold
  ) {
    return false;
  }

  void maybeIssueKiloPassBonusFromUsageThreshold({
    kiloUserId: usage.kilo_user_id,
    nowIso: usage.created_at,
  }).catch(async error => {
    const errorMessage = error instanceof Error ? error.message : String(error);
    await appendKiloPassAuditLog(db, {
      action: KiloPassAuditLogAction.BonusCreditsIssued,
      result: KiloPassAuditLogResult.Failed,
      kiloUserId: usage.kilo_user_id,
      payload: {
        source: 'usage_threshold',
        error: errorMessage,
      },
    });
  });
  return true;
}

/**
 * Identity of an already-persisted usage row, or null if it is not there.
 *
 * The same record can still reach this write twice. `recordUsageInPrimaryRegion`
 * no longer retries an attempt timeout — doing so was the dominant source of
 * collisions — but on timeout it falls back to writing locally with the same
 * `core.id` while the remote delivery may still be committing. The losing
 * statement inserts nothing (`ON CONFLICT (id) DO NOTHING`) and skips all
 * downstream writes in the transaction, so the usage is billed exactly once. Reporting that as
 * a failure would make callers treat billed usage as unrecorded and skip
 * dependent writes.
 *
 * The row's presence under this user is the proof, not the PostgreSQL error code:
 * `id` is generated once per usage record, and the row can only be visible if a
 * delivery of this exact record committed its whole transaction. A metadata or
 * v2 key violation still throws `23505` and recovers here, just as a primary-key
 * collision that now resolves as a duplicate does.
 *
 * `newMicrodollarsUsed` is not reconstructable here and is only consumed by
 * best-effort PostHog attribution and the Kilo Pass threshold, both of which run
 * on the delivery that committed.
 */
async function findAlreadyRecordedUsage(
  coreUsageFields: CoreUsage
): Promise<UsageRecordWriteOutcome | null> {
  const existing = await db
    .select({ id: microdollar_usage.id })
    .from(microdollar_usage)
    .where(
      and(
        eq(microdollar_usage.id, coreUsageFields.id),
        eq(microdollar_usage.kilo_user_id, coreUsageFields.kilo_user_id)
      )
    )
    .limit(1);
  if (existing.length === 0) return null;

  // Report the JS-side identity, not the DB-returned timestamp: PostgreSQL
  // renders `created_at` as "2026-04-29 01:16:12.945+00", which is not strict
  // ISO 8601 and fails downstream datetime validators.
  return {
    usageId: coreUsageFields.id,
    createdAt: coreUsageFields.created_at,
    newMicrodollarsUsed: null,
    wasRedelivery: true,
    isFirstUsage: false,
  };
}

async function findRedeliveredUsage(
  coreUsageFields: CoreUsage,
  { bestEffort }: { bestEffort: boolean }
): Promise<UsageRecordWriteOutcome | null> {
  // In the catch path the lookup is best-effort so it never masks the original
  // insert failure. In the explicit duplicate path there is no prior error, so
  // transient lookup failures propagate to the outer handler and honor
  // `throwOnDependencyUnavailable`.
  const alreadyRecorded = bestEffort
    ? await findAlreadyRecordedUsage(coreUsageFields).catch(() => null)
    : await findAlreadyRecordedUsage(coreUsageFields);
  if (alreadyRecorded) {
    // Not an exception: this is the designed outcome of a redelivered write.
    warnExceptInTest('insertUsageRecord received a redelivery of an already-recorded usage id', {
      source: 'insertUsageRecord',
      usageId: coreUsageFields.id,
    });
  }
  return alreadyRecorded;
}

function reportInsertUsageFailure(coreUsageFields: CoreUsage, error: unknown): void {
  // Report the redacted description rather than `error`, whose message carries
  // the interpolated statement and its parameters. Only the original stack's
  // frames are carried over: `error.stack` begins with `name: message`, so
  // copying it verbatim would put the message straight back into the event.
  const described = describeDatabaseError(error);
  console.error('insertUsageRecord failed', { usageId: coreUsageFields.id, error: described });
  const summary = `insertUsageRecord failed (code=${described.code ?? 'unknown'} constraint=${described.constraint ?? 'none'})`;
  const redacted = new Error(summary);
  redacted.stack = stackFramesUnderHeader(error, `Error: ${summary}`);
  captureException(redacted, {
    tags: {
      source: 'insertUsageRecord',
      spendCategory: 'variable',
      spendSource: 'ai_gateway',
      ownerType: coreUsageFields.organization_id ? 'organization' : 'user',
      databaseErrorCode: described.code ?? 'unknown',
    },
    extra: { sourceRecordId: coreUsageFields.id, databaseError: described },
  });
}

function duplicateUsageRecordConflict(): Error {
  return Object.assign(new Error('microdollar_usage primary key already exists'), {
    code: '23505',
    table: 'microdollar_usage',
    constraint: 'PK_a71b90d910e7882358c3defe8e2',
  });
}

/**
 * `priorMicrodollarUsage` is the user's `microdollars_used` when the request started. Only when it
 * is 0 does the write check whether this is the user's first usage; null skips the check.
 */
export async function insertUsageRecord(
  coreUsageFields: CoreUsage,
  metadataFields: UsageMetaData,
  bouncerUsageEvent: BouncerUsageEventEnqueue | null = null,
  priorMicrodollarUsage: number | null = null,
  options: {
    throwOnDependencyUnavailable?: boolean;
    onCommit?: () => void;
    onAutoTopUpCandidate?: (schedule: () => void) => void;
  } = {}
): Promise<UsageRecordWriteOutcome | null> {
  try {
    const result = await startSpan(
      {
        name: 'db.insert_microdollar_usage_and_update_balance',
        op: 'db.query',
      },
      async () => {
        let attempt = 0;
        while (true) {
          try {
            await resolveUsageDimensions(
              db,
              usageDimensionValuesForRecords([{ core: coreUsageFields, metadata: metadataFields }]),
              { usageId: coreUsageFields.id }
            );
            // This can fail if new deduplicated values are inserted simultaneously.
            // Every retry opens a fresh transaction for the usage and balance write.
            return await insertUsageTransaction(
              coreUsageFields,
              metadataFields,
              bouncerUsageEvent,
              priorMicrodollarUsage
            );
          } catch (error) {
            // A collision on this record's own id can never be resolved by
            // retrying — `id` is fixed for the delivery — so stop immediately and
            // let the outer handler recover the committed row's identity. Retrying
            // it burned three attempts and rebuilt the statement each time.
            if (attempt >= 2 || isUsageRowConflict(error) || isDependencyUnavailableError(error)) {
              throw error;
            }
            // Never log the raw error: its message is the interpolated statement,
            // roughly 30KB including the client IP and user agent.
            warnExceptInTest('insertUsageRecord concurrency failure', {
              source: 'insertUsageRecord',
              usageId: coreUsageFields.id,
              attempt,
              error: describeDatabaseError(error),
            });
            await new Promise(r => setTimeout(r, Math.random() * 100));
            attempt++;
          }
        }
      }
    );

    if (result.kind === 'duplicate') {
      const alreadyRecorded = await findRedeliveredUsage(coreUsageFields, { bestEffort: false });
      if (alreadyRecorded) return alreadyRecorded;
      reportInsertUsageFailure(coreUsageFields, duplicateUsageRecordConflict());
      return null;
    }
    const { inserted } = result;
    try {
      options.onCommit?.();
    } catch (error) {
      // A committed write must stay committed; only the post-commit callback failed.
      reportPostCommitFailure(
        'post-commit onCommit callback failed',
        error,
        { source: 'postCommitOnCommit' },
        coreUsageFields.id
      );
    }
    await runPostCommitUsageWork(coreUsageFields, inserted, bouncerUsageEvent, {
      onAutoTopUpCandidate: options.onAutoTopUpCandidate,
    });
    scheduleKiloPassBonusIfNeeded(coreUsageFields, inserted);
    return {
      usageId: inserted.usageId,
      createdAt: inserted.createdAt,
      newMicrodollarsUsed: inserted.newMicrodollarsUsed,
      wasRedelivery: false,
      isFirstUsage: inserted.isFirstUsage,
    };
  } catch (error) {
    const dependencyUnavailable = isDependencyUnavailableError(error);
    if (!dependencyUnavailable) {
      const alreadyRecorded = await findRedeliveredUsage(coreUsageFields, { bestEffort: true });
      if (alreadyRecorded) return alreadyRecorded;
    }
    reportInsertUsageFailure(coreUsageFields, error);
    if (dependencyUnavailable && options.throwOnDependencyUnavailable) throw error;
    return null;
  }
}

export type UsageRecordBatchInput = {
  core: CoreUsage;
  metadata: UsageMetaData;
  prior_microdollar_usage: number;
  posthog_distinct_id: string | null;
  bouncer_usage_event?: BouncerUsageEventEnqueue | null;
};

function usageDimensionValuesForRecords(
  records: readonly { core: CoreUsage; metadata: UsageMetaData }[]
): UsageDimensionValues {
  const routingKeys = records.map(record => routingLookupFields(record.metadata));
  return {
    http_user_agent: records.map(record => record.metadata.http_user_agent),
    http_ip: records.map(record => record.metadata.http_x_forwarded_for),
    vercel_ip_country: records.map(record => record.metadata.http_x_vercel_ip_country),
    vercel_ip_city: records.map(record => record.metadata.http_x_vercel_ip_city),
    ja4_digest: records.map(record => record.metadata.http_x_vercel_ja4_digest),
    finish_reason: records.map(record => record.metadata.finish_reason),
    editor_name: records.map(record => record.metadata.editor_name),
    api_kind: records.map(record => record.metadata.api_kind),
    feature: records.map(record => record.metadata.feature),
    mode: records.map(record => record.metadata.mode),
    auto_model: records.map(record => record.metadata.auto_model),
    reasoning_setting: records.map(record => record.metadata.reasoning_setting),
    inference_region: records.map(record => record.metadata.inference_region),
    system_prompt_kind: records.map(record => record.metadata.system_prompt_kind),
    routing_model: routingKeys.flatMap(keys => [keys.picked_model, keys.fresh_pick_model]),
    routing_variant: routingKeys.flatMap(keys => [keys.picked_variant, keys.fresh_pick_variant]),
    routing_table_version: routingKeys.map(keys => keys.routing_table_version),
    ...usageV2DimensionValues(
      records.map(record => ({
        model: record.core.model,
        requested_model: record.core.requested_model,
        provider: record.core.provider,
        inference_provider: record.core.inference_provider,
        project_id: record.core.project_id,
        session_id: record.metadata.session_id,
        parent_session_id: record.metadata.parent_session_id,
        machine_id: record.metadata.machine_id,
      }))
    ),
  };
}

function batchArray(values: readonly unknown[], cast: string): SQL {
  return sql`${sql.param(values)}::${sql.raw(cast)}[]`;
}

/** PostgreSQL stores UUIDs lowercased; keep JS-side keys and duplicate checks case-insensitive. */
function batchItemId(item: UsageRecordBatchInput): string {
  return item.core.id.toLowerCase();
}

function reportBatchIdConflict(usageId: string): void {
  const message = 'insertUsageRecordBatch conflicted with another user id';
  console.error(message, { usageId });
  captureException(new Error(message), {
    tags: {
      source: 'insertUsageRecordBatch',
      spendCategory: 'variable',
      spendSource: 'ai-gateway',
    },
    extra: { sourceRecordId: usageId },
  });
}

async function insertUsageBatchTransaction(items: UsageRecordBatchInput[]): Promise<{
  inserted: Map<string, UsageStatementResult>;
  conflictingIds: Set<string>;
}> {
  const routingKeys = items.map(item => routingLookupFields(item.metadata));
  const column = <T>(pick: (item: UsageRecordBatchInput) => T, cast: string) =>
    batchArray(
      items.map(item => {
        const value = pick(item);
        return value === undefined ? null : value;
      }),
      cast
    );
  const textColumn = (pick: (item: UsageRecordBatchInput) => string | null | undefined) =>
    column(pick, 'text');
  const intColumn = (pick: (item: UsageRecordBatchInput) => number | null | undefined) =>
    column(pick, 'integer');
  const bigintColumn = (pick: (item: UsageRecordBatchInput) => number | null | undefined) =>
    column(pick, 'bigint');
  const boolColumn = (pick: (item: UsageRecordBatchInput) => boolean | null | undefined) =>
    column(pick, 'boolean');
  const realColumn = (pick: (item: UsageRecordBatchInput) => number | null | undefined) =>
    column(pick, 'real');

  const updateSets = await db.transaction(async tx => {
    await setUsageTransactionIdleTimeout(tx);
    const overallResult = await tx.execute<{
      usage_id: string;
      usage_created_at: string;
      new_microdollars_used: string | null;
      kilo_pass_threshold: string | null;
      auto_top_up_user: UserForBalance | null;
      is_first_usage: boolean;
    }>(sql`
      WITH input_usage AS (
        SELECT * FROM unnest(
          ${column(item => item.core.id, 'uuid')},
          ${textColumn(item => item.core.kilo_user_id)},
          ${column(item => item.core.organization_id, 'uuid')},
          ${textColumn(item => item.core.provider)},
          ${bigintColumn(item => item.core.cost)},
          ${bigintColumn(item => item.core.input_tokens)},
          ${bigintColumn(item => item.core.output_tokens)},
          ${bigintColumn(item => item.core.cache_write_tokens)},
          ${bigintColumn(item => item.core.cache_hit_tokens)},
          ${column(item => item.core.created_at, 'timestamptz')},
          ${textColumn(item => item.core.model)},
          ${textColumn(item => item.core.requested_model)},
          ${boolColumn(item => item.core.has_error)},
          ${textColumn(item => item.core.inference_provider)},
          ${textColumn(item => item.core.project_id)},
          ${bigintColumn(item => item.prior_microdollar_usage)}
        ) WITH ORDINALITY AS input_rows(
          id, kilo_user_id, organization_id, provider, cost, input_tokens, output_tokens,
          cache_write_tokens, cache_hit_tokens, created_at, model, requested_model,
          has_error, inference_provider, project_id, prior_microdollar_usage, _ord
        )
      ),
      microdollar_usage_ins AS (
        INSERT INTO microdollar_usage (
          id, kilo_user_id, organization_id, provider, cost,
          input_tokens, output_tokens, cache_write_tokens, cache_hit_tokens,
          created_at, model, requested_model, has_error, inference_provider, project_id
        )
        SELECT
          id, kilo_user_id, organization_id, provider, cost,
          input_tokens, output_tokens, cache_write_tokens, cache_hit_tokens,
          created_at, model, requested_model, has_error, inference_provider, project_id
        FROM input_usage
        ORDER BY id
        ON CONFLICT (id) DO NOTHING
        RETURNING *
      ),
      late_arrival AS (
        INSERT INTO usage_hourly_late_arrivals (hour)
        SELECT date_trunc('hour', created_at, 'UTC')
        FROM microdollar_usage_ins
        WHERE created_at >= ${USAGE_HOURLY_START}::timestamptz
          AND created_at < date_trunc('hour', clock_timestamp(), 'UTC')
      ),
      ${createBatchUpsertCTE(
        sql`http_user_agent`,
        items.map(item => item.metadata.http_user_agent)
      )},
      ${createBatchUpsertCTE(
        sql`http_ip`,
        items.map(item => item.metadata.http_x_forwarded_for)
      )},
      ${createBatchUpsertCTE(
        sql`vercel_ip_country`,
        items.map(item => item.metadata.http_x_vercel_ip_country)
      )},
      ${createBatchUpsertCTE(
        sql`vercel_ip_city`,
        items.map(item => item.metadata.http_x_vercel_ip_city)
      )},
      ${createBatchUpsertCTE(
        sql`ja4_digest`,
        items.map(item => item.metadata.http_x_vercel_ja4_digest)
      )},
      ${createBatchUpsertCTE(
        sql`finish_reason`,
        items.map(item => item.metadata.finish_reason)
      )},
      ${createBatchUpsertCTE(
        sql`editor_name`,
        items.map(item => item.metadata.editor_name)
      )},
      ${createBatchUpsertCTE(
        sql`api_kind`,
        items.map(item => item.metadata.api_kind)
      )},
      ${createBatchUpsertCTE(
        sql`feature`,
        items.map(item => item.metadata.feature)
      )},
      ${createBatchUpsertCTE(
        sql`mode`,
        items.map(item => item.metadata.mode)
      )},
      ${createBatchUpsertCTE(
        sql`auto_model`,
        items.map(item => item.metadata.auto_model)
      )},
      ${createBatchUpsertCTE(
        sql`reasoning_setting`,
        items.map(item => item.metadata.reasoning_setting)
      )},
      ${createBatchUpsertCTE(
        sql`inference_region`,
        items.map(item => item.metadata.inference_region)
      )},
      ${createBatchUpsertCTE(
        sql`system_prompt_kind`,
        items.map(item => item.metadata.system_prompt_kind)
      )},
      ${routingLookupCTEs(
        sql`routing_model`,
        routingKeys.flatMap(keys => [keys.picked_model, keys.fresh_pick_model])
      )},
      ${routingLookupCTEs(
        sql`routing_variant`,
        routingKeys.flatMap(keys => [keys.picked_variant, keys.fresh_pick_variant]),
        [sql`routing_model`]
      )},
      ${routingLookupCTEs(
        sql`routing_table_version`,
        routingKeys.map(keys => keys.routing_table_version),
        [sql`routing_model`, sql`routing_variant`]
      )},
      metadata_ins AS (
        INSERT INTO microdollar_usage_metadata (
          id,
          created_at,
          status_code,
          latency,
          generation_time,
          is_byok,
          is_user_byok,
          streamed,
          cancelled,
          has_tools,
          machine_id,
          session_id,
          client_request_id,
          market_cost,
          non_inference_cost,
          is_free,
          http_user_agent_id,
          http_ip_id,
          vercel_ip_country_id,
          vercel_ip_city_id,
          ja4_digest_id,
          finish_reason_id,
          editor_name_id,
          api_kind_id,
          feature_id,
          mode_id,
          auto_model_id,
          reasoning_setting_id,
          inference_region_id,
          system_prompt_kind_id,
          fresh_pick_mode,
          routing_mode_setting,
          routing_mode_source,
          routing_mode_override,
          fresh_pick_model_id,
          fresh_pick_variant_id,
          routing_candidates,
          routing_candidate_count,
          task_type,
          subtask_type,
          context_complexity,
          reasoning_complexity,
          risk_level,
          execution_mode,
          routing_outcome,
          classification_source,
          switch_reason,
          model_switched,
          requires_tools,
          picked_model_id,
          picked_variant_id,
          routing_table_version_id,
          parent_session_id
        )
        SELECT
          r.id,
          r.created_at,
          r.status_code,
          r.latency,
          r.generation_time,
          r.is_byok,
          r.is_user_byok,
          r.streamed,
          r.cancelled,
          r.has_tools,
          r.machine_id,
          r.session_id,
          r.client_request_id,
          r.market_cost,
          r.non_inference_cost,
          r.is_free,
          (SELECT id FROM http_user_agent_cte WHERE value = r.http_user_agent),
          (SELECT id FROM http_ip_cte WHERE value = r.http_ip),
          (SELECT id FROM vercel_ip_country_cte WHERE value = r.vercel_ip_country),
          (SELECT id FROM vercel_ip_city_cte WHERE value = r.vercel_ip_city),
          (SELECT id FROM ja4_digest_cte WHERE value = r.ja4_digest),
          (SELECT id FROM finish_reason_cte WHERE value = r.finish_reason),
          (SELECT id FROM editor_name_cte WHERE value = r.editor_name),
          (SELECT id FROM api_kind_cte WHERE value = r.api_kind),
          (SELECT id FROM feature_cte WHERE value = r.feature),
          (SELECT id FROM mode_cte WHERE value = r.mode),
          (SELECT id FROM auto_model_cte WHERE value = r.auto_model),
          (SELECT id FROM reasoning_setting_cte WHERE value = r.reasoning_setting),
          (SELECT id FROM inference_region_cte WHERE value = r.inference_region),
          (SELECT id FROM system_prompt_kind_cte WHERE value = r.system_prompt_kind),
          r.fresh_pick_mode,
          r.routing_mode_setting,
          r.routing_mode_source,
          r.routing_mode_override,
          (SELECT id FROM routing_model_cte WHERE value = r.fresh_pick_model),
          (SELECT id FROM routing_variant_cte WHERE value = r.fresh_pick_variant),
          r.routing_candidates::jsonb,
          r.routing_candidate_count,
          r.task_type,
          r.subtask_type,
          r.context_complexity,
          r.reasoning_complexity,
          r.risk_level,
          r.execution_mode,
          r.routing_outcome,
          r.classification_source,
          r.switch_reason,
          r.model_switched,
          r.requires_tools,
          (SELECT id FROM routing_model_cte WHERE value = r.picked_model),
          (SELECT id FROM routing_variant_cte WHERE value = r.picked_variant),
          (SELECT id FROM routing_table_version_cte WHERE value = r.routing_table_version),
          r.parent_session_id
        FROM unnest(
          ${column(item => item.metadata.id, 'uuid')},
          ${column(item => item.metadata.created_at, 'timestamptz')},
          ${intColumn(item => item.metadata.status_code)},
          ${realColumn(item => item.metadata.latency)},
          ${realColumn(item => item.metadata.generation_time)},
          ${boolColumn(item => item.metadata.is_byok)},
          ${boolColumn(item => item.metadata.is_user_byok)},
          ${boolColumn(item => item.metadata.streamed)},
          ${boolColumn(item => item.metadata.cancelled)},
          ${boolColumn(item => item.metadata.has_tools)},
          ${textColumn(item => item.metadata.machine_id)},
          ${textColumn(item => item.metadata.session_id)},
          ${textColumn(item => item.metadata.client_request_id)},
          ${bigintColumn(item => item.metadata.market_cost)},
          ${bigintColumn(item => item.metadata.non_inference_cost)},
          ${boolColumn(item => item.metadata.is_free)},
          ${textColumn(item => item.metadata.http_user_agent)},
          ${textColumn(item => item.metadata.http_x_forwarded_for)},
          ${textColumn(item => item.metadata.http_x_vercel_ip_country)},
          ${textColumn(item => item.metadata.http_x_vercel_ip_city)},
          ${textColumn(item => item.metadata.http_x_vercel_ja4_digest)},
          ${textColumn(item => item.metadata.finish_reason)},
          ${textColumn(item => item.metadata.editor_name)},
          ${textColumn(item => item.metadata.api_kind)},
          ${textColumn(item => item.metadata.feature)},
          ${textColumn(item => item.metadata.mode)},
          ${textColumn(item => item.metadata.auto_model)},
          ${textColumn(item => item.metadata.reasoning_setting)},
          ${textColumn(item => item.metadata.inference_region)},
          ${textColumn(item => item.metadata.system_prompt_kind)},
          ${intColumn(item => item.metadata.fresh_pick_mode)},
          ${intColumn(item => item.metadata.routing_mode_setting)},
          ${intColumn(item => item.metadata.routing_mode_source)},
          ${intColumn(item => item.metadata.routing_mode_override)},
          ${textColumn(item =>
            item.metadata.routing_candidates === null ||
            item.metadata.routing_candidates === undefined
              ? null
              : JSON.stringify(item.metadata.routing_candidates)
          )},
          ${intColumn(item => item.metadata.routing_candidate_count)},
          ${intColumn(item => item.metadata.task_type)},
          ${intColumn(item => item.metadata.subtask_type)},
          ${intColumn(item => item.metadata.context_complexity)},
          ${intColumn(item => item.metadata.reasoning_complexity)},
          ${intColumn(item => item.metadata.risk_level)},
          ${intColumn(item => item.metadata.execution_mode)},
          ${intColumn(item => item.metadata.routing_outcome)},
          ${intColumn(item => item.metadata.classification_source)},
          ${intColumn(item => item.metadata.switch_reason)},
          ${boolColumn(item => item.metadata.model_switched)},
          ${boolColumn(item => item.metadata.requires_tools)},
          ${textColumn(item => item.metadata.parent_session_id)},
          ${column(item => routingLookupFields(item.metadata).picked_model, 'text')},
          ${column(item => routingLookupFields(item.metadata).fresh_pick_model, 'text')},
          ${column(item => routingLookupFields(item.metadata).picked_variant, 'text')},
          ${column(item => routingLookupFields(item.metadata).fresh_pick_variant, 'text')},
          ${column(item => routingLookupFields(item.metadata).routing_table_version, 'text')}
        ) WITH ORDINALITY AS r(
          id, created_at, status_code, latency, generation_time, is_byok, is_user_byok,
          streamed, cancelled, has_tools, machine_id, session_id, client_request_id,
          market_cost, non_inference_cost, is_free,
          http_user_agent, http_ip, vercel_ip_country, vercel_ip_city, ja4_digest,
          finish_reason, editor_name, api_kind, feature, mode, auto_model,
          reasoning_setting, inference_region, system_prompt_kind,
          fresh_pick_mode, routing_mode_setting, routing_mode_source, routing_mode_override,
          routing_candidates, routing_candidate_count, task_type, subtask_type,
          context_complexity, reasoning_complexity, risk_level, execution_mode,
          routing_outcome, classification_source, switch_reason, model_switched,
          requires_tools, parent_session_id,
          picked_model, fresh_pick_model, picked_variant, fresh_pick_variant,
          routing_table_version, _ord
        )
        WHERE EXISTS (
          SELECT 1 FROM microdollar_usage_ins u WHERE u.id = r.id
        )
        ORDER BY r.id
        RETURNING ${usageMetadataReturning}
      ),
      ${microdollarUsageV2CTEs},
      inserted_rows AS (
        SELECT u.*, i._ord, i.prior_microdollar_usage
        FROM microdollar_usage_ins u
        JOIN input_usage i ON i.id = u.id
      ),
      user_charges AS (
        SELECT
          kilo_user_id,
          COALESCE(SUM(CASE WHEN cost > 0 THEN cost ELSE 0 END), 0)::bigint AS charge,
          bool_or(prior_microdollar_usage = 0) AS has_zero_prior
        FROM inserted_rows
        WHERE organization_id IS NULL
        GROUP BY kilo_user_id
        ORDER BY kilo_user_id COLLATE "C"
      ),
      balance_update AS (
        UPDATE kilocode_users k
        SET microdollars_used = k.microdollars_used + uc.charge,
            has_usage = true
        FROM user_charges uc
        WHERE k.id = uc.kilo_user_id
          AND (
            uc.charge > 0
            OR (uc.has_zero_prior AND NOT k.has_usage)
          )
        RETURNING
          k.id AS kilo_user_id,
          CASE WHEN uc.charge > 0 THEN k.microdollars_used END AS new_microdollars_used,
          CASE WHEN uc.charge > 0 THEN k.kilo_pass_threshold END AS kilo_pass_threshold,
          CASE WHEN uc.charge > 0 AND k.auto_top_up_enabled THEN jsonb_build_object(
            'id', k.id,
            'total_microdollars_acquired', k.total_microdollars_acquired,
            'microdollars_used', k.microdollars_used,
            'next_credit_expiration_at', k.next_credit_expiration_at,
            'updated_at', k.updated_at,
            'auto_top_up_enabled', k.auto_top_up_enabled
          ) END AS auto_top_up_user
      ),
      first_usage AS (
        SELECT
          uc.kilo_user_id,
          (
            uc.has_zero_prior
            AND NOT EXISTS (
              SELECT 1 FROM microdollar_usage m WHERE m.kilo_user_id = uc.kilo_user_id
            )
            AND NOT k.has_usage
          ) AS is_first_usage
        FROM user_charges uc
        JOIN kilocode_users k ON k.id = uc.kilo_user_id
      ),
      inserted_ranked AS (
        SELECT
          ir.*,
          CASE
            WHEN ir.organization_id IS NULL THEN row_number() OVER (
              PARTITION BY ir.kilo_user_id, (ir.organization_id IS NULL) ORDER BY ir._ord
            )
          END AS user_row,
          (
            SUM(
              CASE WHEN ir.organization_id IS NULL AND ir.cost > 0 THEN ir.cost ELSE 0 END
            ) OVER (
              PARTITION BY ir.kilo_user_id
              ORDER BY ir._ord
              ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
            )
          )::bigint AS running_charge
        FROM inserted_rows ir
      )
      SELECT
        ir.id AS usage_id,
        ir.created_at AS usage_created_at,
        CASE
          WHEN ir.organization_id IS NULL AND ir.cost > 0
            AND bu.new_microdollars_used IS NOT NULL
          THEN bu.new_microdollars_used - uc.charge + ir.running_charge
        END AS new_microdollars_used,
        CASE
          WHEN ir.organization_id IS NULL AND ir.cost > 0
          THEN bu.kilo_pass_threshold
        END AS kilo_pass_threshold,
        CASE
          WHEN ir.organization_id IS NULL AND ir.cost > 0
          THEN bu.auto_top_up_user
        END AS auto_top_up_user,
        (
          ir.organization_id IS NULL
          AND ir.user_row = 1
          AND COALESCE(fu.is_first_usage, false)
        ) AS is_first_usage
      FROM inserted_ranked ir
      LEFT JOIN user_charges uc
        ON ir.organization_id IS NULL AND uc.kilo_user_id = ir.kilo_user_id
      LEFT JOIN balance_update bu
        ON ir.organization_id IS NULL AND bu.kilo_user_id = ir.kilo_user_id
      LEFT JOIN first_usage fu
        ON ir.organization_id IS NULL AND fu.kilo_user_id = ir.kilo_user_id
      ORDER BY ir._ord
    `);

    const inserted = new Map<string, UsageStatementResult>();
    const insertedById = new Map(items.map(item => [batchItemId(item), item] as const));
    for (const row of overallResult.rows) {
      const item = insertedById.get(row.usage_id.toLowerCase());
      if (!item) continue;
      inserted.set(batchItemId(item), {
        usageId: row.usage_id,
        createdAt: item.core.created_at,
        newMicrodollarsUsed:
          row.new_microdollars_used === null ? null : Number(row.new_microdollars_used),
        isFirstUsage: row.is_first_usage,
        kiloPassThreshold: row.kilo_pass_threshold == null ? null : Number(row.kilo_pass_threshold),
        autoTopUpUser: row.auto_top_up_user,
      });
    }

    const missing = items.filter(item => !inserted.has(batchItemId(item)));
    const conflictingIds = new Set<string>();
    if (missing.length > 0) {
      const existingRows = await tx
        .select({ id: microdollar_usage.id, kilo_user_id: microdollar_usage.kilo_user_id })
        .from(microdollar_usage)
        .where(
          inArray(
            microdollar_usage.id,
            missing.map(item => item.core.id)
          )
        );
      const ownerById = new Map(
        existingRows.map(row => [row.id.toLowerCase(), row.kilo_user_id] as const)
      );
      for (const item of missing) {
        const owner = ownerById.get(batchItemId(item));
        if (owner !== item.core.kilo_user_id) conflictingIds.add(batchItemId(item));
      }
    }

    await enqueueBouncerUsageEvents(
      tx,
      items.flatMap(item => {
        if (!inserted.has(batchItemId(item)) || !item.bouncer_usage_event) return [];
        return [
          {
            requestId: item.bouncer_usage_event.request_id,
            userId: item.core.kilo_user_id,
            payload: item.bouncer_usage_event.payload,
          },
        ];
      })
    );

    const organizationItems = items
      .filter(
        item =>
          inserted.has(batchItemId(item)) &&
          item.core.organization_id != null &&
          item.core.cost !== 0
      )
      .sort((left, right) => {
        const leftOrg = (left.core.organization_id ?? '').toLowerCase();
        const rightOrg = (right.core.organization_id ?? '').toLowerCase();
        if (leftOrg !== rightOrg) return leftOrg < rightOrg ? -1 : 1;
        if (left.core.kilo_user_id !== right.core.kilo_user_id) {
          return left.core.kilo_user_id < right.core.kilo_user_id ? -1 : 1;
        }
        if (left.core.created_at !== right.core.created_at) {
          return left.core.created_at < right.core.created_at ? -1 : 1;
        }
        return left.core.id < right.core.id ? -1 : left.core.id > right.core.id ? 1 : 0;
      });
    const seenOrganizationIds = new Set<string>();
    for (const item of organizationItems) {
      const organizationId = item.core.organization_id as string;
      const organizationKey = organizationId.toLowerCase();
      if (seenOrganizationIds.has(organizationKey)) {
        throw new Error(
          'insertUsageBatchTransaction requires at most one org-charged item per organization'
        );
      }
      seenOrganizationIds.add(organizationKey);
      const organizationUsage =
        item.core.cost > 0
          ? (
              await recordOrganizationConsumption(tx, {
                organizationId,
                kiloUserId: item.core.kilo_user_id,
                amountMicrodollars: item.core.cost,
                occurredAt: item.core.created_at,
                source: 'ai-gateway',
                sourceId: item.core.id,
              })
            ).organizationUsage
          : await mutateOrganizationUsage(tx, item.core);
      const result = inserted.get(batchItemId(item));
      if (result) result.organizationUsage = organizationUsage;
    }
    return { inserted, conflictingIds };
  });

  return updateSets;
}

/**
 * Persists several usage records in one transaction. Within the batch, duplicate ids are written
 * once and every later duplicate reports a redelivery, so no balance is debited twice.
 */
export async function insertUsageRecordBatch(
  items: UsageRecordBatchInput[],
  options: {
    throwOnDependencyUnavailable?: boolean;
    onCommit?: () => void;
  } = {}
): Promise<(UsageRecordWriteOutcome | null)[]> {
  if (items.length === 0) return [];
  const unique: UsageRecordBatchInput[] = [];
  const ownerById = new Map<string, string>();
  const ownerConflicts = new Set<number>();
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    const id = batchItemId(item);
    const owner = ownerById.get(id);
    if (owner !== undefined) {
      if (owner !== item.core.kilo_user_id) ownerConflicts.add(index);
      continue;
    }
    ownerById.set(id, item.core.kilo_user_id);
    unique.push(item);
  }
  for (const index of ownerConflicts) reportBatchIdConflict(items[index].core.id);
  const organizationChargedSorted = unique
    .filter(item => item.core.organization_id != null && item.core.cost !== 0)
    .sort((left, right) => {
      const leftOrg = (left.core.organization_id ?? '').toLowerCase();
      const rightOrg = (right.core.organization_id ?? '').toLowerCase();
      if (leftOrg !== rightOrg) return leftOrg < rightOrg ? -1 : 1;
      if (left.core.kilo_user_id !== right.core.kilo_user_id) {
        return left.core.kilo_user_id < right.core.kilo_user_id ? -1 : 1;
      }
      if (left.core.created_at !== right.core.created_at) {
        return left.core.created_at < right.core.created_at ? -1 : 1;
      }
      return left.core.id < right.core.id ? -1 : left.core.id > right.core.id ? 1 : 0;
    });
  const batchedOrganizationIds = new Set<string>();
  const batchedOrganizationItemIds = new Set<string>();
  for (const item of organizationChargedSorted) {
    const organizationKey = (item.core.organization_id as string).toLowerCase();
    if (batchedOrganizationIds.has(organizationKey)) continue;
    batchedOrganizationIds.add(organizationKey);
    batchedOrganizationItemIds.add(batchItemId(item));
  }
  const batched = unique.filter(
    item =>
      item.core.organization_id == null ||
      item.core.cost === 0 ||
      batchedOrganizationItemIds.has(batchItemId(item))
  );
  const deferred = organizationChargedSorted.filter(
    item => !batchedOrganizationItemIds.has(batchItemId(item))
  );
  let result: {
    inserted: Map<string, UsageStatementResult>;
    conflictingIds: Set<string>;
  };
  try {
    result = await startSpan(
      { name: 'db.insert_microdollar_usage_batch_and_update_balance', op: 'db.query' },
      async () => {
        let attempt = 0;
        while (true) {
          try {
            await resolveUsageDimensions(db, usageDimensionValuesForRecords(batched));
            return await insertUsageBatchTransaction(batched);
          } catch (error) {
            if (attempt >= 2 || isDependencyUnavailableError(error) || isUsageRowConflict(error)) {
              throw error;
            }
            warnExceptInTest('insertUsageRecordBatch concurrency failure', {
              source: 'insertUsageRecordBatch',
              usageIds: batched.map(item => item.core.id),
              attempt,
              error: describeDatabaseError(error),
            });
            await new Promise(resolve => setTimeout(resolve, Math.random() * 100));
            attempt++;
          }
        }
      }
    );
  } catch (error) {
    const dependencyUnavailable = isDependencyUnavailableError(error);
    const described = describeDatabaseError(error);
    console.error('insertUsageRecordBatch failed', {
      usageIds: items.map(item => item.core.id),
      error: described,
    });
    const summary = `insertUsageRecordBatch failed (code=${described.code ?? 'unknown'} constraint=${described.constraint ?? 'none'})`;
    const redacted = new Error(summary);
    redacted.stack = stackFramesUnderHeader(error, `Error: ${summary}`);
    captureException(redacted, {
      tags: {
        source: 'insertUsageRecordBatch',
        spendCategory: 'variable',
        spendSource: 'ai-gateway',
        databaseErrorCode: described.code ?? 'unknown',
      },
      extra: { sourceRecordIds: items.map(item => item.core.id), databaseError: described },
    });
    if (dependencyUnavailable) {
      if (options.throwOnDependencyUnavailable) throw error;
      return items.map(() => null);
    }
    return fallbackBatchToSingleWrites(items, unique, ownerConflicts, options);
  }
  if (deferred.length === 0) {
    try {
      options.onCommit?.();
    } catch (error) {
      reportPostCommitFailure(
        'post-commit onCommit callback failed',
        error,
        { source: 'postCommitOnCommitBatch' },
        items[0].core.id
      );
    }
  }
  for (const item of batched) {
    if (!result.conflictingIds.has(batchItemId(item))) continue;
    reportBatchIdConflict(item.core.id);
  }
  const deferredOrgKeys = new Set(
    deferred.map(item => `organization:${(item.core.organization_id as string).toLowerCase()}`)
  );
  const autoTopUpScheduled = new Set<string>();
  const latestOrgAutoTopUpByKey = new Map<string, () => void>();
  const kiloPassScheduled = new Set<string>();
  for (const item of batched) {
    const inserted = result.inserted.get(batchItemId(item));
    if (!inserted) continue;
    const core = item.core;
    const autoTopUpKey = core.organization_id
      ? `organization:${core.organization_id.toLowerCase()}`
      : `user:${core.kilo_user_id}`;
    const hasAutoTopUpSnapshot = core.organization_id
      ? inserted.organizationUsage?.autoTopUpOrganization != null
      : inserted.autoTopUpUser != null;
    const eligibleForAutoTopUp =
      core.cost > 0 &&
      usageMayAutoTopUp(core) &&
      hasAutoTopUpSnapshot &&
      !autoTopUpScheduled.has(autoTopUpKey);
    const deferAutoTopUpToLaterWrite = eligibleForAutoTopUp && deferredOrgKeys.has(autoTopUpKey);
    if (deferAutoTopUpToLaterWrite) {
      latestOrgAutoTopUpByKey.set(autoTopUpKey, () => {
        scheduleUsageAutoTopUp(core, inserted);
      });
    }
    const mayScheduleAutoTopUp = eligibleForAutoTopUp && !deferAutoTopUpToLaterWrite;
    if (mayScheduleAutoTopUp) autoTopUpScheduled.add(autoTopUpKey);
    let postCommitResult: UsageStatementResult = inserted;
    if (!mayScheduleAutoTopUp) {
      const organizationUsage = inserted.organizationUsage
        ? { ...inserted.organizationUsage, autoTopUpOrganization: undefined }
        : undefined;
      postCommitResult = { ...inserted, autoTopUpUser: null, organizationUsage };
    }
    try {
      await runPostCommitUsageWork(core, postCommitResult, item.bouncer_usage_event ?? null);
      if (
        !kiloPassScheduled.has(core.kilo_user_id) &&
        scheduleKiloPassBonusIfNeeded(core, postCommitResult)
      ) {
        kiloPassScheduled.add(core.kilo_user_id);
      }
    } catch (error) {
      reportPostCommitFailure(
        'post-commit batch usage work failed',
        error,
        { source: 'postCommitUsageBatch' },
        core.id
      );
    }
    if (
      item.posthog_distinct_id &&
      (inserted.isFirstUsage ||
        (inserted.newMicrodollarsUsed !== null &&
          Math.abs(inserted.newMicrodollarsUsed - core.cost) < 1))
    ) {
      try {
        await runOrDeferFirstUsageAnalytics(
          core,
          item.posthog_distinct_id,
          inserted.isFirstUsage,
          inserted.newMicrodollarsUsed
        );
      } catch (error) {
        reportPostCommitFailure(
          'post-commit batch usage analytics failed',
          error,
          { source: 'postCommitUsageBatchAnalytics' },
          core.id
        );
      }
    }
  }
  const deferredOutcomes = new Map<string, UsageRecordWriteOutcome | null>();
  let deferredOnCommitFired = false;
  const fireDeferredOnCommit = () => {
    if (deferredOnCommitFired) return;
    deferredOnCommitFired = true;
    options.onCommit?.();
  };
  try {
    for (let index = 0; index < deferred.length; index++) {
      const item = deferred[index];
      const autoTopUpKey = `organization:${(item.core.organization_id as string).toLowerCase()}`;
      const outcome = await writeSingleBatchUsageRecord(item, {
        throwOnDependencyUnavailable: options.throwOnDependencyUnavailable,
        onCommit: index === deferred.length - 1 ? fireDeferredOnCommit : undefined,
        onAutoTopUpCandidate: schedule => {
          latestOrgAutoTopUpByKey.set(autoTopUpKey, schedule);
        },
      });
      deferredOutcomes.set(batchItemId(item), outcome);
    }
  } finally {
    for (const schedule of latestOrgAutoTopUpByKey.values()) {
      schedule();
    }
  }
  if (deferred.length > 0 && !deferredOnCommitFired) {
    try {
      fireDeferredOnCommit();
    } catch (error) {
      reportPostCommitFailure(
        'post-commit onCommit callback failed',
        error,
        { source: 'postCommitOnCommitBatch' },
        items[0].core.id
      );
    }
  }
  const reportedInserted = new Set<string>();
  return items.map((item, index) => {
    if (ownerConflicts.has(index)) return null;
    const id = batchItemId(item);
    if (result.conflictingIds.has(id)) return null;
    if (deferredOutcomes.has(id)) {
      const outcome = deferredOutcomes.get(id) ?? null;
      if (!outcome) return null;
      if (!reportedInserted.has(id)) {
        reportedInserted.add(id);
        return {
          ...outcome,
          usageId: item.core.id,
          createdAt: item.core.created_at,
        };
      }
      return {
        usageId: item.core.id,
        createdAt: item.core.created_at,
        newMicrodollarsUsed: null,
        wasRedelivery: true,
        isFirstUsage: false,
      };
    }
    const inserted = result.inserted.get(id);
    if (inserted && !reportedInserted.has(id)) {
      reportedInserted.add(id);
      return {
        usageId: item.core.id,
        createdAt: item.core.created_at,
        newMicrodollarsUsed: inserted.newMicrodollarsUsed,
        wasRedelivery: false,
        isFirstUsage: inserted.isFirstUsage,
      };
    }
    return {
      usageId: item.core.id,
      createdAt: item.core.created_at,
      newMicrodollarsUsed: null,
      wasRedelivery: true,
      isFirstUsage: false,
    };
  });
}

async function writeSingleBatchUsageRecord(
  item: UsageRecordBatchInput,
  options: {
    throwOnDependencyUnavailable?: boolean;
    onCommit?: () => void;
    onAutoTopUpCandidate?: (schedule: () => void) => void;
  }
): Promise<UsageRecordWriteOutcome | null> {
  const outcome = await insertUsageRecord(
    item.core,
    item.metadata,
    item.bouncer_usage_event ?? null,
    item.prior_microdollar_usage,
    options
  );
  if (
    outcome &&
    item.posthog_distinct_id &&
    (outcome.isFirstUsage ||
      (outcome.newMicrodollarsUsed !== null &&
        Math.abs(outcome.newMicrodollarsUsed - item.core.cost) < 1))
  ) {
    try {
      await runOrDeferFirstUsageAnalytics(
        item.core,
        item.posthog_distinct_id,
        outcome.isFirstUsage,
        outcome.newMicrodollarsUsed
      );
    } catch (error) {
      reportPostCommitFailure(
        'post-commit batch usage analytics failed',
        error,
        { source: 'postCommitUsageBatchAnalytics' },
        item.core.id
      );
    }
  }
  return outcome;
}

async function fallbackBatchToSingleWrites(
  items: UsageRecordBatchInput[],
  unique: UsageRecordBatchInput[],
  ownerConflicts: ReadonlySet<number>,
  options: { throwOnDependencyUnavailable?: boolean; onCommit?: () => void }
): Promise<(UsageRecordWriteOutcome | null)[]> {
  let onCommitFired = false;
  const onCommit = options.onCommit
    ? () => {
        if (onCommitFired) return;
        onCommitFired = true;
        options.onCommit?.();
      }
    : undefined;
  const outcomes = new Map<string, UsageRecordWriteOutcome | null>();
  for (const item of unique) {
    let outcome: UsageRecordWriteOutcome | null;
    try {
      outcome = await writeSingleBatchUsageRecord(item, {
        throwOnDependencyUnavailable: options.throwOnDependencyUnavailable,
        onCommit,
      });
    } catch (error) {
      if (isDependencyUnavailableError(error) && options.throwOnDependencyUnavailable) throw error;
      outcome = null;
    }
    outcomes.set(batchItemId(item), outcome);
  }
  const reported = new Set<string>();
  return items.map((item, index) => {
    if (ownerConflicts.has(index)) return null;
    const id = batchItemId(item);
    const outcome = outcomes.get(id);
    if (!outcome) return null;
    if (!reported.has(id)) {
      reported.add(id);
      return outcome;
    }
    return {
      usageId: outcome.usageId,
      createdAt: outcome.createdAt,
      newMicrodollarsUsed: null,
      wasRedelivery: true,
      isFirstUsage: false,
    };
  });
}

export async function saveUsageRelatedDataBatchLocally(
  items: UsageRecordBatchInput[],
  observationContext: UsageRecordObservationContext = {
    entrypoint: 'unknown',
    writer_caller: 'unknown',
  },
  options: { onCommit?: () => void } = {}
): Promise<(UsageRecordWriteOutcome | null)[]> {
  if (items.length === 0) return [];
  const write = insertUsageRecordBatch(items, {
    throwOnDependencyUnavailable: true,
    onCommit: options.onCommit,
  });
  return Promise.all(
    items.map((item, index) =>
      observeUsageRecordCompletion(
        item.core,
        async () => (await write)[index] ?? null,
        observationContext,
        item.metadata
      )
    )
  );
}

async function insertUsageAndMetadataWithBalanceUpdate(
  executor: UsageStatementExecutor,
  coreUsageFields: CoreUsage,
  metadataFields: UsageMetaData,
  priorMicrodollarUsage: number | null,
  setTransactionIdleTimeout = false
): Promise<UsageStatementInsertOutcome> {
  const routingKeys = routingLookupFields(metadataFields);
  const routingCandidates = RoutingUsageMetadataSchema.shape.routing_candidates.parse(
    metadataFields.routing_candidates
  );
  const transactionIdleTimeoutColumn = setTransactionIdleTimeout
    ? sql`,
            ${usageTransactionIdleTimeoutExpression()} AS transaction_idle_timeout`
    : sql``;
  const insertedUsageGate = sql`EXISTS (SELECT 1 FROM microdollar_usage_ins)`;
  // Use a single SQL statement with CTEs to insert usage, upsert all lookup values, metadata, and update user balance in one roundtrip.
  // This ensures atomicity: microdollar_usage insert and kilocode_users.microdollars_used update happen together.
  // A duplicate usage id no-ops the microdollar_usage insert and gates every downstream write on
  // its RETURNING row, so the statement commits nothing and reports the duplicate to the caller.
  const result = await executor.execute<{
    usage_id: string;
    usage_created_at: string;
    new_microdollars_used: string | null;
    kilo_pass_threshold: string | null;
    auto_top_up_user: UserForBalance | null;
    is_first_usage: boolean;
  }>(sql`
          WITH microdollar_usage_ins AS (
            INSERT INTO microdollar_usage (
              id, kilo_user_id, organization_id, provider, cost,
              input_tokens, output_tokens, cache_write_tokens, cache_hit_tokens,
              created_at, model, requested_model, has_error, inference_provider, project_id
            ) VALUES (
              ${coreUsageFields.id},
              ${coreUsageFields.kilo_user_id},
              ${coreUsageFields.organization_id},
              ${coreUsageFields.provider},
              ${coreUsageFields.cost},
              ${coreUsageFields.input_tokens},
              ${coreUsageFields.output_tokens},
              ${coreUsageFields.cache_write_tokens},
              ${coreUsageFields.cache_hit_tokens},
              ${coreUsageFields.created_at},
              ${coreUsageFields.model},
              ${coreUsageFields.requested_model},
              ${coreUsageFields.has_error},
              ${coreUsageFields.inference_provider},
              ${coreUsageFields.project_id}
            )
            ON CONFLICT (id) DO NOTHING
            RETURNING *
          )
          -- Append rather than locking a shared hour during a burst of redeliveries.
          , late_arrival AS (
            INSERT INTO usage_hourly_late_arrivals (hour)
            SELECT date_trunc('hour', created_at, 'UTC')
            FROM microdollar_usage_ins
            WHERE created_at >= ${USAGE_HOURLY_START}::timestamptz
              AND created_at < date_trunc('hour', clock_timestamp(), 'UTC')
          )
          , ${createUpsertCTE(sql`http_user_agent`, metadataFields.http_user_agent)}
          , ${createUpsertCTE(sql`http_ip`, metadataFields.http_x_forwarded_for)}
          , ${createUpsertCTE(sql`vercel_ip_country`, metadataFields.http_x_vercel_ip_country)}
          , ${createUpsertCTE(sql`vercel_ip_city`, metadataFields.http_x_vercel_ip_city)}
          , ${createUpsertCTE(sql`ja4_digest`, metadataFields.http_x_vercel_ja4_digest)}
          , ${createUpsertCTE(sql`finish_reason`, metadataFields.finish_reason)}
          , ${createUpsertCTE(sql`editor_name`, metadataFields.editor_name)}
          , ${createUpsertCTE(sql`api_kind`, metadataFields.api_kind)}
          , ${createUpsertCTE(sql`feature`, metadataFields.feature)}
          , ${createUpsertCTE(sql`mode`, metadataFields.mode)}
          , ${createUpsertCTE(sql`auto_model`, metadataFields.auto_model)}
          , ${createUpsertCTE(sql`reasoning_setting`, metadataFields.reasoning_setting)}
          , ${createUpsertCTE(sql`inference_region`, metadataFields.inference_region)}
          , ${createUpsertCTE(sql`system_prompt_kind`, metadataFields.system_prompt_kind)}
          , ${routingLookupCTEs(sql`routing_model`, [routingKeys.picked_model, routingKeys.fresh_pick_model], [], insertedUsageGate)}
          , ${routingLookupCTEs(sql`routing_variant`, [routingKeys.picked_variant, routingKeys.fresh_pick_variant], [sql`routing_model`], insertedUsageGate)}
          , ${routingLookupCTEs(sql`routing_table_version`, [routingKeys.routing_table_version], [sql`routing_model`, sql`routing_variant`], insertedUsageGate)}
          , metadata_ins AS (
            INSERT INTO microdollar_usage_metadata (
              id,
              created_at,
              status_code,
              latency,
              generation_time,
              is_byok,
              is_user_byok,
              streamed,
              cancelled,
              has_tools,
              machine_id,
              session_id,
              client_request_id,
              market_cost,
              non_inference_cost,
              is_free,

              http_user_agent_id,
              http_ip_id,
              vercel_ip_country_id,
              vercel_ip_city_id,
              ja4_digest_id,
              finish_reason_id,
              editor_name_id,
              api_kind_id,
              feature_id,
              mode_id,
              auto_model_id,
              reasoning_setting_id,
              inference_region_id,
              system_prompt_kind_id,
              fresh_pick_mode,
              routing_mode_setting,
              routing_mode_source,
              routing_mode_override,
              fresh_pick_model_id,
              fresh_pick_variant_id,
              routing_candidates,
              routing_candidate_count,
              task_type,
              subtask_type,
              context_complexity,
              reasoning_complexity,
              risk_level,
              execution_mode,
              routing_outcome,
              classification_source,
              switch_reason,
              model_switched,
              requires_tools,
              picked_model_id,
              picked_variant_id,
              routing_table_version_id,
              parent_session_id
            )
            SELECT
              ${metadataFields.id},
              ${metadataFields.created_at},
              ${metadataFields.status_code},
              ${metadataFields.latency},
              ${metadataFields.generation_time},
              ${metadataFields.is_byok},
              ${metadataFields.is_user_byok},
              ${metadataFields.streamed},
              ${metadataFields.cancelled},
              ${metadataFields.has_tools},
              ${metadataFields.machine_id},
              ${metadataFields.session_id},
              ${metadataFields.client_request_id},
              ${metadataFields.market_cost},
              ${metadataFields.non_inference_cost},
              ${metadataFields.is_free},

              (SELECT http_user_agent_id FROM http_user_agent_cte),
              (SELECT http_ip_id FROM http_ip_cte),
              (SELECT vercel_ip_country_id FROM vercel_ip_country_cte),
              (SELECT vercel_ip_city_id FROM vercel_ip_city_cte),
              (SELECT ja4_digest_id FROM ja4_digest_cte),
              (SELECT finish_reason_id FROM finish_reason_cte),
              (SELECT editor_name_id FROM editor_name_cte),
              (SELECT api_kind_id FROM api_kind_cte),
              (SELECT feature_id FROM feature_cte),
              (SELECT mode_id FROM mode_cte),
              (SELECT auto_model_id FROM auto_model_cte),
              (SELECT reasoning_setting_id FROM reasoning_setting_cte),
              (SELECT inference_region_id FROM inference_region_cte),
              (SELECT system_prompt_kind_id FROM system_prompt_kind_cte),
              ${metadataFields.fresh_pick_mode ?? null},
              ${metadataFields.routing_mode_setting ?? null},
              ${metadataFields.routing_mode_source ?? null},
              ${metadataFields.routing_mode_override ?? null},
              ${routingLookupId(sql`routing_model`, routingKeys.fresh_pick_model)},
              ${routingLookupId(sql`routing_variant`, routingKeys.fresh_pick_variant)},
              ${routingCandidates === null ? null : JSON.stringify(routingCandidates)}::jsonb,
              ${metadataFields.routing_candidate_count ?? null},
              ${metadataFields.task_type ?? null},
              ${metadataFields.subtask_type ?? null},
              ${metadataFields.context_complexity ?? null},
              ${metadataFields.reasoning_complexity ?? null},
              ${metadataFields.risk_level ?? null},
              ${metadataFields.execution_mode ?? null},
              ${metadataFields.routing_outcome ?? null},
              ${metadataFields.classification_source ?? null},
              ${metadataFields.switch_reason ?? null},
              ${metadataFields.model_switched ?? null},
              ${metadataFields.requires_tools ?? null},
              ${routingLookupId(sql`routing_model`, routingKeys.picked_model)},
              ${routingLookupId(sql`routing_variant`, routingKeys.picked_variant)},
              ${routingLookupId(sql`routing_table_version`, routingKeys.routing_table_version)},
              ${metadataFields.parent_session_id ?? null}
            WHERE EXISTS (SELECT 1 FROM microdollar_usage_ins)
            RETURNING ${usageMetadataReturning}
          )
          , ${microdollarUsageV2CTEs}
          -- Probes for earlier usage only until the user's flag is set. The NOT EXISTS reads the
          -- statement's snapshot, so this sees neither this insert nor the flag that balance_update
          -- sets below. Concurrent first writes with different usage ids can both report a first
          -- usage, as the separate pre-insert query could.
          , first_usage AS (
            SELECT NOT EXISTS (
              SELECT 1 FROM microdollar_usage WHERE kilo_user_id = ${coreUsageFields.kilo_user_id}
            ) AS is_first_usage
            FROM kilocode_users
            WHERE id = ${coreUsageFields.kilo_user_id}
              AND ${coreUsageFields.organization_id}::uuid IS NULL
              AND ${priorMicrodollarUsage}::bigint = 0
              AND NOT has_usage
              AND EXISTS (SELECT 1 FROM microdollar_usage_ins)
          )
          -- Also sets the first-usage flag: a row can only be updated once per statement, so the
          -- balance and the flag share one UPDATE. Its results stay null for zero-cost usage.
          , balance_update AS (
            UPDATE kilocode_users
            SET microdollars_used = microdollars_used
                  + CASE WHEN ${coreUsageFields.cost}::bigint > 0 THEN ${coreUsageFields.cost}::bigint ELSE 0 END,
                has_usage = true
            WHERE id = ${coreUsageFields.kilo_user_id}
              AND ${coreUsageFields.organization_id}::uuid IS NULL
              AND EXISTS (SELECT 1 FROM microdollar_usage_ins)
              AND (
                ${coreUsageFields.cost}::bigint > 0
                OR (${priorMicrodollarUsage}::bigint = 0 AND NOT has_usage)
              )
            RETURNING
              CASE WHEN ${coreUsageFields.cost}::bigint > 0 THEN microdollars_used END
                AS new_microdollars_used,
              CASE WHEN ${coreUsageFields.cost}::bigint > 0 THEN kilo_pass_threshold END
                AS kilo_pass_threshold,
              CASE WHEN ${coreUsageFields.cost}::bigint > 0 AND auto_top_up_enabled THEN jsonb_build_object(
                'id', id,
                'total_microdollars_acquired', total_microdollars_acquired,
                'microdollars_used', microdollars_used,
                'next_credit_expiration_at', next_credit_expiration_at,
                'updated_at', updated_at,
                'auto_top_up_enabled', auto_top_up_enabled
              ) END AS auto_top_up_user
          )
          SELECT
            microdollar_usage_ins.id AS usage_id,
            microdollar_usage_ins.created_at AS usage_created_at,
            balance_update.new_microdollars_used,
            balance_update.kilo_pass_threshold,
            balance_update.auto_top_up_user,
            COALESCE(first_usage.is_first_usage, false) AS is_first_usage
            ${transactionIdleTimeoutColumn}
          FROM microdollar_usage_ins
          LEFT JOIN balance_update ON true
          LEFT JOIN first_usage ON true
        `);

  const inserted = result.rows[0];
  if (!inserted) return { kind: 'duplicate' };

  // Missing balance update is expected for org usage and zero-cost rows, but
  // suspicious for positive-cost personal usage.
  if (
    inserted.new_microdollars_used === null &&
    !coreUsageFields.organization_id &&
    coreUsageFields.cost > 0
  ) {
    captureMessage('impossible: missing user', {
      level: 'fatal',
      tags: { source: 'insertUsageAndUpdateBalance' },
      extra: { coreUsageFields },
    });
  }

  const newMicrodollarsUsed =
    inserted.new_microdollars_used === null ? null : Number(inserted.new_microdollars_used);

  const kiloPassThreshold =
    inserted.kilo_pass_threshold == null ? null : Number(inserted.kilo_pass_threshold);

  return {
    kind: 'inserted',
    inserted: {
      usageId: inserted.usage_id,
      createdAt: inserted.usage_created_at,
      newMicrodollarsUsed,
      isFirstUsage: inserted.is_first_usage,
      kiloPassThreshold,
      autoTopUpUser: inserted.auto_top_up_user,
    },
  };
}

export function countAndStoreUsage(
  clonedReponse: Response,
  usageContext: MicrodollarUsageContext,
  openrouterRequestSpan: Span | undefined,
  servingProvider?: Provider
) {
  let usageStatsPromise: Promise<MicrodollarUsageStats | null> = Promise.resolve(null);
  const { requestStartedAt } = usageContext;
  const metadataCapture =
    usageContext.provider === 'vercel' ? usageContext.providerMetadataCapture : undefined;
  const contentType = clonedReponse.headers.get('content-type');
  const isStreaming = !isJsonResponseBody(contentType, usageContext.isStreaming);

  const parseResponseText = async (
    body: ReadableStream<Uint8Array>,
    parse: (content: string) => MicrodollarUsageStats
  ): Promise<MicrodollarUsageStats> => {
    const { text, timing } = await readResponseText(body, requestStartedAt);
    return { ...parse(text), ...timing };
  };

  const usesUserCredentials =
    usageContext.user_byok || isDelegatedBillingProvider(usageContext.provider);

  if (clonedReponse.body) {
    if (usageContext.api_kind === 'responses') {
      usageStatsPromise = isStreaming
        ? parseResponsesMicrodollarUsageFromStream(
            clonedReponse.body,
            usageContext.kiloUserId,
            openrouterRequestSpan,
            usageContext.provider,
            clonedReponse.status,
            usesUserCredentials,
            requestStartedAt,
            metadataCapture
          )
        : parseResponseText(clonedReponse.body, content =>
            parseResponsesMicrodollarUsageFromString(
              content,
              clonedReponse.status,
              usageContext.provider,
              metadataCapture
            )
          );
    }
    if (usageContext.api_kind === 'chat_completions') {
      usageStatsPromise = isStreaming
        ? parseMicrodollarUsageFromStream(
            clonedReponse.body,
            usageContext.kiloUserId,
            openrouterRequestSpan,
            usageContext.provider,
            clonedReponse.status,
            usesUserCredentials,
            requestStartedAt,
            metadataCapture
          )
        : parseResponseText(clonedReponse.body, content =>
            parseMicrodollarUsageFromString(
              content,
              usageContext.kiloUserId,
              clonedReponse.status,
              usageContext.provider,
              metadataCapture
            )
          );
    }
    if (usageContext.api_kind === 'generate_content') {
      usageStatsPromise = isStreaming
        ? parseGenerateContentMicrodollarUsageFromStream(
            clonedReponse.body,
            usageContext.kiloUserId,
            openrouterRequestSpan,
            usageContext.provider,
            clonedReponse.status,
            usesUserCredentials,
            requestStartedAt,
            metadataCapture
          )
        : parseResponseText(clonedReponse.body, content =>
            parseGenerateContentMicrodollarUsageFromString(
              content,
              clonedReponse.status,
              usageContext.provider,
              metadataCapture
            )
          );
    }
    if (usageContext.api_kind === 'messages') {
      usageStatsPromise = isStreaming
        ? parseMessagesMicrodollarUsageFromStream(
            clonedReponse.body,
            usageContext.kiloUserId,
            openrouterRequestSpan,
            usageContext.provider,
            clonedReponse.status,
            usesUserCredentials,
            requestStartedAt,
            metadataCapture
          )
        : parseResponseText(clonedReponse.body, content =>
            parseMessagesMicrodollarUsageFromString(
              content,
              clonedReponse.status,
              usageContext.provider,
              metadataCapture
            )
          );
    }
  }

  const recoveredUsageStats = parseUsageWithRecovery(
    clonedReponse,
    usageContext,
    () => usageStatsPromise
  );
  metadataCapture?.waitFor(recoveredUsageStats);
  const statsPromise = recoveredUsageStats.then(usageStats => {
    usageStats.inference_provider ??= servingProvider?.inferenceProviderId ?? null;
    return usageStats;
  });
  return {
    statsPromise,
    usagePromise: statsPromise.then(usageStats =>
      processTokenData(usageStats, usageContext, servingProvider)
    ),
  };
}

export function processOpenRouterUsage(
  usage: z.infer<typeof openRouterUsageSchema> | null | undefined,
  coreProps: NotYetCostedUsageStats,
  provider: ProviderType,
  vercelProviderMetadata?: VercelProviderMetaData | null
): JustTheCostsUsageStats {
  // Chat Completions reports cost on usage, not in the routing metadata.
  const costs = selectUsageCostFields(usage, undefined, coreProps, 'sse_processing', provider);

  return {
    inputTokens: usage?.prompt_tokens ?? 0,
    cacheHitTokens: usage?.prompt_tokens_details?.cached_tokens ?? 0,
    cacheWriteTokens:
      usage?.prompt_tokens_details?.cache_write_tokens ??
      usage?.prompt_tokens_details?.cache_creation_input_tokens ??
      0,
    reasoningTokens: usage?.completion_tokens_details?.reasoning_tokens ?? undefined,
    outputTokens: usage?.completion_tokens ?? 0,
    ...costs,
    is_byok: costs.is_byok ?? extractVercelIsByok(vercelProviderMetadata?.gateway),
  };
}

const chatUsageFieldsSchema = z.looseObject({
  id: z.string().nullish(),
  model: z.string().nullish(),
  provider: z.string().nullish(),
  usage: openRouterUsageSchema.nullish(),
  error: upstreamStreamErrorSchema.nullish(),
});

// Reasoning models such as Mistral's send content as `text` and `thinking` chunks.
const chatMessageSchema = z.looseObject({
  content: z.union([z.string(), z.array(contentPartSchema('text'))]).nullish(),
  provider_metadata: vercelProviderMetadataSchema.nullish(),
});

function chatContentText(content: z.infer<typeof chatMessageSchema>['content']): string {
  if (typeof content === 'string') return content;
  return (content ?? [])
    .filter(chunk => chunk.type === 'text')
    .map(chunk => chunk.text)
    .join('');
}

const generatedReasoningDetailSchema = z.union([
  z.looseObject({ text: nonEmptyStringSchema }),
  z.looseObject({ summary: nonEmptyStringSchema }),
]);

const generatedToolCallSchema = z.looseObject({
  function: z.union([
    z.looseObject({ name: nonEmptyStringSchema }),
    z.looseObject({ arguments: nonEmptyStringSchema }),
  ]),
});

// Mistral nests reasoning text in `thinking` content parts.
const generatedContentPartSchema = z.union([
  z.looseObject({ text: nonEmptyStringSchema }),
  z.looseObject({ thinking: arrayContainingSchema(z.looseObject({ text: nonEmptyStringSchema })) }),
]);

// Role-only, finish, and usage chunks carry no generated tokens, and neither
// does encrypted reasoning.
const generatedOutputDeltaSchema = z.union([
  z.looseObject({
    content: z.union([nonEmptyStringSchema, arrayContainingSchema(generatedContentPartSchema)]),
  }),
  z.looseObject({ reasoning: nonEmptyStringSchema }),
  z.looseObject({ reasoning_content: nonEmptyStringSchema }),
  z.looseObject({ reasoning_details: arrayContainingSchema(generatedReasoningDetailSchema) }),
  z.looseObject({ refusal: nonEmptyStringSchema }),
  z.looseObject({ tool_calls: arrayContainingSchema(generatedToolCallSchema) }),
  z.looseObject({ images: z.array(z.unknown()).min(1) }),
  z.looseObject({
    audio: z.union([
      z.looseObject({ transcript: nonEmptyStringSchema }),
      z.looseObject({ data: nonEmptyStringSchema }),
    ]),
  }),
]);

const chatUsageChunkSchema = chatUsageFieldsSchema.extend({
  choices: z
    .array(
      z.looseObject({
        delta: chatMessageSchema.nullish(),
        finish_reason: z.unknown().optional(),
      })
    )
    .nullish(),
});

const chatUsageResponseSchema = chatUsageFieldsSchema.extend({
  choices: z
    .array(
      z.looseObject({
        message: chatMessageSchema,
        finish_reason: z.unknown().optional(),
      })
    )
    .nullish(),
});

/** Upstream codes are unvalidated, and `status_code` is stored in a Postgres smallint. */
function fitsSmallint(value: number): boolean {
  return Number.isInteger(value) && value >= -32768 && value <= 32767;
}

type ChatCompletionsStreamUsageState = {
  messageId: string | null;
  model: string | null;
  responseContent: string;
  reportedError: boolean;
  effectiveStatusCode: number;
  usage: z.infer<typeof openRouterUsageSchema> | null;
  inference_provider: string | null;
  finish_reason: unknown;
  vercelProviderMetadata: VercelProviderMetaData | null;
};

type ChatCompletionsUsageEventContext = {
  kiloUserId: string;
  provider: ProviderType;
  usesUserCredentials: boolean;
  metadataCapture?: AiProviderMetadataCapture;
};

function createChatCompletionsStreamUsageState(
  statusCode: number
): ChatCompletionsStreamUsageState {
  return {
    messageId: null,
    model: null,
    responseContent: '',
    reportedError: statusCode >= 400,
    effectiveStatusCode: statusCode,
    usage: null,
    inference_provider: null,
    finish_reason: null,
    vercelProviderMetadata: null,
  };
}

/** Applies one parsed chat completion SSE event; returns whether it carried generated output. */
function consumeChatCompletionsStreamUsageEvent(
  state: ChatCompletionsStreamUsageState,
  rawJson: unknown,
  context: ChatCompletionsUsageEventContext
): boolean {
  const { kiloUserId, provider, usesUserCredentials } = context;
  context.metadataCapture?.captureVercelMetadata(rawJson);
  const json = chatUsageChunkSchema.parse(rawJson);

  const choice = json.choices?.[0];
  const chunkProviderMetadata = choice?.delta?.provider_metadata;

  if (json.error != null) {
    const error = json.error;
    state.reportedError = true;
    if (typeof error.code === 'number' && fitsSmallint(error.code)) {
      state.effectiveStatusCode = error.code;
    }
    reportUpstreamStreamError({
      label: 'OpenRouter error',
      source: 'sse_processing',
      error,
      usesUserCredentials,
      logContext: {
        provider,
        inference_provider: json.provider ?? state.inference_provider,
        messageId: json.id ?? state.messageId,
        model: json.model ?? state.model,
      },
      sentryExtra: {
        kiloUserId,
        provider,
        messageId: json.id ?? state.messageId,
        model: json.model ?? state.model,
      },
    });
  }

  state.model = json.model ?? state.model;
  state.messageId = json.id ?? state.messageId;
  state.usage = json.usage ?? state.usage;
  if (chunkProviderMetadata) {
    state.vercelProviderMetadata = chunkProviderMetadata;
  }
  state.inference_provider =
    json.provider ??
    chunkProviderMetadata?.gateway?.routing?.finalProvider ??
    state.inference_provider;
  state.finish_reason = choice?.finish_reason ?? state.finish_reason;

  state.responseContent = appendResponseContent(
    state.responseContent,
    chatContentText(choice?.delta?.content)
  );

  return json.choices?.some(c => generatedOutputDeltaSchema.safeParse(c.delta).success) ?? false;
}

function finishChatCompletionsStreamUsage(
  state: ChatCompletionsStreamUsageState,
  params: {
    kiloUserId: string;
    provider: ProviderType;
    wasAborted: boolean;
    malformedEventCount: number;
    timing: ResponseTiming;
  }
): MicrodollarUsageStats {
  if (!state.reportedError && !state.usage) {
    warnExceptInTest('SUSPICIOUS: No usage chunk in stream', {
      source: 'usage_processing',
      kiloUserId: params.kiloUserId,
      provider: params.provider,
      messageId: state.messageId,
      model: state.model,
    });
  }

  const coreProps = {
    kiloUserId: params.kiloUserId,
    messageId: state.messageId,
    hasError:
      state.reportedError ||
      params.wasAborted ||
      params.malformedEventCount > 0 ||
      isErrorFinishReason(state.finish_reason),
    model: state.model,
    responseContent: state.responseContent,
    inference_provider: state.inference_provider,
    finish_reason: state.finish_reason,
    latency: params.timing.latency,
    generation_time: params.timing.generation_time,
    streamed: true,
    cancelled: null,
    wasAborted: params.wasAborted,
    status_code: state.effectiveStatusCode,
  };

  const costs = processOpenRouterUsage(
    state.usage,
    coreProps,
    params.provider,
    state.vercelProviderMetadata
  );

  return { ...coreProps, ...costs };
}

export async function parseMicrodollarUsageFromStream(
  stream: ReadableStream<Uint8Array>,
  kiloUserId: string,
  openrouterRequestSpan: Span | undefined,
  provider: ProviderType,
  statusCode: number,
  usesUserCredentials: boolean,
  requestStartedAt?: number,
  metadataCapture?: AiProviderMetadataCapture
): Promise<MicrodollarUsageStats> {
  // End the request span immediately as this function starts
  openrouterRequestSpan?.end();
  const streamProcessingSpan = startInactiveSpan({
    name: 'openrouter-stream-processing',
    op: 'performance',
  });
  const state = createChatCompletionsStreamUsageState(statusCode);
  const eventContext: ChatCompletionsUsageEventContext = {
    kiloUserId,
    provider,
    usesUserCredentials,
    metadataCapture,
  };

  const onEvent = (event: EventSourceMessage) => {
    if (event.data === '[DONE]') {
      metadataCapture?.captureVercelMetadata('[DONE]');
      return false;
    }

    const rawJson: unknown = JSON.parse(event.data);
    return consumeChatCompletionsStreamUsageEvent(state, rawJson, eventContext);
  };

  const { wasAborted, malformedEventCount, timing } = await drainSseStream(
    stream,
    onEvent,
    streamProcessingSpan,
    requestStartedAt,
    'openrouter.time_to_first_token_ms',
    () => ({ kiloUserId, provider, messageId: state.messageId, model: state.model })
  );

  return finishChatCompletionsStreamUsage(state, {
    kiloUserId,
    provider,
    wasAborted,
    malformedEventCount,
    timing,
  });
}

function parseChatCompletionsUsageFromJson(
  rawJson: unknown,
  kiloUserId: string,
  statusCode: number,
  provider: ProviderType,
  metadataCapture?: AiProviderMetadataCapture
): MicrodollarUsageStats {
  metadataCapture?.captureVercelMetadata(rawJson);
  const responseJson = chatUsageResponseSchema.parse(rawJson);
  const choice = responseJson.choices?.[0];
  const vercelProviderMetadata = choice?.message.provider_metadata ?? null;

  if (
    providerReportsIsByok(provider) &&
    responseJson.usage?.is_byok == null &&
    responseJson.usage?.cost
  ) {
    captureException(new Error('SUSPICIOUS: is_byok is null'), {
      tags: { source: 'string_processing' },
      extra: { kiloUserId, provider, messageId: responseJson.id, model: responseJson.model },
    });
  }
  const finish_reason = choice?.finish_reason ?? null;
  const coreProps = {
    kiloUserId,
    messageId: responseJson.id ?? null,
    hasError:
      !responseJson.model ||
      responseJson.error != null ||
      statusCode >= 400 ||
      isErrorFinishReason(finish_reason),
    model: responseJson.model ?? null,
    responseContent: chatContentText(choice?.message.content),
    inference_provider:
      responseJson.provider ?? vercelProviderMetadata?.gateway?.routing?.finalProvider ?? null,
    finish_reason,
    latency: null,
    generation_time: null,
    streamed: false,
    cancelled: null,
    status_code: statusCode,
  };

  const costs = processOpenRouterUsage(
    responseJson.usage,
    coreProps,
    provider,
    vercelProviderMetadata
  );

  return { ...coreProps, ...costs };
}

export function parseMicrodollarUsageFromString(
  fullResponse: string,
  kiloUserId: string,
  statusCode: number,
  provider: ProviderType,
  metadataCapture?: AiProviderMetadataCapture
): MicrodollarUsageStats {
  return parseChatCompletionsUsageFromJson(
    JSON.parse(fullResponse),
    kiloUserId,
    statusCode,
    provider,
    metadataCapture
  );
}

type ChatCompletionsUsageTapResult = {
  tap: ChatCompletionsUsageTap;
  stats: Promise<MicrodollarUsageStats>;
};

export function createChatCompletionsUsageStreamTap(params: {
  kiloUserId: string;
  provider: ProviderType;
  statusCode: number;
  usesUserCredentials: boolean;
  requestStartedAt?: number;
  metadataCapture?: AiProviderMetadataCapture;
  openrouterRequestSpan?: Span;
}): ChatCompletionsUsageTapResult {
  const {
    kiloUserId,
    provider,
    statusCode,
    usesUserCredentials,
    requestStartedAt,
    metadataCapture,
    openrouterRequestSpan,
  } = params;
  openrouterRequestSpan?.end();
  const streamProcessingSpan = startInactiveSpan({
    name: 'openrouter-stream-processing',
    op: 'performance',
  });
  const state = createChatCompletionsStreamUsageState(statusCode);
  const eventContext: ChatCompletionsUsageEventContext = {
    kiloUserId,
    provider,
    usesUserCredentials,
    metadataCapture,
  };
  let firstOutputAt: number | null = null;
  let finalEventAt: number | null = null;
  let malformedEventCount = 0;
  let firstMalformedEventError: unknown;
  let settled = false;
  let resolveStats!: (stats: MicrodollarUsageStats) => void;
  let rejectStats!: (error: unknown) => void;
  const stats = new Promise<MicrodollarUsageStats>((resolve, reject) => {
    resolveStats = resolve;
    rejectStats = reject;
  });
  const getIds = () => ({
    kiloUserId,
    provider,
    messageId: state.messageId,
    model: state.model,
  });
  const recordMalformed = (error: unknown) => {
    if (malformedEventCount === 0) firstMalformedEventError = error;
    malformedEventCount += 1;
  };
  const recordEventAt = () => {
    const now = performance.now();
    finalEventAt = now;
    return now;
  };
  const reportFirstOutput = (generatedOutput: boolean, at: number) => {
    if (!generatedOutput || firstOutputAt !== null) return;
    firstOutputAt = at;
    try {
      reportTimeToFirstToken('openrouter.time_to_first_token_ms', requestStartedAt, at);
    } catch (error) {
      errorExceptInTest('[processUsage] unable to report time to first token', error);
    }
  };
  const finish = (wasAborted: boolean, error?: unknown) => {
    if (settled) return;
    settled = true;
    if (error !== undefined) {
      errorExceptInTest('[processUsage] treating stream processing error as aborted', error);
      if (!isResponseInterruptedError(error)) {
        captureException(new Error('Unable to read upstream usage stream'), {
          tags: { source: 'usage_stream_parsing' },
          extra: { ...getIds(), ...describeUsageReadError(error) },
        });
      }
    }
    streamProcessingSpan.end();
    if (malformedEventCount > 0) {
      captureMessage('Malformed upstream usage SSE events', {
        level: 'error',
        tags: { source: 'usage_stream_parsing' },
        extra: {
          ...getIds(),
          malformedEventCount,
          ...describeUsageReadError(firstMalformedEventError),
        },
      });
    }
    try {
      resolveStats(
        finishChatCompletionsStreamUsage(state, {
          kiloUserId,
          provider,
          wasAborted,
          malformedEventCount,
          timing: responseTiming(firstOutputAt, finalEventAt, requestStartedAt),
        })
      );
    } catch (finishError) {
      rejectStats(finishError);
    }
  };

  return {
    tap: {
      onStreamEvent(rawJson) {
        if (settled) return;
        const at = recordEventAt();
        let generatedOutput = false;
        try {
          generatedOutput = consumeChatCompletionsStreamUsageEvent(state, rawJson, eventContext);
        } catch (error) {
          recordMalformed(error);
        }
        reportFirstOutput(generatedOutput, at);
      },
      onStreamDone() {
        if (settled) return;
        recordEventAt();
        try {
          metadataCapture?.captureVercelMetadata('[DONE]');
        } catch (error) {
          recordMalformed(error);
        }
      },
      onMalformedStreamEvent(error) {
        if (settled) return;
        recordEventAt();
        recordMalformed(error);
      },
      finishStream(wasAborted, error) {
        finish(wasAborted, error);
      },
      onJsonResponse() {
        finish(true, new Error('Unexpected JSON response body in streamed chat completions'));
      },
      fail(error) {
        if (settled) return;
        settled = true;
        streamProcessingSpan.end();
        rejectStats(error);
      },
    },
    stats,
  };
}

export function createChatCompletionsUsageJsonTap(params: {
  kiloUserId: string;
  provider: ProviderType;
  statusCode: number;
  metadataCapture?: AiProviderMetadataCapture;
}): ChatCompletionsUsageTapResult {
  const { kiloUserId, provider, statusCode, metadataCapture } = params;
  let settled = false;
  let resolveStats!: (stats: MicrodollarUsageStats) => void;
  let rejectStats!: (error: unknown) => void;
  const stats = new Promise<MicrodollarUsageStats>((resolve, reject) => {
    resolveStats = resolve;
    rejectStats = reject;
  });
  const settleError = (error: unknown) => {
    if (settled) return;
    settled = true;
    rejectStats(error);
  };
  const settleOk = (result: MicrodollarUsageStats) => {
    if (settled) return;
    settled = true;
    resolveStats(result);
  };

  return {
    tap: {
      onStreamEvent() {
        settleError(new Error('Unexpected streamed chat completions event in JSON response'));
      },
      onStreamDone() {
        settleError(new Error('Unexpected streamed chat completions event in JSON response'));
      },
      onMalformedStreamEvent(error) {
        settleError(error);
      },
      finishStream(_wasAborted, error) {
        settleError(error ?? new Error('Missing usage response body'));
      },
      onJsonResponse(parsed, timing) {
        if (settled) return;
        if ('error' in parsed) {
          settleError(parsed.error);
          return;
        }
        try {
          const result = parseChatCompletionsUsageFromJson(
            parsed.value,
            kiloUserId,
            statusCode,
            provider,
            metadataCapture
          );
          settleOk({ ...result, ...timing });
        } catch (error) {
          settleError(error);
        }
      },
      fail(error) {
        settleError(error);
      },
    },
    stats,
  };
}

export function countAndStoreChatCompletionsUsage(
  response: Response,
  usageContext: MicrodollarUsageContext,
  openrouterRequestSpan: Span | undefined,
  servingProvider?: Provider
) {
  const { requestStartedAt } = usageContext;
  const metadataCapture =
    usageContext.provider === 'vercel' ? usageContext.providerMetadataCapture : undefined;
  const contentType = response.headers.get('content-type');
  const isStreaming = !isJsonResponseBody(contentType, usageContext.isStreaming);
  const usesUserCredentials =
    usageContext.user_byok || isDelegatedBillingProvider(usageContext.provider);
  const { tap, stats } = isStreaming
    ? createChatCompletionsUsageStreamTap({
        kiloUserId: usageContext.kiloUserId,
        provider: usageContext.provider,
        statusCode: response.status,
        usesUserCredentials,
        requestStartedAt,
        metadataCapture,
        openrouterRequestSpan,
      })
    : createChatCompletionsUsageJsonTap({
        kiloUserId: usageContext.kiloUserId,
        provider: usageContext.provider,
        statusCode: response.status,
        metadataCapture,
      });

  const recoveredUsageStats = parseUsageWithRecovery(response, usageContext, () => stats);
  metadataCapture?.waitFor(recoveredUsageStats);
  const statsPromise = recoveredUsageStats.then(usageStats => {
    usageStats.inference_provider ??= servingProvider?.inferenceProviderId ?? null;
    return usageStats;
  });
  return {
    statsPromise,
    usagePromise: statsPromise.then(usageStats =>
      processTokenData(usageStats, usageContext, servingProvider)
    ),
    usageTap: tap,
  };
}

/**
 * `servingProvider` is the provider that served the request. Its key looks up
 * the generation, so a request made with a user's own gateway key is looked up
 * in that user's account.
 *
 * Resolves the final usage stats and applies the billed pricing without recording the usage.
 * Callers that report the billed cost in the response resolve once and then record the same stats.
 */
export async function prepareTokenData(
  usageStats: MicrodollarUsageStats | null,
  usageContext: MicrodollarUsageContext,
  servingProvider?: Provider
): Promise<MicrodollarUsageStats | null> {
  if (!usageStats) {
    captureMessage('SUSPICIOUS: No usage information', {
      level: 'error',
      tags: { source: 'usage_processing' },
      extra: { usageContext: usageContextReportFields(usageContext) },
    });
    return null;
  }

  usageStats.inference_provider ??= servingProvider?.inferenceProviderId ?? null;

  const timer = createTimer();
  const generationProvider = getGenerationLookupProvider(usageStats, usageContext, servingProvider);
  const generation =
    generationProvider &&
    usageStats.messageId &&
    (await fetchGeneration(usageStats.messageId, generationProvider));
  if (usageStats.messageId) {
    timer.log(`fetch generation for message ${usageStats.messageId}`);
  }
  if (generation) {
    const genStats = mapToUsageStats(
      generation,
      usageStats.responseContent,
      usageContext.kiloUserId,
      usageContext.provider
    );

    if (usageContext.provider === 'vercel' && usageStats.inputTokens > 0) {
      // It seems Vercel's /generation result does not include cache hit tokens in input tokens, unlike OpenRouter.
      // Since it's not completely clear this is the case and in the past the numbers were inconsistent
      // we keep the response usage data if we have it.
      genStats.inputTokens = usageStats.inputTokens;
      genStats.outputTokens = usageStats.outputTokens;
      genStats.reasoningTokens = usageStats.reasoningTokens ?? genStats.reasoningTokens;
      genStats.cacheHitTokens = usageStats.cacheHitTokens;
      genStats.cacheWriteTokens = usageStats.cacheWriteTokens;
    }

    // Prefer the response alias over a dated generation ID, but keep a recovered model.
    genStats.model = usageStats.model || genStats.model;
    genStats.latency = usageStats.latency;
    genStats.generation_time = usageStats.generation_time;
    genStats.finish_reason ??= usageStats.finish_reason;
    genStats.hasError = usageStats.hasError; // retain by choice
    genStats.status_code = usageStats.status_code; // retain by choice
    genStats.streamed ??= usageContext.isStreaming;
    // OpenRouter BYOK transcriptions report neither is_byok nor the upstream cost,
    // so their response cost is only the BYOK fee and is expected to differ.
    const responseCostIsOnlyByokFee = usageStats.is_byok == null && genStats.is_byok === true;
    if (genStats.cost_mUsd !== usageStats.cost_mUsd && !responseCostIsOnlyByokFee) {
      // The provider's generation lookup and the response's own usage payload should
      // yield the same cost. A mismatch means inconsistent token or pricing data from
      // the provider; the generation lookup values win (see assignment below).
      console.warn(
        'Cost from provider generation lookup differs from cost computed from response usage data:',
        {
          model: genStats.model,
          cost_mUsd: { generation: genStats.cost_mUsd, response: usageStats.cost_mUsd },
        }
      );
    }
    usageStats = genStats;
  } else if (
    generationProvider === OPENROUTER &&
    usageStats.messageId &&
    usageStats.is_byok == null &&
    usageStats.cost_mUsd > 0
  ) {
    // OpenRouter transcriptions never report is_byok, so only the generation
    // lookup can say whether their cost is the full cost or the BYOK fee.
    captureMessage(
      'SUSPICIOUS: OpenRouter generation lookup failed, so a cost without BYOK status may be only the BYOK fee',
      {
        level: 'error',
        tags: { source: 'generation_lookup_fallback' },
        extra: {
          messageId: usageStats.messageId,
          model: usageStats.model,
          requested_model: usageContext.requested_model,
          api_kind: usageContext.api_kind,
          cost_mUsd: usageStats.cost_mUsd,
        },
      }
    );
  }

  // Fall back to the requested model on failures and hide the upstream model on promotional routes.
  if (!usageStats.model || isPromotionalModelProvider(usageContext.provider)) {
    usageStats.model = usageContext.requested_model;
  }

  applyUsagePricing(usageStats, usageContext);

  return usageStats;
}

/**
 * Resolves usage stats against the provider's generation lookup and records them in the ledger.
 */
export async function processTokenData(
  usageStats: MicrodollarUsageStats | null,
  usageContext: MicrodollarUsageContext,
  servingProvider?: Provider
): Promise<UsageAccountingResult | null> {
  const prepared = await prepareTokenData(usageStats, usageContext, servingProvider);
  return prepared ? logMicrodollarUsageAndReportToBouncer(prepared, usageContext) : null;
}

/**
 * Records or queues usage and reports the same request to bouncer's usage ledger, after the billing
 * cost is final. Chat and transcription reach it through `processTokenData`;
 * embeddings and SystemOne call it directly.
 *
 * When the request's decide verdict said `spendWatch`, the writer enqueues the usage event in its
 * transaction and attempts delivery right after commit; the cron drainer retries a failure.
 * Queued and recorded outcomes leave delivery with that writer/outbox. Failed accounting
 * retains the existing best-effort fallback. Every other request also keeps the
 * independent best-effort send, which never rejects.
 * Ordinary queued reporting starts alongside publication and both are awaited by the caller's
 * existing lifetime. Its queue payload has no Bouncer event, so the writer cannot send it again.
 */
export async function logMicrodollarUsageAndReportToBouncer(
  usageStats: MicrodollarUsageStats,
  usageContext: MicrodollarUsageContext
): Promise<UsageAccountingResult | null> {
  const event = bouncerUsageEvent(usageStats, usageContext);
  const transport = usageAccountingTransport();
  if (!event || usageContext.bouncer?.spendWatch !== true) {
    const accounting = logMicrodollarUsageWithTransport(usageStats, usageContext, null, transport);
    if (event && transport === 'queue') {
      const [record] = await Promise.all([accounting, reportUsageEvent(event)]);
      return record;
    }
    const record = await accounting;
    if (event) await reportUsageEvent(event);
    return record;
  }
  const record = await logMicrodollarUsageWithTransport(
    usageStats,
    usageContext,
    { request_id: event.requestId, payload: usageEventWireBody(event) },
    transport
  );
  if (!record) await reportUsageEvent(event);
  return record;
}

/**
 * This request's bouncer usage event, or null when it has no bouncer context or is an anonymous
 * request without an IP (a telemetry gap, never a failure to serve the request). The caller
 * computes the prompt SimHash, so the raw prompt never reaches this context.
 */
function bouncerUsageEvent(
  usageStats: MicrodollarUsageStats,
  usageContext: MicrodollarUsageContext
): UsageEvent | null {
  const bouncer = usageContext.bouncer;
  if (!bouncer) return null;
  const fields = {
    requestId: bouncer.requestId,
    occurredAt: bouncer.occurredAt,
    apiKind: usageContext.api_kind,
    // The client fingerprint comes from the raw fraud headers already carried on
    // this context; it is bounded here so an invalid header cannot fail the event.
    ja4: normalizeJa4(usageContext.fraudHeaders.http_x_vercel_ja4_digest),
    inputTokens: usageStats.inputTokens,
    outputTokens: usageStats.outputTokens,
    clientAttributed: bouncer.clientAttributed,
    feature: usageContext.feature,
    hasTools: usageContext.has_tools,
    requestedLogprobs: bouncer.requestedLogprobs,
    samples: bouncer.samples,
    promptSimHash: bouncer.promptSimHash,
    // The charged cost, after free-model and BYOK zeroing.
    costMicrodollars: usageStats.cost_mUsd,
  };
  if (bouncer.accountId === null) {
    // Anonymous usage is keyed on the IP and carries no payer key, so bouncer
    // cannot turn it into a payer-sharing row.
    if (bouncer.clientIp == null) return null;
    return { ...fields, tier: 'anonymous', ip: bouncer.clientIp };
  }
  return {
    ...fields,
    accountId: bouncer.accountId,
    ip: bouncer.clientIp,
    // Only set for a request served on the person's delegated ChatGPT connection.
    ...(usageContext.provider === OPENAI_CHATGPT_PROVIDER_ID ? { siwc: true } : {}),
  };
}

function getGenerationLookupProvider(
  usageStats: MicrodollarUsageStats | null,
  usageContext: MicrodollarUsageContext,
  servingProvider: Provider | undefined
): Provider | undefined {
  const gatewayProvider =
    usageContext.provider === 'openrouter'
      ? OPENROUTER
      : usageContext.provider === 'vercel'
        ? VERCEL_AI_GATEWAY
        : undefined;
  const provider =
    gatewayProvider && servingProvider?.type === gatewayProvider.type
      ? servingProvider
      : gatewayProvider;
  const isSuccessStatusCode = (usageStats?.status_code ?? 200) < 400;
  if (!provider || !isSuccessStatusCode) {
    return undefined;
  }
  const hasOutputTokens = (usageStats?.outputTokens ?? 0) > 0;
  const hasCostWhenPaid =
    usageContext.is_free || usageContext.user_byok || (usageStats?.cost_mUsd ?? 0) > 0;
  const hasInferenceProvider = Boolean(usageStats?.inference_provider);
  if (!hasOutputTokens) {
    console.debug('[getGenerationLookupProvider] token stats are missing');
    return provider;
  }
  if (!hasCostWhenPaid) {
    console.debug('[getGenerationLookupProvider] cost is missing');
    return provider;
  }
  if (!hasInferenceProvider) {
    console.debug('[getGenerationLookupProvider] inference provider is missing');
    return provider;
  }
  return undefined;
}

export const mapToUsageStats = (
  { data }: OpenRouterGeneration,
  responseContent: string,
  kiloUserId: string,
  provider: ProviderType
): MicrodollarUsageStats => {
  let llmCostUsd;
  let nonInferenceCost_mUsd: number | undefined;
  if (!data.is_byok) {
    llmCostUsd = data.total_cost;
  } else if (data.upstream_inference_cost == null) {
    captureMessage('SUSPICIOUS: gateway generation missing upstream_inference_cost', {
      level: 'error',
      tags: { source: 'openrouter-generation-processing' },
      extra: { ...data, kiloUserId, provider },
    });
    // Only OpenRouter's reported fee can be used to approximate a missing inference price.
    if (provider === 'openrouter') {
      llmCostUsd = data.total_cost * OPENROUTER_BYOK_COST_MULTIPLIER;
    } else {
      llmCostUsd = 0;
      nonInferenceCost_mUsd = byokNonInferenceCost_mUsd(provider, data.total_cost, 0);
    }
  } else {
    llmCostUsd = data.upstream_inference_cost;
    nonInferenceCost_mUsd = byokNonInferenceCost_mUsd(
      provider,
      data.total_cost,
      data.upstream_inference_cost
    );
  }

  return {
    messageId: data.id,
    hasError: false,
    model: data.model,
    responseContent,
    inputTokens:
      provider === 'vercel'
        ? (data.native_tokens_prompt ?? 0) +
          (data.native_tokens_cached ?? 0) +
          (data.native_tokens_cache_creation ?? 0)
        : (data.native_tokens_prompt ?? 0),
    cacheHitTokens: data.native_tokens_cached ?? 0,
    cacheWriteTokens: data.native_tokens_cache_creation ?? 0,
    reasoningTokens: data.native_tokens_reasoning || undefined,
    outputTokens:
      provider === 'vercel'
        ? (data.native_tokens_completion ?? 0) + (data.native_tokens_reasoning ?? 0)
        : (data.native_tokens_completion ?? 0),
    cost_mUsd: toMicrodollars(llmCostUsd) + (nonInferenceCost_mUsd ?? 0),
    nonInferenceCost_mUsd,
    is_byok: data.is_byok ?? null,
    inference_provider: data.provider_name ?? null,
    finish_reason: data.finish_reason ?? null,
    // The gateway measures latency and generation_time itself; see drainSseStream and readResponseText.
    latency: null,
    generation_time: null,
    streamed: data.streamed ?? null,
    cancelled: data.cancelled ?? null,
    status_code: 200,
  };
};
