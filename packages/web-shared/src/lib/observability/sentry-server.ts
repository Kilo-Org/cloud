// Sentry initialization for the Node.js server runtime of apps/web and apps/ai-gateway.
// https://docs.sentry.io/platforms/javascript/guides/nextjs/
// But note tricky corner cases using vercel otel with sentry:
// https://docs.sentry.io/platforms/javascript/guides/nextjs/opentelemetry/custom-setup/

import { httpIntegration, init } from '@sentry/nextjs';
import type { Event } from '@sentry/nextjs';
import { TRPC_ERROR_CODES_BY_KEY } from '@trpc/server/rpc';
import {
  readCloudAgentErrorFields,
  WRAPPER_SOCKET_LOSS_ERROR_CODE,
} from '@kilocode/app-shared/cloud-agent-error';
import { isControlPlaneReadBudgetExceededError } from '@kilocode/web-shared/lib/trpc/control-plane-budget';
import { isExpectedSessionIngestCredentialFailure } from '@kilocode/web-shared/lib/trpc/session-ingest-credential-unavailable';
import { isSessionReadUnavailableError } from '@kilocode/web-shared/lib/trpc/session-read-unavailable';
import { RESTRICTED_DATA_COLLECTION } from '@kilocode/web-shared/lib/observability/sentry-data-collection';
import { isAnswerBudgetError } from '@kilocode/web-shared/lib/observability/answer-budget-error';
import { retryableServiceCredentialFailure } from '@kilocode/web-shared/lib/service-credential-failure';
import {
  SESSION_MESSAGES_PAGE_PROCEDURE,
  isSessionMessagesPageTimeout,
  isSessionMessagesPageUnavailable,
} from '@kilocode/web-shared/lib/trpc/session-messages-page-retryable';
import {
  dropTraceTransactionName,
  scrubSentryBreadcrumb,
  scrubSentryEvent,
} from '@kilocode/web-shared/lib/observability/sentry-event-scrub';
import {
  getUtsOrgMembershipDenialTags,
  UTS_ORG_AUTH_DENIAL_MESSAGE,
} from '@kilocode/web-shared/lib/observability/uts-org-auth-denial';

export { sanitizeSentryRequestData } from '@kilocode/web-shared/lib/observability/sentry-request-data';

type DrizzleQueryError = Error & {
  query: string;
  params: unknown[];
  cause?: { code?: string; message?: string; name?: string; constructor?: { name?: string } };
};

const GENERIC_ERROR_TYPE_NAMES = new Set(['Error', 'error']);

/**
 * The web tRPC procedures that dispatch a Cloud Agent turn. A credential mint that fails
 * transiently here never reaches the Worker, so its retryable answer is not a defect: the
 * procedure answers a retryable error and the sender already logs the closed reason. A refused
 * sender configuration does not match and keeps its report.
 */
const CLOUD_AGENT_DISPATCH_PROCEDURES: ReadonlySet<string> = new Set([
  'cloudAgentNext.sendMessage',
  'organizations.cloudAgentNext.sendMessage',
  'cloudAgentNext.prepareSession',
  'organizations.cloudAgentNext.prepareSession',
  'cloudAgentNext.initiateFromPreparedSession',
  'organizations.cloudAgentNext.initiateFromPreparedSession',
]);

function isDrizzleQueryError(error: unknown): error is DrizzleQueryError {
  return (
    error instanceof Error &&
    'query' in error &&
    'params' in error &&
    typeof error.query === 'string'
  );
}

function findDrizzleQueryError(error: unknown): DrizzleQueryError | undefined {
  const seen = new Set<Error>();
  while (error instanceof Error && !seen.has(error)) {
    if (isDrizzleQueryError(error)) {
      return error;
    }
    seen.add(error);
    error = error.cause;
  }
  return undefined;
}

function causeTypeName(cause: NonNullable<DrizzleQueryError['cause']>): string {
  if (typeof cause.code === 'string' && /^[A-Z0-9]{5}$/.test(cause.code)) {
    return 'PostgresError';
  }

  if (
    typeof cause.name === 'string' &&
    cause.name.length > 0 &&
    !GENERIC_ERROR_TYPE_NAMES.has(cause.name)
  ) {
    return cause.name;
  }

  const ctorName = cause.constructor?.name;
  if (
    typeof ctorName === 'string' &&
    ctorName.length > 0 &&
    ctorName !== 'Object' &&
    !GENERIC_ERROR_TYPE_NAMES.has(ctorName)
  ) {
    return ctorName;
  }

  return 'DatabaseError';
}

// Postgres quotes input values in its messages (`invalid input syntax for type
// uuid: "..."`) and can append a key detail (`Key (email)=(...)`). Quoted
// identifiers such as constraint names are filtered too.
function withoutDatabaseInput(message: string): string {
  return message
    .replace(/"[^"]*"/g, '"[Filtered]"')
    .replace(/\(([^()]*)\)=\([^()]*\)/g, '($1)=([Filtered])');
}

function isDrizzleWrapperException(value: { value?: string }): boolean {
  return typeof value.value === 'string' && value.value.startsWith('Failed query:');
}

