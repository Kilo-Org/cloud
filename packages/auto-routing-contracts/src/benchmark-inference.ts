import * as z from 'zod';
import {
  BENCHMARK_PLATFORM_PROJECT_ID,
  BenchmarkProjectIdSchema,
  parseBenchmarkProjectId,
} from './benchmark-project';

export const BENCHMARK_CASE_INFERENCE_PATH = '/case-inference';
export const BENCHMARK_CASE_CAPABILITY_SCOPE = 'auto-routing-benchmark:case-inference';

/**
 * The one validity policy for a signed benchmark case credential (assignment, case inference
 * capability, and case result claim). A credential is live for `BENCHMARK_CASE_TTL_MS` from its
 * signed start, tolerates `BENCHMARK_CASE_CLOCK_SKEW_MS` of future-dated sender clock, and its
 * encoded header is bounded by `BENCHMARK_CASE_MAX_ENCODED_LENGTH`.
 */
export const BENCHMARK_CASE_TTL_MS = 15 * 60_000;
export const BENCHMARK_CASE_CLOCK_SKEW_MS = 5_000;
export const BENCHMARK_CASE_MAX_ENCODED_LENGTH = 4096;
/** Purpose separation for the Worker→gateway assignment credential (never a user token). */
export const BENCHMARK_GATEWAY_ASSIGNMENT_SCOPE = 'auto-routing-benchmark:gateway-assignment';

export const BENCHMARK_ASSIGNMENT_HEADER = 'x-kilo-benchmark-assignment';
export const BENCHMARK_ADMISSION_HEADER = 'x-kilo-benchmark-admission';
export const BENCHMARK_USAGE_ID_HEADER = 'x-kilo-benchmark-usage-id';
export const BENCHMARK_MODEL_REQUEST_ID_HEADER = 'x-kilo-benchmark-model-request-id';
export const BENCHMARK_CASE_HEADER = 'x-kilo-benchmark-case';
export const BENCHMARK_CASE_RESULT_HEADER = 'x-kilo-benchmark-case-result';
export const BENCHMARK_CONTROL_TOKEN_HEADER = 'x-kilo-benchmark-control-token';
export const BENCHMARK_DELIVERY_STATE_HEADER = 'x-kilo-benchmark-delivery-state';
/** Fixed upper bounds shared by the Worker, gateway and plain-JS container proxy. */
export const BENCHMARK_CASE_INFERENCE_BODY_MAX_BYTES = 8 * 1024 * 1024;
export const BENCHMARK_CASE_RESULT_BODY_MAX_BYTES = 8 * 1024 * 1024;
export const BENCHMARK_PROBE_BODY_MAX_BYTES = 8 * 1024 * 1024;
export const BENCHMARK_PROBE_RESPONSE_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Whether the UTF-8 encoding of `value` exceeds `maxBytes`, stopping early instead of
 * allocating the encoded bytes. Unpaired surrogates count as the 3-byte replacement
 * character, matching `TextEncoder`.
 */
export function exceedsUtf8ByteLimit(value: string, maxBytes: number): boolean {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else bytes += 3;
    } else bytes += 3;
    if (bytes > maxBytes) return true;
  }
  return false;
}

export const BENCHMARK_CASE_INFERENCE_MAX_OUTPUT_TOKENS = 128_000;
/** Admission facts the gateway always returns. */
export const BENCHMARK_ADMISSION_HEADERS = [
  BENCHMARK_ADMISSION_HEADER,
  BENCHMARK_USAGE_ID_HEADER,
  BENCHMARK_MODEL_REQUEST_ID_HEADER,
] as const;

export const BENCHMARK_INFERENCE_APIS = ['chat/completions', 'messages', 'responses'] as const;
export const BenchmarkInferenceApiSchema = z.enum(BENCHMARK_INFERENCE_APIS);
export type BenchmarkInferenceApi = z.infer<typeof BenchmarkInferenceApiSchema>;

