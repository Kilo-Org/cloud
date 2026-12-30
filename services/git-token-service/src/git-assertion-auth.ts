import {
  STS_GIT_TOKEN_SERVICE_AUDIENCE,
  STS_GIT_TOKEN_SERVICE_ROUTES,
  StsEnvironmentSchema,
} from '@kilocode/sts-contracts';
import {
  createUtsUserGate,
  stsFeedAuthFromEnv,
  type StsFeedEnv,
  userBearerFamily,
  type UtsFeedBinding,
  type UtsUserRoute,
} from '@kilocode/worker-uts-auth';
import { getWorkerDb } from '@kilocode/db/client';
import { admitsInteractiveOrganizationCredential } from '@kilocode/worker-utils/organization-sso';
import {
  BITBUCKET_CODE_REVIEW_SCOPES,
  BITBUCKET_REPOSITORIES_READ_SCOPE,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE,
  GITHUB_USER_DISCONNECT_SCOPE,
  GITHUB_USER_TOKEN_SCOPE,
  GITLAB_CREDENTIALS_READ_SCOPE,
  UTS_GIT_FORGE_WORKLOAD,
  isInteractiveUserUtsGrant,
} from '@kilocode/uts-contracts';
import {
  GIT_TOKEN_REQUEST_MAX_BYTES,
  readGitAssertionVerifyingKeys,
  sha256GitRequestBody,
  verifyGitUserAssertion,
  type GitAssertionActor,
  type GitAssertionVerifyingKeys,
  type GitTokenRoute,
} from '@kilocode/worker-utils/git-token-assertion';
import {
  GIT_TOKEN_USER_ASSERTION_HEADER,
  INTERNAL_SERVICE_AUTHORIZATION_HEADER,
  observeInternalAuth,
} from '@kilocode/worker-utils/internal-auth-observation';
import {
  createInternalServiceReceiver,
  type InternalReceiverEnv,
} from '@kilocode/worker-utils/internal-service-receiver';
import { readBoundedBytes } from './lib/bounded-read.js';

export type GitAssertionEnv = InternalReceiverEnv &
  StsFeedEnv & {
    GIT_TOKEN_SERVICE_WEB_ASSERTION_JWKS?: string;
    WORKER_ENV?: string;
    ENVIRONMENT?: string;
    UTS_FEED?: UtsFeedBinding;
    HYPERDRIVE?: { connectionString: string };
  };

type Admission =
  | { kind: 'legacy' }
  | { kind: 'sts'; actor: GitAssertionActor; bytes: Uint8Array<ArrayBuffer> }
  /**
   * A UTS user assertion. `grantId` is the token's durable workflow grant (its `sid`) on a route
   * that admits workflow tokens, which the handler must find bound to the resource it serves;
   * null on a browser-session route.
   */
  | { kind: 'uts'; actor: GitAssertionActor; expiresAt: number; grantId: string | null }
  | { kind: 'refused'; response: Response };

/** The web app is the one workload that mints from `git-forge` workflow grants. */
const FORGE_WORKLOADS = [UTS_GIT_FORGE_WORKLOAD] as const;

/**
 * One route's UTS admission policy and legacy-assertion rules. `workflow` rows admit only a token
 * minted from a durable workflow grant by one of `FORGE_WORKLOADS`; the others only a
 * browser-session token.
 */
type GitAssertionRoutePolicy = {
  uts: UtsUserRoute;
  workflow: boolean;
  /** Require organization-bound interactive SSO and an empty body on this route. */
  requireEmptyBodyAndInteractiveOrgSso?: boolean;
};

/**
 * A workflow route's UTS contract. Refetch the feed so an issuer-side revocation stops the
 * release within the 30 s revoke bound, not on the verifier's next liveness refresh; this bounds
 * already-minted bearers until the feed serves a head dated after the revocation (about a second
 * by design, 30 s at worst; see the verifier's `Route.feed`).
 */
function workflowUts(scope: string, org: UtsUserRoute['org']): UtsUserRoute {
  return { scope, requiresSession: true, org, feed: 'refresh', actorWorkloads: FORGE_WORKLOADS };
}

