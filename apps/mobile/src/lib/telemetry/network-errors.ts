/* oxlint-disable max-lines -- cohesive network-error policy: reading the tRPC error, normalizing the URL, and building the fingerprint and event share one set of total helpers */
/**
 * Network-error reporting for the mobile app: one warning-level event per
 * fingerprint — the source, the failing endpoint and the outcome — per app
 * process, one breadcrumb for its first repeat, one breadcrumb for the first
 * expected answer per fingerprint per process
 * ({@link claimExpectedAnswerBreadcrumb}; later expected answers record
 * nothing), and a breadcrumb for every transport failure.
 *
 * Pure and total: no SDK import, no network, no React. The caller installs a
 * transport sink (s2 wires the Sentry adapter); until then every report is a
 * no-op. Query strings are never emitted — tRPC input and tokens live there
 * (mirrors `sentry-scrub.ts`). A parsed error body never leaves the device
 * either: only its tRPC metadata (code, HTTP status, procedure path, and the
 * input paths a validation failure names) reaches the event.
 *
 * Family 4 (KILO-APP-GX, `fetch failed: Fetch request has been canceled`) is
 * raised by this module's classifier (`abort-classification.ts`), so the fix
 * is there: the production abort shape is matched in `isExpoCanceledError`.
 *
 * Family 3 (KILO-APP-B1, KILO-APP-2PD and ~190 siblings: `fetch failed:`
 * `UnknownHostException`, `The network connection was lost`, SSL handshake,
 * connect and socket errors, and `RequestDeadlineError`) is a request that
 * got no HTTP response: the device lost its network or the server was out of
 * reach. That is not an app defect, and one issue per procedure buried the
 * real ones, so a transport failure is a breadcrumb (`category: 'network'`),
 * never an event. The breadcrumb rides on the next real event and still
 * explains it. An HTTP response with an error status is still an event, but one
 * per endpoint and outcome per process: the first answer files the event, the
 * next repeat leaves one breadcrumb and later repeats record nothing
 * ({@link claimNetworkErrorReport}), the way a terminal sign-in failure is
 * reported once (`authTerminalFingerprint`), so one failing endpoint cannot
 * open an issue on every response or fill the breadcrumb trail. An expected
 * answer leaves one breadcrumb for its first occurrence per fingerprint and
 * nothing after that ({@link claimExpectedAnswerBreadcrumb}), so a screen that
 * polls a refused endpoint cannot fill the trail either, and it never spends
 * the fingerprint's event, so a later real answer still files it.
 */

import { z } from 'zod';

import { securitySyncPreconditionForCode } from '@kilocode/app-shared/security-agent';
import { classifyAuthResponse, isAuthTerminalRoute } from '@/lib/auth/auth-response-class';
import { addTelemetryBreadcrumb, captureTelemetry } from '@/lib/telemetry/error-sink';
import { isAbortError, isRequestDeadlineError } from '@/lib/telemetry/abort-classification';
import {
  requestUrlString,
  stripQueryString,
  TRPC_PATH,
  trpcProcedureText,
} from '@/lib/telemetry/request-target';
import { NETWORK_BODY_CONTEXT, redactUrlText } from '@/lib/telemetry/sentry-scrub';

// Re-exported for existing consumers and tests; the classifier lives in
// `abort-classification.ts`.
export { isAbortError };

type TelemetrySource = 'trpc' | 'fetch';

type NetworkOutcome = 'http_error' | 'failed';

type TransportOutcome = 'timeout' | 'failed';

export type TrpcErrorContext = {
  code?: TrpcErrorCode;
  httpStatus?: number;
  path?: string;
  /**
   * The account-blocked refusal marker (`data.accountBlocked`). The app answers
   * it with the blocked-account explanation, so a 403 carrying it is a handled
   * state, not a defect.
   */
  accountBlocked?: boolean;
  /**
   * The support-access refusal reason the server formatter copies from the
   * error's cause (`data.supportAccessReason`). Read only to keep one value
   * reported: a lookup failure is an outage answering `FORBIDDEN`, not an
   * access decision, so it is never an expected answer.
   */
  supportAccessReason?: string;
  /**
   * The stable upstream code the server formatter copies from the error's
   * cause (`data.upstreamCode`). Read only to separate a rendered sync
   * precondition from a security-service outage, which answers the same
   * `PRECONDITION_FAILED` status; it never rides on a report.
   */
  upstreamCode?: string;
  /**
   * The input paths a `BAD_REQUEST` validation failure names, comma-separated,
   * never its messages: a Zod message can echo the input value back, while the
   * path only names the field. Capped by {@link MAX_INVALID_FIELD_PATHS} and
   * {@link MAX_INVALID_FIELD_PATH_LENGTH}.
   */
  invalidFields?: string;
  /** How many whole-input failures the same validation answered. */
  formErrorCount?: number;
};

export type NetworkErrorContext = {
  source: TelemetrySource;
  url: string;
  method?: string;
  status?: number;
  statusText?: string;
  durationMs: number;
  error?: unknown;
  /**
   * The exact init object this invocation was fetched with, for
   * {@link NetworkErrorFetchOptions.isExpectedAnswer} classifiers that key
   * on per-invocation identity (never on its contents). Classifier-only:
   * no report, breadcrumb, or fingerprint reads it.
   */
  init?: RequestInit;
};

export type NetworkErrorFetchOptions = {
  source?: TelemetrySource;
  shouldReport?: (url: string) => boolean;
  isResponseError?: (status: number) => boolean;
  /**
   * Whether an error response is the expected answer of the endpoint's own
   * protocol rather than a defect. Such an answer leaves a breadcrumb and no
   * event, as {@link EXPECTED_HTTP_STATUSES} does; a caller uses it for the
   * answers it knows are protocol facts and this module cannot infer.
   */
  isExpectedAnswer?: (context: NetworkErrorContext) => boolean;
  readResponseError?: (
    response: Response
  ) => Promise<TrpcResponseError | undefined> | TrpcResponseError | undefined;
};

/**
 * The error code names tRPC defines, copied from `TRPC_ERROR_CODES_BY_KEY` in
 * `@trpc/server/rpc`. The app cannot import that map — `@trpc/server` is a
 * server package and not one of this app's dependencies — so the list lives
 * here; a name tRPC adds later is read as "no tRPC code", which keeps the status
 * and path that name the defect.
 *
 * Any other string is not a tRPC code: the edge firewall answers a blocked
 * region with `{"error":{"code":"403"}}`, and reading that number as a code
 * made every blocked request look like app code and escaped the
 * expected-answer rule below.
 */
