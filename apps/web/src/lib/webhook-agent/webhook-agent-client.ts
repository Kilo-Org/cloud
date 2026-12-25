import type { WebhookBodySchema } from '@kilocode/worker-utils/webhook-body-validation';
import type { WebhookTriggerTarget } from '@kilocode/worker-utils/webhook-trigger-target';
import 'server-only';
import { STS_WEBHOOK_AGENT_INGEST_INTERNAL_CALL } from '@kilocode/sts-contracts';
import {
  WEBHOOK_AGENT_URL,
  isConfirmedProductionRuntime,
} from '@kilocode/web-shared/lib/config.server';
import { readInternalApiSecret } from '@kilocode/web-shared/lib/internal-api-secret';
import {
  resolveServiceSenderAuth,
  serviceSenderHeaders,
} from '@kilocode/web-shared/lib/service-sender-auth';
import { parseInternalServiceUrl } from '@kilocode/web-shared/lib/internal-service-url';
import { encodeUserIdForPath } from '@kilocode/worker-utils/user-id-encoding';
import type { SandboxAllocation } from '@kilocode/worker-utils/sandbox-allocation';
import { TRPCError } from '@trpc/server';
import pLimit from 'p-limit';
import * as z from 'zod';
import {
  CONTROL_PLANE_UPSTREAM_BUDGET_MS,
  fetchWithinBudget,
  readJsonWithinBudget,
  untilAborted,
  withinBudget,
} from '@/lib/bounded-service-fetch';

/**
 * Response type for trigger config from the worker.
 */
export type TriggerConfigResponse = {
  triggerId: string;
  namespace: string;
  userId: string | null;
  orgId: string | null;
  executionUserId?: string | null;
  createdAt: string;
  isActive: boolean;
  targetType: WebhookTriggerTarget;
  cloudAgentSessionId?: string | null;
  kiloclawInstanceId?: string | null;
  githubRepo: string | null;
  mode: string | null;
  model: string | null;
  variant?: string | null;
  sandboxAllocation?: SandboxAllocation;
  environmentId?: string | null;
  promptTemplate: string;
  profileId?: string | null;
  bodySchema?: WebhookBodySchema | null;
  autoCommit?: boolean;
  condenseOnComplete?: boolean;
  skipIfRunning?: boolean;
  webhookAuthHeader?: string;
  webhookAuthConfigured: boolean;
  activationMode: 'webhook' | 'scheduled';
  cronExpression?: string | null;
  cronTimezone?: string | null;
  lastScheduledAt?: string | null;
  nextScheduledAt?: string | null;
};

export type WorkerRequestOptions = {
  budgetMs?: number;
  signal?: AbortSignal;
  /**
   * Treat a non-JSON 404 as a normal 404 response instead of a parse failure.
   * Only for routes whose absence an older worker reports as plain text.
   */
  tolerateNonJsonNotFound?: boolean;
};

const triggerConfigResponseSchema = z
  .object({
    triggerId: z.string(),
    namespace: z.string(),
    userId: z.string().nullable(),
    orgId: z.string().nullable(),
    createdAt: z.string(),
    isActive: z.boolean(),
    targetType: z.enum(['cloud_agent', 'cloud_agent_chat', 'kiloclaw_chat']),
    githubRepo: z.string().nullable(),
    mode: z.string().nullable(),
    model: z.string().nullable(),
    promptTemplate: z.string(),
    webhookAuthConfigured: z.boolean(),
    activationMode: z.enum(['webhook', 'scheduled']),
  })
  .passthrough();

