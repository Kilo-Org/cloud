import 'server-only';

import { captureException } from '@sentry/nextjs';
import {
  internalDispatchResponseSchema,
  type GlanceableScopeRefreshRequest,
  type InternalDispatchAccountSecurityRequest,
  type InternalDispatchAgentBriefingRequest,
  type InternalDispatchLowBalanceRequest,
  type InternalDispatchRequest,
  type InternalDispatchSecurityFindingRequest,
  type InternalDispatchSecurityLifecycleRequest,
  type InternalDispatchSpendAlertRequest,
} from '@kilocode/notifications/schemas';
import type { ServiceTokenRequest } from '@kilocode/service-token-client';
import {
  STS_NOTIFICATIONS_INTERNAL_CALL,
  STS_NOTIFICATIONS_LOW_BALANCE_DISPATCH,
} from '@kilocode/sts-contracts';
import {
  isConfirmedProductionRuntime,
  NOTIFICATIONS_LOW_BALANCE_SENDER_AUTH,
  NOTIFICATIONS_SENDER_AUTH,
  NOTIFICATIONS_WORKER_URL,
} from '@kilocode/web-shared/lib/config.server';
import { readInternalApiSecret } from '@kilocode/web-shared/lib/internal-api-secret';
import { parseInternalServiceEndpoint } from '@kilocode/web-shared/lib/internal-service-url';
import { retryableServiceCredentialFailure } from '@kilocode/web-shared/lib/service-credential-failure';
import {
  resolveServiceSenderAuth,
  serviceSenderHeaders,
  type ServiceSenderAuth,
} from '@kilocode/web-shared/lib/service-sender-auth';

type InternalWorkerEndpointSpec = {
  /** Absolute path of the route on the notifications worker. */
  path: string;
  /** Completes the `; skipping ...` phrase of each configuration-skip log line. */
  skipSubject: string;
  /** Prefix of the `Error` built for a non-OK response. */
  failureLabel: string;
  /** The Sentry `endpoint` tag value. */
  tag: string;
  /** One attempt's timeout; the first attempt shares it with the credential read. */
  timeoutMs: number;
  /**
   * Whether a mint the token client classifies `unavailable` is an expected, retry-safe result
   * here: a dispatch answers its caller "not accepted" and logs the closed reason, while a
   * one-shot refresh has no answer to give and keeps its report.
   */
  suppressUnavailableCredential: boolean;
};

const DISPATCH_ENDPOINT: InternalWorkerEndpointSpec = {
  path: '/internal/v1/dispatch',
  skipSubject: 'push dispatch',
  failureLabel: 'Notifications worker dispatch failed',
  tag: 'dispatch',
  timeoutMs: 30_000,
  suppressUnavailableCredential: true,
};

// The registration mutation awaits a refresh. The worker's refresh is one
// snapshot fetch plus parallel APNs sends, so 10s is generous; past it the
// retired row is still superseded and the next refresh ends the card, and the
// shorter bound keeps a hung worker from holding the caller's token-mutation
// queue.
const GLANCEABLE_REFRESH_ENDPOINT: InternalWorkerEndpointSpec = {
  path: '/internal/v1/glanceable-refresh',
  skipSubject: 'glanceable refresh',
  failureLabel: 'Notifications worker glanceable refresh failed',
  tag: 'glanceable-refresh',
  timeoutMs: 10_000,
  suppressUnavailableCredential: false,
};

type InternalWorkerEndpoint = {
  url: URL;
  credential: Record<string, string>;
  failureLabel: string;
  /** What the credential read left of the spec's timeout, for the first attempt. */
  firstAttemptTimeoutMs: number;
  /** Whether the credential is an STS token, which a redirect must never carry on. */
  credentialIsSts: boolean;
};

// Production custom domain and STS resource origin in services/notifications/wrangler.jsonc.
const NOTIFICATIONS_PRODUCTION_ORIGIN = 'https://notifications.kiloapps.io';

/**
 * `NOTIFICATIONS_SENDER_AUTH` (`service-sender-auth.ts`), the credential of both internal routes:
 * `legacy` sends the internal API secret in `X-Internal-Secret`, as before (also when unset);
 * explicit `sts` sends only a `notifications:internal.call` STS token, never following a redirect.
 * Confirmed Vercel production always resolves `sts` and mints only for the Worker's production
 * origin. The Worker admits only the `web` workload, so `webOnly` refuses `sts` in an ai-gateway
 * build (`next.config.mjs` inlines `KILO_STS_WORKLOAD`). Only an explicitly configured gateway
 * low-balance switch, or the confirmed production ai-gateway build, selects the separate edge
 * below.
 */
