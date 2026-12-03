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
  /**
   * The GitLab project-exact credential read's own user-bearer mode, with `USER_BEARER_ACCEPT`
   * semantics: unset or `legacy-only` refuses a UTS workflow token; `uts-only` refuses the
   * Web-signed assertion.
   */
  GITLAB_CREDENTIALS_BEARER_ACCEPT?: string;
  WORKER_ENV?: string;
  ENVIRONMENT?: string;
  UTS_FEED?: UtsFeedBinding;
};

type Admission =
  | { kind: 'legacy' }
  | { kind: 'sts'; actor: GitAssertionActor; bytes: Uint8Array<ArrayBuffer> }
  | { kind: 'uts'; actor: GitAssertionActor; expiresAt: number; grantId: string }
  | { kind: 'refused'; response: Response };

const GITLAB_CREDENTIALS_PATH = '/internal/gitlab/credentials';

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

const disconnectGate = createUtsUserGate({
  audience: 'git-token-service',
  routes: {
    disconnect: {
      scope: 'git-token-service:github-user-authorizations.disconnect',
      requiresSession: true,
      org: 'forbidden',
    },
    // An integration's unattended project-exact read, from the `git-forge` grant its user gave.
    'gitlab-credentials': {
      scope: GITLAB_CREDENTIALS_READ_SCOPE,
      requiresSession: true,
      org: 'optional',
      actorWorkloads: ['web'],
    },
  },
});

function disconnectGateEnv(env: GitAssertionEnv) {
  return {
    mode: env.USER_BEARER_ACCEPT,
    environment: env.WORKER_ENV ?? env.ENVIRONMENT,
    feed: env.UTS_FEED,
  };
}

function gitLabCredentialsGateEnv(env: GitAssertionEnv) {
  return { ...disconnectGateEnv(env), mode: env.GITLAB_CREDENTIALS_BEARER_ACCEPT };
}

export function gitBrowserResourceMetadata(env: GitAssertionEnv): Response {
  return disconnectGate.metadata(disconnectGateEnv(env));
}

const noStore = { 'Cache-Control': 'no-store' };
const legacy = { kind: 'legacy' } as const;

function refused(status: number, error: string): Admission {
  return { kind: 'refused', response: Response.json({ error }, { status, headers: noStore }) };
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
  const acceptance = internalCredentialAcceptance(env.INTERNAL_CREDENTIAL_ACCEPT);
  const assertion = request.headers.get(GIT_TOKEN_USER_ASSERTION_HEADER);
  const serviceHeader = request.headers.has(INTERNAL_SERVICE_AUTHORIZATION_HEADER);
  if (acceptance?.legacy && !acceptance.sts) {
    return assertion !== null || serviceHeader ? refused(401, 'unauthorized') : legacy;
  }
  const route = routes.get(path);
  if (!route) return refused(500, 'server_misconfigured');
  let workload: string | undefined;
  const refusal = await gitServiceReceiver.admit(
    request,
    env,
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
  if (workload === undefined) return legacy;
  if (!assertion) return refused(401, 'unauthorized');
  if (assertion.length <= 2048 && userBearerFamily(assertion) === 'uts') {
    if (path === GITLAB_CREDENTIALS_PATH) {
      const decision = await disconnectGate.decide(
        assertion,
        gitLabCredentialsGateEnv(env),
        'gitlab-credentials',
        promise => ctx?.waitUntil(promise)
      );
      if (decision.kind === 'refused') return { kind: 'refused', response: decision.response };
      if (
        decision.kind !== 'uts' ||
        decision.claims.scope !== GITLAB_CREDENTIALS_READ_SCOPE ||
        decision.claims.workflow_grant !== true ||
        decision.claims.req !== 'web' ||
        decision.claims.bot_user !== undefined
      )
        return refused(401, 'unauthorized');
      observeInternalAuth('git-token-service', route.label, 'sts', workload);
      return {
        kind: 'uts',
        actor: {
          kiloUserId: decision.caller.userId,
          ...(decision.caller.org !== null ? { organizationId: decision.caller.org } : {}),
        },
        expiresAt: decision.claims.exp,
        grantId: decision.caller.sessionId,
      };
    }
    if (path !== '/internal/github-user-authorizations/disconnect')
      return refused(401, 'unauthorized');
    const decision = await disconnectGate.decide(
      assertion,
      disconnectGateEnv(env),
      'disconnect',
      promise => ctx?.waitUntil(promise)
    );
    if (decision.kind === 'refused') return { kind: 'refused', response: decision.response };
    if (
      decision.kind !== 'uts' ||
      decision.claims.scope !== 'git-token-service:github-user-authorizations.disconnect' ||
      decision.claims.req !== undefined ||
      decision.claims.bot_user !== undefined
    )
      return refused(401, 'unauthorized');
    observeInternalAuth('git-token-service', route.label, 'sts', workload);
    return {
      kind: 'uts',
      actor: { kiloUserId: decision.caller.userId },
      expiresAt: decision.claims.exp,
      grantId: decision.caller.sessionId,
    };
  }
  // Once the GitLab read accepts UTS only, the Web-signed assertion no longer reaches it.
  if (
    path === GITLAB_CREDENTIALS_PATH &&
    userBearerAcceptance(env.GITLAB_CREDENTIALS_BEARER_ACCEPT)?.legacy === false
  )
    return refused(401, 'unauthorized');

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