function parseTriggerConfigResponse(value: unknown): TriggerConfigResponse | null {
  const parsed = triggerConfigResponseSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * Input for creating a new trigger.
 * Profile is referenced by ID - resolved at runtime in the worker.
 */
export type CreateTriggerInput = {
  executionUserId?: string;
  targetType?: WebhookTriggerTarget;
  cloudAgentSessionId?: string;
  kiloclawInstanceId?: string;
  githubRepo?: string;
  mode?: string;
  model?: string;
  variant?: string;
  sandboxAllocation?: SandboxAllocation;
  environmentId?: string | null;
  promptTemplate: string;
  profileId?: string | null;
  bodySchema?: WebhookBodySchema | null;
  autoCommit?: boolean;
  condenseOnComplete?: boolean;
  skipIfRunning?: boolean;
  webhookAuth?: {
    header: string;
    secret: string;
  };
  activationMode?: 'webhook' | 'scheduled';
  cronExpression?: string;
  cronTimezone?: string;
};

/**
 * Input for updating an existing trigger.
 * Note: githubRepo and triggerId cannot be changed after creation.
 * Use null to explicitly clear a field, undefined to leave unchanged.
 */
export type UpdateTriggerInput = {
  mode?: string;
  model?: string;
  variant?: string | null;
  sandboxAllocation?: SandboxAllocation | null;
  environmentId?: string | null;
  promptTemplate?: string;
  isActive?: boolean;
  profileId?: string | null;
  bodySchema?: WebhookBodySchema | null;
  autoCommit?: boolean | null;
  condenseOnComplete?: boolean | null;
  skipIfRunning?: boolean;
  webhookAuth?: {
    header?: string | null;
    secret?: string | null;
  };
  cronExpression?: string;
  cronTimezone?: string;
};

/**
 * Captured request from the worker.
 */
export type CapturedRequest = {
  id: string;
  timestamp: string;
  method: string;
  path: string;
  queryString: string | null;
  headers: Record<string, string>;
  body: string;
  contentType: string | null;
  sourceIp: string | null;
  startedAt: string | null;
  completedAt: string | null;
  processStatus: 'captured' | 'inprogress' | 'success' | 'failed';
  cloudAgentSessionId: string | null;
  errorMessage: string | null;
  triggerSource: 'webhook' | 'scheduled';
};

/**
 * Captured request enriched with kiloSessionId from PostgreSQL lookup.
 * Used for UI display where we need the cli_sessions.id for navigation.
 */
export type EnrichedCapturedRequest = CapturedRequest & {
  kiloSessionId: string | null;
};

/** Metadata-only worker response for owner request lists. */
export type WorkerRequestSummary = Pick<
  CapturedRequest,
  | 'id'
  | 'timestamp'
  | 'method'
  | 'path'
  | 'startedAt'
  | 'completedAt'
  | 'processStatus'
  | 'cloudAgentSessionId'
  | 'errorMessage'
  | 'triggerSource'
>;

/** Admin worker response: metadata plus raw headers for masking and body byte length. */
export type WorkerAdminRequestSummary = WorkerRequestSummary & {
  headers: Record<string, string>;
  bodyByteLength: number;
};

type WorkerResponse<T> =
  | { success: true; data: T; status: number }
  | { success: false; error: string; status: number };

const scheduledTriggerInvokeResponseSchema = z.object({
  success: z.literal(true),
  data: z.object({
    requestId: z.string().uuid(),
  }),
});

const scheduledTriggerInvokeFailureSchema = z.object({ error: z.string() });

function buildNamespace(userId?: string, organizationId?: string): string {
  if (organizationId) {
    return `org/${organizationId}`;
  }
  if (userId) {
    return `user/${userId}`;
  }
  throw new Error('Either userId or organizationId must be provided');
}

function buildTriggerPath(namespace: string, triggerId: string): string {
  if (namespace.startsWith('user/')) {
    return `/api/triggers/user/${encodeUserIdForPath(namespace.slice(5))}/${triggerId}`;
  }
  if (namespace.startsWith('org/')) {
    return `/api/triggers/org/${namespace.slice(4)}/${triggerId}`;
  }
  throw new Error(`Invalid namespace: ${namespace}`);
}

const UNCONFIGURED_ERROR = 'Webhook agent worker is not configured';

/**
 * False when no destination passed validation (see `webhookAgentBaseUrl`). Nothing is sent then:
 * every worker call answers 503, and no inbound URL is built.
 */
export function isWebhookAgentConfigured(): boolean {
  return webhookAgentBaseUrl() !== null;
}

/** What a trigger procedure throws when it refuses because the worker is not configured. */
export function webhookTriggersUnavailable(): TRPCError {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Webhook triggers are unavailable',
  });
}