const TRPC_4XX_CODES = new Set([
  'BAD_REQUEST',
  'UNAUTHORIZED',
  'PAYMENT_REQUIRED',
  'FORBIDDEN',
  'NOT_FOUND',
  'METHOD_NOT_SUPPORTED',
  'TIMEOUT',
  'CONFLICT',
  'PRECONDITION_FAILED',
  'PAYLOAD_TOO_LARGE',
  'UNPROCESSABLE_CONTENT',
  'TOO_MANY_REQUESTS',
  'CLIENT_CLOSED_REQUEST',
]);

function isTRPC4xxError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // A TRPCError keeps its code on `.code`; a TRPCClientError, which the Cloud
  // Agent client captures before the router converts it, keeps it on
  // `data.code` (or `shape.data.code`).
  const code =
    'code' in error && typeof error.code === 'string'
      ? error.code
      : error.name === 'TRPCClientError'
        ? readCloudAgentErrorFields(error).code
        : undefined;
  return code !== undefined && TRPC_4XX_CODES.has(code);
}

const CLOUD_AGENT_READ_PROCEDURES = new Set([
  'cloudAgentNext.getAgentBoard',
  'cloudAgentNext.getBackgroundActivity',
  'organizations.cloudAgentNext.getAgentBoard',
  'organizations.cloudAgentNext.getBackgroundActivity',
]);

function cloudAgentWorkerErrorData(error: unknown): Record<string, unknown> | undefined {
  const cause = error instanceof Error ? error.cause : undefined;
  if (!(cause instanceof Error) || cause.name !== 'TRPCClientError' || !('data' in cause)) {
    return undefined;
  }
  return typeof cause.data === 'object' && cause.data !== null
    ? (cause.data as Record<string, unknown>)
    : undefined;
}

function groupCloudAgentWorkerError(event: Event, error: unknown): void {
  const path = event.contexts?.trpc?.procedure_path;
  if (event.fingerprint || typeof path !== 'string' || !CLOUD_AGENT_READ_PROCEDURES.has(path)) {
    return;
  }

  const code = cloudAgentWorkerErrorData(error)?.code;
  if (typeof code === 'string' && Object.hasOwn(TRPC_ERROR_CODES_BY_KEY, code)) {
    event.fingerprint = ['cloud-agent-trpc', path, code];
  }
}

/**
 * The wrapper socket stayed lost after a passive board or activity read's one
 * replay. Both readers retry with backoff and the worker counts the loss in
 * Axiom, so this 503 is expected and must not become a Sentry issue. A thrown
 * DO RPC failure keeps the same code and message without this marker, so it is
 * still reported.
 */
function isExpectedCloudAgentReadSocketLoss(error: unknown, path: unknown): boolean {
  if (typeof path !== 'string' || !CLOUD_AGENT_READ_PROCEDURES.has(path)) {
    return false;
  }

  const data = cloudAgentWorkerErrorData(error);
  if (data?.code !== 'SERVICE_UNAVAILABLE') {
    return false;
  }

  const clientError = data.clientError;
  return (
    typeof clientError === 'object' &&
    clientError !== null &&
    'code' in clientError &&
    clientError.code === WRAPPER_SOCKET_LOSS_ERROR_CODE
  );
}

