import {
  STS_GIT_TOKEN_SERVICE_AUDIENCE,
  STS_GIT_TOKEN_SERVICE_ROUTES,
  StsEnvironmentSchema,
} from '@kilocode/sts-contracts';
import {
  createUtsUserGate,
  userBearerAcceptance,
  userBearerFamily,
  type UtsFeedBinding,
  type UtsUserRoute,
} from '@kilocode/worker-uts-auth';
import { GITLAB_CREDENTIALS_READ_SCOPE } from '@kilocode/worker-utils/gitlab-credential';
import {
  GIT_TOKEN_REQUEST_MAX_BYTES,
  readGitAssertionVerifyingKeys,
  sha256GitRequestBody,
  verifyGitUserAssertion,
  type GitAssertionActor,
  type GitTokenRoute,
} from '@kilocode/worker-utils/git-token-assertion';
import {
  GIT_TOKEN_USER_ASSERTION_HEADER,
  INTERNAL_SERVICE_AUTHORIZATION_HEADER,
  observeInternalAuth,
} from '@kilocode/worker-utils/internal-auth-observation';
import {
  createInternalServiceReceiver,
  internalCredentialAcceptance,
  type InternalReceiverEnv,
} from '@kilocode/worker-utils/internal-service-receiver';
import { readBoundedBytes } from './lib/bounded-read.js';