const notificationsSender: ServiceSenderAuth = resolveServiceSenderAuth({
  auth: NOTIFICATIONS_SENDER_AUTH,
  url: NOTIFICATIONS_WORKER_URL,
  // Under production STS the token reaches the Worker's production origin only.
  productionOrigin: NOTIFICATIONS_PRODUCTION_ORIGIN,
  runtime: process.env,
  webOnly: true,
});

/** One dispatch edge: its switch, the variable that names it in logs, and its scope. */
type DispatchEdge = {
  sender: ServiceSenderAuth;
  variable: string;
  request: ServiceTokenRequest;
};

const WEB_DISPATCH_EDGE: DispatchEdge = {
  sender: notificationsSender,
  variable: 'NOTIFICATIONS_SENDER_AUTH',
  request: STS_NOTIFICATIONS_INTERNAL_CALL,
};

function resolveLowBalanceSender(): ServiceSenderAuth {
  // Confirmed production resolves `sts` itself, so the gateway's low-balance push cannot fall back
  // to the shared secret there, whatever the switch says.
  return resolveServiceSenderAuth({
    auth: NOTIFICATIONS_LOW_BALANCE_SENDER_AUTH,
    url: NOTIFICATIONS_WORKER_URL,
    productionOrigin: NOTIFICATIONS_PRODUCTION_ORIGIN,
    runtime: process.env,
  });
}

const LOW_BALANCE_DISPATCH_EDGE: DispatchEdge | undefined =
  process.env.KILO_STS_WORKLOAD === 'ai-gateway' &&
  (Boolean(NOTIFICATIONS_LOW_BALANCE_SENDER_AUTH) || isConfirmedProductionRuntime())
    ? {
        sender: resolveLowBalanceSender(),
        variable: 'NOTIFICATIONS_LOW_BALANCE_SENDER_AUTH',
        request: STS_NOTIFICATIONS_LOW_BALANCE_DISPATCH,
      }
    : undefined;

// With no gateway override, preserve NOTIFICATIONS_SENDER_AUTH for every kind, including low_balance.
function dispatchEdgeFor(body: InternalDispatchRequest): DispatchEdge {
  return body.kind === 'low_balance' && LOW_BALANCE_DISPATCH_EDGE
    ? LOW_BALANCE_DISPATCH_EDGE
    : WEB_DISPATCH_EDGE;
}

type InternalPostResult =
  | { ok: true; response: Response }
  | { ok: false; status: number; error: Error };

/**
 * Resolves one worker endpoint behind its three configuration gates, in the
 * order the worker's logs and tests expect: a configured base URL, a base URL
 * that parses as https or loopback http, then its credential. Returns `null`
 * after logging which gate skipped the call, or after a credential read that
 * failed: on the dispatch, a mint the token client classifies `unavailable` is
 * logged and counted as this client's own event; every other failure (a
 * rejected secret read, a refused switch, an unexpected mint failure, and any
 * credential failure on the one-shot refresh) is captured. The caller then only
 * has to return its never-rejects value.
 */
