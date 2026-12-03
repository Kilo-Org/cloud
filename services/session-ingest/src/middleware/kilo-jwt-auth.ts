import { createMiddleware } from 'hono/factory';
import { extractBearerToken, getCachedSecret } from '@kilocode/worker-utils';
import {
  SESSION_INGEST_AUDIENCE,
  SESSION_INGEST_USER_DELETION_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  findKiloUserPepper,
  verifyKiloBearerOrInternalAssertionAgainstCurrentPepper,
  type KiloBearerRefusal,
} from '@kilocode/worker-utils/kilo-token-auth';
import {
  CloudAgentNextRuntimeAuthorizationClaimSchema,
  RUNTIME_PROXY_ATTESTATION_HEADER,
  verifyRuntimeProxyAttestation,
} from '@kilocode/worker-utils/runtime-proxy-attestation';
import { decodeJwt, decodeProtectedHeader } from 'jose';
import { z } from 'zod';
import {
  createUtsUserGate,
  userBearerAcceptance,
  userBearerFamily,
  type UtsUserGateConfig,
} from '@kilocode/worker-uts-auth';
import {
  developmentScopeEntry,
  SESSION_INGEST_DEV_CONNECTIONS_MANAGE_SCOPE,
  SESSION_INGEST_INSTANCES_READ_SCOPE,
  SESSION_INGEST_RENAME_NOTIFY_SCOPE,
  signerOfTokenKid,
} from '@kilocode/uts-contracts';
import { PAT_PREFIX } from '@kilocode/verify';

import type { Env } from '../env';
import { readSessionIngestSecret } from '../secrets';
import { requestContext } from '../request-context';
import { resolveConnectionTicket } from '../dos/connection-ticket';
import {
  isActiveSessionsRead,
  observeActiveSessionsAuthRefusal,
} from '../active-sessions-auth-observation';

export type KiloJwtAuthVariables = {
  user_id: string;
  deletionAudience?: boolean;
  utsRoute?: SessionIngestUserRoute | 'dev-cli';
  userBearer?: 'uts';
  utsUploadOrganizationId?: string | null;
};

type KiloJwtAuthEnv = { Bindings: Env; Variables: KiloJwtAuthVariables };

type SessionIngestUserRoute = 'read' | 'write' | 'share' | 'instances' | 'ingest' | 'renameNotify';

const userGateConfig: UtsUserGateConfig<SessionIngestUserRoute> = {
  audience: SESSION_INGEST_AUDIENCE,
  routes: {
    read: { scope: 'session-ingest:sessions.read', requiresSession: true, org: 'forbidden' },
    write: { scope: 'session-ingest:sessions.write', requiresSession: true, org: 'forbidden' },
    ingest: { scope: 'session-ingest:sessions.write', requiresSession: true, org: 'optional' },
    share: { scope: 'session-ingest:sessions.share', requiresSession: true, org: 'forbidden' },
    instances: {
      scope: SESSION_INGEST_INSTANCES_READ_SCOPE,
      requiresSession: true,
      org: 'forbidden',
    },
    renameNotify: {
      scope: SESSION_INGEST_RENAME_NOTIFY_SCOPE,
      requiresSession: true,
      org: 'forbidden',
    },
  },
};
const userGate = createUtsUserGate(userGateConfig);
// The account-wide fixture socket has a separate scope issued only by local UTS.
const developmentUserGate = createUtsUserGate({
  ...userGateConfig,
  routes: {
    ...userGateConfig.routes,
    'dev-cli': {
      scope: SESSION_INGEST_DEV_CONNECTIONS_MANAGE_SCOPE,
      requiresSession: true,
      org: 'forbidden',
    },
  },
  scopeRegistry: developmentScopeEntry,
});

function userBearerEnv(env: Env) {
  return { mode: env.USER_BEARER_ACCEPT, environment: env.WORKER_ENV, feed: env.UTS_FEED };
}

export async function userBearerMetadata(env: Env): Promise<Response | null> {
  if (userBearerAcceptance(env.USER_BEARER_ACCEPT)?.uts !== true) return null;
  const gate = env.WORKER_ENV === 'development' ? developmentUserGate : userGate;
  const response = gate.metadata(userBearerEnv(env));
  if (!response.ok) return null;
  const metadata = z
    .looseObject({ scopes_supported: z.array(z.string()) })
    .parse(await response.json());
  // The rename arm has its own receiver selector: independent of the read and share switches.
  metadata.scopes_supported = metadata.scopes_supported.filter(
    scope =>
      scope !== SESSION_INGEST_RENAME_NOTIFY_SCOPE ||
      (env.USER_BEARER_ACCEPT === 'legacy-and-uts' &&
        env.SESSION_INGEST_UTS_RENAME_NOTIFY === 'legacy-and-uts')
  );
  return Response.json(metadata, { headers: response.headers });
}

