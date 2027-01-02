/**
 * Case-scoped inference proxy for paid runs.
 *
 * The runner container holds no credential: its CLI points at a local reverse proxy that
 * forwards only the three inference APIs here, with a case capability (a short-lived HMAC
 * over the exact `(engineIdentity, runId, model, variant, caseId, repetition, generation,
 * startedAt)` tuple) plus the signed invocation header. This route authenticates that tuple,
 * refuses anything that is not the live generation it names, then asks the case store to
 * select the payer for one model request and signs the gateway's assignment envelope.
 *
 * Two different cancellation facts must not be confused:
 * - A paused runner stops at once: no new upstream call is started for it, and a request
 *   whose caller already disconnected before admission is refused here.
 * - A call that was already dispatched keeps its payer and its upstream stream. The native
 *   usage writer must still record what the provider yielded, so the runner's abort signal is
 *   deliberately not forwarded after dispatch; dropping the upstream would lose billed usage.
 *
 * After admission, every gateway status (including a provider 402/403) is terminal and keeps
 * the payer. Only a trusted pre-upstream refusal may rotate to another candidate, and only
 * via the store's `refuse` transition (never a permanent account detach).
 */
import { withTimeout } from '@kilocode/worker-utils';
import type { WebInternalAuthEnv } from '@kilocode/worker-utils/web-internal-credential';
import {
  BENCHMARK_ADMISSION_HEADER,
  BENCHMARK_ADMISSION_HEADERS,
  BENCHMARK_ASSIGNMENT_HEADER,
  BENCHMARK_CASE_HEADER,
  BENCHMARK_CASE_INFERENCE_BODY_MAX_BYTES,
  BENCHMARK_CASE_INFERENCE_MAX_OUTPUT_TOKENS,
  BENCHMARK_CASE_INFERENCE_STS_PATH,
  BENCHMARK_CASE_INFERENCE_URL_PATH,
  BENCHMARK_CASE_STOP_HEADER,
  BENCHMARK_CASE_STOP_REASONS,
  BENCHMARK_MODEL_REQUEST_ID_HEADER,
  BENCHMARK_PLATFORM_PROJECT_ID,
  BENCHMARK_CASE_INFERENCE_PATH,
  BENCHMARK_GATEWAY_ASSIGNMENT_SCOPE,
  BenchmarkCaseAdmitRequestSchema,
  BenchmarkCaseInferenceMisconfiguredSchema,
  BenchmarkInferenceApiSchema,
  benchmarkGatewayAssignmentParts,
  isVirtualAutoModelId,
  type BenchmarkAdmissionRefusalReason,
  type BenchmarkCaseInvocation,
  type BenchmarkCaseStopReason,
  type BenchmarkGatewayAssignment,
  type BenchmarkInferenceApi,
} from '@kilocode/auto-routing-contracts';
import { STS_AI_GATEWAY_BENCHMARK_CASE_INFERENCE } from '@kilocode/sts-contracts';
import { KILO_GATEWAY_AUDIENCE, resourceOriginOf } from '@kilocode/uts-contracts';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import { bytesToBase64url } from '@kilocode/worker-utils/base64url';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import { deriveCallbackToken } from '@kilocode/worker-utils/callback-token';
import { createUsageId } from '@kilocode/worker-utils/usage-id';
import type { Context, Hono } from 'hono';
import * as z from 'zod';
import { GOVERNED_ROUTE_TABLE, authMiddleware } from './auth';
import { formatError } from './error-log';
import type { HonoEnv } from './hono-env';
import { verifyCaseInferenceCapability } from './case-inference-capability';
import {
  stsBrokerProof,
  readOptionalAutoRoutingBenchmarkSecret,
  requestContext,
  type StsBrokerEnv,
} from './secrets';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  admitPaidModelRequestStatements,
  outstandingPermitPredicateSql,
  CASE_INFERENCE_MAX_REQUESTS,
  paidCaseBudgetBookedExhausted,
  paidCaseBudgetExhausted,
  paidCaseBudgetFromRow,
  paidCaseBudgetStatement,
  paidCasePermitAndBudgetStatement,
  paidCaseSelectedPermitAndBudgetStatement,
  readPaidCaseBudget,
  readPaidCaseRunWithBudgetAndPayerSnapshot,
  paidModelRequestAdmission,
  refusePaidModelRequestStatements,
  selectPaidModelRequestPayerStatements,
  terminalizeCaseGenerationStatements,
  type PaidCaseBudget,
  type PaidCaseKey,
  type PaidCasePayerSnapshot,
  type PaidCaseRunRow,
  type PaidModelRequestRow,
} from './paid-case-store';
import { PaidBenchmarkPlanSchema } from './paid-benchmark-plan';
import { permanentProfileFailureMatchSql } from './profile-failure';
import {
  PAID_RECEIPT_ADMISSION_POLL_DELAYS_MS,
  reconcilePaidPayerReceipts,
  reconcilePaidUsageReceipts,
} from './paid-benchmark';
import { currentTraceContext, parseTraceContext, traceHeaders } from './trace';

export { BENCHMARK_CASE_STOP_HEADER, BENCHMARK_CASE_STOP_REASONS, type BenchmarkCaseStopReason };

/** A disconnected runner's drain stops here; the writer has already seen the real usage. */
const ADMITTED_DRAIN_MAX_BYTES = 32 * 1024 * 1024;

/** Request bodies are JSON; a larger body is not a benchmark case prompt. */
export const CASE_INFERENCE_BODY_MAX_BYTES = BENCHMARK_CASE_INFERENCE_BODY_MAX_BYTES;

/** Most output (or thinking) tokens one case request may ask a provider to generate. */
export const CASE_INFERENCE_MAX_OUTPUT_TOKENS = BENCHMARK_CASE_INFERENCE_MAX_OUTPUT_TOKENS;

/**
 * The gateway's single benchmark inference route. `api` travels in the request envelope so
 * one route serves all three native shapes.
 */
export const CASE_INFERENCE_GATEWAY_PATH = BENCHMARK_CASE_INFERENCE_URL_PATH;
const GATEWAY_STS_CASE_INFERENCE_ORIGIN = resourceOriginOf('production', KILO_GATEWAY_AUDIENCE);
const GATEWAY_STS_CASE_INFERENCE_URL =
  GATEWAY_STS_CASE_INFERENCE_ORIGIN === null
    ? null
    : `${GATEWAY_STS_CASE_INFERENCE_ORIGIN}${BENCHMARK_CASE_INFERENCE_STS_PATH}`;

/** Legacy in-flight refusal reasons absent from the admission refusal contract. */
type LegacyAdmissionRefusalReason = 'receipt_unconfirmed' | 'admission_busy' | 'not_live';
type BenchmarkRefusalReason = BenchmarkAdmissionRefusalReason | LegacyAdmissionRefusalReason;

type RefusalDisposition =
  | 'rotate'
  | 'rotate_detach'
  | 'outstanding_receipt'
  | 'legacy_receipt'
  | 'not_live'
  | 'permanently_failed'
  | 'assignment_invalid'
  | 'admission_unavailable'
  | 'pre_upstream_refused'
  | 'unclassified';

/**
 * Single canonical classification for every refusal reason. Exhaustive over the contract enum
 * so contract drift fails typecheck; ambiguous contract values stay explicitly unclassified.
 */
const REFUSAL_DISPOSITIONS = {
  payment_refused: 'rotate_detach',
  payer_unavailable: 'rotate_detach',
  payer_changed: 'rotate',
  attempt_superseded: 'rotate',
  // Kilo latched coverage while this user selection was in flight: the same model request is
  // reselected as a platform call, so no user provider call ever happens.
  platform_joined: 'rotate',
  case_paused: 'not_live',
  generation_closed: 'not_live',
  not_live: 'not_live',
  outstanding_receipt: 'outstanding_receipt',
  receipt_unconfirmed: 'legacy_receipt',
  admission_busy: 'legacy_receipt',
  permanently_failed: 'permanently_failed',
  assignment_invalid: 'assignment_invalid',
  admission_unavailable: 'admission_unavailable',
  pre_upstream_refused: 'pre_upstream_refused',
  already_settled: 'unclassified',
  no_funded_payer: 'unclassified',
  duplicate_attempt: 'unclassified',
} as const satisfies Record<BenchmarkRefusalReason, RefusalDisposition>;

function refusalDisposition(reason: string | null): RefusalDisposition {
  return reason !== null && Object.hasOwn(REFUSAL_DISPOSITIONS, reason)
    ? REFUSAL_DISPOSITIONS[reason as BenchmarkRefusalReason]
    : 'unclassified';
}

/** A bounded budget for trying candidate payers before answering "retry admission". */
const PAYER_ATTEMPT_DEADLINE_MS = 15_000;

/**
 * How long one request may wait for its own earlier receipt to book before giving up and
 * keeping the money state pending. Deliberately well inside `PAYER_ATTEMPT_DEADLINE_MS`: this
 * covers ordinary back-to-back work, and anything longer is the caller's retry to make rather
 * than a request that hangs on a receipt which may never arrive.
 */
const PRIOR_RECEIPT_WAIT_MS = 4_000;

export type CaseInferenceFailure = {
  error: { code: string; message: string };
};

export type CaseInferencePayer = {
  /** Request-local permit and budget snapshot read with the selection batch. */
  permitCheck?: { blocked: boolean; budget: PaidCaseBudget };
  ownerType: 'user' | 'organization';
  ownerId: string;
  modelRequestId: string;
  assignmentId: string;
  usageId: string;
  requestId: string | null;
  executorUserId: string;
  projectId: string;
  /** The organization a platform-covered call bills; null for any pool payer. */
  platformOrganizationId: string | null;
  /** The stored assignment envelope (plus the legacy signature during the drain). */
  headers: Record<string, string>;
};

/** A selection that must not dispatch, with the reason the runner may act on. */
export type CaseInferencePayerRefusal = { refused: string };

