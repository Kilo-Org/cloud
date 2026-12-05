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
import type { Context } from 'hono';
import type { HonoContext } from './hono-context.js';
import {
  BALANCE_BYPASS,
  INTERNAL_API_KEY_HEADER,
  INTERNAL_PROCEDURES,
  checkInternalApiKey,
  credentialAcceptance,
  logMisconfigured,
  logStsRefusal,
  stsResource,
  verifyServiceToken,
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
    family: 'code-review',
    label: 'code_review_billing_read',
  },
  /** `GET /internal/containers/billing/:type/:id/:instance` */
  containerBillingRead: {
    scope: STS_CLOUD_AGENT_NEXT_CONTAINER_BILLING_READ.scope,
    workloads: ['web'],
    family: 'containers',
    label: 'container_billing_read',
  },
  /** `GET /internal/byoc/vercel-enrollment/:organizationId` */
  byocEnrollmentOrganizationRead: {
    scope: STS_CLOUD_AGENT_NEXT_BYOC_ENROLLMENT_READ.scope,
    workloads: ['web'],
    family: 'byoc',
    label: 'byoc_enrollment_organization_read',
  },
  /** `GET /internal/byoc/vercel-enrollment/user/:userId` */
  byocEnrollmentUserRead: {
    scope: STS_CLOUD_AGENT_NEXT_BYOC_ENROLLMENT_READ.scope,
    workloads: ['web'],
    family: 'byoc',
    label: 'byoc_enrollment_user_read',
  },
  /** `GET /internal/byoc/vercel-runtime-identity` */
  byocRuntimeIdentityRead: {
    scope: STS_CLOUD_AGENT_NEXT_BYOC_RUNTIME_IDENTITY_READ.scope,
    workloads: ['web'],
    family: 'byoc',
    label: 'byoc_runtime_identity_read',
  },
  /** `POST /internal/byoc/vercel-snapshot-build/start` */
  byocSnapshotBuildStart: {
    scope: STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_START.scope,
    workloads: ['web'],
    family: 'byoc',
    label: 'byoc_snapshot_build_start',
  },
  /** `POST /internal/byoc/vercel-snapshot-build/cleanup` */
  byocSnapshotBuildCleanup: {
    scope: STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_CLEANUP.scope,
    workloads: ['web'],
    family: 'byoc',
    label: 'byoc_snapshot_build_cleanup',
  },
  /** `POST /internal/byoc/aws/setup` */
  byocAwsSetup: {
    scope: STS_CLOUD_AGENT_NEXT_BYOC_AWS_SETUP.scope,
    workloads: ['web'],
    family: 'byoc',
    label: 'byoc_aws_setup',
  },
  /** `POST /internal/streams/close` */
  streamsClose: {
    scope: STS_CLOUD_AGENT_NEXT_STREAMS_CLOSE.scope,
    workloads: ['web'],
    family: 'streams',
    label: 'streams_close',
  },
  /** `POST /internal/widgets/approval-key` */
  widgetApprovalKeyRead: {
    scope: STS_CLOUD_AGENT_NEXT_WIDGET_APPROVAL_KEY_READ.scope,
    workloads: ['web'],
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
 * The STS check alone; a refusal here is final and never reaches the shared secret. A request
 * without a service token gets the bare 401 challenge.
 */
async function stsCheck(
  c: Context<HonoContext>,
  route: InternalRoute,
  credential: string | null
): Promise<Response | null> {
  const { label } = INTERNAL_ROUTES[route];
  if (credential !== null && c.req.header(INTERNAL_API_KEY_HEADER) !== undefined) {
    // Two credentials: answer neither, so no request is decided by the weaker one.
    logStsRefusal(label, 400, 'mixed_credentials');
    return Response.json({ error: 'invalid_request' }, { status: 400, headers: NO_STORE });
  }
  const verdict = await verifyServiceToken(
    c.env,
    credential,
    INTERNAL_ROUTES[route],
    requestContext(c)
  );
  if (!verdict.ok) {
    logStsRefusal(label, verdict.status, verdict.reason);
    return verdict.response;
  }
  observeInternalAuth('cloud-agent-next', label, 'sts', callerLabel(verdict.workload));
  return null;
}

/**
 * Cloud Agent routes whose Web sender still sends the legacy shared secret. Production admits both
 * credentials for them until the sender switches to STS; every other route takes STS only. Remove
 * a route here in the same change that switches its Web sender.
 */
const LEGACY_SENDER_ROUTES: Partial<Record<InternalRoute, true>> = { byocAwsSetup: true };

function internalRoutesAcceptance(env: Env, route: InternalRoute) {
  if (env.ENVIRONMENT !== 'production') {
    return credentialAcceptance(env.INTERNAL_ROUTES_CREDENTIAL_ACCEPT);
  }
  return credentialAcceptance(LEGACY_SENDER_ROUTES[route] ? 'legacy-and-sts' : 'sts-only');
}

/**
 * The guard of one `/internal/*` route: null admits, a response refuses. `legacy-only` builds no
 * verifier and reads no new header.
 */
export async function requireInternalApi(
  c: Context<HonoContext>,
  route: InternalRoute
): Promise<Response | null> {
  const acceptance = internalRoutesAcceptance(c.env, route);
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
  return stsCheck(c, route, credential);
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
  for (const route of Object.keys(INTERNAL_ROUTES) as InternalRoute[]) {
    if (internalRoutesAcceptance(env, route)?.sts) scopes.add(INTERNAL_ROUTES[route].scope);
  }
  if (credentialAcceptance(env.INTERNAL_CREDENTIAL_ACCEPT)?.sts) {
    for (const procedure of Object.values(INTERNAL_PROCEDURES)) scopes.add(procedure.scope);
    scopes.add(BALANCE_BYPASS.scope);
  }
  if (scopes.size === 0) return null;
  const config = stsResource(env.STS_ENVIRONMENT, env.STS_ISSUER);
  if ('error' in config) return null;
  return Response.json(
    {
      resource: config.resource,
      authorization_servers: [config.issuer],
      scopes_supported: [...scopes],
    },
    { headers: { 'cache-control': 'public, max-age=300' } }
  );
}
