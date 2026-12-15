import { timingSafeEqual } from '@kilocode/encryption';
import { NextResponse } from 'next/server';
import { waitUntil } from '@vercel/functions';
import {
  AccessTokenHeaderSchema,
  STS_WEB_BOT_LINK_VALIDATE,
  STS_WEB_BOT_SESSION_CALLBACK,
  STS_WEB_CLOUD_AGENT_BOT_AUTHORIZE,
  STS_WEB_SECURITY_ANALYSIS_CALLBACK,
  STS_WEB_CODE_REVIEW_AGENT_CALLBACK,
  STS_WEB_CODE_REVIEW_STATUS_CALLBACK,
  STS_WEB_MCP_CATALOG_TOKEN_MINT,
  STS_WEB_MODELS_HEALTH_READ,
  STS_WEB_CODE_REVIEWS_HEALTH_READ,
  STS_WEB_DISPATCH_HEALTH_READ,
  STS_WEB_UPTIME_READ,
  STS_WEB_PAGES_AUTH_EXCHANGE,
  STS_WEB_PAGES_AUTH_ORGANIZATION_MEMBERS_READ,
  STS_WEB_SECURITY_NOTIFICATIONS_DISPATCH,
  STS_WEB_AUTO_ROUTING_POOL_PINS_WRITE,
  STS_WEB_AUTO_ROUTING_PRODUCTION_PROFILE_READ,
  STS_WEB_BYOC_CREDENTIALS_READ,
  STS_WEB_BYOC_CREDENTIALS_WRITE,
  STS_WEB_COMPUTE_BALANCE_ALERT,
  STS_WEB_GLANCEABLE_SNAPSHOT_READ,
  STS_WEB_HOSTED_WORKSPACE_PULL_REQUESTS_REFRESH,
  STS_WEB_SCIM_SYNC,
  STS_WEB_SECURITY_NOTIFICATIONS_LIFECYCLE,
  STS_WEB_USAGE_RECEIPTS_READ,
  STS_WEB_USER_DATA_EXPORT_READY,
  STS_WEB_KILOCLAW_BILLING_SIDE_EFFECTS_WRITE,
  STS_WEB_KILOCLAW_INSTANCE_READY_WRITE,
  STS_WEB_KILOCLAW_SCHEDULED_ACTIONS_WRITE,
  STS_WEB_INTERNAL_READ_PROXY_ELIGIBILITY_READ,
  type StsEnvironment,
} from '@kilocode/sts-contracts';
import {
  createVerifier,
  httpJwksSource,
  inspectBearerScope,
  type Verifier,
  type VerifyFailure,
} from '@kilocode/verify';
import {
  UTS_AUTOMATION_RUNTIME_ADMISSION_SCOPE,
  UTS_ORGS_LIST_SCOPE,
  UTS_SECURITY_PRINCIPAL_SCOPE,
  UTS_SIGN_IN_CREATE_SCOPE,
  UTS_SIGN_IN_RESOLVE_SCOPE,
  UTS_SSO_RESOLVE_SCOPE,
  UTS_WORK_GRANT_LINK_SCOPE,
} from '@kilocode/uts-contracts';
import { STS_URL } from '@kilocode/web-shared/lib/config.server';
import { APP_URL, resolveAppUrl } from '@kilocode/web-shared/lib/constants';
import {
  INTERNAL_CALLER_HEADER,
  callerLabel,
  observeInternalAuth,
} from '@kilocode/worker-utils/internal-auth-observation';
import { readInternalApiSecret } from '@kilocode/web-shared/lib/internal-api-secret';
import {
  isOutsideVercel,
  stsAdditionalIssuersOfDeployment,
  stsEnvironmentOfRuntime,
  stsIssuerOfDeployment,
} from '@kilocode/web-shared/lib/sts-deployment';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';

