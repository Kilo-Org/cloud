import { timingSafeEqual } from '@kilocode/encryption';
import { LOCAL_STS_ISSUER, STS_USAGE_PUBLISH } from '@kilocode/sts-contracts';
import {
  INTERNAL_CALLER_HEADER,
  callerLabel,
  internalAuthAnalyticsSink,
  observeInternalAuth,
  type InternalAuthAnalyticsBinding,
} from '@kilocode/worker-utils/internal-auth-observation';
import {
  createInternalServiceReceiver,
  type InternalReceiverEnv,
  type InternalRouteContract,
} from '@kilocode/worker-utils/internal-service-receiver';
import { logSafely } from './diagnostics';
import { stsVerifyConfig, USAGE_INGEST_RESOURCE_ORIGINS, type StsEnv } from './sts';

/**
 * Production requires STS without a selector. The staging publish switch preserves
 * the shared-secret default and can admit STS after its senders are configured.
 */
type PublishAuthMode = 'legacy' | 'dual' | 'sts';

export type PublishAuthEnv = StsEnv & {
  USAGE_INGEST_PUBLISH_SECRET?: string;
  USAGE_INGEST_PUBLISH_AUTH?: string;
  /** Item-9 counter rows `o11y` relays; this receiver's totals come only from that relay. */
  INTERNAL_AUTH_COUNTER?: InternalAuthAnalyticsBinding;
};

/**
 * Fields the accepted request's `usage_ingest_enqueue_start` line carries. Empty under `legacy`, so
 * that line keeps its shape; otherwise the credential that authenticated it, so the count of
 * requests the shared secret still authenticates can be read per caller, path and minute.
 */
export type PublishAuthFields = { auth?: 'legacy' | 'sts'; auth_caller?: string };

function publishAuthMode(env: PublishAuthEnv): PublishAuthMode | null {
  if (env.STS_ENVIRONMENT !== 'staging') return 'sts';
  const value = env.USAGE_INGEST_PUBLISH_AUTH;
  if (value === undefined || value === 'legacy') return 'legacy';
  return value === 'dual' || value === 'sts' ? value : null;
}

export type PublishPath = '/usage' | '/enkrypt-usage' | '/exa-usage';

/**
 * The one STS workload each publish path accepts, from the publishers in this repository: the AI
 * gateway's LLM proxy publishes LLM and Enkrypt usage, and only the web app's `/api/exa` route
 * publishes Exa usage. A valid token of any other workload is refused before the body is read.
 */
export const PUBLISH_WORKLOADS: Readonly<Record<PublishPath, string>> = {
  '/usage': 'ai-gateway',
  '/enkrypt-usage': 'ai-gateway',
  '/exa-usage': 'web',
};

/** The observation label of each publish path (design section 9.4, item 9). */
const PUBLISH_ROUTE_LABELS: Readonly<Record<PublishPath, string>> = {
  '/usage': 'usage_publish',
  '/enkrypt-usage': 'enkrypt_usage_publish',
  '/exa-usage': 'exa_usage_publish',
};

/**
 * The publish routes' legacy credential shares `Authorization` with their STS bearer, so
 * `authorizePublish` separates the two families before admission and the receiver's
 * mixed-credential guard names a header this Worker never reads. A request carrying it is
 * malformed and earns the receiver's 400, never an admission.
 */
const NO_SEPARATE_LEGACY_HEADER = 'x-usage-ingest-legacy-credential';

function publishRoute(path: PublishPath): InternalRouteContract {
  return {
    label: PUBLISH_ROUTE_LABELS[path],
    scope: STS_USAGE_PUBLISH.scope,
    workloads: [PUBLISH_WORKLOADS[path]],
    legacyHeader: NO_SEPARATE_LEGACY_HEADER,
  };
}

const RECEIVER_ROUTES: Readonly<Record<PublishPath, InternalRouteContract>> = {
  '/usage': publishRoute('/usage'),
  '/enkrypt-usage': publishRoute('/enkrypt-usage'),
  '/exa-usage': publishRoute('/exa-usage'),
};

/** The local run's own origin, named by the receiver for the loopback issuer. */
const PUBLISH_LOCAL_ORIGIN = 'http://localhost:8787';

/**
 * The one strict STS receiver of the publish routes: its verifier cache, workload check and RFC
 * 9728 challenge are shared with every other Worker. The local run's own origin is fixed too; no
 * deployed block names a loopback issuer.
 */
const publishReceiver = createInternalServiceReceiver({
  receiver: 'usage-ingest',
  audience: STS_USAGE_PUBLISH.audience,
  routes: Object.values(RECEIVER_ROUTES),
  resourceOrigins: USAGE_INGEST_RESOURCE_ORIGINS,
  localOrigin: PUBLISH_LOCAL_ORIGIN,
});

/** The receiver reads the loopback issuer under `STS_ISSUER`; this Worker's var is `STS_URL`. */
function receiverEnv(env: PublishAuthEnv): InternalReceiverEnv {
  return { STS_ENVIRONMENT: env.STS_ENVIRONMENT, STS_ISSUER: env.STS_URL };
}

