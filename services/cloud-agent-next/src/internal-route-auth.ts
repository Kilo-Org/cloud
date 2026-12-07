import {
  STS_CLOUD_AGENT_NEXT_BYOC_AWS_SETUP,
  STS_CLOUD_AGENT_NEXT_BYOC_ENROLLMENT_READ,
  STS_CLOUD_AGENT_NEXT_BYOC_RUNTIME_IDENTITY_READ,
  STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_CLEANUP,
  STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_START,
  STS_CLOUD_AGENT_NEXT_CODE_REVIEW_BILLING_READ,
  STS_CLOUD_AGENT_NEXT_CONTAINER_BILLING_READ,
  STS_CLOUD_AGENT_NEXT_STREAMS_CLOSE,
  STS_CLOUD_AGENT_NEXT_WIDGET_APPROVAL_KEY_READ,
} from '@kilocode/sts-contracts';
import {
  INTERNAL_CALLER_HEADER,
  INTERNAL_SERVICE_AUTHORIZATION_HEADER,
  callerLabel,
  observeInternalAuth,
} from '@kilocode/worker-utils/internal-auth-observation';
import { internalCredentialAcceptance } from '@kilocode/worker-utils/internal-service-receiver';
import type { Context } from 'hono';
import type { HonoContext } from './hono-context.js';
import {
  BALANCE_BYPASS,
  INTERNAL_API_KEY_HEADER,
  INTERNAL_PROCEDURES,
  ORG_PENDING_INTERACTIONS_FORWARD,
  checkInternalApiKey,
  internalServiceReceiver,
  logMisconfigured,
  logStsRefusal,
  type ServiceContract,
} from './internal-service-auth.js';
import { requestContext } from './request-context.js';
import type { Env } from './types.js';

/**
 * One Hono `/internal/*` HTTP route's contract: its STS scope and workloads, its legacy
 * observation family (the pre-phase-4 counter label, unchanged) and its own fixed label, used for
 * every verified STS acceptance and every STS refusal. Every value is fixed in code, never
 * derived from the request.
 */
type InternalRouteContract = ServiceContract & {
  family: 'byoc' | 'code-review' | 'containers' | 'streams' | 'widgets';
  label: string;
  /** The header the legacy check reads, so the receiver refuses a request carrying both. */
  legacyHeader: string;
};

/**
 * One entry per guarded HTTP route, each on its registered `STS_CLOUD_AGENT_NEXT_*` scope. Only
 * `web` calls these routes today, so only `web` is admitted.
 */
export const INTERNAL_ROUTES = {
  /** `GET /internal/code-review/billing/:type/:id` */
  codeReviewBillingRead: {
    scope: STS_CLOUD_AGENT_NEXT_CODE_REVIEW_BILLING_READ.scope,
    workloads: ['web'],
    legacyHeader: 'x-internal-api-key',
    family: 'code-review',
    label: 'code_review_billing_read',
  },
  /** `GET /internal/containers/billing/:type/:id/:instance` */
  containerBillingRead: {
    scope: STS_CLOUD_AGENT_NEXT_CONTAINER_BILLING_READ.scope,
    workloads: ['web'],
    legacyHeader: 'x-internal-api-key',
    family: 'containers',
    label: 'container_billing_read',
  },
  /** `GET /internal/byoc/vercel-enrollment/:organizationId` */
  byocEnrollmentOrganizationRead: {
    scope: STS_CLOUD_AGENT_NEXT_BYOC_ENROLLMENT_READ.scope,
    workloads: ['web'],
    legacyHeader: 'x-internal-api-key',
    family: 'byoc',
    label: 'byoc_enrollment_organization_read',
  },
  /** `GET /internal/byoc/vercel-enrollment/user/:userId` */
  byocEnrollmentUserRead: {
    scope: STS_CLOUD_AGENT_NEXT_BYOC_ENROLLMENT_READ.scope,
    workloads: ['web'],
    legacyHeader: 'x-internal-api-key',
    family: 'byoc',
    label: 'byoc_enrollment_user_read',
  },
  /** `GET /internal/byoc/vercel-runtime-identity` */
  byocRuntimeIdentityRead: {
    scope: STS_CLOUD_AGENT_NEXT_BYOC_RUNTIME_IDENTITY_READ.scope,
    workloads: ['web'],
    legacyHeader: 'x-internal-api-key',
    family: 'byoc',
    label: 'byoc_runtime_identity_read',
  },
  /** `POST /internal/byoc/vercel-snapshot-build/start` */
  byocSnapshotBuildStart: {
    scope: STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_START.scope,
    workloads: ['web'],
    legacyHeader: 'x-internal-api-key',
    family: 'byoc',
    label: 'byoc_snapshot_build_start',
  },
  /** `POST /internal/byoc/vercel-snapshot-build/cleanup` */
  byocSnapshotBuildCleanup: {
    scope: STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_CLEANUP.scope,
    workloads: ['web'],
    legacyHeader: 'x-internal-api-key',
    family: 'byoc',
    label: 'byoc_snapshot_build_cleanup',
  },
  /** `POST /internal/byoc/aws/setup` */
  byocAwsSetup: {
    scope: STS_CLOUD_AGENT_NEXT_BYOC_AWS_SETUP.scope,
    workloads: ['web'],
    legacyHeader: 'x-internal-api-key',
    family: 'byoc',
    label: 'byoc_aws_setup',
  },
  /** `POST /internal/streams/close` */
  streamsClose: {
    scope: STS_CLOUD_AGENT_NEXT_STREAMS_CLOSE.scope,
    workloads: ['web'],
    legacyHeader: 'x-internal-api-key',
    family: 'streams',
    label: 'streams_close',
  },
  /** `POST /internal/widgets/approval-key` */
  widgetApprovalKeyRead: {
    scope: STS_CLOUD_AGENT_NEXT_WIDGET_APPROVAL_KEY_READ.scope,
    workloads: ['web'],
    legacyHeader: 'x-internal-api-key',
    family: 'widgets',
    label: 'widget_approval_key_read',
  },
} as const satisfies Record<string, InternalRouteContract>;
export type InternalRoute = keyof typeof INTERNAL_ROUTES;