const TRPC_ERROR_CODE_NAMES = [
  'PARSE_ERROR',
  'BAD_REQUEST',
  'INTERNAL_SERVER_ERROR',
  'NOT_IMPLEMENTED',
  'BAD_GATEWAY',
  'SERVICE_UNAVAILABLE',
  'GATEWAY_TIMEOUT',
  'UNAUTHORIZED',
  'PAYMENT_REQUIRED',
  'FORBIDDEN',
  'NOT_FOUND',
  'METHOD_NOT_SUPPORTED',
  'TIMEOUT',
  'CONFLICT',
  'PRECONDITION_FAILED',
  'PAYLOAD_TOO_LARGE',
  'UNSUPPORTED_MEDIA_TYPE',
  'UNPROCESSABLE_CONTENT',
  'PRECONDITION_REQUIRED',
  'TOO_MANY_REQUESTS',
  'CLIENT_CLOSED_REQUEST',
] as const;

/** One code name {@link TRPC_ERROR_CODE_NAMES} lists. */
type TrpcErrorCode = (typeof TRPC_ERROR_CODE_NAMES)[number];

const TRPC_ERROR_CODES: ReadonlySet<string> = new Set(TRPC_ERROR_CODE_NAMES);

function isTrpcErrorCode(code: string): code is TrpcErrorCode {
  return TRPC_ERROR_CODES.has(code);
}

// tRPC server error shape (packages @trpc/server `getErrorShape`) exposes
// `data.httpStatus` / `data.path`; v11 client errors expose flat `data.*`. A
// code stays a plain string here: a name this module does not know must not
// discard the status and path the same body carries (a batch item's status is
// what names its defect), so membership is checked when the code is read.
const TrpcErrorDataSchema = z.looseObject({
  code: z.string().optional(),
  httpStatus: z.number().optional(),
  path: z.string().optional(),
  // Present only on a `BAD_REQUEST` the server's own schema produced
  // (`trpcErrorFormatter` fills it from the `ZodError` cause), and `null` for
  // every other failure. Read through {@link readValidationContext}.
  zodError: z.unknown().optional(),
  // The account-blocked refusal marker (`data.accountBlocked`, see
  // `packages/web-shared/src/lib/trpc/transport.ts`): the app answers it with
  // the blocked-account explanation, so it is a handled state, not a defect.
  accountBlocked: z.boolean().optional(),
  // The support-access refusal reason (`data.supportAccessReason`, same
  // formatter): only its lookup-failure value is read, to keep that outage
  // reported (see {@link TrpcErrorContext.supportAccessReason}).
  supportAccessReason: z.string().optional(),
  // The upstream cause's stable code (`data.upstreamCode`, same formatter):
  // read only to keep a security-service outage reported (see
  // {@link TrpcErrorContext.upstreamCode}).
  upstreamCode: z.string().optional(),
});

const DirectTrpcErrorSchema = z.looseObject({
  data: TrpcErrorDataSchema.optional(),
});

const ShapedTrpcErrorSchema = z.looseObject({
  shape: z.looseObject({ data: TrpcErrorDataSchema.optional() }),
});

const TopLevelCodeSchema = z.looseObject({ code: z.string() });

/**
 * The flattened form the server sends for a schema failure
 * (`z.flattenError`): the failing input paths under `fieldErrors` and the
 * whole-input failures under `formErrors`. Both hold the Zod messages beside
 * them, so the values are dropped and only the paths are read.
 */
const ZodFlatErrorSchema = z.looseObject({
  fieldErrors: z.record(z.string(), z.unknown()).optional(),
  formErrors: z.array(z.unknown()).optional(),
});

/** The most input paths one report carries; a failed array can list hundreds. */
const MAX_INVALID_FIELD_PATHS = 12;

/** The longest input path one report carries. */
const MAX_INVALID_FIELD_PATH_LENGTH = 64;

/**
 * What a validation failure names about its input: the paths that failed and
 * how many whole-input failures the same answer carried. The messages and the
 * values they may quote never leave this function. Total: an absent or
 * unrecognized `zodError` yields no field, so the rest of the report stands.
 */
function readValidationContext(
  zodError: unknown
): Pick<TrpcErrorContext, 'invalidFields' | 'formErrorCount'> {
  const parsed = ZodFlatErrorSchema.safeParse(zodError);
  if (!parsed.success) {
    return {};
  }
  const fieldErrors = parsed.data.fieldErrors;
  const formErrorCount = parsed.data.formErrors?.length ?? 0;
  const invalidFields =
    fieldErrors === undefined
      ? ''
      : Object.keys(fieldErrors)
          .slice(0, MAX_INVALID_FIELD_PATHS)
          .map(field => field.slice(0, MAX_INVALID_FIELD_PATH_LENGTH))
          .join(',');
  return {
    ...(invalidFields.length === 0 ? {} : { invalidFields }),
    ...(formErrorCount === 0 ? {} : { formErrorCount }),
  };
}

// The `error` of a tRPC failure body (batch item or direct body) is a plain
// object; anything else yields no context.
const TrpcResponseErrorSchema = z.record(z.string(), z.unknown());

const ResponseErrorItemSchema = z.looseObject({ error: TrpcResponseErrorSchema });

/** A parsed tRPC error object read from a response body. */
export type TrpcResponseError = z.infer<typeof TrpcResponseErrorSchema>;

const HTTP_URL_PATTERN = /^https?:\/\//iu;

/**
 * Statuses the app handles as an answer, so a report would name no defect:
 * - 401: the auth layer refreshes or signs out, and reports a terminal refusal
 *   itself (`reportAuthTerminalFailure`).
 * - 402: no credits; the paywall owns it.
 * - 404: a stale ID for a deleted object; screens show "not found".
 * - 409: a duplicate of an operation already in progress.
 * - 429: a rate limit the caller backs off from.
 */
const EXPECTED_HTTP_STATUSES: ReadonlySet<number> = new Set([401, 402, 404, 409, 429]);

const FORBIDDEN_STATUS = 403;

/**
 * The procedures whose `FORBIDDEN` a screen already presents as the answer, so
 * the same refusal filed here would name no defect:
 * - `cloudAgentNext.listRepositoryBranches`: the personal branch listing
 *   answers it only when the provider installation no longer grants the
 *   repository, which the screen renders as a permanent note with no retry,
 *   and the app can only learn about the lost grant by asking.
 * - `cloudAgentNext.sendMessage` (and its organization twin): the session SDK
 *   renders its failed-send indicator above the composer for every failure.
 * - The reviewer/security config writes: their save hooks map the refusal to
 *   localized copy and treat `FORBIDDEN` as terminal (no retry is offered).
 * - `codeReviews.get` / `githubPrReview.listChecks`: the screens classify
 *   `FORBIDDEN` into a rendered permission state.
 * Procedures not listed stay reported: their `FORBIDDEN` also comes from the
 * organization access middleware, where it still names a state worth
 * reporting. The one outage typed as a refusal — a failed support-grant
 * lookup — is carved out for every procedure in {@link isExpectedStatus}.
 */