async function resolveInternalWorkerEndpoint(
  spec: InternalWorkerEndpointSpec,
  edge: DispatchEdge
): Promise<InternalWorkerEndpoint | null> {
  if (!NOTIFICATIONS_WORKER_URL) {
    console.error(
      `[notifications-worker-client] NOTIFICATIONS_WORKER_URL is not configured; skipping ${spec.skipSubject}`
    );
    return null;
  }
  const url = parseInternalServiceEndpoint(NOTIFICATIONS_WORKER_URL, spec.path);
  if (!url) {
    console.error(
      `[notifications-worker-client] NOTIFICATIONS_WORKER_URL is not an https or loopback http endpoint; skipping ${spec.skipSubject}`
    );
    return null;
  }
  // The credential read counts against the first attempt's timeout, so a cold STS mint cannot
  // add to it. A read past it ends the call like any other credential failure.
  const startedAt = Date.now();
  const expired = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => expired.reject(new Error(`No credential within ${spec.timeoutMs}ms`)),
    spec.timeoutMs
  );
  let credential: Record<string, string>;
  const read = serviceSenderHeaders({
    sender: edge.sender,
    variable: edge.variable,
    label: 'notifications worker client',
    request: edge.request,
    legacyHeaders: async () => ({ 'X-Internal-Secret': await readInternalApiSecret() }),
  });
  // A credential read that rejects after the deadline won must not surface as unhandled.
  void read.catch(() => undefined);
  try {
    credential = await Promise.race([read, expired.promise]);
  } catch (error) {
    const credentialFailure = retryableServiceCredentialFailure(error);
    if (spec.suppressUnavailableCredential && credentialFailure?.reason === 'unavailable') {
      // The token client classified the mint `unavailable`: a timeout, a transport failure or the
      // signing service's own answer. A dispatch has a retry-safe answer for its caller, so this
      // line keeps the failure countable without opening an issue; any other endpoint and any
      // other failure stay reportable.
      console.warn(
        `[notifications-worker-client] credential unavailable; skipping ${spec.skipSubject}`,
        {
          event: 'notifications_worker_credential_unavailable',
          endpoint: spec.tag,
          variable: edge.variable,
          reason: credentialFailure.reason,
        }
      );
      return null;
    }
    captureException(error, {
      tags: { source: 'notifications-worker-client', endpoint: spec.tag },
    });
    return null;
  } finally {
    clearTimeout(timer);
  }
  // Only the legacy credential carries the header; an empty secret skips the call, as before.
  if (credential['X-Internal-Secret'] === '') {
    console.error(
      `[notifications-worker-client] INTERNAL_API_SECRET is not configured; skipping ${spec.skipSubject}`
    );
    return null;
  }
  return {
    url,
    credential,
    failureLabel: spec.failureLabel,
    firstAttemptTimeoutMs: Math.max(1, spec.timeoutMs - (Date.now() - startedAt)),
    credentialIsSts: edge.sender.kind === 'sts',
  };
}

/**
 * One POST attempt against a resolved worker endpoint. A non-OK response
 * becomes a labelled `Error` for the caller to capture; a network or abort
 * rejection propagates so the caller's `catch` still sees it.
 */
async function postInternal(
  endpoint: InternalWorkerEndpoint,
  body: InternalDispatchRequest | GlanceableScopeRefreshRequest,
  { timeoutMs, headers = {} }: { timeoutMs: number; headers?: Record<string, string> }
): Promise<InternalPostResult> {
  const init: RequestInit = {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...endpoint.credential,
      ...headers,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  };
  // An STS token is for this origin only; a redirect never carries it on.
  if (endpoint.credentialIsSts) init.redirect = 'error';
  const response = await fetch(endpoint.url.toString(), init);

  if (response.ok) {
    return { ok: true, response };
  }

  const errorText = await response.text().catch(() => '');
  return {
    ok: false,
    status: response.status,
    error: new Error(
      `${endpoint.failureLabel}: ${response.status} ${response.statusText}${
        errorText ? ` - ${errorText}` : ''
      }`
    ),
  };
}

/**
 * In-call retry schedule (exponential backoff) for a dispatch the worker
 * answered 200 but reported failed recipients for. Bounded so the spend-alert
 * drain's lease is never held long, and deliberately short: the outbox's own
 * backoff remains the outer retry loop.
 */
const DISPATCH_RETRY_DELAYS_MS = [1_000, 4_000];

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Best-effort POST to the notifications worker internal dispatch endpoint.
 * Never rejects — missing config, network errors, and non-OK responses are
 * logged/captured and swallowed so email paths are never blocked by push — and
 * returns whether the worker accepted the dispatch, which the spend-alert
 * outbox uses to decide whether to retry. A 2xx whose body reports a failed
 * recipient is a refused dispatch, not an accepted one: the worker answers 200
 * with a per-recipient breakdown even when a send failed.
 *
 * Sentry only hears about a dispatch worth acting on: every recipient of a
 * multi-recipient dispatch failed at once, or a failure that survived the
 * bounded in-call retry. A partial failure that a retry delivered is a
 * structured warning, never an alert.
 */