/** The Worker's production origin, a custom domain (`services/webhook-agent-ingest/wrangler.jsonc`). */
const WEBHOOK_AGENT_PRODUCTION_ORIGIN = 'https://hooks.kilosessions.ai';

const webhookAgentSender = resolveServiceSenderAuth({
  url: WEBHOOK_AGENT_URL,
  productionOrigin: WEBHOOK_AGENT_PRODUCTION_ORIGIN,
  runtime: process.env,
});

/**
 * The one destination of both control requests and advertised inbound URLs: a confirmed production
 * deployment sends only to the Worker's own origin, and only when the sender accepted it; elsewhere
 * the configured URL passes the internal-service rule and keeps its path. A refused switch has no
 * destination in any deployment, so nothing is sent and no inbound URL is advertised. Anything else
 * is unconfigured, so a non-canonical production `WEBHOOK_AGENT_URL` is refused rather than
 * advertised. Read per call, so the resolved destination always names the configuration in force.
 */
function webhookAgentBaseUrl(): string | null {
  // A refused switch sends nothing anywhere: no destination is advertised either, so callers
  // answer 503 rather than fail at the credential read on every request.
  if (webhookAgentSender.kind === 'refused') return null;
  if (!isConfirmedProductionRuntime()) {
    const url = parseInternalServiceUrl(WEBHOOK_AGENT_URL);
    if (url === null) return null;
    // Keep a configured path (a preview proxy or a path-prefixed Worker), not just its origin.
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  }
  return webhookAgentSender.kind === 'sts' ? WEBHOOK_AGENT_PRODUCTION_ORIGIN : null;
}

/** An STS token is for the worker's origin only: a redirect fails rather than carry it on. */
const STS_REQUEST: RequestInit = webhookAgentSender.kind === 'sts' ? { redirect: 'error' } : {};

/**
 * The credential headers of one worker call. Throws before anything is sent without one: a
 * refused switch, or no token within `budgetMs`, so a cold mint cannot hold the call open.
 */
function workerHeaders(budgetMs: number, signal?: AbortSignal): Promise<Record<string, string>> {
  const headers = withinBudget(
    serviceSenderHeaders({
      sender: webhookAgentSender,
      variable: 'WEBHOOK_AGENT_URL',
      label: 'webhook agent client',
      request: STS_WEBHOOK_AGENT_INGEST_INTERNAL_CALL,
      legacyHeaders: async () => ({ 'x-internal-api-key': await readInternalApiSecret() }),
    }),
    budgetMs
  );
  return signal ? untilAborted(headers, signal) : headers;
}

/** The scheduled-trigger invocation's one deadline: credential and request share it. */
const INVOKE_TIMEOUT_MS = 30_000;