const HANDLED_FORBIDDEN_PROCEDURES: ReadonlySet<string> = new Set([
  'cloudAgentNext.listRepositoryBranches',
  'cloudAgentNext.sendMessage',
  'organizations.cloudAgentNext.sendMessage',
  'organizations.reviewAgent.toggleReviewAgent',
  'organizations.reviewAgent.patchReviewConfig',
  'organizations.securityAgent.saveConfig',
  'codeReviews.get',
  'githubPrReview.listChecks',
]);

/**
 * The support-access reason that is an outage, not a decision: the grant
 * lookup itself failed, so the server answered `FORBIDDEN` without knowing
 * the caller's access. It stays reported on every procedure, allowlisted or
 * not; the other reasons are answers a caller renders like any refusal.
 */
const SUPPORT_LOOKUP_FAILED_REASON = 'support_grant_lookup_failed';

const PRECONDITION_FAILED_STATUS = 412;

/**
 * The procedures whose `PRECONDITION_FAILED` (412) a screen already renders
 * as the answer, so filing it would name no defect:
 * `githubPrReview.listInbox` / `githubPrReview.getPullRequest` — their 412
 * is strictly a dead GitHub credential, which the reconnect UI presents in
 * its own copy. `providerReview.listInbox` answers the same 412 for a dead
 * GitLab/Bitbucket connection; its inbox renders the reconnect state, and a
 * speculative first-page read for a still-pending status is an answer the
 * inbox intentionally hides. Any unlisted 412, or a 412 whose tRPC code is
 * not `PRECONDITION_FAILED`, stays reported.
 */
const HANDLED_PRECONDITION_FAILED_PROCEDURES: ReadonlySet<string> = new Set([
  'githubPrReview.listInbox',
  'githubPrReview.getPullRequest',
  'providerReview.listInbox',
]);

/**
 * The sync procedures whose 412 is expected only for a rendered precondition:
 * the security screens present a refused sync inline, but the same status
 * also answers a security-service outage (`SECURITY_SERVICE_NOT_CONFIGURED`
 * / `SECURITY_SERVICE_UNAVAILABLE` upstream codes), which must stay
 * reported. A sync 412 is therefore expected only when its `upstreamCode`
 * resolves through the canonical contract in
 * `packages/app-shared/src/security-agent/sync-preconditions.ts`.
 */
const HANDLED_SECURITY_SYNC_PROCEDURES: ReadonlySet<string> = new Set([
  'securityAgent.triggerSync',
  'organizations.securityAgent.triggerSync',
]);

/**
 * True when a status is an expected answer: one of
 * {@link EXPECTED_HTTP_STATUSES}, a 403 with no tRPC error code, a
 * `FORBIDDEN` from {@link HANDLED_FORBIDDEN_PROCEDURES}, or a 403 whose body
 * carries the account-blocked marker (`data.accountBlocked`), which the app
 * answers with the blocked-account explanation — the same refusal the 401
 * path exempted before the dedicated error shape landed. Production 403s
 * come from the edge firewall (OFAC-sanctioned regions, IP blocks), whose
 * body is not a tRPC error. A 403 from a tRPC procedure carries its code
 * (`FORBIDDEN`) and names app code, so it is still reported unless the
 * caller renders the refusal. A `BAD_REQUEST` is never expected here: no
 * typed field separates a business refusal from a validation failure on
 * every route (a worker-rethrown validation arrives without its Zod
 * context), so demoting one would hide contract defects.
 */
function isExpectedStatus(status: number, trpc: TrpcErrorContext): boolean {
  if (EXPECTED_HTTP_STATUSES.has(status)) {
    return true;
  }
  if (
    status === PRECONDITION_FAILED_STATUS &&
    trpc.code === 'PRECONDITION_FAILED' &&
    trpc.path !== undefined &&
    (HANDLED_PRECONDITION_FAILED_PROCEDURES.has(trpc.path) ||
      (HANDLED_SECURITY_SYNC_PROCEDURES.has(trpc.path) &&
        securitySyncPreconditionForCode(trpc.upstreamCode) !== null))
  ) {
    return true;
  }
  if (status !== FORBIDDEN_STATUS) {
    return false;
  }
  if (trpc.supportAccessReason === SUPPORT_LOOKUP_FAILED_REASON) {
    return false;
  }
  if (trpc.accountBlocked === true) {
    return true;
  }
  if (trpc.code === undefined) {
    return true;
  }
  return (
    trpc.code === 'FORBIDDEN' &&
    trpc.path !== undefined &&
    HANDLED_FORBIDDEN_PROCEDURES.has(trpc.path)
  );
}

/**
 * True when a status is an expected answer for a response that carries no tRPC
 * error code, such as a plain fetch of an app endpoint: the same policy as
 * {@link isExpectedStatus}, so a caller that classifies a non-tRPC response
 * shares this set instead of naming statuses of its own.
 */
export function isExpectedHttpStatus(status: number): boolean {
  return isExpectedStatus(status, {});
}

/** The `scheme://host[:port]` prefix of an absolute URL. */
const URL_ORIGIN_PREFIX_PATTERN = /^[a-z][\da-z+.-]*:\/\/[^/]*/iu;

/**
 * Reduce a URL to the path that names the endpoint: drop the scheme, the host,
 * the port, and the query string. A dev backend's port is ephemeral, so
 * keeping it in a fingerprint splits one defect into one issue per port, and
 * the same value makes the message title unstable. Total: `''` for a
 * non-string, `'/'` for an absolute URL with no path.
 */
export function normalizeUrlPath(url: string): string {
  try {
    const pathOnly = stripQueryString(url);
    if (pathOnly.length === 0) {
      return '';
    }
    const path = pathOnly.replace(URL_ORIGIN_PREFIX_PATTERN, '');
    return path.length > 0 ? path : '/';
  } catch {
    return '';
  }
}

export function trpcProcedureFromUrl(url: string): string | undefined {
  return trpcProcedureText(url);
}

/**
 * Read tRPC error metadata from a direct (`data.*`) or server-shaped
 * (`shape.data.*`) error. The body's own `message` is untrusted text and is
 * never read, and a `code` counts only when it names a code tRPC defines: a
 * status a proxy put there is not app code. Total: an unrecognized value yields
 * `{}`.
 */