// Both headers carry the same shared secret; the two spellings come from
// different internal callers and must be accepted interchangeably.
//
// `route` is the receiving route family, a literal at each call site, and only labels the
// observation line (design section 9.4, item 9): one accepted request reports that a shared secret
// authenticated here, so the kill-date gate can count what still arrives that way.
export async function authorizeInternalApiRequest(
  request: Request,
  route: string
): Promise<NextResponse | null> {
  const secret =
    request.headers.get('x-internal-api-key') ?? request.headers.get('x-internal-secret');
  // A request without a credential is refused without reading the expected value.
  const expected = secret ? await readInternalApiSecret() : '';

  if (!expected || !secret || !timingSafeEqual(secret, expected)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  observeInternalAuth(
    'web',
    route,
    'legacy_shared_secret',
    callerLabel(request.headers.get(INTERNAL_CALLER_HEADER))
  );
  return null;
}

// ---------------------------------------------------------------------------------------------
// STS service tokens on the web app's internal routes (design 6.5: the shared internal API secret
// and the derived callback tokens move to STS service tokens, one scope per sender boundary).
// ---------------------------------------------------------------------------------------------

const LOOPBACK_HOSTNAMES: Record<string, true> = {
  localhost: true,
  '127.0.0.1': true,
  '[::1]': true,
};

const NO_STORE = { 'cache-control': 'no-store' };

/**
 * The STS-protected resource every receiver edge of this module lives under, and its RFC 9728
 * document (section 3.1), which their challenges name. The origin's own document describes the UTS
 * `kilo-api` resource, so an STS challenge must never name that one.
 */
const INTERNAL_RESOURCE_PATH = '/api/internal';
const INTERNAL_RESOURCE_METADATA_PATH = `/.well-known/oauth-protected-resource${INTERNAL_RESOURCE_PATH}`;

export type WebStsDeployment = {
  environment: StsEnvironment;
  issuer: string;
  origin: string;
  /** Further accepted STS issuers from `STS_ISSUER_SECONDARY`; absent accepts the primary alone. */
  additionalIssuers?: readonly string[];
};

/**
 * This deployment's STS environment (`stsEnvironmentOfRuntime`), its issuer, which `STS_URL` must
 * name (its environment's, or the loopback `sts-local` issuer a local run serves), and the app's
 * canonical origin from `APP_URL`: the production app origin, or an `http:` or `https:`
 * loopback origin outside Vercel. Never the request's Host. Null: no STS token can be accepted
 * (503).
 */
export async function webStsDeployment(): Promise<WebStsDeployment | null> {
  const environment = stsEnvironmentOfRuntime(process.env);
  if (environment === null) return null;
  const issuer = stsIssuerOfDeployment(process.env, STS_URL);
  if (issuer === null) return null;
  const additionalIssuers = stsAdditionalIssuersOfDeployment(process.env, environment, issuer);
  if (additionalIssuers === null) return null;
  // A bad local `PORT` leaves `APP_URL` unparsable: no STS deployment rather than a thrown request.
  if (!URL.canParse(APP_URL)) return null;
  const app = new URL(APP_URL);
  // Outside Vercel is the local deployment: it accepts a loopback origin. A Vercel deployment must
  // serve the canonical production app origin, so a preview's own origin never accepts a token.
  const local = isOutsideVercel(process.env);
  const canonical = local
    ? (app.protocol === 'http:' || app.protocol === 'https:') &&
      LOOPBACK_HOSTNAMES[app.hostname] === true
    : environment === 'production' && app.origin === resolveAppUrl({ nodeEnv: 'production' });
  return canonical ? { environment, issuer, origin: app.origin, additionalIssuers } : null;
}

export function internalMetadataUrl(origin: string): string {
  return `${origin}${INTERNAL_RESOURCE_METADATA_PATH}`;
}

/**
 * One verifier, so one STS key-set cache, for every internal route of audience `web` (design
 * section 7), rebuilt only if the deployment's issuer, environment or origin changes.
 */
let verifier: { key: string; instance: Verifier<false> } | null = null;

function verifierFor(deployment: WebStsDeployment): Verifier<false> {
  const additionalIssuers = deployment.additionalIssuers ?? [];
  const key = `${deployment.issuer}|${deployment.environment}|${deployment.origin}|${additionalIssuers.join(',')}`;
  if (verifier?.key !== key) {
    verifier = {
      key,
      instance: createVerifier({
        audience: 'web',
        environment: deployment.environment,
        resourceMetadataUrl: internalMetadataUrl(deployment.origin),
        sts: {
          issuer: deployment.issuer,
          ...(additionalIssuers.length === 0 ? {} : { additionalIssuers }),
          jwks: httpJwksSource(deployment.issuer),
        },
      }),
    };
  }
  return verifier.instance;
}

/** Fixed fields only; never a credential, a claim value or a configured value. */
function log(event: string, fields: Record<string, string | number>): void {
  console.warn(JSON.stringify({ event, ...fields }));
}

/**
 * One scope a route accepts and a workload STS policy grants it to. `caller` is the fixed
 * observation label of that workload, never a value from the request.
 */
export type ServiceGrant = { scope: string; workload: string; caller: string };

/** The refusal of a route's own check, with the route's RFC 9728 challenge. */
export function insufficientScope(scope: string, resourceMetadataUrl: string): Response {
  return Response.json(
    { error: 'insufficient_scope', scope },
    {
      status: 403,
      headers: {
        ...NO_STORE,
        'www-authenticate': `Bearer error="insufficient_scope", scope="${scope}", resource_metadata="${resourceMetadataUrl}"`,
      },
    }
  );
}

function failureResponseFor(failure: VerifyFailure, origin: string, metadata: string): Response {
  const shared = `resource_metadata="${internalMetadataUrl(origin)}"`;
  const routed = `resource_metadata="${metadata}"`;
  const headers: Record<string, string> = { ...failure.headers };
  const challenge = headers['www-authenticate'];
  if (challenge !== undefined && shared !== routed) {
    headers['www-authenticate'] = challenge.replace(shared, () => routed);
  }
  return failure.body === null
    ? new Response(null, { status: failure.status, headers })
    : Response.json(failure.body, { status: failure.status, headers });
}

export type ServiceTokenCheck<G extends ServiceGrant = ServiceGrant> =
  | { ok: true; grant: G }
  | { ok: false; response: Response; status: number; error: string; reason: string };

/**
 * Verifies the request's STS bearer for one of `grants`: audience `web`, the deployment's issuer
 * and `env`, a registered scope equal to the grant's, then the grant's workload. The bearer's own
 * `scope` claim selects the grant to check, so one verification answers the request; several
 * workloads may share that scope. An absent or unknown hint keeps the first grant's verification
 * and refusal, the answer a bearer that cannot name one of these scopes receives. Nothing here
 * ever falls back to another credential. `resourceMetadataUrl` is the document the refusal's
 * challenge names.
 */
export async function verifyServiceToken<G extends ServiceGrant>(
  request: Request,
  deployment: WebStsDeployment,
  grants: readonly G[],
  resourceMetadataUrl: string
): Promise<ServiceTokenCheck<G>> {
  const instance = verifierFor(deployment);
  const [firstGrant] = grants;
  if (firstGrant === undefined) throw new Error('verifyServiceToken needs at least one grant');
  const inspection = inspectBearerScope(request.headers.get('authorization'));
  const scopeHint = inspection?.scopeHint ?? null;
  const grant =
    (scopeHint !== null && grants.find(candidate => candidate.scope === scopeHint)) || firstGrant;
  const result = await instance.verify(
    request,
    { issuer: 'sts', scope: grant.scope },
    { waitUntil },
    inspection ?? undefined
  );
  if (!result.ok) {
    return {
      ok: false,
      response: failureResponseFor(result, deployment.origin, resourceMetadataUrl),
      status: result.status,
      error: result.error ?? 'missing_credential',
      reason: result.reason,
    };
  }
  const caller = result.caller;
  const matched =
    caller.kind === 'service' &&
    grants.find(
      candidate => candidate.scope === grant.scope && candidate.workload === caller.workload
    );
  if (matched) return { ok: true, grant: matched };
  return {
    ok: false,
    response: insufficientScope(grant.scope, resourceMetadataUrl),
    status: 403,
    error: 'insufficient_scope',
    reason: 'workload',
  };
}

export type InternalServiceAdmission =
  | { ok: true; deployment: WebStsDeployment }
  | { ok: false; response: Response };

/**
 * One internal route's whole admission: this deployment's STS, then the request's service token for
 * one of `grants`, whose challenge names the `/api/internal` resource. A deployment without STS
 * answers 503 with the route's own `unavailableBody`, never a legacy credential check.
 */
export async function verifyInternalServiceCall<G extends ServiceGrant>(
  request: Request,
  grants: readonly G[],
  unavailableBody: Record<string, unknown>
): Promise<InternalServiceAdmission> {
  const deployment = await webStsDeployment();
  if (!deployment) {
    return {
      ok: false,
      response: Response.json(unavailableBody, { status: 503, headers: NO_STORE }),
    };
  }
  const auth = await verifyServiceToken(
    request,
    deployment,
    grants,
    internalMetadataUrl(deployment.origin)
  );
  return auth.ok ? { ok: true, deployment } : { ok: false, response: auth.response };
}

type ReceiverMode = 'legacy' | 'dual' | 'sts';

/**
 * One receiving edge: its non-production switch, how its legacy credential travels and the grants
 * STS policy gives its senders.
 * - `nonProductionSwitch`: an unset variable, an empty value or `legacy` keeps only the route's
 *   legacy check outside production; `dual` also accepts an STS token; `sts` accepts only the
 *   token. Any other value refuses every request with 503. Production always requires an STS token,
 *   whatever the variable says.
 * - `legacyHeaders`: every header the route's legacy check reads.
 * - `bearerSecret`: the legacy secret travels as `Authorization: Bearer <secret>`, the header an
 *   STS token uses too. Under `dual` the route's legacy check runs first on every bearer and an
 *   exact match is legacy; under `sts` every bearer is an STS token and the secret is never read.
 * - `dualPhase`: the edge keeps accepting its legacy credential beside the STS token in
 *   production, on the same grants, until its external sender retires. Production reads no switch
 *   for it; the follow-up that removes the legacy arm deletes this field, and production pins the
 *   edge to STS like every other one.
 */
type ReceiverEdge = {
  nonProductionSwitch?: string;
  legacyHeaders?: readonly string[];
  bearerSecret?: true;
  dualPhase?: true;
  grants: readonly [ServiceGrant, ...ServiceGrant[]];
};

const SECRET_HEADERS = ['x-internal-api-key', 'x-internal-secret'] as const;

/**
 * Whether a bearer can be an STS service token at all: a JWS whose protected header is the access
 * token envelope STS mints. Only signature verification authorizes a caller; this only decides
 * which refusal contract applies, so a stale shared secret keeps the route's own answer while a
 * genuine STS token reaches the verifier and its challenge.
 */
function isStsServiceTokenCandidate(token: string | null): boolean {
  if (token === null) return false;
  const segments = token.split('.');
  if (segments.length !== 3) return false;
  const base64 = segments[0].replace(/-/g, '+').replace(/_/g, '/');
  try {
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const header: unknown = JSON.parse(atob(padded));
    return AccessTokenHeaderSchema.safeParse(header).success;
  } catch {
    return false;
  }
}

/**
 * Every header that carries a legacy internal credential on some web route. An STS bearer beside
 * any of them is two credential families, refused with 400 whatever the route reads.
 */
const LEGACY_CREDENTIAL_HEADERS = [
  ...SECRET_HEADERS,
  'x-callback-token',
  'x-bot-callback-token',
] as const;

const BENCHMARK = { workload: 'auto-routing-benchmark', caller: 'auto-routing-benchmark' } as const;
const CLOUD_AGENT_NEXT = { workload: 'cloud-agent-next', caller: 'cloud-agent-next' } as const;
const WEB_HEALTH_CHECK = { workload: 'web-health-check', caller: 'web-health-check' } as const;

const RECEIVER_EDGES = {
  bot_session_callback: {
    nonProductionSwitch: 'BOT_SESSION_CALLBACK_RECEIVER_AUTH',
    legacyHeaders: ['x-bot-callback-token'],
    grants: [{ scope: STS_WEB_BOT_SESSION_CALLBACK.scope, ...CLOUD_AGENT_NEXT }],
  },
  security_analysis_callback: {
    nonProductionSwitch: 'SECURITY_ANALYSIS_CALLBACK_RECEIVER_AUTH',
    legacyHeaders: ['x-callback-token'],
    grants: [{ scope: STS_WEB_SECURITY_ANALYSIS_CALLBACK.scope, ...CLOUD_AGENT_NEXT }],
  },
  code_review_status: {
    nonProductionSwitch: 'CODE_REVIEW_STATUS_RECEIVER_AUTH',
    legacyHeaders: ['x-callback-token'],
    grants: [
      {
        scope: STS_WEB_CODE_REVIEW_STATUS_CALLBACK.scope,
        workload: 'kilo-code-review-worker',
        caller: 'kilo-code-review-worker',
      },
      { scope: STS_WEB_CODE_REVIEW_AGENT_CALLBACK.scope, ...CLOUD_AGENT_NEXT },
    ],
  },
  mcp_catalog_token: {
    nonProductionSwitch: 'MCP_CATALOG_TOKEN_RECEIVER_AUTH',
    legacyHeaders: ['authorization'],
    bearerSecret: true,
    grants: [
      {
        scope: STS_WEB_MCP_CATALOG_TOKEN_MINT.scope,
        workload: 'ci-cloud-catalog-merge',
        caller: 'ci-cloud-catalog-merge',
      },
      {
        scope: STS_WEB_MCP_CATALOG_TOKEN_MINT.scope,
        workload: 'ci-kilo-app-release-notes',
        caller: 'ci-kilo-app-release-notes',
      },
      {
        scope: STS_WEB_MCP_CATALOG_TOKEN_MINT.scope,
        workload: 'ci-kilo-app-changelog-history',
        caller: 'ci-kilo-app-changelog-history',
      },
    ],
  },
  auto_routing_pool_pins: {
    grants: [{ scope: STS_WEB_AUTO_ROUTING_POOL_PINS_WRITE.scope, ...BENCHMARK }],
  },
  auto_routing_production_profile: {
    grants: [{ scope: STS_WEB_AUTO_ROUTING_PRODUCTION_PROFILE_READ.scope, ...BENCHMARK }],
  },
  usage_receipts: {
    grants: [{ scope: STS_WEB_USAGE_RECEIPTS_READ.scope, ...BENCHMARK }],
  },
  byoc_credentials_read: {
    nonProductionSwitch: 'BYOC_CREDENTIALS_RECEIVER_AUTH',
    legacyHeaders: ['x-internal-api-key'],
    grants: [{ scope: STS_WEB_BYOC_CREDENTIALS_READ.scope, ...CLOUD_AGENT_NEXT }],
  },
  byoc_credentials_write: {
    nonProductionSwitch: 'BYOC_CREDENTIALS_RECEIVER_AUTH',
    legacyHeaders: ['x-internal-api-key'],
    grants: [{ scope: STS_WEB_BYOC_CREDENTIALS_WRITE.scope, ...CLOUD_AGENT_NEXT }],
  },
  hosted_workspace_refresh: {
    nonProductionSwitch: 'HOSTED_WORKSPACE_REFRESH_RECEIVER_AUTH',
    legacyHeaders: SECRET_HEADERS,
    grants: [{ scope: STS_WEB_HOSTED_WORKSPACE_PULL_REQUESTS_REFRESH.scope, ...CLOUD_AGENT_NEXT }],
  },
  glanceable_snapshot: {
    nonProductionSwitch: 'GLANCEABLE_SNAPSHOT_RECEIVER_AUTH',
    legacyHeaders: ['x-internal-secret'],
    grants: [
      {
        scope: STS_WEB_GLANCEABLE_SNAPSHOT_READ.scope,
        workload: 'notifications',
        caller: 'notifications',
      },
    ],
  },
  compute_balance_alert: {
    grants: [
      {
        scope: STS_WEB_COMPUTE_BALANCE_ALERT.scope,
        workload: 'container-usage-meter',
        caller: 'container-usage-meter',
      },
    ],
  },
  scim_sync: {
    nonProductionSwitch: 'SCIM_SYNC_RECEIVER_AUTH',
    legacyHeaders: SECRET_HEADERS,
    grants: [
      { scope: STS_WEB_SCIM_SYNC.scope, workload: 'cloudflare-scim-sync', caller: 'scim-sync' },
    ],
  },
  user_data_exports_ready: {
    grants: [
      {
        scope: STS_WEB_USER_DATA_EXPORT_READY.scope,
        workload: 'user-data-export',
        caller: 'user-data-export',
      },
    ],
  },
  internal_read_proxy_eligibility: {
    grants: [
      {
        scope: STS_WEB_INTERNAL_READ_PROXY_ELIGIBILITY_READ.scope,
        workload: 'internal-read-proxy',
        caller: 'internal-read-proxy',
      },
    ],
  },
  models_health: {
    nonProductionSwitch: 'MODELS_HEALTH_RECEIVER_AUTH',
    legacyHeaders: ['authorization'],
    bearerSecret: true,
    grants: [
      {
        scope: STS_WEB_MODELS_HEALTH_READ.scope,
        workload: 'models-health-check',
        caller: 'models-health-check',
      },
    ],
  },
  uptime_probe: {
    nonProductionSwitch: 'UPTIME_PROBE_RECEIVER_AUTH',
    legacyHeaders: ['authorization'],
    bearerSecret: true,
    dualPhase: true,
    grants: [{ scope: STS_WEB_UPTIME_READ.scope, ...WEB_HEALTH_CHECK }],
  },
  code_review_health: {
    nonProductionSwitch: 'CODE_REVIEW_HEALTH_RECEIVER_AUTH',
    legacyHeaders: ['authorization'],
    bearerSecret: true,
    dualPhase: true,
    grants: [{ scope: STS_WEB_CODE_REVIEWS_HEALTH_READ.scope, ...WEB_HEALTH_CHECK }],
  },
  dispatch_health: {
    nonProductionSwitch: 'DISPATCH_HEALTH_RECEIVER_AUTH',
    legacyHeaders: ['authorization'],
    bearerSecret: true,
    dualPhase: true,
    grants: [{ scope: STS_WEB_DISPATCH_HEALTH_READ.scope, ...WEB_HEALTH_CHECK }],
  },
  kiloclaw_billing_side_effects: {
    nonProductionSwitch: 'KILOCLAW_BILLING_SIDE_EFFECTS_RECEIVER_AUTH',
    legacyHeaders: SECRET_HEADERS,
    dualPhase: true,
    grants: [
      {
        scope: STS_WEB_KILOCLAW_BILLING_SIDE_EFFECTS_WRITE.scope,
        workload: 'kiloclaw-billing',
        caller: 'kiloclaw-billing',
      },
    ],
  },
  kiloclaw_instance_ready: {
    nonProductionSwitch: 'KILOCLAW_INSTANCE_READY_RECEIVER_AUTH',
    legacyHeaders: SECRET_HEADERS,
    dualPhase: true,
    grants: [
      {
        scope: STS_WEB_KILOCLAW_INSTANCE_READY_WRITE.scope,
        workload: 'kiloclaw',
        caller: 'kiloclaw',
      },
    ],
  },
  kiloclaw_scheduled_action_side_effects: {
    nonProductionSwitch: 'KILOCLAW_SCHEDULED_ACTIONS_RECEIVER_AUTH',
    legacyHeaders: SECRET_HEADERS,
    dualPhase: true,
    grants: [
      {
        scope: STS_WEB_KILOCLAW_SCHEDULED_ACTIONS_WRITE.scope,
        workload: 'kiloclaw',
        caller: 'kiloclaw',
      },
    ],
  },
  security_notifications: {
    nonProductionSwitch: 'SECURITY_NOTIFICATIONS_RECEIVER_AUTH',
    legacyHeaders: SECRET_HEADERS,
    grants: [
      {
        scope: STS_WEB_SECURITY_NOTIFICATIONS_DISPATCH.scope,
        workload: 'cloudflare-security-sync',
        caller: 'security-sync',
      },
      {
        scope: STS_WEB_SECURITY_NOTIFICATIONS_LIFECYCLE.scope,
        workload: 'security-auto-analysis',
        caller: 'security-auto-analysis',
      },
    ],
  },
} as const satisfies Record<string, ReceiverEdge>;

export type InternalServiceEdge = keyof typeof RECEIVER_EDGES;

/** The two scopes of the security notifications route; the route binds each to its body. */
export const SECURITY_NOTIFICATIONS_SCOPES = {
  dispatch: STS_WEB_SECURITY_NOTIFICATIONS_DISPATCH.scope,
  lifecycle: STS_WEB_SECURITY_NOTIFICATIONS_LIFECYCLE.scope,
} as const;

/** How an admitted request authenticated: the route's legacy check, or an STS token's scope. */
export type InternalServiceCaller = { credential: 'legacy' } | { credential: 'sts'; scope: string };

function receiverMode(edge: ReceiverEdge): ReceiverMode | null {
  const production =
    process.env.VERCEL_ENV === 'production' || process.env.VERCEL_TARGET_ENV === 'production';
  // A dual-phase edge accepts both credential families in production; its follow-up removes the
  // legacy arm and this branch, restoring the pin below.
  if (production) return edge.dualPhase === true ? 'dual' : 'sts';
  const selector = edge.nonProductionSwitch;
  if (selector === undefined) return 'sts';
  const value = process.env[selector];
  if (value === undefined || value === '' || value === 'legacy') return 'legacy';
  return value === 'dual' || value === 'sts' ? value : null;
}

/**
 * Scopes of standalone `/api/internal/*` routes that verify their own STS token with this
 * document (a literal `/.well-known/oauth-protected-resource/api/internal` challenge) instead of
 * a `RECEIVER_EDGES` entry. Their routes are STS-only, so the scopes are advertised whenever the
 * deployment has an STS environment.
 */
const STANDALONE_INTERNAL_SCOPES: readonly string[] = [
  STS_WEB_BOT_LINK_VALIDATE.scope,
  STS_WEB_CLOUD_AGENT_BOT_AUTHORIZE.scope,
  UTS_WORK_GRANT_LINK_SCOPE,
  UTS_AUTOMATION_RUNTIME_ADMISSION_SCOPE,
  UTS_SIGN_IN_CREATE_SCOPE,
  UTS_SIGN_IN_RESOLVE_SCOPE,
  UTS_SSO_RESOLVE_SCOPE,
  UTS_ORGS_LIST_SCOPE,
  UTS_SECURITY_PRINCIPAL_SCOPE,
];

function toNextResponse(response: Response): NextResponse {
  return new NextResponse(response.body, { status: response.status, headers: response.headers });
}

function serviceUnavailable(): NextResponse {
  return NextResponse.json({ error: 'Service unavailable' }, { status: 503, headers: NO_STORE });
}

async function legacyResult(
  check: () => Promise<Response | null>
): Promise<NextResponse | InternalServiceCaller> {
  const refusal = await check();
  if (refusal === null) return { credential: 'legacy' };
  return refusal instanceof NextResponse ? refusal : toNextResponse(refusal);
}

/**
 * The legacy check of an edge that keeps one. An STS-only edge reaches here only by a programming
 * error: its mode is `sts` in every environment, so no request path asks for its legacy check.
 */
function legacyCheckFor(
  edge: InternalServiceEdge,
  legacy: (() => Promise<Response | null>) | null
): () => Promise<Response | null> {
  if (legacy === null) throw new Error(`internal service edge ${edge} keeps no legacy check`);
  return legacy;
}

/**
 * Authenticates one request to an internal route of `edge` before its body is read or any other
 * work starts. `route` is the fixed observation label of the call site. `legacy` is the route's
 * own legacy check, unchanged: the only code that ever reads or compares the legacy credential.
 *
 * Under `dual` the request names one credential family. A bearer is verified as an STS token for
 * the edge's grants and its refusal is final; a legacy credential header gets the legacy check; a
 * request without either gets the legacy check's own 401. Both families on one request get 400.
 * On a `bearerSecret` edge the legacy check runs first on a bearer: an exact match is legacy, any
 * other bearer goes to STS. Under `sts` a request without a bearer gets 401 with the challenge
 * before any legacy credential is read, the legacy check never runs, and a deployment without STS
 * (`webStsDeployment` null) refuses everything with 503. Secondary authorization (ownership,
 * membership, body binding) stays the route's own, after this.
 */
export async function authorizeInternalServiceRequest(
  request: Request,
  edge: InternalServiceEdge,
  route: string,
  legacy: () => Promise<Response | null>
): Promise<NextResponse | InternalServiceCaller> {
  return admitInternalServiceRequest(request, RECEIVER_EDGES[edge], edge, route, legacy);
}

/**
 * `authorizeInternalServiceRequest` for an edge that keeps no legacy credential at all: its only
 * entry is a scoped STS token, and a deployment without STS refuses every request with 503.
 */
export function authorizeInternalStsOnlyRequest(
  request: Request,
  edge: InternalServiceEdge,
  route: string
): Promise<NextResponse | InternalServiceCaller> {
  return admitInternalServiceRequest(request, RECEIVER_EDGES[edge], edge, route, null);
}

async function admitInternalServiceRequest(
  request: Request,
  config: ReceiverEdge,
  edge: InternalServiceEdge,
  route: string,
  legacy: (() => Promise<Response | null>) | null
): Promise<NextResponse | InternalServiceCaller> {
  const mode = receiverMode(config);
  if (mode === 'legacy') {
    if (
      (edge === 'bot_session_callback' || edge === 'security_analysis_callback') &&
      request.headers.has('authorization')
    ) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    return legacyResult(legacyCheckFor(edge, legacy));
  }
  if (mode === null) {
    log('internal_service_auth_misconfigured', { route });
    return serviceUnavailable();
  }

  const bearer = request.headers.has('authorization');
  const legacyCredential = (config.legacyHeaders ?? []).some(header => request.headers.has(header));

  // Two credential families on one request: a bearer beside any legacy internal credential header.
  // (On the edge whose legacy secret is itself the bearer, those headers are never its credential.)
  if (bearer && LEGACY_CREDENTIAL_HEADERS.some(header => request.headers.has(header))) {
    log('internal_service_auth_refused', {
      route,
      status: 400,
      error: 'invalid_request',
      reason: 'mixed_credentials',
    });
    return NextResponse.json({ error: 'invalid_request' }, { status: 400, headers: NO_STORE });
  }

  if (mode === 'dual' && !bearer) return legacyResult(legacyCheckFor(edge, legacy));
  if (mode === 'dual' && config.bearerSecret) {
    // The legacy secret and an STS token share `Authorization` here, so under `dual` the exact
    // legacy match decides the family, never the bearer's shape: the route's own check runs first
    // and admits exactly what it admitted before. Any other bearer must be a valid STS token, and
    // that refusal is final. This reads the legacy secret for every bearer, so under `dual` the
    // STS path of this edge also depends on that read; under `sts` it is never read.
    const refusal = await legacyCheckFor(edge, legacy)();
    if (refusal === null) return { credential: 'legacy' };
    // A dual-phase edge answers a bearer that cannot be an STS token with the route's own refusal,
    // never a deployment verdict: an external monitor's stale shared secret keeps its exact answer
    // whatever STS holds.
    if (
      config.dualPhase === true &&
      !isStsServiceTokenCandidate(extractBearerToken(request.headers.get('authorization')))
    ) {
      return refusal instanceof NextResponse ? refusal : toNextResponse(refusal);
    }
  }
  if (mode === 'sts' && !bearer) {
    const deployment = await webStsDeployment();
    if (deployment === null) {
      log('internal_service_auth_sts_unconfigured', { route });
      return serviceUnavailable();
    }
    if (legacyCredential) {
      log('internal_service_auth_refused', { route, status: 401, reason: 'legacy_credential' });
    }
    return NextResponse.json(
      { error: 'Unauthorized' },
      {
        status: 401,
        headers: {
          ...NO_STORE,
          'www-authenticate': `Bearer resource_metadata="${internalMetadataUrl(deployment.origin)}"`,
        },
      }
    );
  }

  const deployment = await webStsDeployment();
  if (deployment === null) {
    // A configuration fault, not the verifier dependency outage that design section 7's
    // `temporarily_unavailable` with `Retry-After` describes.
    log('internal_service_auth_sts_unconfigured', { route });
    return serviceUnavailable();
  }
  const checked = await verifyServiceToken(
    request,
    deployment,
    config.grants,
    internalMetadataUrl(deployment.origin)
  );
  if (!checked.ok) {
    log('internal_service_auth_refused', {
      route,
      status: checked.status,
      error: checked.error,
      reason: checked.reason,
    });
    return toNextResponse(checked.response);
  }
  observeInternalAuth('web', route, 'sts', checked.grant.caller);
  return { credential: 'sts', scope: checked.grant.scope };
}

/**
 * `authorizeInternalServiceRequest` for a route whose legacy check is `authorizeInternalApiRequest`
 * (the internal API secret in `x-internal-api-key` or `x-internal-secret`), labelled `route`.
 */
export function authorizeInternalRouteRequest(
  request: Request,
  edge: InternalServiceEdge,
  route: string
): Promise<NextResponse | InternalServiceCaller> {
  return authorizeInternalServiceRequest(request, edge, route, () =>
    authorizeInternalApiRequest(request, route)
  );
}

/**
 * The RFC 9728 metadata of `<origin>/api/internal`, the document every receiver edge's challenge
 * names: this deployment's STS issuer and the scopes the receiver admits. A plain 404 when
 * the deployment has no STS environment, issuer and canonical origin. It reads configuration
 * only: no request value, secret or key set.
 */
export async function internalServiceResourceMetadata(): Promise<Response> {
  const notFound = new Response(null, { status: 404 });
  const scopes = new Set<string>();
  for (const edge of Object.values<ReceiverEdge>(RECEIVER_EDGES)) {
    const mode = receiverMode(edge);
    if (mode !== 'dual' && mode !== 'sts') continue;
    for (const grant of edge.grants) scopes.add(grant.scope);
  }
  // The pages-auth routes live outside /api/internal but name this document as their challenge, so
  // it advertises their scopes.
  scopes.add(STS_WEB_PAGES_AUTH_EXCHANGE.scope);
  scopes.add(STS_WEB_PAGES_AUTH_ORGANIZATION_MEMBERS_READ.scope);
  for (const scope of STANDALONE_INTERNAL_SCOPES) scopes.add(scope);
  const deployment = await webStsDeployment();
  if (deployment === null) return notFound;
  return Response.json(
    {
      resource: `${deployment.origin}${INTERNAL_RESOURCE_PATH}`,
      authorization_servers: [deployment.issuer],
      scopes_supported: [...scopes],
      bearer_methods_supported: ['header'],
    },
    { headers: NO_STORE }
  );
}