export function selectUtsUserRoute(route: NonNullable<KiloJwtAuthVariables['utsRoute']>) {
  const method = route === 'read' || route === 'instances' || route === 'dev-cli' ? 'GET' : 'POST';
  return createMiddleware<KiloJwtAuthEnv>((c, next) => {
    if (route === 'ingest' && c.env.SESSION_INGEST_UTS_INGEST !== 'legacy-and-uts') return next();
    if (route === 'dev-cli' && c.env.WORKER_ENV !== 'development') return next();
    if (route === 'renameNotify') {
      const acceptance = userBearerAcceptance(c.env.USER_BEARER_ACCEPT);
      if (acceptance?.uts !== true) return next();
      if (c.env.SESSION_INGEST_UTS_RENAME_NOTIFY !== 'legacy-and-uts') return next();
      if (c.req.raw.method !== method) return next();
      // In a mixed receiver only a UTS-family bearer is claimed here; the legacy callers
      // (organization, bearer, in-process) keep the grandfathered user path. A UTS-only
      // receiver claims every rename so the legacy path cannot reopen.
      if (acceptance.legacy && !isUtsFamily(extractBearerToken(c.req.header('Authorization')))) {
        return next();
      }
      c.set('utsRoute', route);
      return next();
    }
    const mode = c.env.USER_BEARER_ACCEPT;
    if (mode && mode !== 'legacy-only' && c.req.raw.method === method) c.set('utsRoute', route);
    return next();
  });
}

const SESSION_LEAF_DELETE_PATH = /^\/api\/session\/[^/]+$/;
const SESSION_RENAME_NOTIFY_PATH = /^\/api\/session\/[^/]+\/rename-notify$/;
const CLI_WEBSOCKET_PATH = '/api/user/cli';
const WEB_WEBSOCKET_PATH = '/api/user/web';

function isSessionLeafDelete(method: string, path: string): boolean {
  return method === 'DELETE' && SESSION_LEAF_DELETE_PATH.test(path);
}

// The CLI client (kilocode packages/opencode/src/kilo-sessions/remote-ws.ts)
// treats close codes 4401, 4403 and 4409 as permanent, but an HTTP status before
// the upgrade only reaches it as an abnormal close (1006), which it retries
// forever with backoff capped at 60 s. A websocket that fails authentication is
// therefore accepted and immediately closed with 4401 so a stale token stops
// retrying.
function rejectCliWebsocket(reason: 'missing-token' | 'invalid-token'): Response {
  console.warn('cli websocket rejected', { reason });
  const pair = new WebSocketPair();
  pair[1].accept();
  pair[1].close(4401, 'unauthorized');
  return new Response(null, { status: 101, webSocket: pair[0] });
}

function refuseUtsBearer(): Response {
  return Response.json(
    { success: false, error: 'Invalid or expired token' },
    { status: 401, headers: { 'cache-control': 'no-store' } }
  );
}

// STS and UTS share the EdDSA access-token header. Only invalidation has to
// distinguish them here; the unverified key namespace can only cause refusal.
function namesUtsCredential(token: string): boolean {
  if (token.startsWith(PAT_PREFIX)) return true;
  try {
    const { kid } = decodeProtectedHeader(token);
    return typeof kid === 'string' && signerOfTokenKid(kid) !== null;
  } catch {
    return false;
  }
}

export const rejectUtsBearerOnInvalidation = createMiddleware<KiloJwtAuthEnv>(async (c, next) => {
  const mode = c.env.USER_BEARER_ACCEPT;
  if (!mode || mode === 'legacy-only') return next();

  const token = extractBearerToken(c.req.header('Authorization'));
  return token && namesUtsCredential(token) ? refuseUtsBearer() : next();
});

function isUtsFamily(token: string | null | undefined): boolean {
  return !!token && userBearerFamily(token) === 'uts';
}