/**
 * Marks a reply the case-inference route originated as a terminal stop for the case. The
 * runner's proxy trusts it only when the reply is not an admitted upstream one, so a provider
 * that echoes the header can never pause a case. The reason travels here, never in body text:
 * the runner does not parse provider or error bodies for this.
 */
export const BENCHMARK_CASE_STOP_HEADER = 'x-kilo-benchmark-stop';

/**
 * The narrow stop union: every value means "end this case without a paid retry". `no_payer`
 * is the only money verdict, so a balance refusal is always distinguishable from a pause, a
 * cancel, a dead generation, an infrastructure outage and a permanent model failure.
 */
export const BENCHMARK_CASE_STOP_REASONS = [
  'paused',
  'no_payer',
  'cancelled',
  'not_live',
  // A per-case inference limit ended this generation: no grade, no unfunded pause, no
  // failure streak and no retry.
  'case_limit_exceeded',
  // The Worker could not verify its own billing or gateway infrastructure before any
  // provider call. Transient: no grade, no pause, no charge, no ledger clear; the lane is
  // re-admitted normally. `costUsd` stays truthful so a caller can tell whether this attempt
  // already billed.
  'infra_unavailable',
  // The Gateway refused before admission because its receiver is misconfigured. Do not retry.
  'server_misconfigured',
  // The exact model is permanently failed. Terminal for the pair without a new attempt or
  // another permanent-failure vote.
  'model_permanently_failed',
] as const;
export const BenchmarkCaseStopReasonSchema = z.enum(BENCHMARK_CASE_STOP_REASONS);
export type BenchmarkCaseStopReason = z.infer<typeof BenchmarkCaseStopReasonSchema>;

export function isBenchmarkCaseStopReason(value: unknown): value is BenchmarkCaseStopReason {
  return BENCHMARK_CASE_STOP_REASONS.some(reason => reason === value);
}

/** Identity bounds shared by the signed invocation and result-claim credentials. */
export const BenchmarkCaseIdentitySchema = z.object({
  runId: z.string().min(1).max(256),
  model: z.string().min(1).max(200),
  variant: z.string().max(100),
  caseId: z.string().min(1).max(256),
  repetition: z.int().nonnegative(),
});

const { runId, model, variant, caseId, repetition, ...extraIdentityShape } =
  BenchmarkCaseIdentitySchema.shape;

export const BenchmarkCaseResultClaimSchema = z.object({
  // The encoded header preserves the original field order for stored claims.
  runId,
  model,
  variant,
  rep: repetition,
  caseId,
  ...extraIdentityShape,
  token: z.string().min(1).max(4096),
  attemptStartedAt: z.int().nonnegative(),
});
export type BenchmarkCaseResultClaim = z.infer<typeof BenchmarkCaseResultClaimSchema>;

export const BenchmarkCaseInvocationSchema = z.object({
  // The encoded header and capability parts preserve the original field order.
  engineIdentity: z.string().min(1).max(128),
  ...BenchmarkCaseIdentitySchema.shape,
  generation: z.int().positive(),
  startedAt: z.int().positive(),
});
export type BenchmarkCaseInvocation = z.infer<typeof BenchmarkCaseInvocationSchema>;

export function benchmarkCaseCapabilityParts(invocation: BenchmarkCaseInvocation): string[] {
  return [
    invocation.engineIdentity,
    invocation.runId,
    invocation.model,
    invocation.variant,
    invocation.caseId,
    String(invocation.repetition),
    String(invocation.generation),
    String(invocation.startedAt),
  ];
}

export const BENCHMARK_PAYER_TYPES = ['user', 'organization'] as const;
export const BenchmarkPayerTypeSchema = z.enum(BENCHMARK_PAYER_TYPES);
export type BenchmarkPayerType = z.infer<typeof BenchmarkPayerTypeSchema>;