async function workerFetch<T>(
  path: string,
  options: RequestInit = {},
  requestOptions: WorkerRequestOptions = {}
): Promise<WorkerResponse<T>> {
  const baseUrl = webhookAgentBaseUrl();
  if (baseUrl === null) {
    return { success: false, error: UNCONFIGURED_ERROR, status: 503 };
  }
  // One internal-service budget covers the credential, the request and its body: a cold mint and a
  // stalled body share it instead of adding up.
  const budgetMs = requestOptions.budgetMs ?? CONTROL_PLANE_UPSTREAM_BUDGET_MS;
  const signal = requestOptions.signal ?? options.signal ?? undefined;
  const startedAt = Date.now();
  const remainingBudgetMs = () => Math.max(0, budgetMs - (Date.now() - startedAt));
  const url = `${baseUrl}${path}`;

  const response = await fetchWithinBudget(
    url,
    {
      ...options,
      ...STS_REQUEST,
      signal,
      headers: {
        'Content-Type': 'application/json',
        ...(await workerHeaders(budgetMs, signal)),
        ...options.headers,
      },
    },
    { budgetMs: remainingBudgetMs() }
  );

  let body: { success?: boolean; data?: T; error?: string };
  try {
    body = await readJsonWithinBudget<{ success?: boolean; data?: T; error?: string }>(
      response,
      remainingBudgetMs(),
      budgetMs,
      signal
    );
  } catch (error) {
    // Only callers that opt in (the batch execution-identity lookup, whose
    // older worker answers the missing route with a plain-text 404) treat an
    // unparseable 404 as the response it came with. Every other route throws,
    // so a misrouted plain-text 404 can never look like an authoritative
    // missing trigger.
    if (
      response.ok ||
      !(error instanceof SyntaxError) ||
      response.status !== 404 ||
      requestOptions.tolerateNonJsonNotFound !== true
    ) {
      throw error;
    }
    body = {};
  }

  if (!response.ok) {
    console.error('Webhook agent worker request failed', {
      path,
      status: response.status,
      body,
    });
    return {
      success: false,
      error: body.error ?? `HTTP ${response.status}`,
      status: response.status,
    };
  }

  return {
    success: true,
    data: body.data ?? (body as T),
    status: response.status,
  };
}

/**
 * Create a new trigger in the worker.
 * Throws on network errors - caller should handle rollback.
 */
export async function createWorkerTrigger(
  userId: string | undefined,
  organizationId: string | undefined,
  triggerId: string,
  input: CreateTriggerInput
): Promise<
  | { success: true; inboundUrl: string; config?: TriggerConfigResponse }
  | { success: false; error: string; status: number; isConflict: boolean }
> {
  const namespace = buildNamespace(userId, organizationId);
  const path = buildTriggerPath(namespace, triggerId);

  const result = await workerFetch<{
    triggerId: string;
    inboundUrl: string;
    config?: unknown;
  }>(path, {
    method: 'POST',
    body: JSON.stringify(input),
  });

  if (!result.success) {
    return {
      success: false,
      error: result.error,
      status: result.status,
      isConflict: result.status === 409,
    };
  }

  const config = parseTriggerConfigResponse(result.data.config);
  return {
    success: true,
    inboundUrl: result.data.inboundUrl,
    // Older workers omit the config payload; callers fetch it from GET instead.
    ...(config ? { config } : {}),
  };
}

/**
 * Get a trigger's configuration from the worker.
 * Returns { found: false } for 404, throws on transient errors.
 */
export async function getWorkerTrigger(
  userId: string | undefined,
  organizationId: string | undefined,
  triggerId: string,
  options?: WorkerRequestOptions
): Promise<
  | { found: true; config: TriggerConfigResponse }
  | { found: false }
  | { found: 'error'; error: string; status: number }
> {
  const namespace = buildNamespace(userId, organizationId);
  const path = buildTriggerPath(namespace, triggerId);

  const result = await workerFetch<unknown>(path, { method: 'GET' }, options);

  if (!result.success) {
    // 404 means trigger doesn't exist - this is expected
    if (result.status === 404) {
      return { found: false };
    }
    // Other errors are transient - don't delete DB record
    return { found: 'error', error: result.error, status: result.status };
  }

  const config = parseTriggerConfigResponse(result.data);
  if (!config) {
    console.error('Webhook agent worker returned an invalid trigger configuration', { path });
    return { found: 'error', error: 'Invalid trigger configuration response', status: 502 };
  }

  return { found: true, config };
}

const EXECUTION_IDENTITY_BATCH_SIZE = 100;
const EXECUTION_IDENTITY_CHUNK_CONCURRENCY = 4;

const executionIdentitiesResponseSchema = z.object({
  executionUserIds: z.record(z.string(), z.string().nullable()),
});

export type OrgWorkerTriggerExecutionUserIdsResult =
  | { supported: true; executionUserIds: Map<string, string | null> }
  | { supported: false };

type ExecutionIdentityChunkOutcome =
  | { kind: 'supported'; entries: Record<string, string | null> }
  | { kind: 'unsupported' }
  | { kind: 'failed'; error: unknown }
  | { kind: 'skipped' };