export function readTrpcErrorContext(error: unknown): TrpcErrorContext {
  try {
    const direct = DirectTrpcErrorSchema.safeParse(error);
    const shaped = ShapedTrpcErrorSchema.safeParse(error);
    const directData = direct.success ? direct.data.data : undefined;
    const shapedData = shaped.success ? shaped.data.shape.data : undefined;
    const topLevelCode = TopLevelCodeSchema.safeParse(error);
    const code =
      directData?.code ??
      shapedData?.code ??
      (topLevelCode.success ? topLevelCode.data.code : undefined);
    return {
      code: code !== undefined && isTrpcErrorCode(code) ? code : undefined,
      httpStatus: directData?.httpStatus ?? shapedData?.httpStatus,
      path: directData?.path ?? shapedData?.path,
      accountBlocked:
        directData?.accountBlocked === true || shapedData?.accountBlocked === true
          ? true
          : undefined,
      supportAccessReason: directData?.supportAccessReason ?? shapedData?.supportAccessReason,
      upstreamCode: directData?.upstreamCode ?? shapedData?.upstreamCode,
      ...readValidationContext(directData?.zodError ?? shapedData?.zodError),
    };
  } catch {
    return {};
  }
}

/** Clone a response so telemetry can parse the body without consuming it. */
function cloneResponse(response: Response): Response | undefined {
  try {
    return response.clone();
  } catch {
    return undefined;
  }
}

/**
 * Read the tRPC error out of a batch response body without consuming the
 * original: the clone is parsed, so the caller still owns `response`. A
 * batched (HTTP 207) body is an array of `{ result } | { error }`; a plain
 * failure body is `{ error }`. A batch yields its first error whose status is
 * not expected ({@link isExpectedStatus}), else its first error, so an
 * expected 404 ahead of a 500 cannot hide the 500. Total: a success-only,
 * non-JSON, or otherwise unreadable body yields `undefined` and never throws.
 * `undefined` from a batch means the body carries no error item, which is not a
 * failure: the caller records nothing for it.
 */
export async function readTrpcResponseError(
  response: Response
): Promise<TrpcResponseError | undefined> {
  // Clone synchronously so the caller can consume (or cancel) `response`
  // immediately; decoding the clone happens after a microtask yield.
  const clone = cloneResponse(response);
  if (clone === undefined) {
    return undefined;
  }
  await Promise.resolve();
  try {
    const body: unknown = await clone.json();
    if (Array.isArray(body)) {
      const errors = body
        .map(item => errorPropertyOf(item))
        .filter((error): error is TrpcResponseError => error !== undefined);
      const reportable = errors.find(error => {
        const trpc = readTrpcErrorContext(error);
        return trpc.httpStatus === undefined || !isExpectedStatus(trpc.httpStatus, trpc);
      });
      return reportable ?? errors[0];
    }
    return errorPropertyOf(body);
  } catch {
    return undefined;
  }
}

function errorPropertyOf(value: unknown): TrpcResponseError | undefined {
  const parsed = ResponseErrorItemSchema.safeParse(value);
  return parsed.success ? parsed.data.error : undefined;
}

function statusClassFor(status: number | undefined): '4xx' | '5xx' | undefined {
  if (status === undefined || status < 400) {
    return undefined;
  }
  return status < 500 ? '4xx' : '5xx';
}

function networkOutcome(context: NetworkErrorContext): NetworkOutcome {
  if (context.status !== undefined && (context.status >= 400 || context.status === 207)) {
    return 'http_error';
  }
  return 'failed';
}

// tRPC answers a batched call with the multi-status envelope `207`, which only
// says the body is a batch. It is not the failing procedure's status, so it
// must not replace the parsed inner status or code.
const BATCH_ENVELOPE_STATUS = 207;

/**
 * True for a batch envelope whose parsed body yields no tRPC error metadata:
 * no inner status and no tRPC code. Every item succeeded, the error item (if
 * any) carries no readable detail, or the cloned body could not be read. The
 * envelope only says the body is a batch, so nothing failed: no event, and not
 * even the breadcrumb that an expected answer leaves.
 */
function isBatchEnvelopeWithoutError(context: NetworkErrorContext): boolean {
  if (context.status !== BATCH_ENVELOPE_STATUS) {
    return false;
  }
  const trpc = readTrpcErrorContext(context.error);
  return trpc.httpStatus === undefined && trpc.code === undefined;
}

/**
 * The status that names the defect: the transport status, except that the tRPC
 * batch envelope `207` yields to the parsed inner status. `undefined` when
 * neither is known, so the caller falls through to the tRPC code and the
 * transport outcome.
 */
function effectiveHttpStatus(
  context: NetworkErrorContext,
  trpc: TrpcErrorContext
): number | undefined {
  const transportStatus = context.status === BATCH_ENVELOPE_STATUS ? undefined : context.status;
  return transportStatus ?? trpc.httpStatus;
}

/**
 * The fingerprint's outcome key: the specific HTTP status when there is one,
 * otherwise the tRPC code, otherwise the coarse transport outcome. The old
 * `statusClass` ('4xx') grouped a 401 and a 412 of the same procedure into one
 * issue, merging two different root causes.
 */
function fingerprintOutcome(context: NetworkErrorContext, trpc: TrpcErrorContext): string {
  const httpStatus = effectiveHttpStatus(context, trpc);
  if (httpStatus !== undefined) {
    return `http.${httpStatus}`;
  }
  if (trpc.code !== undefined) {
    return trpc.code;
  }
  return networkOutcome(context);
}

/** The exception type of every error this module synthesizes. */
const SYNTHETIC_ERROR_NAME = 'NetworkError';

/**
 * A real `Error` with a stable message for a context that carries no `Error`
 * of its own. Never a plain object: Sentry titles such an event from an SDK
 * frame (`Scope#captureException`) instead of the defect. The message holds
 * only the endpoint form of {@link failureIdentity} and the specific
 * status/code, never the ephemeral port or the query string.
 */
function buildSyntheticError(
  context: NetworkErrorContext,
  path: string,
  trpc: TrpcErrorContext
): Error {
  const method = context.method ?? 'GET';
  const status = effectiveHttpStatus(context, trpc);
  const detail = status === undefined ? trpc.code : String(status);
  const error = new Error(
    detail === undefined ? `${method} ${path} failed` : `${method} ${path} -> ${detail}`
  );
  error.name = SYNTHETIC_ERROR_NAME;
  return error;
}

/**
 * The tRPC metadata a report carries from a parsed response body: the fields
 * the app already reads, and nothing else. A validation failure adds only the
 * input paths and the whole-input failure count, never a message. `undefined`
 * when the error names none of them, so an unreadable body adds no payload
 * context.
 */