async function dispatchInternal(body: InternalDispatchRequest): Promise<boolean> {
  const endpoint = await resolveInternalWorkerEndpoint(DISPATCH_ENDPOINT, dispatchEdgeFor(body));
  if (!endpoint) {
    return false;
  }

  // A 2xx is not by itself an accepted dispatch. The worker answers 200 with
  // a per-recipient breakdown, and a recipient whose preference read threw,
  // whose DO call rejected, or whose push the DO could not deliver is reported
  // as `failed` inside that body rather than as an HTTP status. The spend-alert
  // outbox retries on this boolean, so any failed recipient means the dispatch
  // was refused. A body that does not parse keeps the previous reading of an
  // accepted dispatch for a legacy sender; under STS it is an unconfirmed
  // dispatch (captured, never recorded as delivered).
  //
  // One dispatch id per call lets worker-side logs correlate with the
  // client-side warning/capture for the same dispatch. Context stays free of
  // recipient identifiers: counts and stable failure reasons only.
  const dispatchId = crypto.randomUUID();
  const tags = {
    source: 'notifications-worker-client',
    endpoint: DISPATCH_ENDPOINT.tag,
    kind: body.kind,
  };
  try {
    for (let attempt = 0; ; attempt++) {
      const result = await postInternal(endpoint, body, {
        timeoutMs: attempt === 0 ? endpoint.firstAttemptTimeoutMs : DISPATCH_ENDPOINT.timeoutMs,
        headers: { 'X-Dispatch-Id': dispatchId },
      });

      if (!result.ok) {
        captureException(result.error, {
          tags,
          extra: { status: result.status, kind: body.kind, dispatchId, attempt: attempt + 1 },
        });
        return false;
      }

      const payload: unknown = await result.response.json().catch(() => null);
      const parsed = internalDispatchResponseSchema.safeParse(payload);
      if (!parsed.success) {
        // A legacy sender keeps the previous reading of an unreadable body as an
        // accepted dispatch. An STS sender (the gateway low-balance edge, or a web
        // edge on `sts`) must not: the acknowledgement is unconfirmed, so the
        // outbox may retry instead of recording a delivery nobody verified.
        if (!endpoint.credentialIsSts) return true;
        captureException(
          new Error('Notifications worker returned an unreadable dispatch acknowledgement'),
          {
            tags: { ...tags, failure_scope: 'unconfirmed' },
            extra: {
              kind: body.kind,
              dispatchId,
              status: result.response.status,
              reason: 'invalid_acknowledgement',
            },
          }
        );
        return false;
      }
      const failed = parsed.data.perRecipient.filter(recipient => recipient.outcome === 'failed');
      const totalRecipients = parsed.data.perRecipient.length;
      const failedCount = failed.length;
      if (failedCount === 0) {
        return true;
      }

      // Failure reasons come from the worker as stable tokens; aggregate them
      // so the context carries the failure shape without any recipient id.
      const failureReasons: Record<string, number> = {};
      for (const recipient of failed) {
        const reason = recipient.reason ?? 'unknown';
        failureReasons[reason] = (failureReasons[reason] ?? 0) + 1;
      }

      // A retry re-POSTs the same body and is safe under the channel DO's
      // idempotency record: a recipient already delivered answers `duplicate`,
      // and one whose Expo ticket failure was terminal (an invalid or expired
      // push token) recorded `failed` and also answers `duplicate`. These
      // dispatch kinds are badge-less and set no rate limit, so the DO writes
      // no `pending` marker for them and a transient failure left no record at
      // all — the retry simply re-sends it, which is what the retry is for.
      //
      // Every recipient of a multi-recipient dispatch failing at once points
      // at the worker or Expo rather than one transient send, so it alerts on
      // the first response. A single-recipient failure is indistinguishable
      // from one transient send and falls through to the bounded retry below;
      // if the failure was terminal, the retry answers `duplicate` and the
      // dispatch is accepted without alerting.
      if (totalRecipients > 1 && failedCount === totalRecipients) {
        const error = new Error(
          `Notifications worker dispatch failed for all ${totalRecipients} recipients`
        );
        captureException(error, {
          tags: { ...tags, failure_scope: 'all' },
          extra: {
            kind: body.kind,
            dispatchId,
            failedRecipients: failedCount,
            totalRecipients,
            failureReasons,
          },
        });
        return false;
      }

      const retryDelay = DISPATCH_RETRY_DELAYS_MS[attempt];
      if (retryDelay === undefined) {
        const error = new Error(
          `Notifications worker dispatch failed for ${failedCount} recipient${failedCount === 1 ? '' : 's'} after ${attempt + 1} attempts`
        );
        captureException(error, {
          tags: { ...tags, failure_scope: 'partial' },
          extra: {
            kind: body.kind,
            dispatchId,
            failedRecipients: failedCount,
            totalRecipients,
            failureReasons,
            attempts: attempt + 1,
          },
        });
        return false;
      }

      // A failure that a retry may still deliver is logged, not captured: a
      // single transient recipient failure must not page anyone.
      console.warn('[notifications-worker-client] dispatch failed for some recipients; retrying', {
        kind: body.kind,
        dispatchId,
        failedRecipients: failedCount,
        totalRecipients,
        failureReasons,
        attempt: attempt + 1,
      });
      await sleep(retryDelay);
    }
  } catch (error) {
    captureException(error, {
      tags,
      extra: { kind: body.kind, dispatchId },
    });
    return false;
  }
}