export const rejectUnscopedUtsBearer = createMiddleware<KiloJwtAuthEnv>(async (c, next) => {
  const mode = c.env.USER_BEARER_ACCEPT;
  if (!mode || mode === 'legacy-only' || c.get('utsRoute') !== undefined) return next();

  const upgrade = c.req.header('Upgrade') === 'websocket';
  const headerToken = extractBearerToken(c.req.header('Authorization'));
  if (!isUtsFamily(headerToken)) {
    const queryHasUtsBearer =
      upgrade &&
      (c.req.path === WEB_WEBSOCKET_PATH
        ? c.req.queries('token')?.some(isUtsFamily)
        : headerToken === null && isUtsFamily(c.req.query('token')));
    if (!queryHasUtsBearer) return next();
  }

  if (upgrade && c.req.raw.method === 'GET' && c.req.path === CLI_WEBSOCKET_PATH) {
    return rejectCliWebsocket('invalid-token');
  }
  const response = refuseUtsBearer();
  return isActiveSessionsRead(c.req.method, c.req.path)
    ? observeActiveSessionsAuthRefusal(response, 'unscoped_uts_bearer')
    : response;
});

export const kiloJwtAuthMiddleware = createMiddleware<KiloJwtAuthEnv>(async (c, next) => {
  const activeRead = isActiveSessionsRead(c.req.method, c.req.path);
  // An admitted legacy web upgrade consumes only the one-use ticket, not a bearer.
  const websocketUpgrade = c.req.header('Upgrade') === 'websocket';
  if (websocketUpgrade && c.req.path === WEB_WEBSOCKET_PATH) {
    const ticket = c.req.query('ticket');
    if (!ticket) {
      return c.json({ success: false, error: 'Missing or invalid ticket' }, 401);
    }

    const resolved = resolveConnectionTicket(c.env.CONNECTION_TICKET_DO, ticket);
    const consumed = resolved ? await resolved.stub.consume(resolved.secret) : null;
    if (!consumed) {
      return c.json({ success: false, error: 'Invalid or expired ticket' }, 401);
    }

    c.set('user_id', consumed.userId);
    return next();
  }

  let token = extractBearerToken(c.req.header('Authorization'));
  const route = c.get('utsRoute');
  if (route !== undefined && (route !== 'ingest' || (token && isUtsFamily(token)))) {
    const ctx = requestContext(c);
    const bearerEnv = userBearerEnv(c.env);
    const waitUntil = (promise: Promise<unknown>) => ctx?.waitUntil(promise);
    const decision =
      route === 'dev-cli' || c.env.WORKER_ENV === 'development'
        ? await developmentUserGate.decide(token, bearerEnv, route, waitUntil)
        : await userGate.decide(token, bearerEnv, route, waitUntil);
    if (decision.kind === 'refused') {
      console.warn({ event: 'session_ingest_user_bearer_refused', route, reason: decision.reason });
      if (
        websocketUpgrade &&
        c.req.path === CLI_WEBSOCKET_PATH &&
        (decision.response.status === 401 || decision.response.status === 403)
      ) {
        return rejectCliWebsocket('invalid-token');
      }
      return decision.response;
    }
    if (decision.kind === 'uts') {
      // A rename relay must come from the user's own browser session, never a
      // delegated request token or a bot key minted for another principal.
      if (
        route === 'renameNotify' &&
        (decision.claims.req !== undefined || decision.claims.bot_user !== undefined)
      ) {
        return refuseUtsBearer();
      }
      const userId = decision.caller.userId;
      let account;
      try {
        account = await findKiloUserPepper(c.env.HYPERDRIVE.connectionString, userId);
      } catch {
        return c.json({ success: false, error: 'Service temporarily unavailable' }, 503, {
          'cache-control': 'no-store',
          'retry-after': '5',
        });
      }
      if (!account || account.blocked) {
        return c.json({ success: false, error: 'Invalid or expired token' }, 401, {
          'cache-control': 'no-store',
        });
      }
      c.set('user_id', userId);
      c.set('userBearer', 'uts');
      if (route === 'ingest') c.set('utsUploadOrganizationId', decision.caller.org);
      return next();
    }
    // A selected mutation arm accepts only the scoped UTS user bearer; a legacy user
    // assertion never satisfies it, whatever else authenticated the request.
    if (route === 'renameNotify') return refuseUtsBearer();
  }
  // A UTS-only user receiver closes the rename route even while its scoped selector is off:
  // the legacy user assertion must not reopen it.
  const acceptance = userBearerAcceptance(c.env.USER_BEARER_ACCEPT);
  if (
    route === undefined &&
    acceptance !== null &&
    !acceptance.legacy &&
    c.req.raw.method === 'POST' &&
    SESSION_RENAME_NOTIFY_PATH.test(c.req.path)
  ) {
    return refuseUtsBearer();
  }
  if (!token && websocketUpgrade) {
    token = c.req.query('token') ?? null;
  }

  const cliWebsocketUpgrade =
    websocketUpgrade && c.req.method === 'GET' && c.req.path === CLI_WEBSOCKET_PATH;

  if (!token) {
    if (cliWebsocketUpgrade) return rejectCliWebsocket('missing-token');
    const response = c.json(
      { success: false, error: 'Missing or malformed Authorization header' },
      401
    );
    return activeRead ? observeActiveSessionsAuthRefusal(response, 'missing_token') : response;
  }

  const ctx = requestContext(c);

  let auth;
  let deletionAudience = false;
  const activeReadRefusal: { reason?: KiloBearerRefusal } = {};
  try {
    const deletionAuth = await verifyKiloBearerOrInternalAssertionAgainstCurrentPepper({
      token,
      nextAuthSecret: { get: () => readSessionIngestSecret(c.env, 'NEXTAUTH_SECRET', ctx) },
      connectionString: c.env.HYPERDRIVE.connectionString,
      audience: SESSION_INGEST_USER_DELETION_AUDIENCE,
      allowBlocked: true,
    });
    if (deletionAuth) {
      if (!isSessionLeafDelete(c.req.method, c.req.path)) {
        const response = c.json(
          { success: false, error: 'Deletion token cannot be used for this request' },
          403
        );
        return activeRead
          ? observeActiveSessionsAuthRefusal(response, 'deletion_credential_not_allowed')
          : response;
      }
      auth = deletionAuth;
      deletionAudience = true;
    } else {
      auth = await verifyKiloBearerOrInternalAssertionAgainstCurrentPepper({
        token,
        nextAuthSecret: { get: () => readSessionIngestSecret(c.env, 'NEXTAUTH_SECRET', ctx) },
        connectionString: c.env.HYPERDRIVE.connectionString,
        resourceAudience: { audience: SESSION_INGEST_AUDIENCE, mode: 'allow-legacy' },
        onRefusal: activeRead
          ? reason => {
              activeReadRefusal.reason = reason;
            }
          : undefined,
      });
    }
  } catch (error) {
    // Secret-store or database failure. Stay retryable: a 401 here would tell
    // the client its credential is bad and stop it from retrying.
    const response = c.json({ success: false, error: 'Service temporarily unavailable' }, 503);
    if (activeRead) return observeActiveSessionsAuthRefusal(response, 'verification_unavailable');
    console.error('Auth infrastructure failure', {
      operation: 'kilo-bearer-verify',
      errorClass: error instanceof Error ? error.name : typeof error,
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    return response;
  }

  if (!auth) {
    if (cliWebsocketUpgrade) return rejectCliWebsocket('invalid-token');
    const response = c.json({ success: false, error: 'Invalid or expired token' }, 401);
    return activeRead
      ? observeActiveSessionsAuthRefusal(response, activeReadRefusal.reason ?? 'bearer_refused')
      : response;
  }

  const runtimeAuthorization = CloudAgentNextRuntimeAuthorizationClaimSchema.safeParse(
    decodeJwt(token).runtimeAuthorization
  );
  if (runtimeAuthorization.success) {
    let attested: boolean;
    try {
      const secret = await getCachedSecret(
        { get: () => readSessionIngestSecret(c.env, 'NEXTAUTH_SECRET', ctx) },
        'NEXTAUTH_SECRET'
      );
      attested = await verifyRuntimeProxyAttestation({
        value: c.req.header(RUNTIME_PROXY_ATTESTATION_HEADER),
        secret,
        audience: SESSION_INGEST_AUDIENCE,
        userId: auth.userId,
        authorizationId: runtimeAuthorization.data.id,
        resourceId: runtimeAuthorization.data.resourceId,
        bearer: token,
      });
    } catch (error) {
      const response = c.json({ success: false, error: 'Service temporarily unavailable' }, 503);
      if (activeRead)
        return observeActiveSessionsAuthRefusal(response, 'runtime_attestation_unavailable');
      console.error('Auth infrastructure failure', {
        operation: 'runtime-proxy-attestation-verify',
        errorClass: error instanceof Error ? error.name : typeof error,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      return response;
    }
    if (!attested) {
      const response = c.json({ success: false, error: 'Invalid runtime proxy attestation' }, 401);
      return activeRead
        ? observeActiveSessionsAuthRefusal(response, 'runtime_attestation_invalid')
        : response;
    }
  }

  c.set('user_id', auth.userId);
  c.set('deletionAudience', deletionAudience);
  return next();
});