/**
 * Who pays one model request. `null` is the platform covering it: the gateway then bills the
 * platform-supported benchmark identity and reports zero payer, never a user.
 */
export const BenchmarkPayerSchema = z.object({
  type: BenchmarkPayerTypeSchema,
  id: z.string().min(1).max(128),
});
export type BenchmarkPayer = z.infer<typeof BenchmarkPayerSchema>;

/**
 * One authenticated model request the Worker hands the gateway.
 *
 * - `modelRequestId` is the native call identity: one model call, so a duplicated delivery is
 *   the same call and cannot be admitted twice.
 * - `assignmentId` names the candidate attempt under that call; the Worker can refuse it and
 *   select another candidate for the same `modelRequestId`.
 * - `requestId` is the paid pool request (display/aggregation). It is null when the platform
 *   covers the call, which is why this is nullable rather than required.
 * - `usageId` is minted here and becomes `microdollar_usage.id` verbatim, so a replayed HTTP
 *   call cannot double-charge and a receipt is looked up by that one value.
 *
 * In production the Worker's scoped STS workload/service token authenticates this assignment to
 * the gateway; it is the only payer/identity source the gateway accepts for a case request.
 * {@link benchmarkGatewayAssignmentParts} HMAC signing with
 * {@link BENCHMARK_GATEWAY_ASSIGNMENT_SCOPE} is retained only for the legacy sender drain.
 */
export const BenchmarkGatewayAssignmentSchema = BenchmarkCaseInvocationSchema.extend({
  api: BenchmarkInferenceApiSchema,
  modelRequestId: z.uuid(),
  assignmentId: z.uuid(),
  /** The paid pool request; null only for a platform-covered call. */
  requestId: z.uuid().nullable(),
  usageId: z.uuid(),
  /** The payer account; null only for a platform-covered call. */
  payer: BenchmarkPayerSchema.nullable(),
  /**
   * The human member whose membership and allowance front this call: it equals the payer for
   * a personal payer, and for an organization payer it is the signed actor whose
   * `organization_memberships` row funds it (never a `billing_manager`, never the bot). For a
   * platform-covered call it is the platform benchmark identity from the run snapshot.
   */
  actorUserId: z.string().min(1).max(128),
  executorUserId: z.string().min(1).max(128),
  /**
   * The organization a platform-covered call bills, taken from the run snapshot. Required
   * exactly when `payer` is null: a platform call must debit the configured benchmark
   * organization, never the executor's personal balance.
   */
  platformOrganizationId: z.uuid().nullable(),
  /**
   * `Auto-routing benchmarks / platform` for a platform-covered call, else the canonical pool
   * id for exactly the signed payer's scope.
   */
  projectId: BenchmarkProjectIdSchema,
}).superRefine((assignment, ctx) => {
  const { payer, requestId } = assignment;
  if ((payer === null) !== (requestId === null)) {
    ctx.addIssue({
      code: 'custom',
      path: ['payer'],
      message: 'A payer and a paid request are both present, or both absent',
    });
    return;
  }
  if (payer === null) {
    if (assignment.projectId !== BENCHMARK_PLATFORM_PROJECT_ID) {
      ctx.addIssue({
        code: 'custom',
        path: ['projectId'],
        message: 'A platform-covered call must use the platform project',
      });
    }
    if (assignment.platformOrganizationId === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['platformOrganizationId'],
        message: 'A platform-covered call must name the organization it bills',
      });
    }
    return;
  }
  if (assignment.platformOrganizationId !== null) {
    ctx.addIssue({
      code: 'custom',
      path: ['platformOrganizationId'],
      message: 'Only a platform-covered call names a platform organization',
    });
  }
  if (payer.type === 'user' && payer.id !== assignment.actorUserId) {
    ctx.addIssue({
      code: 'custom',
      path: ['actorUserId'],
      message: 'A personal payer must be the signed actor',
    });
  }
  const project = parseBenchmarkProjectId(assignment.projectId);
  if (!project) {
    ctx.addIssue({
      code: 'custom',
      path: ['projectId'],
      message: 'A paid call must use its pool project id',
    });
    return;
  }
  const expectedScope = payer.type === 'user' ? 'user' : 'org';
  if (project.scope !== expectedScope) {
    ctx.addIssue({
      code: 'custom',
      path: ['projectId'],
      message: 'The pool project scope must match the payer type',
    });
  }
});
export type BenchmarkGatewayAssignment = z.infer<typeof BenchmarkGatewayAssignmentSchema>;