/** The Code Reviewer pull-request read, shared with its summary alias so they cannot drift. */
const BITBUCKET_CODE_REVIEW_PULL_REQUEST_UTS = workflowUts(
  BITBUCKET_CODE_REVIEW_SCOPES.pullRequest,
  'required'
);

/**
 * One descriptor per git-token-service route: its STS scope is read from
 * `STS_GIT_TOKEN_SERVICE_ROUTES`, and this table owns its UTS gate, workflow flag, and any
 * interactive organization SSO / empty-body requirement. Declaration order drives the UTS
 * RFC 9728 `scopes_supported` order; the STS receiver preserves `STS_GIT_TOKEN_SERVICE_ROUTES`
 * order.
 */
const GIT_ASSERTION_ROUTES = {
  '/internal/github-user-authorizations/disconnect': {
    uts: { scope: GITHUB_USER_DISCONNECT_SCOPE, requiresSession: true, org: 'forbidden' },
    workflow: false,
  },
  '/internal/github-user-authorizations/token': {
    uts: workflowUts(GITHUB_USER_TOKEN_SCOPE, 'forbidden'),
    workflow: true,
  },
  '/internal/bitbucket/workspace-access-token': {
    uts: workflowUts(BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE, 'required'),
    workflow: true,
  },
  '/internal/gitlab/credentials': {
    uts: workflowUts(GITLAB_CREDENTIALS_READ_SCOPE, 'optional'),
    workflow: true,
  },
  '/internal/bitbucket/code-review/pull-request': {
    uts: BITBUCKET_CODE_REVIEW_PULL_REQUEST_UTS,
    workflow: true,
  },
  '/internal/bitbucket/code-review/pull-request-summary': {
    uts: BITBUCKET_CODE_REVIEW_PULL_REQUEST_UTS,
    workflow: true,
  },
  '/internal/bitbucket/code-review/webhooks/ensure': {
    uts: workflowUts(BITBUCKET_CODE_REVIEW_SCOPES.webhookEnsure, 'required'),
    workflow: true,
  },
  '/internal/bitbucket/code-review/webhooks/delete': {
    uts: workflowUts(BITBUCKET_CODE_REVIEW_SCOPES.webhookDelete, 'required'),
    workflow: true,
  },
  // The interactive Bitbucket repository listing: one organization-bound browser proof.
  '/internal/bitbucket/repositories': {
    uts: {
      scope: BITBUCKET_REPOSITORIES_READ_SCOPE,
      requiresSession: true,
      org: 'required',
    },
    workflow: false,
    requireEmptyBodyAndInteractiveOrgSso: true,
  },
} satisfies Record<GitTokenRoute, GitAssertionRoutePolicy>;

const routes = new Map(
  Object.entries(STS_GIT_TOKEN_SERVICE_ROUTES).map(([path, { scope }]) => [
    path,
    { label: scope, scope, workloads: ['web'], legacyHeader: 'authorization' },
  ])
);

export const gitServiceReceiver = createInternalServiceReceiver({
  audience: STS_GIT_TOKEN_SERVICE_AUDIENCE,
  receiver: 'git-token-service',
  resourcePath: '/internal',
  authorizationHeader: INTERNAL_SERVICE_AUTHORIZATION_HEADER,
  routes: [...routes.values()],
});

const utsGate = createUtsUserGate({
  audience: 'git-token-service',
  routes: Object.fromEntries(
    Object.entries(GIT_ASSERTION_ROUTES).map(([path, policy]) => [path, policy.uts])
  ) as Record<GitTokenRoute, UtsUserRoute>,
});

type UtsDecisionOutcome =
  | { kind: 'decision'; decision: Awaited<ReturnType<typeof utsGate.decide>> }
  | { kind: 'rejected'; error: unknown };

function utsGateEnv(env: GitAssertionEnv) {
  const environment = env.WORKER_ENV ?? env.ENVIRONMENT;
  return {
    environment,
    feed: env.UTS_FEED,
    feedAuth: stsFeedAuthFromEnv(env, environment, 'git-token-service'),
  };
}