const NO_STORE = { 'cache-control': 'no-store' };

/** The pre-phase-4 check, unchanged: `INTERNAL_API_SECRET` in `x-internal-api-key`. */
async function legacyCheck(
  c: Context<HonoContext>,
  route: InternalRoute
): Promise<Response | null> {
  const key = await checkInternalApiKey(
    c.req.header(INTERNAL_API_KEY_HEADER),
    c.env,
    requestContext(c)
  );
  if (key === 'unconfigured') return c.text('Internal API secret not configured', 500);
  if (key === 'mismatch') return c.text('Invalid or missing internal API key', 401);
  observeInternalAuth(
    'cloud-agent-next',
    INTERNAL_ROUTES[route].family,
    'legacy_shared_secret',
    callerLabel(c.req.header(INTERNAL_CALLER_HEADER) ?? null)
  );
  return null;
}

/**
 * The STS check alone; a refusal here is final and never reaches the shared secret. The shared
 * receiver reads the service header, refuses both credentials together and names its own RFC 9728
 * challenge; the refusal is logged under this route's fixed label.
 */
async function stsCheck(c: Context<HonoContext>, route: InternalRoute): Promise<Response | null> {
  const { label } = INTERNAL_ROUTES[route];
  const ctx = requestContext(c);
  return internalServiceReceiver.admitSts(c.req.raw, c.env, INTERNAL_ROUTES[route], {
    waitUntil: promise => ctx?.waitUntil(promise),
    onStsVerified: workload =>
      observeInternalAuth('cloud-agent-next', label, 'sts', callerLabel(workload)),
    onRefusal: (response, reason) => {
      logStsRefusal(label, response.status, reason);
      return response;
    },
  });
}

/** Production admits only STS on every route; other environments read their own selector. */
function internalRoutesAcceptance(env: Env) {
  return internalCredentialAcceptance(env.INTERNAL_ROUTES_CREDENTIAL_ACCEPT, {
    production: env.ENVIRONMENT === 'production',
  });
}

/**
 * The guard of one `/internal/*` route: null admits, a response refuses. `legacy-only` builds no
 * verifier and reads no new header.
 */
export async function requireInternalApi(
  c: Context<HonoContext>,
  route: InternalRoute
): Promise<Response | null> {
  const acceptance = internalRoutesAcceptance(c.env);
  if (acceptance === null) {
    logMisconfigured('accept_mode');
    return Response.json({ error: 'server_misconfigured' }, { status: 500, headers: NO_STORE });
  }
  const credential = acceptance.sts
    ? (c.req.header(INTERNAL_SERVICE_AUTHORIZATION_HEADER) ?? null)
    : null;
  // Without a service token, `legacy-and-sts` runs the legacy path; `sts-only` never reads the
  // secret.
  if (credential === null && acceptance.legacy) return legacyCheck(c, route);
  if (!acceptance.sts) return c.text('Invalid or missing internal API key', 401);
  return stsCheck(c, route);
}

/**
 * `GET /.well-known/oauth-protected-resource/internal` (RFC 9728): the metadata every STS challenge
 * names. It answers only while some guard admits STS and `STS_ENVIRONMENT` resolves; otherwise
 * null, and the route answers the Worker's ordinary 404, so the legacy default serves nothing.
 * Everything comes from configuration and code: the fixed canonical resource, the STS issuer of
 * the configured environment, and the scopes of exactly the guards whose mode admits STS. Service
 * tokens ride in `x-kilo-service-authorization` and `x-kilo-balance-bypass-authorization`, not
 * `Authorization`, so no `bearer_methods_supported` is claimed.
 */
export function internalResourceMetadata(env: Env): Response | null {
  const scopes = new Set<string>();
  if (internalRoutesAcceptance(env)?.sts) {
    for (const route of Object.values(INTERNAL_ROUTES)) scopes.add(route.scope);
  }
  if (
    internalCredentialAcceptance(env.INTERNAL_CREDENTIAL_ACCEPT, {
      production: env.ENVIRONMENT === 'production',
    })?.sts
  ) {
    for (const procedure of Object.values(INTERNAL_PROCEDURES)) scopes.add(procedure.scope);
    scopes.add(BALANCE_BYPASS.scope);
  }
  if (env.UTS_FEED !== undefined) {
    scopes.add(ORG_PENDING_INTERACTIONS_FORWARD.scope);
  }
  if (scopes.size === 0) return null;
  return internalServiceReceiver.stsProtectedResourceMetadata(env, { scopes: [...scopes] });
}