export function benchmarkGatewayAssignmentParts(assignment: BenchmarkGatewayAssignment): string[] {
  return [
    ...benchmarkCaseCapabilityParts(assignment),
    assignment.api,
    assignment.modelRequestId,
    assignment.assignmentId,
    assignment.requestId ?? '',
    assignment.usageId,
    assignment.payer ? `${assignment.payer.type}:${assignment.payer.id}` : 'platform',
    assignment.actorUserId,
    assignment.executorUserId,
    assignment.platformOrganizationId ?? '',
    assignment.projectId,
  ];
}

/** The Gateway rejects the request before reading credentials or attempting admission. */
export const BenchmarkCaseInferenceMisconfiguredSchema = z.object({
  error: z.object({
    code: z.literal('server_misconfigured'),
    reason: z.literal('server_misconfigured'),
    retryable: z.literal(false),
  }),
});
export type BenchmarkCaseInferenceMisconfigured = z.infer<
  typeof BenchmarkCaseInferenceMisconfiguredSchema
>;

/**
 * Why the gateway refused before any provider call, or why it could not admit. The gateway itself
 * decides `payment_refused` and `payer_unavailable` (authoritative balance/membership),
 * `pre_upstream_refused` (its pre-upstream guard), `assignment_invalid` (assignment
 * envelope/credential verification), and `admission_unavailable` when the admit callback is
 * unreachable or unusable. The Worker's admit callback supplies the remaining reasons, including
 * `payer_changed`, `platform_joined`, `case_paused`, `attempt_superseded`, `duplicate_attempt`,
 * `outstanding_receipt`, and callback-originated `admission_unavailable`.
 */
export const BenchmarkAdmissionRefusalReasonSchema = z.enum([
  /** The payer cannot spend and the model is not free; no provider call, no usage row. */
  'payment_refused',
  /** The signed payer identity does not resolve to a billable member; no provider call. */
  'payer_unavailable',
  /** The signed payer is no longer the selected candidate; trusted, no upstream call. */
  'payer_changed',
  /** The platform latched coverage for this generation; trusted, no upstream call. */
  'platform_joined',
  'case_paused',
  'generation_closed',
  'already_settled',
  'attempt_superseded',
  'no_funded_payer',
  /** No committed usage may exist for this model request and it may not be replayed. */
  'duplicate_attempt',
  /** A policy/guardrail/rate gate answered before the provider; no usage row, safe to pause. */
  'pre_upstream_refused',
  /**
   * The concrete pair is terminally failed in the benchmark registry (catalog-absent or its
   * proven failure budget): no future admission for this pair can succeed. Nothing was
   * dispatched; the failed pair/lane stops via `model_permanently_failed` without pausing the
   * case, and no payer is detached or charged. Other lanes of the same case keep running and
   * the stop is neither retryable nor a payment refusal.
   */
  'permanently_failed',
  /** The admission callback could not be reached: outcome uncertain, never reassign. */
  'admission_unavailable',
  /**
   * The assignment envelope itself is not authentic: missing, unsigned, malformed or expired.
   * Nothing was dispatched and this is not a statement about the payer's ability to pay, so the
   * Worker must never detach or charge the account — it stops the call and reports a bad
   * credential instead.
   */
  'assignment_invalid',
  /**
   * This exact attempt was not admitted because the same payer still has an *earlier* admitted
   * permit for this case whose native usage has not been booked yet. Nothing was dispatched for
   * this attempt and the account is not at fault, so the caller reconciles that prior receipt and
   * retries the same logical model request against a fresh credit read. Never a detach, never a
   * pause, and never a second permit for the earlier call.
   */
  'outstanding_receipt',
]);
export type BenchmarkAdmissionRefusalReason = z.infer<typeof BenchmarkAdmissionRefusalReasonSchema>;