function trpcPayload(trpc: TrpcErrorContext): TrpcErrorContext | undefined {
  const payload: TrpcErrorContext = {
    ...(trpc.code === undefined ? {} : { code: trpc.code }),
    ...(trpc.httpStatus === undefined ? {} : { httpStatus: trpc.httpStatus }),
    ...(trpc.path === undefined ? {} : { path: trpc.path }),
    ...(trpc.invalidFields === undefined ? {} : { invalidFields: trpc.invalidFields }),
    ...(trpc.formErrorCount === undefined ? {} : { formErrorCount: trpc.formErrorCount }),
  };
  return Object.keys(payload).length === 0 ? undefined : payload;
}

/**
 * The procedure the response body names as failing: `data.path` is the one
 * item of a batch that failed, while the request URL names every procedure the
 * batch carries. Redacted like the other emitted text, since the value comes
 * from the response, and ignored when blank so an empty path cannot empty the
 * tag.
 */
function bodyProcedure(trpc: TrpcErrorContext): string | undefined {
  if (trpc.path === undefined) {
    return undefined;
  }
  const path = redactUrlText(trpc.path).trim();
  return path.length === 0 ? undefined : path;
}

/**
 * How a failure is named: the procedure ({@link bodyProcedure}, else the URL's
 * path remainder) and the endpoint form the synthesized message uses.
 */
type FailureIdentity = {
  procedure: string | undefined;
  messagePath: string;
};

/**
 * The separator tRPC joins a batch's procedures with in one request URL.
 */
const TRPC_BATCH_SEPARATOR = ',';

/**
 * How a batch that names no failing item is identified. The URL's procedure
 * list is the batch's composition, not the defect: a blocked request or a body
 * without `data.path` would otherwise open one issue per combination, so an
 * outcome that names no item is filed once per outcome.
 */
const BATCH_PROCEDURE = '<batch>';

/**
 * Name a failure after the procedure its body reports, else after the URL. The
 * message keeps the `/api/trpc/<procedure>` form a tRPC request URL uses, so a
 * batched call's title names the item that failed instead of the whole batch; a
 * batch whose body names no item is named once ({@link BATCH_PROCEDURE}), and a
 * single-procedure URL keeps the normalized URL path, as before.
 */
function failureIdentity(
  context: NetworkErrorContext,
  trpc: TrpcErrorContext,
  normalizedPath: string
): FailureIdentity {
  const urlProcedure = trpcProcedureFromUrl(context.url);
  const bodyPath = bodyProcedure(trpc);
  if (bodyPath === undefined) {
    if (urlProcedure?.includes(TRPC_BATCH_SEPARATOR) === true) {
      return { procedure: BATCH_PROCEDURE, messagePath: `${TRPC_PATH}${BATCH_PROCEDURE}` };
    }
    return { procedure: urlProcedure, messagePath: normalizedPath };
  }
  return {
    procedure: bodyPath,
    messagePath: urlProcedure === undefined ? bodyPath : `${TRPC_PATH}${bodyPath}`,
  };
}

/**
 * The fingerprint of a network error: the Sentry group key (source, endpoint,
 * outcome). One builder serves both the event claim
 * ({@link claimNetworkErrorReport}) and the expected-answer latch
 * ({@link claimExpectedAnswerBreadcrumb}), so an expected answer is keyed
 * exactly like the event the same response would have filed.
 */
function networkErrorFingerprint(
  context: NetworkErrorContext,
  trpc: TrpcErrorContext,
  identity: Pick<FailureIdentity, 'procedure' | 'messagePath'> & { normalizedPath: string }
): string[] {
  return [
    'network-error',
    context.source,
    identity.procedure ?? identity.normalizedPath,
    fingerprintOutcome(context, trpc),
  ];
}

/**
 * {@link networkErrorFingerprint} for a context on its own. The tRPC metadata
 * and the identity come from the same helpers {@link reportNetworkError} uses,
 * so the two paths cannot key one response differently.
 */
function contextNetworkErrorFingerprint(context: NetworkErrorContext): string[] {
  const trpc = readTrpcErrorContext(context.error);
  const normalizedPath = redactUrlText(normalizeUrlPath(context.url));
  return networkErrorFingerprint(context, trpc, {
    ...failureIdentity(context, trpc, normalizedPath),
    normalizedPath,
  });
}

/**
 * One event per fingerprint (source, endpoint, outcome) per app process, then
 * one breadcrumb for its first repeat. A failing endpoint answers on every
 * request, so one event per response buries the real ones the way a transport
 * failure per procedure did (Family 3 in the header). The repeat breadcrumb
 * says the endpoint failed again; a later repeat records nothing, so a polling
 * loop cannot fill the breadcrumb trail that explains the next event
 * ({@link recordNetworkErrorBreadcrumb}).
 *
 * The value is whether that repeat breadcrumb was already recorded.
 */
const reportedNetworkErrors = new Map<string, boolean>();

/**
 * One breadcrumb per fingerprint (source, endpoint, outcome) that this process
 * answers as an expected response. A screen that polls an endpoint the server
 * keeps refusing (`404`, `429`, ...) would otherwise append one breadcrumb per
 * response for the life of the process, so the first expected answer leaves the
 * breadcrumb and every later one records nothing. An expected answer never
 * claims {@link reportedNetworkErrors}, so a later real answer for the same
 * endpoint still files its event.
 *
 * The value is always `true`: presence in the map is the record.
 */
const expectedAnswerBreadcrumbs = new Map<string, true>();

/**
 * The most fingerprints one process remembers in each fingerprint map. A
 * `source: 'fetch'` key holds the normalized path, which keeps a dynamic
 * segment (`/v1/files/<id>`), and the wrapper covers every non-tRPC URL, so a
 * long-lived process could grow a map with each distinct failing path. Past the
 * cap the least recently used fingerprint of that map is released first: a late
 * repeat of that fingerprint is recorded once more, which is bounded and rare,
 * while a new defect still gets its first record.
 */
const MAX_REPORTED_NETWORK_ERRORS = 200;

/** Invalidates in-flight response observations when the process state resets. */
let reportGeneration = 0;

/**
 * The most detached response observations tracked at once. Each observation
 * holds its response context (including `init`) until its reader settles, so
 * past this cap the oldest observation is abandoned instead of retained.
 */
const MAX_PENDING_NETWORK_ERROR_OBSERVATIONS = 50;

/**
 * How long a detached response observation may wait for its reader before it
 * is abandoned. A reader that stalls after headers would otherwise retain its
 * response context for the life of the process.
 */
const NETWORK_ERROR_OBSERVATION_TTL_MS = 30_000;