/**
 * The pair's terminal registry state, or null when it may still be measured. A pair that the
 * benchmark itself diagnosed as permanently failed cannot be admitted by any payer, so the
 * case pauses instead of spending: no detach, no charge, and unaffected pairs keep running.
 */
export async function permanentFailureVetoes(
  db: D1Database,
  key: PaidCaseKey,
  scope: { router: string; repetitions?: number }
): Promise<boolean> {
  return (await permanentFailureReason(db, key, scope)) !== null;
}

async function permanentFailureReason(
  db: D1Database,
  key: PaidCaseKey,
  scope: { router: string; repetitions?: number }
): Promise<string | null> {
  // The veto is scoped to the pair (router, model, variant, engine identity): another
  // router's or another engine's verdict says nothing about this one, and a permanent
  // verdict applies at every repetition count of this engine.
  const row = await db
    .prepare(
      `SELECT status, failure_class, failure_reason FROM benchmark_profiles AS profile
      WHERE ${permanentProfileFailureMatchSql('profile', {
        router: '?',
        model: '?',
        variant: '?',
        engineIdentity: '?',
      })}
      LIMIT 1`
    )
    .bind(scope.router, key.model, key.variant, key.engineIdentity)
    .first<{ status: string; failure_class: string | null; failure_reason: string | null }>();
  return row ? (row.failure_reason ?? 'permanently_failed') : null;
}

function refused(reason: string): CaseInferencePayerRefusal {
  return { refused: reason };
}

/** The case store's selection for one model request. */
export type CaseInferencePayerResolver = (input: {
  invocation: BenchmarkCaseInvocation;
  api: BenchmarkInferenceApi;
  /** Minted once per model request; a rotation reuses it with a new assignment. */
  modelRequestId: string;
  liveRun?: PaidCaseRunRow;
  /**
   * Request-local identity/veto snapshot read with the initial live-run batch. When omitted
   * the standalone resolver reads its own identity; when present it is validated against the
   * signed invocation and reused across payer rotations.
   */
  payerSnapshot?: PaidCasePayerSnapshot | null;
}) => Promise<CaseInferencePayer | CaseInferencePayerRefusal | null>;

type PayerSelectionIdentityRow = {
  benchmark_user_id: string | null;
  benchmark_org_id: string | null;
  router: string | null;
  repetitions: number | null;
  veto_status: string | null;
};

export type CaseInferenceDeps = {
  /**
   * The HMAC secrets a case capability may be signed with. Only the dedicated
   * `BENCHMARK_CASE_CAPABILITY_SECRET` is configured; the shared `INTERNAL_API_SECRET` is the
   * legacy gateway arm's assignment signing key, never a capability verifier. Empty means case
   * inference is not configured, so the route fails closed.
   */
  capabilitySecrets: readonly string[];
  /** The web origin: its gateway rewrite turns `/api/gateway/v1/*` into the real gateway. */
  gatewayBaseUrl: string;
  /** Present only on the STS sender lane. A null result must not fall back to legacy. */
  gatewayToken?: (signal?: AbortSignal) => Promise<string | null>;
  resolvePayer?: CaseInferencePayerResolver;
  /**
   * Retire an attempt that provably made no provider call so another candidate may be
   * selected for the same `modelRequestId`. Returns false when the store cannot prove that,
   * which fences the attempt instead of rotating it.
   */
  refusePayer?: (input: {
    payer: CaseInferencePayer;
    invocation: BenchmarkCaseInvocation;
    reason: string;
  }) => Promise<boolean>;
  /** Keeps an independent upstream drain alive after the runner disconnected. */
  waitUntil?: (promise: Promise<unknown>) => void;
  /**
   * Book this payer's older native receipts before the gateway reads its balance, so a debit
   * that committed in PostgreSQL after an earlier read cannot leave a stale green balance.
   * Only `recorded` receipts book; a still-pending one is left pending (never cleared, never
   * written as `no_funds`). `options.signal` and `options.deadline` bound the native read too,
   * so a slow receipt read can never outlive the request that asked for it. Omitting it means
   * the caller has nothing to reconcile — the production wiring always supplies it.
   */
  reconcilePayer?: (
    payer: CaseInferencePayer,
    options?: {
      signal?: AbortSignal;
      deadline?: number;
      key?: PaidCaseKey;
      generation?: number;
      excludeModelRequestId?: string;
    }
  ) => Promise<void>;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

function failure(code: string, message: string): CaseInferenceFailure {
  return { error: { code, message } };
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * A refusal this route originated, carrying the trusted stop marker the runner records.
 *
 * Only a refusal may carry it: an admitted upstream reply never does, and the runner's proxy
 * ignores the header unless admission is absent or exactly `refused`. That is what keeps a
 * provider that echoes the header inside a streamed completion from pausing a case.
 */
function stopResponse(
  reason: BenchmarkCaseStopReason,
  body: CaseInferenceFailure,
  status: number
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      [BENCHMARK_CASE_STOP_HEADER]: reason,
    },
  });
}

type CaseInferenceCapCode =
  | 'case_request_limit_exceeded'
  | 'case_spend_limit_exceeded'
  | 'case_budget_exceeded';

/**
 * A per-case request or spend limit refusal ends this generation without grading,
 * pausing as unfunded, detaching a payer, rotating or retrying. The runner closes the
 * exact generation on this trusted stop.
 */
function capResponse(code: CaseInferenceCapCode, message: string): Response {
  return stopResponse('case_limit_exceeded', failure(code, message), 403);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function validateTokenLimit(value: unknown, field: string): CaseInferenceFailure | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0)
    return failure('invalid_token_limit', `${field} must be a positive integer.`);
  if (value > CASE_INFERENCE_MAX_OUTPUT_TOKENS)
    return failure('token_limit_exceeded', `${field} exceeds the case output token limit.`);
  return null;
}

function validateFanout(value: unknown, field: string): CaseInferenceFailure | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0)
    return failure('invalid_token_limit', `${field} must be a positive integer.`);
  if (value !== 1)
    return failure('token_limit_exceeded', `${field} must be 1 for a benchmark case.`);
  return null;
}

function parseApi(value: string | undefined): BenchmarkInferenceApi | null {
  const parsed = BenchmarkInferenceApiSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** The route shape `/case-inference/{chat/completions|responses|messages}`. */
export function caseInferenceApiFromPath(path: string): BenchmarkInferenceApi | null {
  const prefix = `${BENCHMARK_CASE_INFERENCE_PATH}/`;
  if (!path.startsWith(prefix)) return null;
  return parseApi(path.slice(prefix.length));
}

export function caseKeyFromInvocation(invocation: BenchmarkCaseInvocation): PaidCaseKey {
  return {
    engineIdentity: invocation.engineIdentity,
    model: invocation.model,
    variant: invocation.variant,
    rep: invocation.repetition,
    caseId: invocation.caseId,
  };
}

/** Only the exact running generation of this case may call the gateway. */
function liveCaseRunRow(
  run: PaidCaseRunRow | null,
  invocation: BenchmarkCaseInvocation
): PaidCaseRunRow | null {
  if (!run) return null;
  if (run.generation !== invocation.generation) return null;
  if (run.executor_run_id !== null && run.executor_run_id !== invocation.runId) return null;
  return run.status === 'running' ? run : null;
}

/**
 * Read the request body and require that it asks for the exact signed model. A different
 * model, or an `auto` alias that would let the router pick a model nobody paid for, is
 * refused before any upstream call.
 */
export async function readRequestBody(
  request: Request,
  invocation: BenchmarkCaseInvocation
): Promise<
  { ok: true; payload: unknown } | { ok: false; response: CaseInferenceFailure; stop?: true }
> {
  const declared = request.headers.get('content-length');
  if (declared !== null && Number(declared) > CASE_INFERENCE_BODY_MAX_BYTES)
    return { ok: false, response: failure('body_too_large', 'Case request body is too large.') };
  // The declared length can be absent or wrong, so the bytes are counted as they arrive.
  const read =
    request.body === null
      ? null
      : await readBoundedStream(request.body, CASE_INFERENCE_BODY_MAX_BYTES);
  if (read !== null && !read.ok)
    return { ok: false, response: failure('body_too_large', 'Case request body is too large.') };
  const body = read === null ? '' : new TextDecoder().decode(read.bytes);
  if (body.length === 0)
    return { ok: false, response: failure('invalid_body', 'Case request body is empty.') };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { ok: false, response: failure('invalid_body', 'Case request body is not JSON.') };
  }
  if (!isRecord(parsed) || !('model' in parsed))
    return { ok: false, response: failure('missing_model', 'Case request body has no model.') };
  const model = parsed.model;
  if (typeof model !== 'string' || model.length === 0)
    return { ok: false, response: failure('missing_model', 'Case request body has no model.') };
  if (isVirtualAutoModelId(model))
    return {
      ok: false,
      response: failure('auto_model_refused', 'A benchmark case cannot request a routed alias.'),
    };
  if (model !== invocation.model)
    return {
      ok: false,
      response: failure('model_mismatch', 'Case request model does not match the signed case.'),
    };
  for (const field of ['max_tokens', 'max_completion_tokens', 'max_output_tokens'] as const) {
    const violation = validateTokenLimit(parsed[field], field);
    if (violation) return { ok: false, response: violation, stop: true };
  }
  const thinking = parsed.thinking;
  if (isRecord(thinking) && 'budget_tokens' in thinking) {
    const violation = validateTokenLimit(thinking.budget_tokens, 'thinking.budget_tokens');
    if (violation) return { ok: false, response: violation, stop: true };
  }
  for (const field of ['n', 'best_of'] as const) {
    const violation = validateFanout(parsed[field], field);
    if (violation) return { ok: false, response: violation, stop: true };
  }
  return { ok: true, payload: parsed };
}