/** The one decision the gateway needs before it may start a provider call. */
export const BenchmarkCaseAdmitRequestSchema = z.object({
  phase: z.literal('admit'),
  assignment: BenchmarkGatewayAssignmentSchema,
  usageId: z.uuid(),
});
export type BenchmarkCaseAdmitRequest = z.infer<typeof BenchmarkCaseAdmitRequestSchema>;

export const BenchmarkCaseAdmitResponseSchema = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('admit') }),
  z.object({
    decision: z.literal('refuse'),
    reason: BenchmarkAdmissionRefusalReasonSchema,
    retryable: z.boolean(),
  }),
]);
export type BenchmarkCaseAdmitResponse = z.infer<typeof BenchmarkCaseAdmitResponseSchema>;

export const BENCHMARK_CASE_ADMIT_PATH = '/internal/case-admit';
/** The pin the gateway adds to a *rebuilt* request, never read from an inbound caller. */
export const BENCHMARK_CASE_INFERENCE_GATEWAY_PATH = '/internal/benchmark/case-inference';
/** Full route through the web/gateway rewrite used by the Worker for case inference. */
export const BENCHMARK_CASE_INFERENCE_URL_PATH = `/api/gateway/v1${BENCHMARK_CASE_INFERENCE_GATEWAY_PATH}`;
/** Full internal route served by the AI Gateway app. */
export const BENCHMARK_CASE_INFERENCE_STS_PATH = `/api/v1${BENCHMARK_CASE_INFERENCE_GATEWAY_PATH}`;
export const BENCHMARK_CASE_RESULT_SCOPE = 'auto-routing-benchmark:case-result';

/** Environment variable that carries the derived proxy protocol into server.mjs. */
export const BENCHMARK_CASE_PROTOCOL_ENV = 'KILO_BENCHMARK_CASE_PROTOCOL';
export const BENCHMARK_CASE_PROTOCOL_VERSION = 1;

/**
 * Canonical container result-delivery timing. The retry schedule and per-attempt timeout are
 * injected into the container through the protocol snapshot; the delivery window derives from
 * them so the worker/DO wait and recycle windows can never fall behind the retry schedule.
 */
export const BENCHMARK_RESULT_DELIVERY_RETRY_DELAYS_MS = [
  1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 45_000, 60_000, 60_000,
] as const;
export const BENCHMARK_RESULT_DELIVERY_ATTEMPT_TIMEOUT_MS = 10_000;
export const BENCHMARK_RESULT_DELIVERY_HEADROOM_MS = 95_000;
export const BENCHMARK_CONTAINER_DELIVERY_WINDOW_MS =
  (BENCHMARK_RESULT_DELIVERY_RETRY_DELAYS_MS.length + 1) *
    BENCHMARK_RESULT_DELIVERY_ATTEMPT_TIMEOUT_MS +
  BENCHMARK_RESULT_DELIVERY_RETRY_DELAYS_MS.reduce((total, delay) => total + delay, 0) +
  BENCHMARK_RESULT_DELIVERY_HEADROOM_MS;