/** A detached response observation and the handles needed to abandon it. */
type PendingNetworkErrorObservation = {
  promise: Promise<void>;
  abandon: () => void;
  timeout: ReturnType<typeof setTimeout>;
};

/** Detached response observations still settling, awaited by tests. */
const pendingNetworkErrorObservations = new Set<PendingNetworkErrorObservation>();

/**
 * Test seam: forget the process's network-error reports and its
 * expected-answer breadcrumbs, and invalidate any in-flight response
 * observations so stale detached work cannot record into the next test.
 */
export function resetNetworkErrorReports(): void {
  reportGeneration += 1;
  for (const observation of pendingNetworkErrorObservations) {
    observation.abandon();
  }
  pendingNetworkErrorObservations.clear();
  reportedNetworkErrors.clear();
  expectedAnswerBreadcrumbs.clear();
}

/**
 * Test seam: wait for every in-flight detached response observation to settle
 * so tests can assert on the telemetry it recorded.
 */
export async function flushPendingNetworkErrorReports(): Promise<void> {
  while (pendingNetworkErrorObservations.size > 0) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each settled observation is removed before the next check
    await Promise.allSettled(
      [...pendingNetworkErrorObservations].map(observation => observation.promise)
    );
  }
}

/**
 * Finish observing a failed response with an asynchronously parsed body. Runs
 * detached from the response handoff: errors are swallowed, stale generations
 * record nothing, and the promise is tracked for {@link flushPendingNetworkErrorReports}.
 * An observation whose reader does not settle within
 * {@link NETWORK_ERROR_OBSERVATION_TTL_MS}, or that is pushed past
 * {@link MAX_PENDING_NETWORK_ERROR_OBSERVATIONS}, is abandoned and records
 * nothing so its response context is not retained for the process lifetime.
 */
function observeFailedResponse(params: {
  readResult: Promise<TrpcResponseError | undefined>;
  context: NetworkErrorContext;
  isExpectedAnswer: ((context: NetworkErrorContext) => boolean) | undefined;
  generation: number;
}): void {
  const { readResult, context, isExpectedAnswer, generation } = params;
  const state = { abandoned: false };
  let signalAbandon: () => void = () => undefined;
  const abandonment = new Promise<undefined>(resolve => {
    signalAbandon = () => {
      resolve(undefined);
    };
  });
  const observation = (async () => {
    try {
      let error: TrpcResponseError | undefined = undefined;
      try {
        error = await Promise.race([readResult, abandonment]);
      } catch {
        error = undefined;
      }
      if (state.abandoned || generation !== reportGeneration) {
        return;
      }
      recordObservedResponseError(error, context, isExpectedAnswer);
    } catch {
      // Telemetry must never change what the caller receives or reject.
    }
  })();
  const timeout: ReturnType<typeof setTimeout> = setTimeout(() => {
    if (state.abandoned) {
      return;
    }
    state.abandoned = true;
    signalAbandon();
  }, NETWORK_ERROR_OBSERVATION_TTL_MS);
  const entry: PendingNetworkErrorObservation = {
    promise: observation,
    abandon: () => {
      if (state.abandoned) {
        return;
      }
      state.abandoned = true;
      signalAbandon();
    },
    timeout,
  };
  while (pendingNetworkErrorObservations.size >= MAX_PENDING_NETWORK_ERROR_OBSERVATIONS) {
    const oldest = pendingNetworkErrorObservations.values().next();
    if (oldest.done === true) {
      break;
    }
    pendingNetworkErrorObservations.delete(oldest.value);
    oldest.value.abandon();
  }
  pendingNetworkErrorObservations.add(entry);
  void settleNetworkErrorObservation(entry);
}

/** Track a detached observation's settlement for {@link flushPendingNetworkErrorReports}. */
async function settleNetworkErrorObservation(entry: PendingNetworkErrorObservation): Promise<void> {
  try {
    await entry.promise;
  } finally {
    clearTimeout(entry.timeout);
    pendingNetworkErrorObservations.delete(entry);
  }
}

/** What the process may record for a fingerprint: its event, one repeat, or nothing. */
type NetworkErrorClaim = 'report' | 'breadcrumb' | 'drop';

/**
 * Claim what this process may record for this fingerprint: `'report'` on the
 * first call files the event, `'breadcrumb'` on the next records the repeat,
 * and `'drop'` on every call after that records nothing.
 *
 * The call itself marks the fingerprint as reported, so it is not a question to
 * ask out of curiosity: a claim spends the process's single event for that
 * endpoint and outcome.
 */
function claimNetworkErrorReport(fingerprint: readonly string[]): NetworkErrorClaim {
  const key = JSON.stringify(fingerprint);
  const repeatRecorded = reportedNetworkErrors.get(key);
  if (repeatRecorded !== undefined) {
    // Re-insert so a fingerprint that keeps failing stays inside the cap.
    reportedNetworkErrors.delete(key);
    reportedNetworkErrors.set(key, true);
    return repeatRecorded ? 'drop' : 'breadcrumb';
  }
  while (reportedNetworkErrors.size >= MAX_REPORTED_NETWORK_ERRORS) {
    const oldest = reportedNetworkErrors.keys().next();
    if (oldest.done === true) {
      break;
    }
    reportedNetworkErrors.delete(oldest.value);
  }
  reportedNetworkErrors.set(key, false);
  return 'report';
}

/**
 * Claim the one breadcrumb this process records for an expected answer with
 * this fingerprint: `true` on the first call, `false` on every call after that.
 * A repeat re-inserts the key, so a fingerprint the app keeps asking about
 * stays inside the cap, as {@link claimNetworkErrorReport} does for its own
 * map.
 */
function claimExpectedAnswerBreadcrumb(fingerprint: readonly string[]): boolean {
  const key = JSON.stringify(fingerprint);
  if (expectedAnswerBreadcrumbs.has(key)) {
    expectedAnswerBreadcrumbs.delete(key);
    expectedAnswerBreadcrumbs.set(key, true);
    return false;
  }
  while (expectedAnswerBreadcrumbs.size >= MAX_REPORTED_NETWORK_ERRORS) {
    const oldest = expectedAnswerBreadcrumbs.keys().next();
    if (oldest.done === true) {
      break;
    }
    expectedAnswerBreadcrumbs.delete(oldest.value);
  }
  expectedAnswerBreadcrumbs.set(key, true);
  return true;
}

/**
 * Build and emit one warning-level telemetry event for a network error.
 * Never throws; never includes headers, body text, or query strings. A parsed
 * error body contributes only its tRPC metadata (code, HTTP status, procedure
 * path); every other field stays on the device.
 */