/** The upstream headers: identity comes only from the signed assignment. */
export function caseUpstreamHeaders(
  incoming: Headers,
  payer: CaseInferencePayer
): Record<string, string> {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...payer.headers };
  incoming.forEach((value, name) => {
    const lower = name.toLowerCase();
    // The capability, the invocation, cookies and any caller identity must never reach the
    // gateway; the assignment headers above are the only identity this attempt carries.
    if (
      lower === 'authorization' ||
      lower === BENCHMARK_CASE_HEADER ||
      lower === BENCHMARK_ASSIGNMENT_HEADER ||
      lower === BENCHMARK_MODEL_REQUEST_ID_HEADER ||
      lower === 'cookie' ||
      lower === 'host' ||
      lower === 'content-length' ||
      lower === 'content-type' ||
      lower === 'traceparent' ||
      lower === 'tracestate' ||
      lower.startsWith('x-kilo-') ||
      lower.startsWith('x-forwarded-')
    )
      return;
    headers[lower] = value;
  });
  const explicit = incoming.has('traceparent') || incoming.has('tracestate');
  const context = explicit ? parseTraceContext(incoming) : currentTraceContext();
  for (const [name, value] of Object.entries(traceHeaders(context))) headers[name] = value;
  return headers;
}

function refusalReason(body: unknown): string | null {
  if (typeof body !== 'object' || body === null || !('error' in body)) return null;
  const error = body.error;
  if (typeof error !== 'object' || error === null || !('reason' in error)) return null;
  const reason = error.reason;
  return typeof reason === 'string' && reason.length > 0 ? reason : null;
}

function unclassifiedRefusal(status: number): Response {
  return stopResponse(
    'infra_unavailable',
    failure('admission_unknown', 'The gateway refused this case without a classifiable reason.'),
    status >= 400 ? status : 503
  );
}

/**
 * A streaming reply that stays complete for the native writer.
 *
 * Returning `upstream.body` directly is not enough: when the runner disconnects, cancelling
 * the returned body propagates back into the provider stream and truncates the text the usage
 * writer parses. This adapter forwards chunks as they arrive (no buffering) and, on
 * cancellation only, keeps reading the upstream stream to completion in the background so
 * `countAndStoreUsage` sees the whole body and commits the usage row. It never drains a
 * request the gateway refused (there is no usage to record) and never starts anything new.
 */
export function admittedReplyStream(
  upstreamBody: ReadableStream<Uint8Array>,
  waitUntil?: (promise: Promise<unknown>) => void
): ReadableStream<Uint8Array> {
  const reader = upstreamBody.getReader();
  let draining = false;
  const drainToEnd = async () => {
    if (draining) return;
    draining = true;
    let drained = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        // Discard, but count: the drain is bounded so a runaway provider cannot keep a
        // waitUntil task alive forever once the runner is gone.
        drained += next.value.byteLength;
        if (drained > ADMITTED_DRAIN_MAX_BYTES) {
          await reader.cancel().catch(() => {});
          return;
        }
      }
    } catch {
      // A provider that tears the stream still has whatever it already sent.
    }
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) {
          controller.close();
          return;
        }
        controller.enqueue(next.value);
      } catch (error) {
        controller.error(error);
      }
    },
    cancel() {
      const task = drainToEnd();
      if (waitUntil) waitUntil(task);
      else void task;
    },
  });
}

/**
 * Forward one authenticated case request and stream the gateway reply straight back. The
 * caller's abort signal is intentionally not forwarded: after dispatch the provider may
 * already have yielded usage that the native writer must record.
 */
export async function forwardCaseInference(
  deps: Pick<CaseInferenceDeps, 'gatewayBaseUrl' | 'gatewayToken' | 'fetchImpl' | 'now'>,
  input: {
    api: BenchmarkInferenceApi;
    headers: Record<string, string>;
    deadline: number;
    signal: AbortSignal;
  } & ({ body: string; envelopeBody?: undefined } | { envelopeBody: string; body?: undefined })
): Promise<Response> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const budget = input.deadline - (deps.now?.() ?? Date.now());
  input.signal.throwIfAborted();
  if (budget <= 0) throw new Error('benchmark dispatch deadline expired');
  const serviceToken = deps.gatewayToken
    ? await withTimeout(
        deps.gatewayToken(input.signal),
        budget,
        'benchmark gateway token deadline expired'
      )
    : undefined;
  if (serviceToken === null) throw new Error('benchmark gateway service token is unavailable');
  const body =
    input.envelopeBody !== undefined
      ? input.envelopeBody
      : JSON.stringify({ api: input.api, request: JSON.parse(input.body) as unknown });
  input.signal.throwIfAborted();
  if ((deps.now?.() ?? Date.now()) >= input.deadline) {
    throw new Error('benchmark dispatch deadline expired');
  }
  let upstreamUrl: string;
  if (serviceToken === undefined) {
    upstreamUrl = `${deps.gatewayBaseUrl.replace(/\/+$/, '')}${CASE_INFERENCE_GATEWAY_PATH}`;
  } else {
    if (GATEWAY_STS_CASE_INFERENCE_URL === null) {
      throw new Error('production gateway origin is unavailable');
    }
    upstreamUrl = GATEWAY_STS_CASE_INFERENCE_URL;
  }
  const upstream = await fetchImpl(upstreamUrl, {
    method: 'POST',
    headers:
      serviceToken === undefined
        ? input.headers
        : { ...input.headers, authorization: `Bearer ${serviceToken}` },
    body,
    redirect: 'manual',
  });
  const headers: Record<string, string> = {
    'content-type': upstream.headers.get('content-type') ?? 'application/json',
  };
  for (const name of BENCHMARK_ADMISSION_HEADERS) {
    const value = upstream.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  const cacheControl = upstream.headers.get('cache-control');
  if (cacheControl !== null) headers['cache-control'] = cacheControl;
  return new Response(upstream.body, { status: upstream.status, headers });
}

/**
 * One case inference request, end to end. Exported so tests drive it without Hono.
 */