/**
 * Read execution identities for many organization triggers in batched worker
 * requests. Returns `{ supported: false }` when the worker predates the batch
 * endpoint (404) so the caller can fall back to per-trigger reads.
 */
export async function getOrgWorkerTriggerExecutionUserIds(
  organizationId: string,
  triggerIds: readonly string[],
  options?: WorkerRequestOptions
): Promise<OrgWorkerTriggerExecutionUserIdsResult> {
  const uniqueTriggerIds = [...new Set(triggerIds)];
  const executionUserIds = new Map<string, string | null>();
  if (uniqueTriggerIds.length === 0) {
    return { supported: true, executionUserIds };
  }

  const path = `/api/org/${organizationId}/triggers/execution-identities`;
  const chunks: string[][] = [];
  for (let i = 0; i < uniqueTriggerIds.length; i += EXECUTION_IDENTITY_BATCH_SIZE) {
    chunks.push(uniqueTriggerIds.slice(i, i + EXECUTION_IDENTITY_BATCH_SIZE));
  }

  const controller = new AbortController();
  const callerSignal = options?.signal;
  let stopReason: 'failed' | 'unsupported' | undefined;
  const stopRemainingChunks = (reason: 'failed' | 'unsupported', cause?: unknown) => {
    if (stopReason !== undefined) return;
    stopReason = reason;
    controller.abort(cause);
  };
  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason);
  };
  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
    } else {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }
  const requestOptions: WorkerRequestOptions = {
    ...options,
    signal: controller.signal,
    tolerateNonJsonNotFound: true,
  };

  const limit = pLimit(EXECUTION_IDENTITY_CHUNK_CONCURRENCY);
  try {
    const chunkResults = await Promise.all(
      chunks.map(chunk =>
        limit(async (): Promise<ExecutionIdentityChunkOutcome> => {
          if (controller.signal.aborted) {
            if (stopReason !== undefined) {
              return { kind: 'skipped' };
            }
            throw controller.signal.reason;
          }
          try {
            const result = await workerFetch<unknown>(
              path,
              { method: 'POST', body: JSON.stringify({ triggerIds: chunk }) },
              requestOptions
            );
            if (!result.success) {
              if (result.status === 404) {
                stopRemainingChunks('unsupported');
                return { kind: 'unsupported' };
              }
              const error = new Error(result.error);
              stopRemainingChunks('failed', error);
              return { kind: 'failed', error };
            }
            const parsed = executionIdentitiesResponseSchema.safeParse(result.data);
            if (!parsed.success) {
              console.error('Webhook agent worker returned invalid trigger execution identities');
              const error = new Error('Invalid trigger execution identity response');
              stopRemainingChunks('failed', error);
              return { kind: 'failed', error };
            }
            return { kind: 'supported', entries: parsed.data.executionUserIds };
          } catch (error) {
            // In-flight chunks aborted because another chunk already decided
            // the outcome are skipped rather than reported as a second failure.
            if (stopReason !== undefined) {
              return { kind: 'skipped' };
            }
            stopRemainingChunks('failed', error);
            return { kind: 'failed', error };
          }
        })
      )
    );

    let failedOutcome: { error: unknown } | undefined;
    let unsupported = false;
    for (const result of chunkResults) {
      if (result.kind === 'failed') {
        failedOutcome ??= { error: result.error };
      } else if (result.kind === 'unsupported') {
        unsupported = true;
      }
    }
    if (failedOutcome) {
      throw failedOutcome.error;
    }
    if (unsupported) {
      return { supported: false };
    }

    for (const result of chunkResults) {
      if (result.kind !== 'supported') continue;
      for (const [triggerId, executionUserId] of Object.entries(result.entries)) {
        executionUserIds.set(triggerId, executionUserId);
      }
    }
    return { supported: true, executionUserIds };
  } finally {
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}