export function initServerSentry(): void {
  if (process.env.NODE_ENV === 'development') {
    return;
  }

  const client = init({
    dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,

    // Tracing is fully disabled.
    tracesSampleRate: 0,
    // An incoming `sentry-trace` header with a positive decision outranks the
    // rate; a sampler outranks the header, so no transaction or span is built.
    // Spans stream by default and skip beforeSend, so every span name is also
    // ignored in case one is still started.
    tracesSampler: () => 0,
    ignoreSpans: [/.*/],

    // Setting this option to true will print useful information to the console while you're setting up Sentry.
    debug: false,
    normalizeDepth: 5,

    // SDK 11 attaches a synthetic stack trace to captureMessage events by default, which
    // groups them by minified call site instead of by message and splits every existing
    // message issue into new ones.
    attachStacktrace: false,

    // The Vercel OTel setup in node-instrumentation.ts owns the tracer provider, so Sentry
    // must not install one of its own.
    enableOpenTelemetrySetup: false,

    dataCollection: RESTRICTED_DATA_COLLECTION,

    // No consoleLoggingIntegration: the SDK formats console arguments into the log
    // body before beforeSendLog runs, so the body keeps any credential passed as an
    // argument and no hook can scrub it reliably.
    integrations: [
      // Keep Sentry's httpIntegration for correct request isolation. It emits no spans
      // because Sentry tracing is disabled.
      httpIntegration({ spans: false }),
    ],

    beforeSend(event, hint) {
      // Expected, retryable outcome of a mobile control-plane read: the read
      // budget counts every expiry in one structured line, so filing it here
      // would only open a defect issue for a request the app already retries.
      // Nothing else is dropped: every other 5xx keeps reporting.
      if (isControlPlaneReadBudgetExceededError(hint.originalException)) {
        return null;
      }

      // A session read the router deliberately answered as retryable: a worker
      // outage or a transport deadline (for example the web client's upstream
      // budget) is counted in one structured line and the app retries. Only
      // this typed class is dropped; the same code or copy from another error
      // still reports, and so does an unclassified failure on these procedures.
      if (isSessionReadUnavailableError(hint.originalException)) {
        return null;
      }

      // An answer-budget expiry is a retryable overload signal, not a defect:
      // the phase that raised it reported it in its own structured Axiom event.
      // Capturing it here turns one slow read into an unhandled issue per
      // request during a burst. Every other failure keeps its own report.
      if (isAnswerBudgetError(hint.originalException)) {
        return null;
      }

      // A dispatch whose service credential could not be minted never reached
      // the Worker: the client logged the closed reason and the procedure
      // answers with a retryable error. During an STS stall every retry
      // otherwise becomes an unhandled issue even though the request is
      // expected to succeed later.
      const dispatchProcedure = event.contexts?.trpc?.procedure_path;
      if (
        typeof dispatchProcedure === 'string' &&
        CLOUD_AGENT_DISPATCH_PROCEDURES.has(dispatchProcedure) &&
        retryableServiceCredentialFailure(hint.originalException) !== undefined
      ) {
        return null;
      }

      if (
        isExpectedCloudAgentReadSocketLoss(
          hint.originalException,
          event.contexts?.trpc?.procedure_path
        )
      ) {
        return null;
      }

      if (isTRPC4xxError(hint.originalException)) {
        return null;
      }

      // The two deliberate retryable answers of the session messages page
      // read: a control-plane budget expiry, and a worker 503 that names its
      // retry window while a cold key set loads. The route counts both in one
      // structured line, so the app retries them and the error tracker files
      // no defect. An unexpected worker answer on the same procedure keeps its
      // report.
      if (
        event.contexts?.trpc?.procedure_path === SESSION_MESSAGES_PAGE_PROCEDURE &&
        (isSessionMessagesPageTimeout(hint.originalException) ||
          isSessionMessagesPageUnavailable(hint.originalException))
      ) {
        return null;
      }

      // An interactive browser-session credential the issuer rate-limited is the
      // retryable answer the app already renders: the credential helper counts every
      // failure in one structured line with its stage, so filing the expected one
      // would only open a defect issue for a request the user can repeat. Only the
      // confirmed rate limit is dropped. An unexplained issuer 503 keeps reporting,
      // because the issuer answers 503 both for an outage and for a deployment whose
      // `kilo-web` client is missing or invalid; a misconfiguration, a rejected
      // assertion and a refused authorization keep their own error as well.
      if (isExpectedSessionIngestCredentialFailure(hint.originalException)) {
        return null;
      }

      const denialTags = getUtsOrgMembershipDenialTags(hint);
      if (denialTags) {
        // Attachments are inherited through the SDK hint and sent outside the event payload.
        delete hint.attachments;
        return {
          type: undefined,
          event_id: event.event_id,
          timestamp: event.timestamp,
          message: UTS_ORG_AUTH_DENIAL_MESSAGE,
          level: 'warning',
          tags: denialTags,
        };
      }

      // Drizzle wraps query errors with a `Failed query: <SQL>\nparams: <values>`
      // message, which breaks Sentry grouping, carries the bound values (tokens,
      // emails) and hides the real root cause (e.g. a "statement timeout" on
      // `error.cause`). Rewrite the primary exception so the reported error
      // reflects the cause without input values, keep only the parameterized
      // query in a context, and group by SQLSTATE and cause type.
      const error = findDrizzleQueryError(hint.originalException);
      if (error) {
        const cause = error.cause;
        const pgCode = cause?.code;
        event.fingerprint = [
          'drizzle-query-error',
          pgCode ?? 'generic',
          cause ? causeTypeName(cause) : 'DrizzleQueryError',
        ];
        event.tags = {
          ...event.tags,
          'db.error_code': pgCode,
        };
        event.contexts = {
          ...event.contexts,
          drizzle_query: { query: error.query },
        };

        // Prefer the Drizzle wrapper so we keep the stack that points through
        // our code, then drop serialized cause entries because they duplicate
        // the rewritten primary exception.
        const values = event.exception?.values;
        if (values && values.length > 0) {
          const rootException = values[values.length - 1];
          const primaryException = values.find(isDrizzleWrapperException) ?? rootException;
          if (primaryException !== rootException) {
            primaryException.mechanism = rootException.mechanism;
          }
          if (cause) {
            primaryException.type = causeTypeName(cause);
            primaryException.value = withoutDatabaseInput(
              cause.message ?? 'unknown database error'
            );
          } else {
            primaryException.value = `Failed query: ${error.query}`;
          }
          event.exception = {
            ...event.exception,
            values: [primaryException],
          };
        }
      } else {
        groupCloudAgentWorkerError(event, hint.originalException);
      }

      return scrubSentryEvent(event);
    },

    beforeBreadcrumb: scrubSentryBreadcrumb,
  });
  client?.on('createDsc', dropTraceTransactionName);
}