export type BenchmarkCaseProtocolConfig = {
  version: typeof BENCHMARK_CASE_PROTOCOL_VERSION;
  caseCapabilityTtlMs: number;
  inferencePath: string;
  bodyMaxBytes: number;
  probeBodyMaxBytes: number;
  probeResponseMaxBytes: number;
  resultDelivery: {
    retryDelaysMs: number[];
    attemptTimeoutMs: number;
  };
  headers: {
    admission: string;
    usageId: string;
    modelRequestId: string;
    case: string;
    caseResult: string;
    controlToken: string;
    deliveryState: string;
    stop: string;
  };
  stopReasons: readonly BenchmarkCaseStopReason[];
};

/**
 * The single proxy protocol snapshot the worker derives from the contracts and injects into
 * the plain-JS container image. Existing wire values are unchanged.
 */
export function benchmarkCaseProtocolConfig(): BenchmarkCaseProtocolConfig {
  return {
    version: BENCHMARK_CASE_PROTOCOL_VERSION,
    caseCapabilityTtlMs: BENCHMARK_CASE_TTL_MS,
    inferencePath: BENCHMARK_CASE_INFERENCE_PATH,
    bodyMaxBytes: BENCHMARK_CASE_INFERENCE_BODY_MAX_BYTES,
    probeBodyMaxBytes: BENCHMARK_PROBE_BODY_MAX_BYTES,
    probeResponseMaxBytes: BENCHMARK_PROBE_RESPONSE_MAX_BYTES,
    resultDelivery: {
      retryDelaysMs: [...BENCHMARK_RESULT_DELIVERY_RETRY_DELAYS_MS],
      attemptTimeoutMs: BENCHMARK_RESULT_DELIVERY_ATTEMPT_TIMEOUT_MS,
    },
    headers: {
      admission: BENCHMARK_ADMISSION_HEADER,
      usageId: BENCHMARK_USAGE_ID_HEADER,
      modelRequestId: BENCHMARK_MODEL_REQUEST_ID_HEADER,
      case: BENCHMARK_CASE_HEADER,
      caseResult: BENCHMARK_CASE_RESULT_HEADER,
      controlToken: BENCHMARK_CONTROL_TOKEN_HEADER,
      deliveryState: BENCHMARK_DELIVERY_STATE_HEADER,
      stop: BENCHMARK_CASE_STOP_HEADER,
    },
    stopReasons: [...BENCHMARK_CASE_STOP_REASONS],
  };
}

// ---------------------------------------------------------------------------------------------
// Native usage receipts: the authenticated read that turns a deferred usage id into an actual
// charge, so "receipt missing" is disclosed rather than mistaken for free.
// ---------------------------------------------------------------------------------------------

export const BENCHMARK_USAGE_RECEIPTS_PATH = '/api/internal/usage/receipts';

export const BenchmarkUsageReceiptRequestSchema = z.object({
  usageIds: z.array(z.uuid()).min(1).max(100),
});
export type BenchmarkUsageReceiptRequest = z.infer<typeof BenchmarkUsageReceiptRequestSchema>;

export const BenchmarkUsageReceiptSchema = z.object({
  usageId: z.uuid(),
  /** `recorded` means a committed `microdollar_usage` row exists; `pending` means it does not. */
  status: z.enum(['recorded', 'pending']),
  microdollars: z.int().nonnegative().nullable(),
  payerType: BenchmarkPayerTypeSchema.nullable(),
  payerId: z.string().nullable(),
  projectId: z.string().nullable(),
  /** The concrete model the case signed, so the Worker can associate the receipt to its row. */
  requestedModel: z.string().nullable(),
  /** The model the provider reported for the generation, when it reported one. */
  model: z.string().nullable(),
  createdAt: z.iso.datetime().nullable(),
});
export type BenchmarkUsageReceipt = z.infer<typeof BenchmarkUsageReceiptSchema>;

export const BenchmarkUsageReceiptResponseSchema = z.object({
  receipts: z.array(BenchmarkUsageReceiptSchema),
});
export type BenchmarkUsageReceiptResponse = z.infer<typeof BenchmarkUsageReceiptResponseSchema>;