export function reportNetworkError(context: NetworkErrorContext): void {
  try {
    if (isBatchEnvelopeWithoutError(context)) {
      return;
    }
    // The context URL keeps origin and path; the failing procedure, not the
    // request's whole path remainder, names the fingerprint key and the title
    // (see {@link failureIdentity}). The app-set tRPC procedure stays readable.
    const pathOnly = redactUrlText(context.url);
    const normalizedPath = redactUrlText(normalizeUrlPath(context.url));
    const trpc = readTrpcErrorContext(context.error);
    const { procedure, messagePath } = failureIdentity(context, trpc, normalizedPath);
    const fingerprint = networkErrorFingerprint(context, trpc, {
      procedure,
      messagePath,
      normalizedPath,
    });
    const claim = claimNetworkErrorReport(fingerprint);
    if (claim !== 'report') {
      if (claim === 'breadcrumb') {
        recordNetworkErrorBreadcrumb(context);
      }
      return;
    }
    const trpcCode = trpc.code;
    const statusClass = statusClassFor(context.status);
    const outcome = networkOutcome(context);
    const passedError = context.error instanceof Error ? context.error : undefined;
    const bodyMetadata = passedError === undefined ? trpcPayload(trpc) : undefined;
    const error = passedError ?? buildSyntheticError(context, messagePath, trpc);

    const tags = {
      'error.subsystem': 'network',
      'error.source': context.source,
      'network.outcome': outcome,
      ...(context.method === undefined ? {} : { 'http.method': context.method }),
      ...(context.status === undefined ? {} : { 'http.status': context.status }),
      ...(statusClass === undefined ? {} : { 'http.status_class': statusClass }),
      ...(procedure === undefined ? {} : { 'trpc.procedure': procedure }),
      ...(trpcCode === undefined ? {} : { 'trpc.code': trpcCode }),
    };

    const network = {
      url: pathOnly,
      durationMs: context.durationMs,
      outcome,
      ...(context.method === undefined ? {} : { method: context.method }),
      ...(context.status === undefined ? {} : { status: context.status }),
      ...(context.statusText === undefined ? {} : { statusText: context.statusText }),
      ...(procedure === undefined ? {} : { procedure }),
      ...(trpcCode === undefined ? {} : { trpcCode }),
    };

    // A non-`Error` context (a parsed tRPC body) contributes only its metadata
    // ({@link trpcPayload}) under `NETWORK_BODY_CONTEXT`; `scrubEvent` keeps
    // that context to the same allow-listed fields. Passing the body itself to
    // `captureException` would both leak it and title the issue from an SDK
    // frame, and keying it on the synthesized exception's class name would be
    // overwritten with `{}` by `extraErrorDataIntegration` (which owns
    // `contexts[error.name]`).
    const contexts = {
      network,
      ...(bodyMetadata === undefined ? {} : { [NETWORK_BODY_CONTEXT]: bodyMetadata }),
    };

    captureTelemetry({
      level: 'warning',
      error,
      tags,
      contexts,
      fingerprint,
    });
  } catch {
    // Telemetry must never throw into app code.
  }
}

/**
 * {@link NetworkErrorFetchOptions.isExpectedAnswer}, and total: a predicate
 * that throws expects nothing, as {@link safeShouldReport} decides for a
 * throwing `shouldReport`. An uncaught throw here would turn a response the
 * caller already has into a rejection.
 */
function expectedByCaller(
  context: NetworkErrorContext,
  isExpectedAnswer: ((context: NetworkErrorContext) => boolean) | undefined
): boolean {
  if (isExpectedAnswer === undefined) {
    return false;
  }
  try {
    return isExpectedAnswer(context);
  } catch {
    return false;
  }
}

/**
 * True when a failed response is an expected answer: the caller's protocol
 * answer ({@link NetworkErrorFetchOptions.isExpectedAnswer}, such as the MCP
 * client's optional SSE probe), a status the app handles
 * ({@link isExpectedStatus}; for a tRPC batch, the inner status), or a
 * terminal refusal on a sign-in route, which the auth layer reports once.
 */
function isExpectedResponse(
  context: NetworkErrorContext,
  isExpectedAnswer: ((context: NetworkErrorContext) => boolean) | undefined
): boolean {
  if (expectedByCaller(context, isExpectedAnswer)) {
    return true;
  }
  const trpc = readTrpcErrorContext(context.error);
  const status = effectiveHttpStatus(context, trpc);
  if (status === undefined) {
    return false;
  }
  if (isExpectedStatus(status, trpc)) {
    return true;
  }
  const path = normalizeUrlPath(context.url);
  return isAuthTerminalRoute(path) && classifyAuthResponse({ path, status }).kind === 'terminal';
}

/**
 * Record a network error answer as a breadcrumb instead of an event. The policy
 * is one event per fingerprint per process ({@link claimNetworkErrorReport}),
 * one breadcrumb for the first repeat of that fingerprint, and one breadcrumb
 * for the first expected answer per fingerprint per process
 * ({@link claimExpectedAnswerBreadcrumb}); later expected answers record
 * nothing. A breadcrumb still shows in the trail that explains the next real
 * event. The breadcrumb carries the synthetic message and the network metadata,
 * never tags or a query string.
 */
function recordNetworkErrorBreadcrumb(context: NetworkErrorContext): void {
  try {
    const trpc = readTrpcErrorContext(context.error);
    const normalizedPath = redactUrlText(normalizeUrlPath(context.url));
    const { procedure, messagePath } = failureIdentity(context, trpc, normalizedPath);
    addTelemetryBreadcrumb({
      category: 'network',
      level: 'warning',
      message: buildSyntheticError(context, messagePath, trpc).message,
      data: {
        'error.source': context.source,
        'network.outcome': networkOutcome(context),
        durationMs: context.durationMs,
        ...(context.status === undefined ? {} : { 'http.status': context.status }),
        ...(procedure === undefined ? {} : { 'trpc.procedure': procedure }),
        ...(trpc.code === undefined ? {} : { 'trpc.code': trpc.code }),
      },
    });
  } catch {
    // Telemetry must never throw into app code.
  }
}

/**
 * Property this wrapper sets on the rejection it recorded as a transport
 * failure. The rejection is produced by the platform's `fetch`, not by this
 * module, so it cannot be a typed error of its own; the marker is the only way
 * a read-modify-write catch-all can tell a request that got no HTTP response
 * apart from an app defect. Non-enumerable, so attaching it changes nothing the
 * rejection is serialized or reported as.
 */
const TRANSPORT_FAILURE_KEY = 'kiloTransportFailure';

const TransportFailureSchema = z.looseObject({ [TRANSPORT_FAILURE_KEY]: z.literal(true) });
const ObjectValueSchema = z.looseObject({});