/**
 * A compact JWS bearer, the only form an STS token takes; under `dual` only such a bearer reaches
 * the verifier.
 */
const JWS_BEARER = /^Bearer +[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+ *$/i;

function errorResponse(error: string, status: number): Response {
  return Response.json({ error }, { status });
}

/**
 * The RFC 9728 metadata named by the publish routes' challenges, served whenever
 * STS admission is enabled and its issuer and environment are valid. The receiver that answers
 * those challenges also owns the resource origin and issuer: the local issuer names the loopback
 * origin, every deployed issuer its environment's fixed origin, so discovery can never advertise
 * a different resource than the challenge it answers.
 */
export function publishResourceMetadata(env: PublishAuthEnv): Response | null {
  const mode = publishAuthMode(env);
  if (mode !== 'dual' && mode !== 'sts') return null;
  const configured = stsVerifyConfig(env);
  if (configured === null) return null;
  if (publishReceiver.stsProtectedResourceMetadata(receiverEnv(env)) === null) return null;
  const resource =
    configured.stsUrl === LOCAL_STS_ISSUER
      ? PUBLISH_LOCAL_ORIGIN
      : USAGE_INGEST_RESOURCE_ORIGINS[configured.environment];
  return Response.json(
    {
      resource,
      authorization_servers: [configured.stsUrl],
      scopes_supported: [STS_USAGE_PUBLISH.scope],
      bearer_methods_supported: ['header'],
      resource_name: 'Kilo usage ingest',
    },
    { headers: { 'cache-control': 'public, max-age=300' } }
  );
}

/**
 * Authenticates a publish request before its body is read. Under `dual`, a request that is not an
 * exact secret match and carries a compact JWS goes to STS verification, whose refusal is final:
 * it never falls back to the secret. Every other request keeps the secret's answers: 503 without a
 * configured secret, 401 otherwise. An STS caller must be the path's `PUBLISH_WORKLOADS` entry.
 */
export async function authorizePublish(
  request: Request,
  env: PublishAuthEnv,
  path: PublishPath,
  ctx: ExecutionContext | undefined
): Promise<PublishAuthFields | Response> {
  const mode = publishAuthMode(env);
  if (mode === null) {
    logSafely('warn', () => ({ event: 'usage_ingest_publish_auth_misconfigured', path }));
    return errorResponse('Service unavailable', 503);
  }
  // Each counter line also becomes one Analytics Engine data point that o11y relays into Axiom.
  // This receiver's totals use only the relay lines, not this Worker's own Logpush copies
  // (services/o11y/src/internal-auth-counter.ts).
  const counterSink = internalAuthAnalyticsSink(env.INTERNAL_AUTH_COUNTER);
  if (mode !== 'sts') {
    const secret = env.USAGE_INGEST_PUBLISH_SECRET;
    const authorization = request.headers.get('Authorization');
    const legacy = Boolean(
      secret && authorization && timingSafeEqual(authorization, `Bearer ${secret}`)
    );
    if (legacy) {
      observeInternalAuth(
        'usage-ingest',
        PUBLISH_ROUTE_LABELS[path],
        'legacy_shared_secret',
        callerLabel(request.headers.get(INTERNAL_CALLER_HEADER)),
        counterSink
      );
      return mode === 'legacy' ? {} : { auth: 'legacy' };
    }
    if (mode === 'legacy' || authorization === null || !JWS_BEARER.test(authorization)) {
      return secret
        ? errorResponse('Unauthorized', 401)
        : errorResponse('Service unavailable', 503);
    }
  }

  // Discovery refuses to name an issuer without `STS_URL`; admission must refuse the same
  // configuration rather than fall back to the environment's canonical issuer.
  if (env.STS_URL === undefined || env.STS_URL === '') {
    logSafely('warn', () => ({ event: 'usage_ingest_publish_auth_sts_unconfigured', path }));
    return errorResponse('Service unavailable', 503);
  }

  const waitUntil = (promise: Promise<unknown>) => {
    if (ctx === undefined) void promise;
    else ctx.waitUntil(promise);
  };
  let workload: string | undefined;
  const refusal = await publishReceiver.admitSts(request, receiverEnv(env), RECEIVER_ROUTES[path], {
    waitUntil,
    sink: counterSink,
    onStsVerified: verified => {
      workload = verified;
      observeInternalAuth(
        'usage-ingest',
        PUBLISH_ROUTE_LABELS[path],
        'sts',
        callerLabel(verified),
        counterSink
      );
    },
    onRefusal: (response, reason) => {
      logSafely('warn', () => ({
        event: 'usage_ingest_publish_auth_refused',
        path,
        status: response.status,
        reason: reason === 'workload_not_allowed' ? 'workload' : reason,
      }));
      return response;
    },
  });
  if (refusal !== null) return refusal;
  // `admitSts` reports its admission only through `onStsVerified`, which ran above.
  if (workload === undefined) {
    logSafely('warn', () => ({ event: 'usage_ingest_publish_auth_sts_unconfigured', path }));
    return errorResponse('Service unavailable', 503);
  }
  return { auth: 'sts', auth_caller: workload };
}
