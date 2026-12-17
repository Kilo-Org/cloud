import type { PreviewCredential } from '../auth.js';
import {
  createUtsAuthGate,
  type UtsAuthDecision,
  type UtsAuthOrgDecision,
  type UtsAuthOrgProof,
  type UtsAuthRoute,
  type UserBearerEnv,
} from '@kilocode/worker-uts-auth';
import {
  UTS_ENDPOINTS,
  UTS_PAT_LOOKUP_PATH,
  UtsPatLookupResultSchema,
  type SandboxV1Scope,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { STS_UTS_PAT_LOOKUP } from '@kilocode/sts-contracts';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import { getWorkerDb } from '@kilocode/db/client';
import { readOrganizationCredentialAccess } from '@kilocode/worker-utils/organization-sso';
import { interactiveSsoProof, patSsoProof } from '@kilocode/app-shared/organizations/sso-policy';
import type { HonoExecutionContext } from '@kilocode/worker-utils/sts-sender';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import { signModernKiloToken } from '@kilocode/worker-utils/kilo-token-policy';
import { CLOUD_AGENT_NEXT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { stsBrokerProof, readCloudAgentNextSecret } from '../secrets.js';
import { logControlDiagnostic } from '../sandbox-control/diagnostics.js';
import type { Env } from '../types.js';
import { cloudAgentFeedEnv } from '../uts/feed-auth.js';
import { V1Failure, authenticationUnavailable, forbidden, unauthorized } from './errors.js';
import {
  V1_ENTITLEMENT_EXEMPT_ROUTES,
  V1_PUBLIC_ROUTE_IDS,
  V1_ROUTES,
  scopesForRoute,
  type V1RouteId,
} from './scopes.js';
import type { V1Principal } from './admission.js';

/** The verified proof one `/v1` request carries into its handler. */
export type V1Auth = {
  principal: V1Principal;
  credential: 'access_token' | 'pat';
  previewCredential: PreviewCredential;
  scope: SandboxV1Scope;
  /**
   * A short-lived Worker-internal credential for this caller. It stays inside the Worker and is
   * used for the balance receiver and for chat metadata; it never reaches a sandbox or response.
   */
  token: string;
  /**
   * Re-proves the credential against the live revocation state; used by long-lived streams.
   * Throws a 503 `V1Failure` when the check cannot run, distinct from a revoked credential.
   */
  revalidate: () => Promise<boolean>;
};

const AUDIENCE = 'cloud-agent-next';

type GateEnv = UserBearerEnv & {
  workerEnv: Env;
  ctx?: HonoExecutionContext;
};

function logRefusal(routeId: V1RouteId, reason: string, extra: Record<string, unknown> = {}): void {
  logControlDiagnostic(
    'cloud_agent_sandbox_v1_auth_refused',
    { route: routeId, reason, ...extra },
    'warn'
  );
}

function utsEnvironment(env: Env): UtsEnvironment | null {
  const value = env.ENVIRONMENT;
  return value === 'production' || value === 'development' ? value : null;
}

function gateEnvOf(env: Env, ctx?: HonoExecutionContext): GateEnv {
  return {
    ...cloudAgentFeedEnv(env),
    workerEnv: env,
    ...(ctx === undefined ? {} : { ctx }),
  };
}

function waitFor(ctx: HonoExecutionContext | undefined) {
  return (work: Promise<unknown>) => {
    if (ctx === undefined) void work.catch(() => undefined);
    else ctx.waitUntil(work);
  };
}

/** The client address of the request; a missing address refuses any PAT. */
function clientAddress(request: Request, environment: UtsEnvironment | null): string | null {
  const address = request.headers.get('cf-connecting-ip');
  if (address !== null && address.trim() !== '') return address.trim();
  if (environment === 'development') {
    // A local `wrangler dev` request is loopback; there is no platform address header.
    const host = new URL(request.url).hostname;
    if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') return '127.0.0.1';
  }
  return null;
}

function toSsoProof(proof: UtsAuthOrgProof) {
  if (proof.kind === 'pat') {
    return patSsoProof({
      tokenOrganizationId: proof.tokenOrganizationId,
      workosOrganizationId: proof.ssoOrganizationId,
    });
  }
  return interactiveSsoProof({
    amr: proof.amr,
    tokenOrganizationId: proof.tokenOrganizationId,
    ...(proof.ssoOrganizationId === null ? {} : { workosOrganizationId: proof.ssoOrganizationId }),
  });
}

async function authorizeOrganization(
  gateEnv: GateEnv,
  input: { userId: string; orgId: string; proof: UtsAuthOrgProof }
): Promise<UtsAuthOrgDecision> {
  try {
    const db = getWorkerDb(gateEnv.workerEnv.HYPERDRIVE.connectionString, {
      statement_timeout: 2_000,
    });
    return await readOrganizationCredentialAccess(db, {
      kiloUserId: input.userId,
      organizationId: input.orgId,
      proof: toSsoProof(input.proof),
    });
  } catch {
    return 'unavailable';
  }
}

async function lookupPatAtUts(
  gateEnv: GateEnv,
  hash: string,
  signal: AbortSignal
): Promise<unknown> {
  const environment = utsEnvironment(gateEnv.workerEnv);
  if (environment === null) return { status: 'unavailable', retryAfterSeconds: 2 };
  const caller = await readStsToken(gateEnv.workerEnv.STS, STS_UTS_PAT_LOOKUP, gateEnv.ctx, {
    brokerProof: stsBrokerProof(gateEnv.workerEnv),
  });
  if (caller.kind !== 'token') return { status: 'unavailable', retryAfterSeconds: 2 };
  const issuer = UTS_ENDPOINTS[environment].issuer;
  const timeout = AbortSignal.timeout(4_500);
  const combined =
    typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const response = await fetch(`${issuer}${UTS_PAT_LOOKUP_PATH}`, {
      method: 'POST',
      redirect: 'manual',
      signal: combined,
      headers: {
        authorization: `Bearer ${caller.token}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ hash }),
    });
    const retry = Number(response.headers.get('retry-after') ?? '2');
    if (response.status === 429) {
      await response.body?.cancel().catch(() => undefined);
      return { status: 'rate_limited', retryAfterSeconds: Number.isFinite(retry) ? retry : 2 };
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      return { status: 'unavailable', retryAfterSeconds: 2 };
    }
    const parsed = UtsPatLookupResultSchema.safeParse(await response.json());
    return parsed.success ? parsed.data : { status: 'unavailable', retryAfterSeconds: 2 };
  } catch {
    return { status: 'unavailable', retryAfterSeconds: 2 };
  }
}

function buildRoutes(): Readonly<Record<V1RouteId, UtsAuthRoute>> {
  const routes = {} as Record<V1RouteId, UtsAuthRoute>;
  for (const definition of V1_ROUTES) {
    const allowed = scopesForRoute(definition.id);
    const [first, ...rest] = allowed;
    if (first === undefined) continue;
    routes[definition.id] = {
      scopes: [first, ...rest],
      tenant: 'personal_or_org',
      allowPat: true,
    };
  }
  return routes;
}

/**
 * Single compile-time-enforced UTS gate for `/v1`: verifies both interactive UTS access tokens
 * and unified PATs (`POST /internal/pats/lookup`), resolves personal/org context uniformly, and
 * enforces live organization membership + `admitsSsoPolicy` before admitting any caller.
 */
const v1AuthGate = createUtsAuthGate<Readonly<Record<V1RouteId, UtsAuthRoute>>, GateEnv>({
  audience: AUDIENCE,
  routes: buildRoutes(),
  pat: {
    workload: AUDIENCE,
    lookup: lookupPatAtUts,
  },
  authorizeOrg: authorizeOrganization,
});

function v1FailureFromRefusal(
  routeId: V1RouteId,
  decision: Extract<UtsAuthDecision, { kind: 'refused' }>
): V1Failure {
  logRefusal(routeId, decision.reason);
  if (decision.status === 400 && decision.code === 'invalid_organization') {
    return new V1Failure(400, 'invalid_organization', 'The organization id is not canonical');
  }
  if (decision.status === 429) {
    return new V1Failure(429, 'authentication_rate_limited', 'Too many authentication requests', {
      retryable: true,
      retryAfterSeconds: decision.retryAfterSeconds ?? 2,
    });
  }
  if (decision.status >= 500) {
    if (decision.code === 'organization_policy_unavailable') {
      return new V1Failure(
        503,
        'organization_policy_unavailable',
        'Organization policy is unavailable',
        {
          retryable: true,
          retryAfterSeconds: decision.retryAfterSeconds ?? 2,
        }
      );
    }
    return authenticationUnavailable(decision.retryAfterSeconds ?? 2);
  }
  if (decision.status === 403) {
    if (decision.code === 'org_mismatch') {
      return forbidden('org_mismatch', 'The token is bound to another organization');
    }
    if (decision.code === 'sso_required') {
      return forbidden('sso_required', 'The organization requires interactive SSO');
    }
    if (decision.code === 'organization_not_admitted') {
      return forbidden('organization_not_admitted', 'The token cannot act for this organization');
    }
    return forbidden('insufficient_scope', 'The credential does not permit this route');
  }
  if (decision.reason === 'bot_key_not_supported') {
    return unauthorized('Organization bot keys are not accepted by the sandbox API');
  }
  if (decision.reason === 'legacy_token_refused') {
    return unauthorized('Only UTS access tokens and personal access tokens are accepted');
  }
  if (decision.reason === 'pat_client_address_missing') {
    return unauthorized('The request has no client address');
  }
  if (decision.reason === 'malformed_authorization') {
    return unauthorized('The credential is malformed');
  }
  return unauthorized('Invalid or expired token');
}

async function workerTokenFor(
  env: Env,
  userId: string,
  orgId: string | null,
  expiresInSeconds: number,
  routeId: V1RouteId,
  ctx?: HonoExecutionContext
): Promise<string> {
  const account = await findKiloUserPepper(env.HYPERDRIVE.connectionString, userId);
  if (!account || account.pepper === null) throw unauthorized('Invalid or expired token');
  if (account.blocked && !V1_ENTITLEMENT_EXEMPT_ROUTES.has(routeId)) {
    throw forbidden('account_blocked', 'The account cannot use sandbox compute');
  }
  const secret = await readCloudAgentNextSecret(env, 'NEXTAUTH_SECRET', ctx).catch(() => null);
  if (!secret) throw authenticationUnavailable();
  const signed = await signModernKiloToken({
    userId,
    pepper: account.pepper,
    secret,
    env: env.ENVIRONMENT,
    audience: CLOUD_AGENT_NEXT_AUDIENCE,
    tokenPurpose: 'human-api',
    credentialExchange: false,
    expiresInSeconds,
    now: new Date(),
    extra: {
      ...(orgId === null ? {} : { organizationId: orgId }),
      tokenSource: 'cloud-agent',
      runtimeAdmission: {
        source: 'user',
        authorizationUserId: userId,
        authorizationPepper: account.pepper,
      },
    },
  });
  return signed.token;
}

async function revalidateOrg(
  gateEnv: GateEnv,
  userId: string,
  orgId: string | null,
  proof: UtsAuthOrgProof
): Promise<boolean> {
  if (orgId === null) return true;
  const decision = await authorizeOrganization(gateEnv, { userId, orgId, proof });
  if (decision === 'unavailable') throw authenticationUnavailable();
  return decision === 'admitted';
}

/**
 * The `/v1` admission entry point. Returns `null` for a public route and throws a `V1Failure`
 * for every refusal. The returned caller is the only identity a handler reads.
 */
export async function authenticateV1(
  env: Env,
  request: Request,
  routeId: V1RouteId,
  ctx?: HonoExecutionContext
): Promise<V1Auth | null> {
  if (V1_PUBLIC_ROUTE_IDS.has(routeId)) return null;
  const environment = utsEnvironment(env);
  const gateEnv = gateEnvOf(env, ctx);
  const waitUntil = waitFor(ctx);
  const decision = await v1AuthGate.decide(
    {
      authorization: request.headers.get('authorization'),
      organizationHeader: request.headers.get('x-kilocode-organizationid'),
      clientAddress: clientAddress(request, environment),
    },
    routeId,
    gateEnv,
    waitUntil
  );
  if (decision.kind === 'refused') {
    throw v1FailureFromRefusal(routeId, decision);
  }

  const { userId, orgId } = decision.principal;
  const scope = decision.principal.scope as SandboxV1Scope;

  if (decision.credential === 'pat') {
    const remaining = Math.min(decision.pat.expiresAt - Math.floor(Date.now() / 1000), 600);
    if (remaining <= 0) throw unauthorized('Invalid or expired token');
    const workerToken = await workerTokenFor(env, userId, orgId, remaining, routeId, ctx);
    const patId = decision.pat.patId;
    const patProof: UtsAuthOrgProof = {
      kind: 'pat',
      tokenOrganizationId: orgId,
      ssoOrganizationId: decision.ssoOrg,
    };
    return {
      principal: { userId, orgId },
      credential: 'pat',
      previewCredential: {
        kind: 'pat',
        patId,
        exp: decision.pat.expiresAt,
        ...(decision.ssoOrg === null ? {} : { ssoOrg: decision.ssoOrg }),
      },
      scope,
      token: workerToken,
      revalidate: async () => {
        if (Math.floor(Date.now() / 1000) >= decision.pat.expiresAt) return false;
        let again: Awaited<ReturnType<typeof v1AuthGate.checkPatRecord>>;
        try {
          again = await v1AuthGate.checkPatRecord(
            { sub: userId, patId },
            gateEnv,
            waitUntil,
            'refresh'
          );
        } catch {
          throw authenticationUnavailable();
        }
        if (!again.ok) {
          if (again.status === 503) throw authenticationUnavailable();
          return false;
        }
        return revalidateOrg(gateEnv, userId, orgId, patProof);
      },
    };
  }

  const { claims, sessionId, kid } = decision;
  if (sessionId === null || kid === undefined) throw unauthorized('Invalid or expired token');
  const remaining = claims.exp - Math.floor(Date.now() / 1000);
  if (remaining <= 0) throw unauthorized('Invalid or expired token');
  const workerToken = await workerTokenFor(env, userId, orgId, remaining, routeId, ctx);
  const record = { sub: userId, sid: sessionId, issuedAt: claims.iat, kid };
  const interactiveProof: UtsAuthOrgProof = {
    kind: 'interactive',
    amr: claims.amr,
    tokenOrganizationId: orgId,
    ssoOrganizationId: claims.sso_org ?? null,
  };
  return {
    principal: { userId, orgId },
    credential: 'access_token',
    previewCredential: {
      kind: 'access_token',
      sid: sessionId,
      kid,
      issuedAt: claims.iat,
      exp: claims.exp,
      amr: claims.amr,
      ...(claims.org === undefined ? {} : { org: claims.org }),
      ...(claims.sso_org === undefined ? {} : { sso_org: claims.sso_org }),
    },
    scope,
    token: workerToken,
    revalidate: async () => {
      if (Math.floor(Date.now() / 1000) >= claims.exp) return false;
      let again: Awaited<ReturnType<typeof v1AuthGate.checkTokenRecord>>;
      try {
        again = await v1AuthGate.checkTokenRecord(record, gateEnv, waitUntil, 'refresh');
      } catch {
        throw authenticationUnavailable();
      }
      if (!again.ok) {
        if (again.status === 503) throw authenticationUnavailable();
        return false;
      }
      return revalidateOrg(gateEnv, userId, orgId, interactiveProof);
    },
  };
}

/** Recheck the verified credential that issued a single-use preview ticket. */
export async function revalidatePreviewCredential(
  env: Env,
  principal: V1Principal,
  credential: PreviewCredential,
  ctx?: HonoExecutionContext
): Promise<boolean> {
  if (utsEnvironment(env) === null || credential.exp <= Math.floor(Date.now() / 1000)) {
    return false;
  }
  if (env.UTS_FEED === undefined) {
    throw authenticationUnavailable();
  }
  const gateEnv = gateEnvOf(env, ctx);
  const waitUntil = waitFor(ctx);
  const checked =
    credential.kind === 'pat'
      ? await v1AuthGate.checkPatRecord(
          { sub: principal.userId, patId: credential.patId },
          gateEnv,
          waitUntil,
          'refresh'
        )
      : await v1AuthGate.checkTokenRecord(
          { sub: principal.userId, ...credential },
          gateEnv,
          waitUntil,
          'refresh'
        );
  if (!checked.ok && checked.status === 503) {
    throw authenticationUnavailable();
  }
  if (!checked.ok) return false;
  if (principal.orgId !== null) {
    const proof: UtsAuthOrgProof =
      credential.kind === 'pat'
        ? {
            kind: 'pat',
            tokenOrganizationId: principal.orgId,
            ssoOrganizationId: credential.ssoOrg ?? null,
          }
        : {
            kind: 'interactive',
            amr: credential.amr,
            tokenOrganizationId: credential.org ?? null,
            ssoOrganizationId: credential.sso_org ?? null,
          };
    const orgDecision = await authorizeOrganization(gateEnv, {
      userId: principal.userId,
      orgId: principal.orgId,
      proof,
    });
    if (orgDecision === 'unavailable') {
      throw new V1Failure(
        503,
        'organization_policy_unavailable',
        'Organization policy is unavailable',
        { retryable: true, retryAfterSeconds: 2 }
      );
    }
    if (orgDecision !== 'admitted') {
      logRefusal(
        'POST /v1/sandboxes/:id/previews',
        orgDecision === 'sso_required' ? 'sso_required' : 'organization_not_admitted'
      );
      throw forbidden(
        orgDecision === 'sso_required' ? 'sso_required' : 'organization_not_admitted',
        orgDecision === 'sso_required'
          ? 'The organization requires interactive SSO'
          : 'The token cannot act for this organization'
      );
    }
  }
  return true;
}