export async function dispatchLowBalancePush(
  input: Omit<InternalDispatchLowBalanceRequest, 'kind'>
): Promise<void> {
  await dispatchInternal({ kind: 'low_balance', ...input });
}

/**
 * Dispatches a spend-alert push. Unlike the email-backed dispatchers above,
 * this exposes the worker's acceptance so the spend-alert delivery drain can
 * reschedule a dispatch the worker refused instead of marking it delivered.
 * It still never rejects.
 */
export async function dispatchSpendAlertPush(
  input: Omit<InternalDispatchSpendAlertRequest, 'kind'>
): Promise<boolean> {
  return dispatchInternal({ kind: 'spend_alert', ...input });
}

export async function dispatchAgentBriefingPush(
  input: Omit<InternalDispatchAgentBriefingRequest, 'kind'>
): Promise<boolean> {
  return dispatchInternal({ kind: 'agent_briefing', ...input });
}

export async function dispatchSecurityFindingPush(
  input: Omit<InternalDispatchSecurityFindingRequest, 'kind'>
): Promise<void> {
  await dispatchInternal({ kind: 'security_finding', ...input });
}

export async function dispatchSecurityLifecyclePush(
  input: Omit<InternalDispatchSecurityLifecycleRequest, 'kind'>
): Promise<void> {
  await dispatchInternal({ kind: 'security_lifecycle', ...input });
}

/**
 * Dispatches an account-security notice push. Never rejects; returns whether
 * the worker accepted it, so the caller can report a refused push alongside
 * the email it sends for the same event.
 */
export async function dispatchAccountSecurityPush(
  input: Omit<InternalDispatchAccountSecurityRequest, 'kind'>
): Promise<boolean> {
  return dispatchInternal({ kind: 'account_security', ...input });
}

/**
 * Ask the notifications worker to rebuild and re-deliver the glanceable
 * snapshot for one scope.
 *
 * Registering a replacement iOS activity token retires the previous live
 * `ios_activity` row, and only a delivery pass sends a retired token its `end`.
 * Those passes are otherwise driven by agent-session transitions, so without
 * this request an abandoned Lock Screen card waits on the next transition —
 * during a long-running task, minutes — and stays stacked under the new card.
 *
 * Best-effort like the dispatchers above: missing config, a network error, and
 * a non-OK response are logged/captured and swallowed. The registration that
 * retired the row has already committed, so a notification failure must never
 * fail it; the row stays retired and the next scheduled refresh still ends the
 * card.
 */
export async function refreshGlanceableScope(input: GlanceableScopeRefreshRequest): Promise<void> {
  const endpoint = await resolveInternalWorkerEndpoint(
    GLANCEABLE_REFRESH_ENDPOINT,
    WEB_DISPATCH_EDGE
  );
  if (!endpoint) {
    return;
  }

  const tags = {
    source: 'notifications-worker-client',
    endpoint: GLANCEABLE_REFRESH_ENDPOINT.tag,
  };
  try {
    const result = await postInternal(endpoint, input, {
      timeoutMs: endpoint.firstAttemptTimeoutMs,
    });
    if (!result.ok) {
      captureException(result.error, {
        tags,
        extra: { status: result.status },
      });
    }
  } catch (error) {
    captureException(error, {
      tags,
    });
  }
}