export async function updateWorkerTrigger(
  userId: string | undefined,
  organizationId: string | undefined,
  triggerId: string,
  input: UpdateTriggerInput,
  options?: WorkerRequestOptions
): Promise<
  | { success: true; config?: TriggerConfigResponse }
  | { success: false; error: string; status: number; isNotFound: boolean }
> {
  const namespace = buildNamespace(userId, organizationId);
  const path = buildTriggerPath(namespace, triggerId);

  const result = await workerFetch<unknown>(
    path,
    {
      method: 'PUT',
      body: JSON.stringify(input),
    },
    options
  );

  if (!result.success) {
    return {
      success: false,
      error: result.error,
      status: result.status,
      isNotFound: result.status === 404,
    };
  }

  const config = parseTriggerConfigResponse(result.data);
  return {
    success: true,
    ...(config ? { config } : {}),
  };
}

export async function deleteWorkerTrigger(
  userId: string | undefined,
  organizationId: string | undefined,
  triggerId: string,
  options?: WorkerRequestOptions
): Promise<{ success: boolean; error?: string }> {
  const namespace = buildNamespace(userId, organizationId);
  const path = buildTriggerPath(namespace, triggerId);

  const result = await workerFetch<{ message: string }>(path, { method: 'DELETE' }, options);

  if (!result.success) {
    // 404 is acceptable for delete - trigger already doesn't exist
    if (result.status === 404) {
      return { success: true };
    }
    return { success: false, error: result.error };
  }

  return { success: true };
}

export async function invokeWorkerScheduledTrigger(
  userId: string | undefined,
  organizationId: string | undefined,
  triggerId: string
): Promise<
  | { success: true; requestId: string }
  | { success: false; error: string; status: number; runInProgress?: boolean }
> {
  const namespace = buildNamespace(userId, organizationId);
  const path = `${buildTriggerPath(namespace, triggerId)}/invoke`;
  const baseUrl = webhookAgentBaseUrl();
  if (baseUrl === null) {
    return { success: false, error: UNCONFIGURED_ERROR, status: 503 };
  }

  try {
    const startedAt = Date.now();
    const headers = await workerHeaders(INVOKE_TIMEOUT_MS);
    const response = await fetch(`${baseUrl}${path}`, {
      ...STS_REQUEST,
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(Math.max(1, INVOKE_TIMEOUT_MS - (Date.now() - startedAt))),
    });

    if (response.status !== 202) {
      const failure = scheduledTriggerInvokeFailureSchema.safeParse(
        await response.json().catch(() => null)
      );
      return {
        success: false,
        error: 'Scheduled trigger invocation failed',
        status: response.status,
        ...(failure.success && failure.data.error === 'RUN_IN_PROGRESS'
          ? { runInProgress: true }
          : {}),
      };
    }

    const body: unknown = await response.json();
    const parsed = scheduledTriggerInvokeResponseSchema.safeParse(body);
    if (!parsed.success) {
      return { success: false, error: 'Scheduled trigger invocation failed', status: 502 };
    }

    return { success: true, requestId: parsed.data.data.requestId };
  } catch {
    return { success: false, error: 'Scheduled trigger invocation failed', status: 502 };
  }
}

export async function listWorkerRequests(
  userId: string | undefined,
  organizationId: string | undefined,
  triggerId: string,
  limit: number = 50
): Promise<
  | { success: true; requests: CapturedRequest[] }
  | { success: false; error: string; status: number; isNotFound: boolean }
> {
  return listWorkerRequestsWithView<CapturedRequest>(userId, organizationId, triggerId, limit);
}

async function listWorkerRequestsWithView<T>(
  userId: string | undefined,
  organizationId: string | undefined,
  triggerId: string,
  limit: number,
  view?: 'summary' | 'admin_summary'
): Promise<
  | { success: true; requests: T[] }
  | { success: false; error: string; status: number; isNotFound: boolean }
> {
  const namespace = buildNamespace(userId, organizationId);
  const path = `${buildTriggerPath(namespace, triggerId)}/requests?limit=${limit}${
    view ? `&view=${view}` : ''
  }`;

  const result = await workerFetch<{ requests: T[] }>(path, {
    method: 'GET',
  });

  if (!result.success) {
    return {
      success: false,
      error: result.error,
      status: result.status,
      isNotFound: result.status === 404,
    };
  }

  return {
    success: true,
    requests: result.data.requests,
  };
}