export type GitAssertionEnv = InternalReceiverEnv & {
  GIT_TOKEN_SERVICE_WEB_ASSERTION_JWKS?: string;
  USER_BEARER_ACCEPT?: string;
  GITHUB_USER_TOKEN_BEARER_ACCEPT?: string;
  BITBUCKET_WORKSPACE_TOKEN_BEARER_ACCEPT?: string;
  /** The GitLab project-exact credential read's own `USER_BEARER_ACCEPT` mode. */
  GITLAB_CREDENTIALS_BEARER_ACCEPT?: string;
  BITBUCKET_CODE_REVIEW_BEARER_ACCEPT?: string;
  WORKER_ENV?: string;
  ENVIRONMENT?: string;
  UTS_FEED?: UtsFeedBinding;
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

/** The web app is the one workload that mints from `git-forge` workflow grants. */
const FORGE_WORKLOADS = ['web'] as const;

type UtsGateRoute =
  | 'disconnect'
  | 'githubUserToken'
  | 'bitbucketWorkspaceToken'
  | 'gitlabCredentials'
  | 'bitbucketCodeReviewPullRequest'
  | 'bitbucketCodeReviewWebhookEnsure'
  | 'bitbucketCodeReviewWebhookDelete'
  | 'bitbucketRepositories';

const UTS_GATE_ROUTES: Record<UtsGateRoute, UtsUserRoute> = {
  disconnect: {
    scope: 'git-token-service:github-user-authorizations.disconnect',
    requiresSession: true,
    org: 'forbidden',
  },
  githubUserToken: {
    scope: 'git-token-service:github-user-authorizations.read',
    requiresSession: true,
    org: 'forbidden',
    // Refetch the feed so an issuer-side revocation of the workflow grant this bearer was
    // minted from is seen while the GitHub connection stays live: a released credential must
    // stop flowing within the 30 s revoke bound, not on the verifier's next liveness refresh.
    feed: 'refresh',
    actorWorkloads: FORGE_WORKLOADS,
  },
  bitbucketWorkspaceToken: {
    scope: 'git-token-service:bitbucket.workspace-access-token',
    requiresSession: true,
    org: 'required',
    // The workspace credential is released for as long as the connection stays live, so a
    // grant revoked at the issuer must stop the release within the revoke bound: refetch the
    // feed, and refuse on a held list when no fresh head counts.
    feed: 'refresh',
    actorWorkloads: FORGE_WORKLOADS,
  },
  // An integration's unattended project-exact read, from the `git-forge` grant its user gave
  // while enabling the integration's projects. Personal or organization integrations.
  // `feed: 'refresh'` bounds a revoked grant's already-minted bearer: it can still release
  // only until the feed serves a head dated after the revocation (about a second by design,
  // 30 s at worst; see the verifier's `Route.feed`).
  gitlabCredentials: {
    scope: GITLAB_CREDENTIALS_READ_SCOPE,
    requiresSession: true,
    org: 'optional',
    feed: 'refresh',
    actorWorkloads: FORGE_WORKLOADS,
  },
  // The Code Reviewer bot's three operations release a provider credential from a workflow-grant
  // bearer for as long as the integration stays live. Refetch the feed so an issuer-side
  // revocation stops the release within the 30 s revoke bound, not on the verifier's next
  // liveness refresh.
  bitbucketCodeReviewPullRequest: {
    scope: 'git-token-service:bitbucket.code-review.pull-request',
    requiresSession: true,
    org: 'required',
    feed: 'refresh',
    actorWorkloads: FORGE_WORKLOADS,
  },
  bitbucketCodeReviewWebhookEnsure: {
    scope: 'git-token-service:bitbucket.code-review.webhooks.ensure',
    requiresSession: true,
    org: 'required',
    feed: 'refresh',
    actorWorkloads: FORGE_WORKLOADS,
  },
  bitbucketCodeReviewWebhookDelete: {
    scope: 'git-token-service:bitbucket.code-review.webhooks.delete',
    requiresSession: true,
    org: 'required',
    feed: 'refresh',
    actorWorkloads: FORGE_WORKLOADS,
  },
  // The interactive Bitbucket repository listing: one organization-bound browser proof.
  bitbucketRepositories: {
    scope: 'git-token-service:bitbucket.repositories.read',
    requiresSession: true,
    org: 'required',
  },
};

const utsGate = createUtsUserGate({ audience: 'git-token-service', routes: UTS_GATE_ROUTES });

/**
 * The routes that accept a UTS user assertion beside the web app's STS workload token. Each row
 * reads its own accept variable (`USER_BEARER_ACCEPT` modes: unset or `legacy-only` refuses a UTS
 * assertion, `legacy-and-uts` admits both, `uts-only` refuses every other user credential), so
 * enabling one row never enables another. `workflow` rows admit only a token minted from a
 * durable workflow grant by one of `FORGE_WORKLOADS`; the others only a browser-session token.
 */
const UTS_ASSERTION_ROUTES: Partial<
  Record<
    GitTokenRoute,
    {
      gate: UtsGateRoute;
      acceptVar:
        | 'USER_BEARER_ACCEPT'
        | 'GITHUB_USER_TOKEN_BEARER_ACCEPT'
        | 'BITBUCKET_WORKSPACE_TOKEN_BEARER_ACCEPT'
        | 'GITLAB_CREDENTIALS_BEARER_ACCEPT'
        | 'BITBUCKET_CODE_REVIEW_BEARER_ACCEPT';
      workflow: boolean;
    }
  >
> = {
  '/internal/github-user-authorizations/disconnect': {
    gate: 'disconnect',
    acceptVar: 'USER_BEARER_ACCEPT',
    workflow: false,
  },
  '/internal/github-user-authorizations/token': {
    gate: 'githubUserToken',
    acceptVar: 'GITHUB_USER_TOKEN_BEARER_ACCEPT',
    workflow: true,
  },
  '/internal/bitbucket/workspace-access-token': {
    gate: 'bitbucketWorkspaceToken',
    acceptVar: 'BITBUCKET_WORKSPACE_TOKEN_BEARER_ACCEPT',
    workflow: true,
  },
  '/internal/gitlab/credentials': {
    gate: 'gitlabCredentials',
    acceptVar: 'GITLAB_CREDENTIALS_BEARER_ACCEPT',
    workflow: true,
  },
  '/internal/bitbucket/code-review/pull-request': {
    gate: 'bitbucketCodeReviewPullRequest',
    acceptVar: 'BITBUCKET_CODE_REVIEW_BEARER_ACCEPT',
    workflow: true,
  },
  '/internal/bitbucket/code-review/webhooks/ensure': {
    gate: 'bitbucketCodeReviewWebhookEnsure',
    acceptVar: 'BITBUCKET_CODE_REVIEW_BEARER_ACCEPT',
    workflow: true,
  },
  '/internal/bitbucket/code-review/webhooks/delete': {
    gate: 'bitbucketCodeReviewWebhookDelete',
    acceptVar: 'BITBUCKET_CODE_REVIEW_BEARER_ACCEPT',
    workflow: true,
  },
  '/internal/bitbucket/repositories': {
    gate: 'bitbucketRepositories',
    acceptVar: 'USER_BEARER_ACCEPT',
    workflow: false,
  },
};

function utsGateEnv(env: GitAssertionEnv, mode: string | undefined) {
  return { mode, environment: env.WORKER_ENV ?? env.ENVIRONMENT, feed: env.UTS_FEED };
}

/**
 * RFC 9728 metadata for the routes this deployment currently accepts UTS assertions on. The gate is
 * built from the rows whose own accept variable admits a UTS assertion, so `scopes_supported` lists
 * only the scopes of routes this deployment serves. With no row accepting one, it answers the
 * gate's 404, as a deployment that serves no user token does.
 */
export function gitBrowserResourceMetadata(env: GitAssertionEnv): Response {
  const routes: Record<string, UtsUserRoute> = {};
  let mode: string | undefined;
  for (const route of Object.values(UTS_ASSERTION_ROUTES)) {
    if (route === undefined) continue;
    const candidate = env[route.acceptVar];
    if (userBearerAcceptance(candidate)?.uts !== true) continue;
    routes[route.gate] = UTS_GATE_ROUTES[route.gate];
    mode ??= candidate;
  }
  if (mode === undefined) return utsGate.metadata(utsGateEnv(env, undefined));
  return createUtsUserGate({ audience: 'git-token-service', routes }).metadata(
    utsGateEnv(env, mode)
  );
}

const noStore = { 'Cache-Control': 'no-store' };
const legacy = { kind: 'legacy' } as const;

/**
 * Production requires the STS service token without a selector: `WORKER_ENV=production` ignores
 * `INTERNAL_CREDENTIAL_ACCEPT`, so a stale legacy mode can never re-admit the shared secret. The
 * switch governs non-production deployments. Mirrors `user-data-export`.
 */
export function productionReceiverEnv(env: GitAssertionEnv): GitAssertionEnv {
  const mode = env.INTERNAL_CREDENTIAL_ACCEPT;
  const admitsLegacy =
    mode === undefined || mode === '' || mode === 'legacy-only' || mode === 'legacy-and-sts';
  return env.WORKER_ENV === 'production' && admitsLegacy
    ? { ...env, INTERNAL_CREDENTIAL_ACCEPT: 'sts-only' }
    : env;
}

function refused(status: number, error: string): Admission {
  return { kind: 'refused', response: Response.json({ error }, { status, headers: noStore }) };
}

/** The STS-protected resource document of the receiver, under the production pin. */
export function gitServiceResourceMetadata(env: GitAssertionEnv): Response | null {
  return gitServiceReceiver.protectedResourceMetadata(productionReceiverEnv(env));
}

let verifyingKeys: { source: string; keys: Promise<ReadonlyMap<string, CryptoKey>> } | undefined;

function keysFrom(source: string): Promise<ReadonlyMap<string, CryptoKey>> {
  if (verifyingKeys?.source !== source) {
    verifyingKeys = { source, keys: readGitAssertionVerifyingKeys(source) };
  }
  return verifyingKeys.keys;
}

export async function admitGitAssertion(
  request: Request,
  env: GitAssertionEnv,
  path: GitTokenRoute,
  ctx?: ExecutionContext
): Promise<Admission> {
  const receiverEnv = productionReceiverEnv(env);
  const acceptance = internalCredentialAcceptance(receiverEnv.INTERNAL_CREDENTIAL_ACCEPT);
  const assertion = request.headers.get(GIT_TOKEN_USER_ASSERTION_HEADER);
  const serviceHeader = request.headers.has(INTERNAL_SERVICE_AUTHORIZATION_HEADER);
  const utsRoute = UTS_ASSERTION_ROUTES[path];
  // A row's `uts-only` (or an invalid value) refuses every user credential but a UTS assertion.
  const userCredentialLegacy =
    utsRoute === undefined || userBearerAcceptance(env[utsRoute.acceptVar])?.legacy === true;
  if (acceptance?.legacy && !acceptance.sts) {
    return assertion !== null || serviceHeader || !userCredentialLegacy
      ? refused(401, 'unauthorized')
      : legacy;
  }
  const route = routes.get(path);
  if (!route) return refused(500, 'server_misconfigured');
  let workload: string | undefined;
  const refusal = await gitServiceReceiver.admit(
    request,
    receiverEnv,
    route,
    async () =>
      assertion === null
        ? null
        : Response.json({ error: 'unauthorized' }, { status: 401, headers: noStore }),
    {
      waitUntil: promise => ctx?.waitUntil(promise),
      onStsVerified: caller => {
        workload = caller;
      },
    }
  );
  if (refusal !== null) return { kind: 'refused', response: refusal };
  if (workload === undefined) return userCredentialLegacy ? legacy : refused(401, 'unauthorized');
  if (!assertion) return refused(401, 'unauthorized');
  if (assertion.length <= 2048 && userBearerFamily(assertion) === 'uts') {
    if (utsRoute === undefined) return refused(401, 'unauthorized');
    const decision = await utsGate.decide(
      assertion,
      utsGateEnv(env, env[utsRoute.acceptVar]),
      utsRoute.gate,
      promise => ctx?.waitUntil(promise)
    );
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
    if (utsRoute.gate === 'bitbucketRepositories') {
      // The proof carries no body digest, so this route admits it only for an empty body.
      if (decision.caller.org === null) return refused(401, 'unauthorized');
      const bytes =
        request.body === null
          ? new Uint8Array()
          : await readBoundedBytes(request.body, GIT_TOKEN_REQUEST_MAX_BYTES).catch(() => null);
      if (!bytes || bytes.length !== 0) return refused(400, 'invalid_request');
      observeInternalAuth('git-token-service', route.label, 'sts', workload);
      return {
        kind: 'uts',
        actor: { kiloUserId: decision.caller.userId, organizationId: decision.caller.org },
        expiresAt: decision.claims.exp,
        grantId: null,
      };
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
  if (!userCredentialLegacy) return refused(401, 'unauthorized');

  const environment = StsEnvironmentSchema.safeParse(env.STS_ENVIRONMENT);
  const source = env.GIT_TOKEN_SERVICE_WEB_ASSERTION_JWKS;
  if (!source || !environment.success) return refused(503, 'authentication_unavailable');
  const keys = await keysFrom(source).catch(() => null);
  if (!keys) return refused(503, 'authentication_unavailable');
  const proof = await verifyGitUserAssertion(assertion, keys, {
    route: path,
    environment: environment.data,
  }).catch(() => null);
  if (!proof) return refused(401, 'unauthorized');
  if (
    proof.actor.organizationId !== undefined &&
    (path === '/internal/github-user-authorizations/disconnect' ||
      path === '/internal/github-user-authorizations/token')
  )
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