export async function handleCaseInference(
  deps: CaseInferenceDeps,
  input: { api: BenchmarkInferenceApi; request: Request; db: D1Database }
): Promise<Response> {
  // None of the route's own pre-admission refusals is model output, so each carries a stop:
  // an unmarked reply is graded as a zero, which would blame a model for a case that never
  // ran. Only an `admitted` reply is a measurement.
  if (deps.capabilitySecrets.length === 0)
    return stopResponse(
      'infra_unavailable',
      failure('not_configured', 'Case inference is not configured.'),
      503
    );
  const invocation = await verifyCaseInferenceCapability(
    deps.capabilitySecrets,
    input.request.headers,
    deps.now?.() ?? Date.now()
  );
  if (!invocation)
    return stopResponse(
      'infra_unavailable',
      failure('unauthorized', 'Case capability is not valid.'),
      401
    );

  const caseKey = caseKeyFromInvocation(invocation);
  const requestedModelRequestId = input.request.headers.get(BENCHMARK_MODEL_REQUEST_ID_HEADER);
  const {
    run: caseRunRow,
    budget: initialBudget,
    payerSnapshot: initialPayerSnapshot,
  } = await readPaidCaseRunWithBudgetAndPayerSnapshot(input.db, {
    key: caseKey,
    generation: invocation.generation,
    runId: invocation.runId,
    excludeModelRequestId: requestedModelRequestId ?? '',
  });
  const live = liveCaseRunRow(caseRunRow, invocation);
  if (!live)
    return stopResponse(
      'not_live',
      failure('case_not_live', 'This case is no longer running.'),
      409
    );

  // End this exact running generation when a per-case cap is reached. The runner also
  // closes it on the trusted limit stop, so a lost answer cannot leave a running generation
  // behind; the exact run/token/generation fence makes both writes idempotent.
  const terminalizeLiveGeneration = async (reason: string): Promise<void> => {
    if (live.executor_token === null) return;
    try {
      await input.db.batch(
        terminalizeCaseGenerationStatements(input.db, {
          key: caseKey,
          generation: {
            runId: live.executor_run_id ?? invocation.runId,
            token: live.executor_token,
            generation: live.generation,
          },
          reason,
          transitionId: `case-limit:${invocation.runId}:${invocation.caseId}:${invocation.generation}`,
        })
      );
    } catch (error) {
      console.warn(
        JSON.stringify({
          event: 'benchmark_case_limit_terminalize_failed',
          caseId: invocation.caseId,
          error: formatError(error).error,
        })
      );
    }
  };
  const limitResponse = async (code: CaseInferenceCapCode, message: string): Promise<Response> => {
    await terminalizeLiveGeneration(message);
    return capResponse(code, message);
  };

  // The runner mints one id per logical model call and reuses it on every retry of the same
  // HTTP request, so a duplicated delivery cannot admit twice. Without it there is no
  // one-time admit, so the request is refused rather than given a fresh identity.
  const modelRequestId = requestedModelRequestId;
  if (!modelRequestId || !z.uuid().safeParse(modelRequestId).success)
    return jsonResponse(
      failure('missing_model_request_id', 'Case request is missing its model request id.'),
      400
    );

  const cancelled = () =>
    stopResponse(
      'cancelled',
      failure('cancelled', 'Case request was cancelled before admission.'),
      499
    );
  // A paused runner must not start a new call, and reading a body whose signal already
  // aborted rejects: treat both as "cancelled before admission", never as an upstream try.
  if (input.request.signal.aborted) return cancelled();
  let body: Awaited<ReturnType<typeof readRequestBody>>;
  try {
    body = await readRequestBody(input.request, invocation);
  } catch {
    return cancelled();
  }
  if (!body.ok) {
    if (body.stop === true) {
      await terminalizeLiveGeneration(body.response.error.message);
      return stopResponse('case_limit_exceeded', body.response, 400);
    }
    return jsonResponse(body.response, 400);
  }

  if (input.request.signal.aborted) return cancelled();

  const budgetCap = (
    budget: PaidCaseBudget,
    exhausted = paidCaseBudgetExhausted(budget)
  ): { code: CaseInferenceCapCode; message: string } | null => {
    if (budget.executedRequests >= CASE_INFERENCE_MAX_REQUESTS)
      return {
        code: 'case_request_limit_exceeded',
        message: 'This case generation exhausted its model request budget.',
      };
    if (exhausted)
      return {
        code: 'case_spend_limit_exceeded',
        message: 'This case generation exhausted its spend budget.',
      };
    return null;
  };
  const hardPreSelectionCap = budgetCap(
    initialBudget,
    paidCaseBudgetBookedExhausted(initialBudget)
  );
  if (hardPreSelectionCap)
    return limitResponse(hardPreSelectionCap.code, hardPreSelectionCap.message);

  if (!deps.resolvePayer)
    // No payer boundary means an unauthenticated inference call would bill nobody. Nothing
    // was selected or spent, so this is an infrastructure stop, never a money verdict.
    return stopResponse(
      'infra_unavailable',
      failure('gateway_jit_unavailable', 'Case inference billing is unavailable.'),
      503
    );
  // Try each payer the store offers until one is admitted. Only an authenticated,
  // pre-provider payment/identity refusal (or a stale assignment) moves to the next account:
  // a raw provider 402/403, a transport failure or an admission-unavailable answer stops here
  // because an upstream call may already have happened.
  const startTime = deps.now?.() ?? Date.now();
  const triedAssignments = new Set<string>();
  let envelopeBody: string | undefined;
  let initialLiveRun: PaidCaseRunRow | undefined = live;
  // Labelled so the refusal branches below can distinguish "next payer" from "retry this
  // same signed attempt after booking its prior receipt".
  payerLoop: for (;;) {
    if ((deps.now?.() ?? Date.now()) - startTime >= PAYER_ATTEMPT_DEADLINE_MS) {
      // Payers may remain untried: this is not "nobody can pay", so it must not read as one.
      return stopResponse(
        'infra_unavailable',
        failure('admission_unavailable', 'Payer selection did not finish in time; retry.'),
        503
      );
    }
    const selection = await deps.resolvePayer({
      invocation,
      api: input.api,
      modelRequestId,
      payerSnapshot: initialPayerSnapshot,
      ...(initialLiveRun ? { liveRun: initialLiveRun } : {}),
    });
    initialLiveRun = undefined;
    const noPayer = (message: string) =>
      stopResponse('no_payer', failure('no_payer', message), 402);
    if (!selection) {
      // Every candidate the store could offer was refused. The answer is our own canonical
      // verdict, never a replayed gateway body (which could carry a raw provider refusal):
      // a typed pre-provider money result the runner may pause on, not a gateway outage.
      return noPayer('No payer is available for this case.');
    }
    if ('refused' in selection) {
      if (
        selection.refused === 'case_request_limit_exceeded' ||
        selection.refused === 'case_spend_limit_exceeded'
      )
        return limitResponse(
          selection.refused,
          selection.refused === 'case_request_limit_exceeded'
            ? 'This case generation exhausted its model request budget.'
            : 'This case generation exhausted its spend budget.'
        );
      if (selection.refused === 'permanently_failed')
        // Terminal registry state for this exact pair: no payer is detached or charged and
        // other lanes keep running. Retrying cannot help until an operator re-admits the
        // model, so the answer is not retryable and is not a payment refusal.
        return stopResponse(
          'model_permanently_failed',
          failure(
            'permanently_failed',
            'This model is permanently failed and cannot be benchmarked.'
          ),
          409
        );
      // A selection this worker cannot sign for (e.g. an organization payer without a member)
      // is a pre-provider refusal, but the envelope carries a typed reason so the runner can
      // tell it from an infrastructure outage: only `no_payer` may pause as unfunded, and
      // this answer is neither an HTTP 502/503 nor a payment verdict.
      return noPayer('No payer is available for this case.');
    }
    const payer: CaseInferencePayer = selection;
    // A store that hands back the same assignment again means it has no other candidate:
    // stop rather than loop, and never call the same attempt twice.
    if (triedAssignments.has(payer.assignmentId))
      return noPayer('No other payer is available for this case.');
    triedAssignments.add(payer.assignmentId);

    // Book this exact payer's older native receipts BEFORE the gateway reads its balance, and
    // wait for this pool account's own outstanding permit to clear. One reconcile covers both,
    // bounded by this request's remaining budget and abort, and nothing is forwarded while it
    // runs. `pending` means the money state is unresolved: fail visibly without a provider call
    // rather than forwarding on a read we know is stale.
    const priorReceipt = await awaitPriorReceiptBooking(
      deps,
      input.db,
      modelRequestId,
      payer,
      startTime + PAYER_ATTEMPT_DEADLINE_MS,
      input.request.signal,
      { key: caseKey, generation: invocation.generation }
    );
    // Re-checked here too: the wait can consume the whole budget or the caller can disconnect
    // while it runs, and neither may end in a forward.
    if (input.request.signal.aborted) return cancelled();
    if ((deps.now?.() ?? Date.now()) - startTime >= PAYER_ATTEMPT_DEADLINE_MS)
      return stopResponse(
        'infra_unavailable',
        failure('admission_unavailable', 'Payer selection did not finish in time; retry.'),
        503
      );
    // Prior receipts booked by the wait above may have pushed this generation to its spend
    // ceiling; the same batch that checked the outstanding permit read it.
    if (priorReceipt.budget) {
      const postReceiptCap = budgetCap(priorReceipt.budget);
      if (postReceiptCap) return limitResponse(postReceiptCap.code, postReceiptCap.message);
    }
    if (priorReceipt.status === 'pending')
      // Still outstanding at the deadline. Keep the money state pending: not a funding verdict,
      // nothing detached, nothing graded, and no provider call opened for this attempt.
      return stopResponse(
        'infra_unavailable',
        failure(
          'receipt_unconfirmed',
          'An earlier admitted call for this case is still awaiting its native receipt.'
        ),
        409
      );

    {
      let response: Response;
      try {
        if (envelopeBody === undefined) {
          envelopeBody = JSON.stringify({ api: input.api, request: body.payload });
        }
        response = await forwardCaseInference(deps, {
          api: input.api,
          envelopeBody,
          headers: caseUpstreamHeaders(input.request.headers, payer),
          deadline: startTime + PAYER_ATTEMPT_DEADLINE_MS,
          signal: input.request.signal,
        });
      } catch (error) {
        console.error(
          JSON.stringify({
            event: 'benchmark_case_inference_failed',
            caseId: invocation.caseId,
            error: formatError(error).error,
          })
        );
        // The gateway call itself did not complete, so admission is unknown: no provider call is
        // proven either way and nothing here is model output. A trusted non-model stop lets the
        // runner refuse to grade it; whether this generation may be requeued is decided by the
        // exact D1 admit/attempt guard downstream, never by this status or any CLI cost.
        return stopResponse(
          'infra_unavailable',
          failure('upstream_error', 'Case upstream is unavailable.'),
          502
        );
      }

      // Admission is affirmative, never inferred from the absence of a refusal. A reply that
      // never reached the admit callback — a misconfigured callback URL, a route 500, a proxy
      // error — carries no admission header at all, and treating that as admitted is what let a
      // pre-provider 503 grade a zero and readify a profile. Only an explicit `admitted` is a
      // provider call this route may stream.
      const admission = response.headers.get(BENCHMARK_ADMISSION_HEADER);
      if (admission === 'admitted') {
        if (response.body === null) return response;
        // `Response.body` is `ReadableStream<any>` in the DOM lib; this route only ever forwards
        // the gateway's byte stream, which is what `admittedReplyStream` reads.
        const providerBody = response.body as ReadableStream<Uint8Array>;
        return new Response(admittedReplyStream(providerBody, deps.waitUntil), {
          status: response.status,
          headers: response.headers,
        });
      }

      // Not admitted. A reply with no admission fact is not a refusal this route can classify:
      // no provider call is proven either way, so it must not be graded and must not be retried
      // automatically as a fresh paid attempt.
      if (admission !== 'refused')
        return stopResponse(
          'infra_unavailable',
          failure(
            'admission_unknown',
            'The gateway answered without an admission fact; this case was not measured.'
          ),
          response.status >= 400 ? response.status : 503
        );

      const refusalBody: unknown = await response.json().catch(() => null);
      if (response.status === 500) {
        if (!BenchmarkCaseInferenceMisconfiguredSchema.safeParse(refusalBody).success) {
          return unclassifiedRefusal(500);
        }
        return stopResponse(
          'server_misconfigured',
          failure('server_misconfigured', 'The benchmark Gateway receiver is misconfigured.'),
          500
        );
      }
      const refusal = refusalReason(refusalBody);
      const disposition = refusalDisposition(refusal);
      switch (disposition) {
        case 'outstanding_receipt':
          // The gateway still sees this payer's earlier permit as unbooked. Keep the money
          // state pending — no detach, no grade, no funding pause — and let the caller retry.
          return stopResponse(
            'infra_unavailable',
            failure(
              'receipt_unconfirmed',
              'An earlier admitted call for this case is still awaiting its native receipt.'
            ),
            409
          );
        case 'legacy_receipt':
          // An earlier attempt's receipt has not landed: infrastructure, not a money verdict.
          // Never grade or replay; the D1 admit/attempt guard decides whether requeue is safe.
          return stopResponse(
            'infra_unavailable',
            failure(
              'receipt_unconfirmed',
              'Native usage for an earlier attempt is not confirmed yet.'
            ),
            409
          );
        case 'rotate':
        case 'rotate_detach': {
          // Only a real payment/identity failure retires the account and may yield no_payer;
          // superseded or platform-joined selections rotate without marking the account bad.
          if (
            disposition === 'rotate_detach' &&
            refusal !== null &&
            !(await deps.refusePayer?.({ payer, invocation, reason: refusal }))
          )
            return stopResponse(
              'no_payer',
              failure('no_payer', 'No other payer can fund this case.'),
              402
            );
          continue payerLoop;
        }
        case 'permanently_failed':
          return stopResponse(
            'model_permanently_failed',
            failure(
              'permanently_failed',
              'This model is permanently failed and cannot be benchmarked.'
            ),
            409
          );
        case 'not_live':
          return stopResponse(
            'not_live',
            failure('case_not_live', 'This case is no longer running its admitted generation.'),
            409
          );
        case 'assignment_invalid':
          return stopResponse(
            'infra_unavailable',
            failure(
              'assignment_invalid',
              'This Worker signed an assignment the gateway rejected; check the signing secret and envelope.'
            ),
            503
          );
        case 'admission_unavailable':
          return stopResponse(
            'infra_unavailable',
            failure('admission_unavailable', 'The gateway could not confirm admission; retry.'),
            503
          );
        case 'pre_upstream_refused': {
          // Only a confirmed exhausted case budget is terminal; otherwise preserve ambiguity.
          const budget = await readPaidCaseBudget(input.db, {
            key: caseKey,
            generation: invocation.generation,
            excludeModelRequestId: modelRequestId,
          });
          if (paidCaseBudgetExhausted(budget))
            return limitResponse(
              'case_budget_exceeded',
              'This case generation exhausted its model request or spend budget.'
            );
          return unclassifiedRefusal(response.status);
        }
        case 'unclassified':
          // Never forward or replay an unclassified gateway refusal body.
          return unclassifiedRefusal(response.status);
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Production wiring: store-selected payer, signed assignment, admission callback.
// ---------------------------------------------------------------------------------------------

async function assignmentHeaders(
  assignment: BenchmarkGatewayAssignment,
  legacySecret: string | undefined
): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    [BENCHMARK_ASSIGNMENT_HEADER]: bytesToBase64url(
      new TextEncoder().encode(JSON.stringify(assignment))
    ),
  };
  if (legacySecret) {
    const token = await deriveCallbackToken({
      secret: legacySecret,
      scope: BENCHMARK_GATEWAY_ASSIGNMENT_SCOPE,
      resourceParts: benchmarkGatewayAssignmentParts(assignment),
    });
    headers.authorization = `Bearer ${token}`;
  }
  return headers;
}

export type CaseInferenceBindings = {
  BENCH_DB: D1Database;
  KILO_WEB_API_BASE_URL: string;
  STS?: NonNullable<Env['STS']>;
  STS_ENVIRONMENT?: string;
} & WebInternalAuthEnv &
  StsBrokerEnv;

function batchRow<T>(results: D1Result<unknown>[] | undefined, index: number): T | null {
  const row = results?.[index]?.results?.[0];
  return row ? (row as unknown as T) : null;
}

function poolProjectFromPlan(plan: string | null | undefined): string | null {
  if (typeof plan !== 'string') return null;
  try {
    const parsed = PaidBenchmarkPlanSchema.safeParse(JSON.parse(plan));
    return parsed.success ? parsed.data.projectId : null;
  } catch {
    return null;
  }
}

function poolActorUserId(actorUserId: string | null | undefined): string | null {
  const actor = actorUserId?.trim() ?? '';
  return actor.length > 0 ? actor : null;
}

export async function createCaseInferenceDeps(
  env: CaseInferenceBindings,
  fetchImpl?: typeof fetch,
  ctx?: SecretsExecutionContext
): Promise<CaseInferenceDeps> {
  // Neither secret is required to build the route: a genuinely unconfigured capability must
  // answer the runner's marked `503 not_configured`, not an unmarked 500. The dedicated split
  // secret is the one capability verifier; the shared secret survives only as the non-production
  // legacy gateway arm's assignment signing key, which reads nothing in production's `sts` mode.
  const localGateway = env.STS_ENVIRONMENT !== 'production';
  const internalApiSecret = localGateway
    ? await readOptionalAutoRoutingBenchmarkSecret(env, 'INTERNAL_API_SECRET', ctx)
    : undefined;
  const splitCapabilitySecret = await readOptionalAutoRoutingBenchmarkSecret(
    env,
    'BENCHMARK_CASE_CAPABILITY_SECRET',
    ctx
  );
  // The legacy gateway arm signs its assignment with the shared secret. A blank or missing one
  // cannot sign, so payer selection stays off and the route answers its marked 503 before any
  // store selection; it must never reach `assignmentHeaders` with an unusable key. A Worker with
  // no capability key at all still reaches the route, which answers its marked `not_configured`.
  const legacySecret =
    internalApiSecret !== undefined && internalApiSecret.trim().length > 0
      ? internalApiSecret
      : undefined;
  // A blank value is an unconfigured key, never a signing key; the original bytes stay intact.
  const capabilitySecrets: readonly string[] =
    splitCapabilitySecret !== undefined && splitCapabilitySecret.trim().length > 0
      ? [splitCapabilitySecret]
      : [];
  const selectPayer: CaseInferencePayerResolver = async ({
    invocation,
    api,
    modelRequestId,
    liveRun,
    payerSnapshot,
  }) => {
    const key = caseKeyFromInvocation(invocation);
    if (liveRun) {
      if (
        liveRun.engine_identity !== key.engineIdentity ||
        liveRun.model !== key.model ||
        liveRun.variant !== key.variant ||
        liveRun.rep !== key.rep ||
        liveRun.case_id !== key.caseId ||
        liveRun.status !== 'running' ||
        liveRun.generation !== invocation.generation ||
        !liveRun.executor_run_id
      )
        return null;
    }
    let identity: PayerSelectionIdentityRow | null;
    if (payerSnapshot !== undefined) {
      // A supplied snapshot must belong to the exact signed invocation; a mismatched or
      // absent row is never a reason to fall back to another identity.
      if (
        !payerSnapshot ||
        payerSnapshot.runId !== invocation.runId ||
        payerSnapshot.generation !== invocation.generation ||
        payerSnapshot.engineIdentity !== key.engineIdentity ||
        payerSnapshot.model !== key.model ||
        payerSnapshot.variant !== key.variant ||
        payerSnapshot.rep !== key.rep ||
        payerSnapshot.caseId !== key.caseId ||
        (liveRun !== undefined && liveRun.executor_run_id !== invocation.runId)
      )
        return null;
      identity = {
        benchmark_user_id: payerSnapshot.benchmarkUserId,
        benchmark_org_id: payerSnapshot.benchmarkOrgId,
        router: payerSnapshot.router,
        repetitions: payerSnapshot.repetitions,
        veto_status: payerSnapshot.vetoStatus,
      };
    } else {
      identity = liveRun?.executor_run_id
        ? await env.BENCH_DB.prepare(
            `SELECT run.benchmark_user_id, run.benchmark_org_id, run.router, run.repetitions,
                profile.status AS veto_status
             FROM benchmark_runs AS run
             LEFT JOIN benchmark_profiles AS profile
               ON ${permanentProfileFailureMatchSql('profile', {
                 router: 'run.router',
                 model: '?',
                 variant: '?',
                 engineIdentity: '?',
               })}
             WHERE run.id = ?
             LIMIT 1`
          )
            .bind(key.model, key.variant, key.engineIdentity, liveRun.executor_run_id)
            .first<PayerSelectionIdentityRow>()
        : await env.BENCH_DB.prepare(
            `SELECT run.benchmark_user_id, run.benchmark_org_id, run.router, run.repetitions,
                profile.status AS veto_status
             FROM benchmark_case_runs AS case_run
             LEFT JOIN benchmark_runs AS run ON run.id = case_run.executor_run_id
             LEFT JOIN benchmark_profiles AS profile
               ON ${permanentProfileFailureMatchSql('profile', {
                 router: 'run.router',
                 model: '?',
                 variant: '?',
                 engineIdentity: '?',
               })}
             WHERE case_run.engine_identity = ? AND case_run.model = ? AND case_run.variant = ?
               AND case_run.rep = ? AND case_run.case_id = ?
               AND case_run.status = 'running' AND case_run.generation = ?
               AND case_run.executor_run_id IS NOT NULL
             LIMIT 1`
          )
            .bind(
              key.model,
              key.variant,
              key.engineIdentity,
              key.engineIdentity,
              key.model,
              key.variant,
              key.rep,
              key.caseId,
              invocation.generation
            )
            .first<PayerSelectionIdentityRow>();
    }
    if (
      !identity ||
      !identity.benchmark_user_id ||
      identity.router === null ||
      identity.repetitions === null
    )
      return null;
    // A pair the registry already diagnosed as terminally failed can never be admitted: no
    // selection, no detach of a solvent payer, no billing-failure count. Only this pair is
    // affected; other lanes of the same case continue.
    if (identity.veto_status !== null) return refused('permanently_failed');
    const benchmarkUserId = identity.benchmark_user_id;
    const benchmarkOrgId = identity.benchmark_org_id;

    // Select first: only a `selecting` row may be signed, and selection is what copies the
    // winning pool request (or the platform latch) onto the row. Nothing is admitted here —
    // `/internal/case-admit` is the only consumer of an assignment.
    const assignmentId = crypto.randomUUID();
    const usageId = createUsageId();
    const selectionStatements = selectPaidModelRequestPayerStatements(env.BENCH_DB, {
      key,
      generation: invocation.generation,
      modelRequestId,
      assignmentId,
      api,
      executorUserId: benchmarkUserId,
      usageId,
      platformOrganizationId: benchmarkOrgId,
      // Reservations left by unbooked admitted requests are booked before a spend stop.
      ignoreAdmittedReservations: true,
      // The initial snapshot already carried the fresh veto; a rotation reuses request-local
      // identity and must still fence a terminal verdict that landed between payers.
      enforcePermanentFailure: payerSnapshot !== undefined && liveRun === undefined,
    });
    const selected = await env.BENCH_DB.batch([
      ...selectionStatements,
      env.BENCH_DB.prepare(
        `SELECT pool.actor_user_id, quote.plan
         FROM paid_model_requests AS model
         LEFT JOIN paid_benchmark_requests AS pool ON pool.id = model.pool_request_id
         LEFT JOIN paid_benchmark_quotes AS quote ON quote.id = pool.quote_id
         WHERE model.id = ? LIMIT 1`
      ).bind(modelRequestId),
      paidCaseSelectedPermitAndBudgetStatement(env.BENCH_DB, {
        modelRequestId,
        key,
        generation: invocation.generation,
      }),
    ]);
    const row = batchRow<PaidModelRequestRow>(selected, selectionStatements.length - 1);
    if (!row) return null;
    if (row.state === 'refused') {
      if (
        row.reason === 'case_request_limit_exceeded' ||
        row.reason === 'case_spend_limit_exceeded'
      )
        return refused(row.reason);
      if (row.reason === 'permanently_failed') return refused('permanently_failed');
      return null;
    }
    if (row.state !== 'selecting') return null;
    if (row.assignment_id !== assignmentId || row.usage_id !== usageId) return null;
    if (row.api !== api) return null;
    // The executor is the run's benchmark identity and the actor is the paying member; they
    // are different accounts for an owner pool, so never compare one to the other.
    if (row.executor_user_id !== null && row.executor_user_id !== benchmarkUserId) return null;

    const permitRow = batchRow<Record<string, unknown>>(selected, selectionStatements.length + 1);
    const permitBudget = paidCaseBudgetFromRow(permitRow);
    const permitCheck = {
      blocked: Number(permitRow?.blocked ?? 0) > 0 || permitBudget.reservedMicrodollars > 0,
      budget: permitBudget,
    };

    if (row.platform_covered === 1) {
      const platformOrgId = row.platform_organization_id ?? benchmarkOrgId;
      if (!platformOrgId || row.pool_request_id !== null) return null;
      // The guarded platform UPDATE is what stamps the project on a live selection.
      // Requiring it proves the case was still running when this batch committed; a row
      // carrying only the stale pre-body snapshot's latch must never be signed.
      if (row.project_id !== BENCHMARK_PLATFORM_PROJECT_ID) return null;
      const platformAssignment: BenchmarkGatewayAssignment = {
        ...invocation,
        api,
        modelRequestId,
        assignmentId,
        requestId: null,
        usageId,
        payer: null,
        actorUserId: benchmarkUserId,
        executorUserId: benchmarkUserId,
        platformOrganizationId: platformOrgId,
        projectId: BENCHMARK_PLATFORM_PROJECT_ID,
      };
      return {
        // A platform-covered call has no pool owner: Kilo pays. The two owner fields exist
        // only because this summary type is shared with pool payers, and the refusal path
        // that reads them is never reached for a platform selection.
        permitCheck,
        ownerType: 'user',
        ownerId: '',
        modelRequestId,
        assignmentId,
        usageId,
        requestId: null,
        executorUserId: benchmarkUserId,
        projectId: BENCHMARK_PLATFORM_PROJECT_ID,
        platformOrganizationId: platformOrgId,
        headers: await assignmentHeaders(platformAssignment, legacySecret),
      };
    }

    if (!row.pool_request_id || !row.owner_type || !row.owner_id) return null;
    if (row.platform_organization_id !== null) return null;
    const pool = batchRow<{ actor_user_id: string | null; plan: string | null }>(
      selected,
      selectionStatements.length
    );
    // The project must be the one frozen for exactly the request that pays this call, and
    // the store must have stamped that same value on the row the receipt will match.
    const poolProject = poolProjectFromPlan(pool?.plan);
    if (poolProject === null) return null;
    // The row must already carry exactly this project: the receipt gate compares the stored
    // column, so signing a project the row does not hold would book nothing and could report
    // a false receipt. A row without it is not signable — the store must stamp it on select.
    if (row.project_id === null) return refused('payer_unavailable');
    if (row.project_id !== poolProject) return refused('payer_unavailable');
    // The store stamped this row with the selected request's own project and executor; the
    // actor is that request's `actor_user_id` — the member whose allowance funds the call,
    // which for an organization payer is the funding member, never the benchmark executor.
    const actorUserId = poolActorUserId(pool?.actor_user_id);
    if (actorUserId === null) return null;
    // A personal payer must be its own actor; the store/contracts enforce the same rule.
    if (row.owner_type === 'user' && actorUserId !== row.owner_id)
      return refused('payer_unavailable');
    const assignment: BenchmarkGatewayAssignment = {
      ...invocation,
      api,
      modelRequestId,
      assignmentId,
      requestId: row.pool_request_id,
      usageId,
      payer: { type: row.owner_type, id: row.owner_id },
      actorUserId,
      executorUserId: benchmarkUserId,
      platformOrganizationId: null,
      projectId: poolProject,
    };
    return {
      permitCheck,
      ownerType: row.owner_type,
      ownerId: row.owner_id,
      modelRequestId,
      assignmentId,
      usageId,
      requestId: row.pool_request_id,
      executorUserId: benchmarkUserId,
      projectId: poolProject,
      platformOrganizationId: null,
      headers: await assignmentHeaders(assignment, legacySecret),
    };
  };

  // A pre-provider refusal retires the SELECTED attempt (never an admitted one) and makes
  // that account ineligible for this generation, so the same model request can select the
  // next candidate. The store's mutator no-ops on anything not still `selected`.
  const refusePayer: NonNullable<CaseInferenceDeps['refusePayer']> = async ({
    payer,
    invocation,
    reason,
  }) => {
    const results = await env.BENCH_DB.batch(
      refusePaidModelRequestStatements(env.BENCH_DB, {
        key: caseKeyFromInvocation(invocation),
        generation: invocation.generation,
        modelRequestId: payer.modelRequestId,
        assignmentId: payer.assignmentId,
        reason,
      })
    );
    return results.some(result => Number(result.meta.changes ?? 0) > 0);
  };

  // Before the gateway reads a payer's balance, book whatever native usage that payer has
  // already committed. Only `recorded` receipts book; a pending one stays pending, so a debit
  // the gateway has not seen yet cannot be shadowed by a stale green read.
  const reconcilePayer: NonNullable<CaseInferenceDeps['reconcilePayer']> = async (
    payer,
    options = {}
  ) => {
    if (payer.platformOrganizationId !== null) {
      // A platform-covered row has no pool owner; reconcile its generation's own unbooked
      // admitted requests so the spend cap sees the receipts that already committed.
      const caseKey = options.key;
      const generation = options.generation;
      if (caseKey === undefined || generation === undefined) return;
      try {
        const rows = await env.BENCH_DB.prepare(
          `SELECT id FROM paid_model_requests
          WHERE engine_identity = ? AND model = ? AND variant = ? AND rep = ? AND case_id = ?
            AND generation = ? AND state = 'admitted'
            AND assignment_id IS NOT NULL AND usage_id IS NOT NULL
            AND id <> ?
          ORDER BY updated_at, id LIMIT 5`
        )
          .bind(
            caseKey.engineIdentity,
            caseKey.model,
            caseKey.variant,
            caseKey.rep,
            caseKey.caseId,
            generation,
            options.excludeModelRequestId ?? ''
          )
          .all<{ id: string }>();
        if (rows.results.length === 0) return;
        await reconcilePaidUsageReceipts(env, {
          limit: rows.results.length,
          fetchImpl,
          modelRequestIds: rows.results.map(row => row.id),
          // Admission attempts one immediate bounded reread before any delayed retry.
          pollDelaysMs: PAID_RECEIPT_ADMISSION_POLL_DELAYS_MS,
          signal: options.signal,
          deadline: options.deadline,
          ctx,
        });
      } catch (error) {
        console.warn(
          JSON.stringify({
            event: 'benchmark_case_payer_reconcile_failed',
            error: formatError(error).error,
          })
        );
      }
      return;
    }
    if (payer.ownerId.length === 0) return;
    // The platform path bills the run's organization, not a pool owner, and has its own
    // coverage latch; a pool call reconciles the exact owner it will be charged against.
    await reconcilePaidPayerReceipts(env, {
      ownerType: payer.ownerType,
      ownerId: payer.ownerId,
      fetchImpl,
      // The caller's abort and remaining budget bound the native receipt read, so a slow
      // read cannot outlive the request that asked for it.
      signal: options.signal,
      deadline: options.deadline,
      ctx,
    }).catch((error: unknown) => {
      console.warn(
        JSON.stringify({
          event: 'benchmark_case_payer_reconcile_failed',
          error: formatError(error).error,
        })
      );
    });
  };

  return {
    capabilitySecrets,
    gatewayBaseUrl: env.KILO_WEB_API_BASE_URL,
    ...(localGateway
      ? {}
      : {
          gatewayToken: async signal => {
            const read = await readStsToken(env.STS, STS_AI_GATEWAY_BENCHMARK_CASE_INFERENCE, ctx, {
              signal,
              brokerProof: stsBrokerProof(env),
            });
            return read.kind === 'token' ? read.token : null;
          },
        }),
    ...(localGateway && legacySecret === undefined ? {} : { resolvePayer: selectPayer }),
    refusePayer,
    reconcilePayer,
    fetchImpl,
  };
}

/**
 * Whether this pool account already holds an *outstanding* permit, anywhere, plus the case
 * generation's consumed budget, in one D1 round trip.
 *
 * The outstanding check mirrors `noOutstanding` in `paid-case-store.ts` exactly — the
 * authoritative guard that decides the admission — rather than approximating it. That guard is
 * the pool account's own row set, not a per-case one: `state = 'admitted'`,
 * `platform_covered = 0`, same `(owner_type, owner_id)`, a different model request. It is
 * deliberately NOT scoped to a case or generation, because a second admitted permit for the
 * same account would let the gateway fund two provider calls against one balance wherever the
 * first one was spent.
 *
 * Two consequences fall out of mirroring it rather than inventing a predicate:
 * - a platform-covered prior permit never blocks (the guard skips it), so Kilo-paid multi-call
 *   work is untouched and platform callers must not wait;
 * - "outstanding" means still `admitted`. Booking the native receipt moves the row to
 *   `completed`, so no usage subquery is needed — and adding one would disagree with the guard
 *   it is meant to predict.
 *
 * The leading `state = 'admitted'` is what `IX_paid_model_requests_state` serves, so this reuses
 * the same indexed access as the guard instead of introducing a second scan.
 */
async function poolPermitAndCaseBudget(
  db: D1Database,
  payer: CaseInferencePayer,
  modelRequestId: string,
  budgetInput: { key: PaidCaseKey; generation: number; excludeModelRequestId: string }
): Promise<{ blocked: boolean; budget: PaidCaseBudget }> {
  const row = await paidCasePermitAndBudgetStatement(db, {
    ownerType: payer.ownerType,
    ownerId: payer.ownerId,
    modelRequestId,
    key: budgetInput.key,
    generation: budgetInput.generation,
    excludeModelRequestId: budgetInput.excludeModelRequestId,
  }).first<Record<string, unknown>>();
  const budget = paidCaseBudgetFromRow(row);
  return {
    blocked: Number(row?.blocked ?? 0) > 0 || budget.reservedMicrodollars > 0,
    budget,
  };
}

type PriorReceiptBooking = {
  status: 'clear' | 'pending';
  budget: PaidCaseBudget | null;
};

/**
 * Wait, inside this request's own bounded budget, for this pool account's outstanding permit
 * (and any admitted-but-unbooked request of this generation) to book.
 *
 * Back-to-back paid calls are ordinary, so hitting the store's pool-account rule is not a payer
 * failure — but it is also not permission to forward on a read we know is stale. This books the
 * known receipt (via the same reconciler the cron uses) and re-checks, up to a short deadline
 * and while the caller is still connected. Nothing is forwarded while it runs, so waiting
 * cannot open a provider call.
 *
 * The abort and budget checks run **first on every iteration**, including the one right after a
 * reconcile that may itself have taken longer than the budget: a receipt that lands during a
 * wait after the caller left is still not permission to forward. A platform-covered payer
 * still waits for its own generation's unbooked receipts, because that spend counts against the
 * same per-case cap.
 *
 * `clear` means the caller may forward. `pending` means it must not: the money state stays
 * pending. The returned budget is the same-round-trip read taken with the outstanding check,
 * so the caller can enforce the spend cap after receipts book without a second serial query.
 */
async function awaitPriorReceiptBooking(
  deps: CaseInferenceDeps,
  db: D1Database,
  modelRequestId: string,
  payer: CaseInferencePayer,
  requestDeadline: number,
  signal: AbortSignal | undefined,
  budgetInput: { key: PaidCaseKey; generation: number }
): Promise<PriorReceiptBooking> {
  const now = () => deps.now?.() ?? Date.now();
  const check = () =>
    poolPermitAndCaseBudget(db, payer, modelRequestId, {
      ...budgetInput,
      excludeModelRequestId: modelRequestId,
    });
  // A platform-covered call bills the run's organization through the coverage latch, which the
  // pool-account guard skips entirely. It still checks the generation's own budget in one round
  // trip so an unbooked platform receipt is accounted for before forwarding.
  if (payer.platformOrganizationId !== null) {
    const initial = payer.permitCheck ?? (await check());
    if (!initial.blocked) return { status: 'clear', budget: initial.budget };
    const platformBudgetMs = Math.min(PRIOR_RECEIPT_WAIT_MS, requestDeadline - now());
    if (platformBudgetMs <= 0) return { status: 'pending', budget: initial.budget };
    await deps.reconcilePayer?.(payer, {
      signal,
      deadline: now() + platformBudgetMs,
      key: budgetInput.key,
      generation: budgetInput.generation,
      excludeModelRequestId: modelRequestId,
    });
    if (signal?.aborted === true || now() >= requestDeadline)
      return { status: 'pending', budget: null };
    const outcome = await check();
    return { status: outcome.blocked ? 'pending' : 'clear', budget: outcome.budget };
  }
  // The common path has no outstanding permit and no unbooked reservation; its budget read
  // already proves dispatch is unblocked, so skip the receipt reconcile entirely. A blocked
  // permit or reservation still gets the bounded reconcile and a post-reconcile check, which
  // is also what gives a reservation-based cap its chance to book before being treated as
  // final.
  const initial = payer.permitCheck ?? (await check());
  if (!initial.blocked) return { status: 'clear', budget: initial.budget };
  const budgetMs = Math.min(PRIOR_RECEIPT_WAIT_MS, requestDeadline - now());
  if (budgetMs <= 0) return { status: 'pending', budget: initial.budget };
  // Exactly one reconcile per request: the helper polls internally, so calling it in a loop
  // here would poll twice. Its awaits are bounded by the same deadline and abort.
  await deps.reconcilePayer?.(payer, {
    signal,
    deadline: now() + budgetMs,
    key: budgetInput.key,
    generation: budgetInput.generation,
    excludeModelRequestId: modelRequestId,
  });
  // Re-checked before accepting the answer, so a receipt that lands after the caller left or
  // after the budget ran out cannot authorize a forward.
  if (signal?.aborted === true || now() >= requestDeadline)
    return { status: 'pending', budget: null };
  const outcome = await check();
  return { status: outcome.blocked ? 'pending' : 'clear', budget: outcome.budget };
}

/**
 * Why this selection was superseded rather than duplicated, or null.
 *
 * `platform_joined`: Kilo latched coverage for this generation, so a signed *user* attempt
 * must never run; the same model request continues as a platform call.
 * `payer_changed`: the store replaced the selection with a newer assignment for the same
 * model request (a rotation), so this signed attempt is simply old.
 * Both are trusted, pre-provider, and must retire the attempt without marking the account
 * failed — only a real payment refusal does that.
 */
function supersededSelectionReason(
  stored: PaidModelRequestRow,
  run: PaidCaseRunRow,
  assignment: BenchmarkGatewayAssignment
): 'platform_joined' | 'payer_changed' | null {
  if (stored.state !== 'selecting') return null;
  if (stored.assignment_id !== null && stored.assignment_id !== assignment.assignmentId)
    return 'payer_changed';
  return assignment.payer !== null && run.platform_covered === 1 ? 'platform_joined' : null;
}

function storedCaseKey(
  stored: PaidModelRequestRow,
  assignment: BenchmarkGatewayAssignment
): PaidCaseKey | null {
  if (
    stored.engine_identity !== assignment.engineIdentity ||
    stored.model !== assignment.model ||
    stored.variant !== assignment.variant ||
    stored.rep !== assignment.repetition ||
    stored.case_id !== assignment.caseId ||
    stored.generation !== assignment.generation
  )
    return null;
  return {
    engineIdentity: stored.engine_identity,
    model: stored.model,
    variant: stored.variant,
    rep: stored.rep,
    caseId: stored.case_id,
  };
}

/** Consumes the authenticated gateway's exact assignment before a provider call may start. */
async function handleCaseAdmit(env: CaseInferenceBindings, body: unknown): Promise<Response> {
  const parsed = BenchmarkCaseAdmitRequestSchema.safeParse(body);
  if (!parsed.success)
    return jsonResponse({ error: { code: 'invalid_admit', message: 'Invalid admission.' } }, 400);
  const assignment = parsed.data.assignment;
  const attemptSuperseded = () =>
    jsonResponse({ decision: 'refuse', reason: 'attempt_superseded', retryable: false }, 409);
  const caseKeyPredicate = `engine_identity = ? AND model = ? AND variant = ? AND rep = ? AND case_id = ?`;
  const caseKeyBindings = [
    assignment.engineIdentity,
    assignment.model,
    assignment.variant,
    assignment.repetition,
    assignment.caseId,
  ] as const;
  const initialStatements: D1PreparedStatement[] = [
    env.BENCH_DB.prepare(`SELECT * FROM paid_model_requests WHERE id = ?`).bind(
      assignment.modelRequestId
    ),
    env.BENCH_DB.prepare(`SELECT * FROM benchmark_case_runs WHERE ${caseKeyPredicate}`).bind(
      ...caseKeyBindings
    ),
    env.BENCH_DB.prepare(
      `SELECT benchmark_user_id, benchmark_org_id FROM benchmark_runs WHERE id = ?`
    ).bind(assignment.runId),
    env.BENCH_DB.prepare(
      `SELECT pool_request_id FROM paid_model_request_attempts
       WHERE model_request_id = ? AND assignment_id = ?`
    ).bind(assignment.modelRequestId, assignment.assignmentId),
  ];
  if (assignment.requestId !== null)
    initialStatements.push(
      env.BENCH_DB.prepare(
        `SELECT pool.actor_user_id, quote.plan
         FROM paid_benchmark_requests AS pool
         LEFT JOIN paid_benchmark_quotes AS quote ON quote.id = pool.quote_id
         WHERE pool.id = ? LIMIT 1`
      ).bind(assignment.requestId)
    );
  const initial = await env.BENCH_DB.batch(initialStatements);
  const stored = batchRow<PaidModelRequestRow>(initial, 0);
  if (!stored) return attemptSuperseded();
  const key = storedCaseKey(stored, assignment);
  if (!key) return attemptSuperseded();
  const run = batchRow<PaidCaseRunRow>(initial, 1);
  if (
    !run ||
    run.status !== 'running' ||
    run.generation !== stored.generation ||
    run.executor_run_id !== assignment.runId
  )
    return jsonResponse({ decision: 'refuse', reason: 'case_paused', retryable: false }, 409);
  // The signed actor, executor and project must each match their authoritative source: the
  // selected request's own actor (a human member for an organization pool), the run's
  // benchmark identity, and that request's frozen quote project. Validating only the owner
  // would let an attempt be re-signed with a different actor.
  let poolRequestId = stored.pool_request_id;
  if (stored.assignment_id !== assignment.assignmentId) {
    const prior = batchRow<{ pool_request_id: string }>(initial, 3);
    if (!prior) return attemptSuperseded();
    poolRequestId = prior.pool_request_id || null;
  }
  if (poolRequestId !== assignment.requestId) return attemptSuperseded();
  const runIdentity = batchRow<{
    benchmark_user_id: string | null;
    benchmark_org_id: string | null;
  }>(initial, 2);
  if (!runIdentity || !runIdentity.benchmark_user_id) return attemptSuperseded();
  let authoritative: {
    actorUserId: string;
    executorUserId: string;
    projectId: string;
    platformOrgId: string | null;
  };
  if (poolRequestId === null) {
    if (!runIdentity.benchmark_org_id) return attemptSuperseded();
    authoritative = {
      actorUserId: runIdentity.benchmark_user_id,
      executorUserId: runIdentity.benchmark_user_id,
      projectId: BENCHMARK_PLATFORM_PROJECT_ID,
      platformOrgId: runIdentity.benchmark_org_id,
    };
  } else {
    const pool = batchRow<{ actor_user_id: string | null; plan: string | null }>(initial, 4);
    const poolActor = poolActorUserId(pool?.actor_user_id);
    const poolProject = poolProjectFromPlan(pool?.plan);
    if (poolActor === null || poolProject === null) return attemptSuperseded();
    authoritative = {
      actorUserId: poolActor,
      executorUserId: runIdentity.benchmark_user_id,
      projectId: poolProject,
      platformOrgId: null,
    };
  }
  if (
    assignment.actorUserId !== authoritative.actorUserId ||
    assignment.executorUserId !== authoritative.executorUserId ||
    assignment.projectId !== authoritative.projectId ||
    assignment.platformOrganizationId !== authoritative.platformOrgId
  )
    return attemptSuperseded();
  const superseded = supersededSelectionReason(stored, run, assignment);
  if (superseded !== null)
    return jsonResponse({ decision: 'refuse', reason: superseded, retryable: true }, 409);

  // The remaining assignment fields must match this exact persisted selection.
  const sameSignedAttempt =
    stored.assignment_id === assignment.assignmentId &&
    stored.api === assignment.api &&
    stored.usage_id === assignment.usageId &&
    stored.project_id === assignment.projectId &&
    stored.platform_organization_id === assignment.platformOrganizationId &&
    stored.executor_user_id === assignment.executorUserId &&
    stored.pool_request_id === assignment.requestId &&
    (stored.platform_covered === 1 ? null : stored.owner_type) ===
      (assignment.payer?.type ?? null) &&
    (stored.platform_covered === 1 ? null : stored.owner_id) === (assignment.payer?.id ?? null);
  if (!sameSignedAttempt) return attemptSuperseded();
  // This exact attempt was already consumed (admitted, settled, refused or cancelled). A
  // redelivery of the same signed call is a duplicate, not a new permit, and never a
  // supersession: the signature named exactly this attempt, so no second provider call runs.
  if (stored.state !== 'selecting')
    return jsonResponse({ decision: 'refuse', reason: 'duplicate_attempt', retryable: false }, 409);
  const results = await env.BENCH_DB.batch(
    admitPaidModelRequestStatements(env.BENCH_DB, {
      key,
      generation: stored.generation,
      runId: run.executor_run_id,
      modelRequestId: assignment.modelRequestId,
      assignmentId: assignment.assignmentId,
      verified: stored,
    })
  );
  // Only the one-time `selecting → admitted` transition may admit a call. The store's typed
  // reader reports both the transition's own row count and its trailing row, so a duplicate
  // delivery — or an assignment that was never selected — changes 0 rows and is refused.
  // A row that merely exists must never authorize a second provider call.
  const { changed } = paidModelRequestAdmission(results);
  if (changed) return jsonResponse({ decision: 'admit' }, 200);

  // The transition wrote nothing. Distinguish a genuine duplicate from a trusted race that
  // this attempt may still win through the Worker:
  // - Kilo latched platform coverage for this generation after the user selection was
  //   signed: the platform pays, so the user attempt must not run and the account must not be
  //   marked failed. The Worker reselects the same model request as a platform call.
  // - the selection was replaced by a newer assignment: the same, through a fresh selection.
  const racedResults = await env.BENCH_DB.batch([
    env.BENCH_DB.prepare(`SELECT * FROM paid_model_requests WHERE id = ?`).bind(
      assignment.modelRequestId
    ),
    env.BENCH_DB.prepare(`SELECT * FROM benchmark_case_runs WHERE ${caseKeyPredicate}`).bind(
      ...caseKeyBindings
    ),
    env.BENCH_DB.prepare(
      `SELECT 1 AS blocked FROM paid_model_requests AS outstanding
       WHERE ${outstandingPermitPredicateSql('outstanding', '?', '?', '?')}
       LIMIT 1`
    ).bind(stored.owner_type, stored.owner_id, assignment.modelRequestId),
    paidCaseBudgetStatement(env.BENCH_DB, {
      key,
      generation: stored.generation,
      excludeModelRequestId: assignment.modelRequestId,
    }),
  ]);
  const racedRow = batchRow<PaidModelRequestRow>(racedResults, 0);
  if (!racedRow || !storedCaseKey(racedRow, assignment)) return attemptSuperseded();
  const racedRun = batchRow<PaidCaseRunRow>(racedResults, 1);
  if (
    !racedRun ||
    racedRun.status !== 'running' ||
    racedRun.generation !== racedRow.generation ||
    racedRun.executor_run_id !== run.executor_run_id
  )
    return jsonResponse({ decision: 'refuse', reason: 'case_paused', retryable: false }, 409);
  const raced = supersededSelectionReason(racedRow, racedRun, assignment);
  if (raced !== null)
    return jsonResponse({ decision: 'refuse', reason: raced, retryable: true }, 409);
  if (racedRow.assignment_id !== assignment.assignmentId) return attemptSuperseded();
  if (racedRow.state !== 'selecting')
    return jsonResponse({ decision: 'refuse', reason: 'duplicate_attempt', retryable: false }, 409);
  const racedBudgetRow = batchRow<{
    executed_requests?: number | null;
    spend_microdollars?: number | null;
    reserved_microdollars?: number | null;
  }>(racedResults, 3);
  const racedBudget = racedBudgetRow === null ? null : paidCaseBudgetFromRow(racedBudgetRow);
  if (racedBudget && paidCaseBudgetExhausted(racedBudget))
    return jsonResponse(
      { decision: 'refuse', reason: 'pre_upstream_refused', retryable: false },
      409
    );
  // The row is still `selecting` under this exact assignment and nothing superseded it, so a
  // store guard refused. Distinguish the one recoverable cause before answering generically.
  //
  // The authoritative guard is `noOutstanding`: this **pool account's** outstanding permit,
  // across cases and generations, with platform-covered rows exempt. If that is what refused,
  // the earlier permit — not the account — is why, and the caller waits for its receipt before
  // forwarding. Unbooked is all it proves: the native write may be in flight or genuinely
  // uncertain, so nothing about the balance is assumed. Nothing was dispatched for *this*
  // attempt either, so naming it precisely is safe.
  //
  // A platform-covered selection is skipped entirely: the guard bypasses it, so it can never be
  // the cause and Kilo-paid multi-call work must not be told to wait.
  //
  // Deliberately no reconcile-and-grant here: the gateway has already read this payer's
  // balance before calling us, so granting in place would authorize a provider call against a
  // read a debit may since have invalidated.
  //
  // Every other cause (detached pool, inactive request, no eligible candidate) stays the
  // generic retryable pre-provider answer, which carries no money verdict.
  const outstandingBlocked =
    stored.platform_covered === 0 &&
    stored.owner_type !== null &&
    stored.owner_id !== null &&
    stored.owner_id !== '' &&
    batchRow<{ blocked: number }>(racedResults, 2) !== null;
  if (outstandingBlocked)
    return jsonResponse(
      { decision: 'refuse', reason: 'outstanding_receipt', retryable: true },
      409
    );
  return jsonResponse(
    { decision: 'refuse', reason: 'admission_unavailable', retryable: true },
    409
  );
}

/**
 * The runner routes authenticate with their own case capability. The case-admit callback has
 * its own exact route guard before body parsing and the assignment/store checks.
 */
export function registerCaseInferenceRoutes(app: Hono<HonoEnv>): void {
  const handleInference = async (c: Context<HonoEnv>) => {
    const api = caseInferenceApiFromPath(new URL(c.req.url).pathname);
    if (!api) return jsonResponse(failure('not_found', 'Unknown case inference route.'), 404);
    const deps = await createCaseInferenceDeps(c.env, undefined, requestContext(c));
    // The real request context owns the drain: after the runner disconnects, Hono's
    // `waitUntil` keeps the provider stream finishing so the native usage row still commits.
    // `executionCtx` is absent only in direct unit calls, where the caller supplies its own.
    let executionCtx: Pick<ExecutionContext, 'waitUntil'> | undefined;
    try {
      executionCtx = c.executionCtx;
    } catch {
      executionCtx = undefined;
    }
    const waitUntil = executionCtx
      ? (promise: Promise<unknown>) => executionCtx?.waitUntil(promise)
      : undefined;
    return handleCaseInference(
      { ...deps, waitUntil },
      { api, request: c.req.raw, db: c.env.BENCH_DB }
    );
  };
  for (const api of BenchmarkInferenceApiSchema.options)
    app.post(`${BENCHMARK_CASE_INFERENCE_PATH}/${api}`, handleInference);
  app.on(
    GOVERNED_ROUTE_TABLE.caseAdmitPost.method,
    GOVERNED_ROUTE_TABLE.caseAdmitPost.path,
    authMiddleware,
    async c => handleCaseAdmit(c.env, await c.req.json().catch(() => null))
  );
}