export async function listWorkerRequestSummaries(
  userId: string | undefined,
  organizationId: string | undefined,
  triggerId: string,
  limit: number = 50
): Promise<
  | { success: true; requests: WorkerRequestSummary[] }
  | { success: false; error: string; status: number; isNotFound: boolean }
> {
  return listWorkerRequestsWithView<WorkerRequestSummary>(
    userId,
    organizationId,
    triggerId,
    limit,
    'summary'
  );
}

export async function listWorkerAdminRequestSummaries(
  userId: string | undefined,
  organizationId: string | undefined,
  triggerId: string,
  limit: number = 50
): Promise<
  | { success: true; requests: WorkerAdminRequestSummary[] }
  | { success: false; error: string; status: number; isNotFound: boolean }
> {
  return listWorkerRequestsWithView<WorkerAdminRequestSummary>(
    userId,
    organizationId,
    triggerId,
    limit,
    'admin_summary'
  );
}

export async function getWorkerRequestDetails(
  userId: string | undefined,
  organizationId: string | undefined,
  triggerId: string,
  requestId: string
): Promise<WorkerResponse<CapturedRequest>> {
  const namespace = buildNamespace(userId, organizationId);
  const result = await workerFetch<unknown>(
    `${buildTriggerPath(namespace, triggerId)}/requests/${encodeURIComponent(requestId)}`,
    { method: 'GET' }
  );
  if (!result.success) return result;
  const parsed = z
    .object({
      id: z.string(),
      timestamp: z.string(),
      method: z.string(),
      path: z.string(),
      queryString: z.string().nullable(),
      headers: z.record(z.string(), z.string()),
      body: z.string(),
      contentType: z.string().nullable(),
      sourceIp: z.string().nullable(),
      startedAt: z.string().nullable(),
      completedAt: z.string().nullable(),
      processStatus: z.enum(['captured', 'inprogress', 'success', 'failed']),
      cloudAgentSessionId: z.string().nullable(),
      errorMessage: z.string().nullable(),
      triggerSource: z.enum(['webhook', 'scheduled']),
    })
    .safeParse(result.data);
  if (!parsed.success || parsed.data.id !== requestId) {
    return { success: false, error: 'Invalid request response', status: 502 };
  }
  return { ...result, data: parsed.data };
}

export async function getWorkerRequest(
  userId: string | undefined,
  organizationId: string | undefined,
  triggerId: string,
  requestId: string
): Promise<WorkerResponse<Pick<CapturedRequest, 'id' | 'processStatus' | 'cloudAgentSessionId'>>> {
  const namespace = buildNamespace(userId, organizationId);
  const result = await workerFetch<unknown>(
    `${buildTriggerPath(namespace, triggerId)}/requests/${encodeURIComponent(requestId)}`,
    { method: 'GET' }
  );
  if (!result.success) return result;
  const parsed = z
    .object({
      id: z.string(),
      processStatus: z.enum(['captured', 'inprogress', 'success', 'failed']),
      cloudAgentSessionId: z.string().nullable(),
    })
    .safeParse(result.data);
  if (!parsed.success || parsed.data.id !== requestId) {
    return { success: false, error: 'Invalid request response', status: 502 };
  }
  return { ...result, data: parsed.data };
}

export function buildInboundUrl(
  userId: string | undefined,
  organizationId: string | undefined,
  triggerId: string
): string {
  const baseUrl = webhookAgentBaseUrl();
  if (baseUrl === null) throw webhookTriggersUnavailable();
  if (organizationId) {
    return `${baseUrl}/inbound/org/${organizationId}/${triggerId}`;
  }
  if (userId) {
    return `${baseUrl}/inbound/user/${encodeUserIdForPath(userId)}/${triggerId}`;
  }
  throw new Error('Either userId or organizationId must be provided');
}