/** RFC 9728 metadata for every UTS assertion route this Worker serves. */
export function gitBrowserResourceMetadata(env: GitAssertionEnv): Response {
  return utsGate.metadata(utsGateEnv(env));
}

const noStore = { 'Cache-Control': 'no-store' };
const legacy = { kind: 'legacy' } as const;

function refused(status: number, error: string): Admission {
  return { kind: 'refused', response: Response.json({ error }, { status, headers: noStore }) };
}

/** The STS-protected resource document of the receiver. */
export function gitServiceResourceMetadata(env: GitAssertionEnv): Response | null {
  return gitServiceReceiver.stsProtectedResourceMetadata(env);
}

let verifyingKeys: { source: string; keys: Promise<GitAssertionVerifyingKeys> } | undefined;

function keysFrom(source: string): Promise<GitAssertionVerifyingKeys> {
  if (verifyingKeys?.source !== source) {
    verifyingKeys = { source, keys: readGitAssertionVerifyingKeys(source) };
  }
  return verifyingKeys.keys;
}

export async function admitGitAssertion(
  request: Request,
  env: GitAssertionEnv,
  path: GitTokenRoute,
  ctx?: ExecutionContext,
  options: { unenrolledFallback?: boolean } = {}
): Promise<Admission> {
  const assertion = request.headers.get(GIT_TOKEN_USER_ASSERTION_HEADER);
  const utsRoute = Object.hasOwn(GIT_ASSERTION_ROUTES, path)
    ? GIT_ASSERTION_ROUTES[path]
    : undefined;
  if (
    env.WORKER_ENV === 'development' &&
    !request.headers.has(INTERNAL_SERVICE_AUTHORIZATION_HEADER)
  ) {
    return assertion === null ? legacy : refused(401, 'unauthorized');
  }
  const route = routes.get(path);
  if (!route || utsRoute === undefined) return refused(500, 'server_misconfigured');
  let family: ReturnType<typeof userBearerFamily> | undefined;
  if (assertion) {
    try {
      family = userBearerFamily(assertion);
    } catch {
      family = undefined;
    }
  }
  let pendingUtsDecision: Promise<UtsDecisionOutcome> | undefined;
  if (
    assertion !== null &&
    assertion.length <= 2048 &&
    family === 'uts' &&
    utsRoute !== undefined &&
    request.headers.has(INTERNAL_SERVICE_AUTHORIZATION_HEADER)
  ) {
    try {
      pendingUtsDecision = utsGate
        .decide(assertion, utsGateEnv(env), path, promise => ctx?.waitUntil(promise))
        .then(
          decision => ({ kind: 'decision' as const, decision }),
          (error: unknown) => ({ kind: 'rejected' as const, error })
        );
    } catch (error) {
      pendingUtsDecision = Promise.resolve({ kind: 'rejected' as const, error });
    }
  }
  let workload: string | undefined;
  let refusal: Response | null;
  try {
    refusal = await gitServiceReceiver.admitSts(request, env, route, {
      waitUntil: promise => ctx?.waitUntil(promise),
      onStsVerified: caller => {
        workload = caller;
      },
    });
  } catch {
    // A malformed credential header rejects inside the receiver; it is a refusal, not a fault.
    return refused(401, 'unauthorized');
  }
  if (refusal !== null) return { kind: 'refused', response: refusal };
  if (workload === undefined || !assertion) return refused(401, 'unauthorized');
  if (assertion.length <= 2048 && family === 'uts') {
    if (utsRoute === undefined) return refused(401, 'unauthorized');
    let decision: Awaited<ReturnType<typeof utsGate.decide>>;
    if (pendingUtsDecision !== undefined) {
      const outcome = await pendingUtsDecision;
      if (outcome.kind === 'rejected') throw outcome.error;
      decision = outcome.decision;
    } else {
      decision = await utsGate.decide(assertion, utsGateEnv(env), path, promise =>
        ctx?.waitUntil(promise)
      );
    }
    if (decision.kind === 'refused') return { kind: 'refused', response: decision.response };
    // `legacy` here is a row that does not accept UTS assertions yet.
    if (decision.kind !== 'uts' || decision.claims.bot_user !== undefined) {
      return refused(401, 'unauthorized');
    }
    const claims = decision.claims;
    if (
      utsRoute.workflow
        ? // The gate admitted one hop from a listed workload; it must be the caller STS verified.
          claims.workflow_grant !== true || claims.act?.sub !== workload || claims.req !== workload
        : claims.workflow_grant !== undefined ||
          claims.act !== undefined ||
          claims.req !== undefined
    ) {
      return refused(401, 'unauthorized');
    }
    if (
      'requireEmptyBodyAndInteractiveOrgSso' in utsRoute &&
      utsRoute.requireEmptyBodyAndInteractiveOrgSso
    ) {
      // The proof carries no body digest, so this route admits it only for an empty body.
      if (decision.caller.org === null) return refused(401, 'unauthorized');
      // An interactive user token acting for an organization answers to that organization's live
      // SSO policy; every workflow-grant route keeps its grant-based admission.
      if (isInteractiveUserUtsGrant(claims)) {
        if (!env.HYPERDRIVE) return refused(503, 'authentication_unavailable');
        let admitted: boolean;
        try {
          admitted = await admitsInteractiveOrganizationCredential(
            getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 2_000 }),
            {
              organizationId: decision.caller.org,
              amr: claims.amr,
              ...(claims.org !== undefined && { tokenOrganizationId: claims.org }),
              ...(claims.sso_org !== undefined && { ssoOrganizationId: claims.sso_org }),
            }
          );
        } catch {
          return refused(503, 'authentication_unavailable');
        }
        if (!admitted) return refused(403, 'sso_required');
      }
      const bytes =
        request.body === null
          ? new Uint8Array()
          : await readBoundedBytes(request.body, GIT_TOKEN_REQUEST_MAX_BYTES).catch(() => null);
      if (!bytes || bytes.length !== 0) return refused(400, 'invalid_request');
    }
    observeInternalAuth('git-token-service', route.label, 'sts', workload);
    return {
      kind: 'uts',
      actor: {
        kiloUserId: decision.caller.userId,
        ...(decision.caller.org === null ? {} : { organizationId: decision.caller.org }),
      },
      expiresAt: claims.exp,
      grantId: utsRoute.workflow ? decision.caller.sessionId : null,
    };
  }
  const environment = StsEnvironmentSchema.safeParse(env.STS_ENVIRONMENT);
  const source = env.GIT_TOKEN_SERVICE_WEB_ASSERTION_JWKS;
  if (!source || !environment.success) return refused(503, 'authentication_unavailable');
  const keys = await keysFrom(source).catch(() => null);
  if (!keys) return refused(503, 'authentication_unavailable');
  let proof: Awaited<ReturnType<typeof verifyGitUserAssertion>> | null = null;
  try {
    proof = await verifyGitUserAssertion(assertion, keys, {
      route: path,
      environment: environment.data,
      expectedFallback: options.unenrolledFallback ? 'unenrolled' : undefined,
    });
  } catch {
    // A malformed assertion (wrong typ, bad header) rejects or throws; either way it is refused.
    proof = null;
  }
  if (!proof) return refused(401, 'unauthorized');
  if (proof.actor.organizationId !== undefined && utsRoute.uts.org === 'forbidden')
    return refused(401, 'unauthorized');

  const bytes =
    request.body === null
      ? new Uint8Array()
      : await readBoundedBytes(request.body, GIT_TOKEN_REQUEST_MAX_BYTES).catch(() => null);
  if (!bytes) return refused(400, 'invalid_request');
  if ((await sha256GitRequestBody(bytes)) !== proof.bodyDigest) return refused(401, 'unauthorized');
  if (proof.expiresAt <= Math.floor(Date.now() / 1000)) return refused(401, 'unauthorized');
  observeInternalAuth('git-token-service', route.label, 'sts', workload);
  return { kind: 'sts', actor: proof.actor, bytes };
}