/**
 * True when the fetch wrapper already recorded this rejection as a transport
 * failure and left a breadcrumb for it ({@link recordTransportFailure}), so a
 * query or mutation reporter must not file the same failure again as an app
 * error. Total: an unrecognized value yields `false` and never throws.
 */
export function isTransportFailure(error: unknown): boolean {
  try {
    return TransportFailureSchema.safeParse(error).success;
  } catch {
    return false;
  }
}

function markTransportFailure(error: unknown): void {
  try {
    if (!ObjectValueSchema.safeParse(error).success) {
      return;
    }
    Object.defineProperty(error, TRANSPORT_FAILURE_KEY, { value: true, configurable: true });
  } catch {
    // A frozen or otherwise non-extensible rejection keeps its shape and is
    // reported by the caller instead: the safe direction for an unknown value.
  }
}

/**
 * Record a request that got no HTTP response (no network, DNS, TLS, reset, or
 * the request deadline) as a breadcrumb. Never an event: see Family 3 in the
 * header. Never throws; never includes the host, headers, bodies, or query
 * strings.
 */
function recordTransportFailure(
  context: Pick<NetworkErrorContext, 'source' | 'url' | 'method' | 'durationMs' | 'error'>
): void {
  try {
    const method = context.method ?? 'GET';
    const path = redactUrlText(normalizeUrlPath(context.url));
    const outcome: TransportOutcome = isRequestDeadlineError(context.error) ? 'timeout' : 'failed';
    addTelemetryBreadcrumb({
      category: 'network',
      level: 'warning',
      message: `${method} ${path} ${outcome}`,
      data: { source: context.source, method, path, outcome, durationMs: context.durationMs },
    });
  } catch {
    // Telemetry must never throw into app code.
  }
}

function requestMethod(input: RequestInfo | URL, init?: RequestInit): string | undefined {
  if (init?.method !== undefined) {
    return init.method;
  }
  if (input instanceof Request) {
    return input.method;
  }
  return undefined;
}

function isHttpUrl(url: string): boolean {
  return HTTP_URL_PATTERN.test(url);
}

function safeShouldReport(url: string, shouldReport: (url: string) => boolean): boolean {
  try {
    return isHttpUrl(url) && shouldReport(url);
  } catch {
    return false;
  }
}

/** Attach a parsed body error to the response context and record it. */
function recordObservedResponseError(
  error: TrpcResponseError | undefined,
  context: NetworkErrorContext,
  isExpectedAnswer: ((context: NetworkErrorContext) => boolean) | undefined
): void {
  const observedContext: NetworkErrorContext =
    error === undefined ? context : { ...context, error };
  if (!isBatchEnvelopeWithoutError(observedContext)) {
    recordFailedResponse(observedContext, isExpectedAnswer);
  }
}

/**
 * Record one failed response: an expected answer leaves at most one breadcrumb
 * per fingerprint per process
 * ({@link claimExpectedAnswerBreadcrumb}), and any other answer files the
 * process's single event ({@link reportNetworkError}). Never throws: the caller
 * already holds the response, and its outer `catch` would turn a throw here into
 * a rejected fetch.
 */
function recordFailedResponse(
  context: NetworkErrorContext,
  isExpectedAnswer: ((context: NetworkErrorContext) => boolean) | undefined
): void {
  try {
    if (!isExpectedResponse(context, isExpectedAnswer)) {
      reportNetworkError(context);
      return;
    }
    if (claimExpectedAnswerBreadcrumb(contextNetworkErrorFingerprint(context))) {
      recordNetworkErrorBreadcrumb(context);
    }
  } catch {
    // Telemetry must never change what the caller receives.
  }
}

/**
 * Wrap a fetch implementation so every error-status http(s) response is
 * reported once at warning level per endpoint and outcome per process and every
 * transport failure (a rejection that is not an abort) leaves one breadcrumb.
 * `isResponseError` chooses the statuses that count as errors (default `>= 400`;
 * tRPC adds 207 so a batch that yields an error status or code is reported). A
 * batch envelope whose body yields no error status or code is not a failure and
 * records nothing. An expected answer (`isExpectedResponse`, including the
 * caller's own `isExpectedAnswer` rule) leaves one breadcrumb for its first
 * fingerprint in this process, and later expected answers record nothing; the
 * first repeat of a fingerprint already reported is a breadcrumb instead of a
 * report, and later repeats record nothing. `readResponseError` may parse the
 * body via a clone to enrich the report. The original rejection is re-thrown —
 * carrying {@link isTransportFailure}'s marker when it was recorded as a
 * transport failure, so a query or mutation catch-all does not file it again —
 * and the original Response is returned unchanged; the original body is never
 * read.
 */
export function createNetworkErrorFetch(
  baseFetch: typeof fetch,
  options?: NetworkErrorFetchOptions
): typeof fetch {
  const source = options?.source ?? 'fetch';
  const shouldReport = options?.shouldReport ?? (() => true);
  const isResponseError = options?.isResponseError ?? (status => status >= 400);

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = requestUrlString(input);
    const method = requestMethod(input, init);
    const startedAt = Date.now();
    try {
      const response = await baseFetch(input, init);
      // Network time ends when the response arrives, not when deferred
      // telemetry finishes parsing its body.
      const durationMs = Date.now() - startedAt;
      if (isResponseError(response.status) && safeShouldReport(url, shouldReport)) {
        const context: NetworkErrorContext = {
          source,
          url,
          method,
          status: response.status,
          statusText: response.statusText,
          durationMs,
          ...(init === undefined ? {} : { init }),
        };
        if (options?.readResponseError) {
          let readResult: Promise<TrpcResponseError | undefined> | TrpcResponseError | undefined =
            undefined;
          try {
            // Call synchronously so a response-cloning reader takes its clone
            // before the caller can consume the original.
            readResult = options.readResponseError(response);
          } catch {
            readResult = undefined;
          }
          if (readResult instanceof Promise) {
            observeFailedResponse({
              readResult,
              context,
              isExpectedAnswer: options.isExpectedAnswer,
              generation: reportGeneration,
            });
          } else {
            recordObservedResponseError(readResult, context, options.isExpectedAnswer);
          }
        } else if (!isBatchEnvelopeWithoutError(context)) {
          recordFailedResponse(context, options?.isExpectedAnswer);
        }
      }
      return response;
    } catch (error) {
      if (safeShouldReport(url, shouldReport) && !isAbortError(error)) {
        recordTransportFailure({
          source,
          url,
          method,
          durationMs: Date.now() - startedAt,
          error,
        });
        markTransportFailure(error);
      }
      throw error;
    }
  };
}
