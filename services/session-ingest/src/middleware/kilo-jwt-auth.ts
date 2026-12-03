import { createMiddleware } from 'hono/factory';
import { extractBearerToken, getCachedSecret } from '@kilocode/worker-utils';
import {
  SESSION_INGEST_AUDIENCE,
  SESSION_INGEST_USER_DELETION_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  findKiloUserPepper,
  verifyKiloBearerOrInternalAssertionAgainstCurrentPepper,
} from '@kilocode/worker-utils/kilo-token-auth';
import {
  CloudAgentNextRuntimeAuthorizationClaimSchema,
  RUNTIME_PROXY_ATTESTATION_HEADER,
  verifyRuntimeProxyAttestation,
} from '@kilocode/worker-utils/runtime-proxy-attestation';
import { decodeJwt, decodeProtectedHeader } from 'jose';
import {
  createUtsUserGate,
  userBearerAcceptance,
  userBearerFamily,
} from '@kilocode/worker-uts-auth';
import {
  SESSION_INGEST_DELETE_SCOPE,
  SESSION_INGEST_INSTANCES_READ_SCOPE,
  signerOfTokenKid,
} from '@kilocode/uts-contracts';
import { MAX_AUTHORIZATION_LENGTH, PAT_PREFIX } from '@kilocode/verify';
import { z } from 'zod';

import type { Env } from '../env';
import { readSessionIngestSecret } from '../secrets';
import { requestContext } from '../request-context';
import { resolveConnectionTicket } from '../dos/connection-ticket';
import { deleteScopeEnabled } from '../services/session-delete-policy';

export type KiloJwtAuthVariables = {
  user_id: string;
  deletionAudience?: boolean;
  utsRoute?: 'read' | 'write' | 'share' | 'delete' | 'instances';
  userBearer?: 'uts';
};

type KiloJwtAuthEnv = { Bindings: Env; Variables: KiloJwtAuthVariables };

const userGate = createUtsUserGate({
  audience: SESSION_INGEST_AUDIENCE,
  routes: {
    read: { scope: 'session-ingest:sessions.read', requiresSession: true, org: 'forbidden' },
    write: { scope: 'session-ingest:sessions.write', requiresSession: true, org: 'forbidden' },
    share: { scope: 'session-ingest:sessions.share', requiresSession: true, org: 'forbidden' },
    delete: { scope: SESSION_INGEST_DELETE_SCOPE, requiresSession: true, org: 'forbidden' },
    instances: {
      scope: SESSION_INGEST_INSTANCES_READ_SCOPE,
      requiresSession: true,
      org: 'forbidden',
    },
  },
});

function userBearerEnv(env: Env) {
  return { mode: env.USER_BEARER_ACCEPT, environment: env.WORKER_ENV, feed: env.UTS_FEED };
}

export async function userBearerMetadata(env: Env): Promise<Response | null> {
  if (userBearerAcceptance(env.USER_BEARER_ACCEPT)?.uts !== true) return null;
  const response = userGate.metadata(userBearerEnv(env));
  if (!response.ok) return null;
  const metadata = z
    .looseObject({ scopes_supported: z.array(z.string()) })
    .parse(await response.json());
  // Advertise the mutation scope exactly when its route accepts the scoped bearer.
  metadata.scopes_supported = metadata.scopes_supported.filter(
    scope => scope !== SESSION_INGEST_DELETE_SCOPE || deleteScopeEnabled(env)
  );
  return Response.json(metadata, { headers: response.headers });
}

export function selectUtsUserRoute(route: NonNullable<KiloJwtAuthVariables['utsRoute']>) {
  const method =
    route === 'read' || route === 'instances' ? 'GET' : route === 'delete' ? 'DELETE' : 'POST';
  return createMiddleware<KiloJwtAuthEnv>((c, next) => {
    const mode = c.env.USER_BEARER_ACCEPT;
    if (route === 'delete' && !deleteScopeEnabled(c.env)) return next();
    if (mode && mode !== 'legacy-only' && c.req.raw.method === method) c.set('utsRoute', route);
    return next();
  });
}

const SESSION_LEAF_DELETE_PATH = /^\/api\/session\/[^/]+$/;
const CLI_WEBSOCKET_PATH = '/api/user/cli';
const WEB_WEBSOCKET_PATH = '/api/user/web';

function isSessionLeafDelete(method: string, path: string): boolean {
  return method === 'DELETE' && SESSION_LEAF_DELETE_PATH.test(path);
}

function namesAccountDeletionAudience(token: string | null): boolean {
  if (token === null || token.length + 'Bearer '.length > MAX_AUTHORIZATION_LENGTH) return false;
  try {
    return decodeJwt(token).aud === SESSION_INGEST_USER_DELETION_AUDIENCE;
  } catch {
    return false;
  }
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
  return refuseUtsBearer();
});

export const kiloJwtAuthMiddleware = createMiddleware<KiloJwtAuthEnv>(async (c, next) => {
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
  // This audience hint only selects the account deletion verifier. Strict
  // mode never falls back to the legacy user credential verifier.
  const strictAccountDeletion =
    route === 'delete' &&
    c.env.USER_BEARER_ACCEPT === 'uts-only' &&
    namesAccountDeletionAudience(token);
  if (route !== undefined && !strictAccountDeletion) {
    const ctx = requestContext(c);
    const decision = await userGate.decide(token, userBearerEnv(c.env), route, promise =>
      ctx?.waitUntil(promise)
    );
    if (decision.kind === 'refused') {
      console.warn({ event: 'session_ingest_user_bearer_refused', route, reason: decision.reason });
      return decision.response;
    }
    if (decision.kind === 'uts') {
      // A browser session names a person. Request- and bot-bound tokens are never
      // the caller of a destructive personal mutation.
      if (
        route === 'delete' &&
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
      return next();
    }
  }
  if (!token && websocketUpgrade) {
    token = c.req.query('token') ?? null;
  }

  const cliWebsocketUpgrade =
    websocketUpgrade && c.req.method === 'GET' && c.req.path === CLI_WEBSOCKET_PATH;

  if (!token) {
    if (cliWebsocketUpgrade) return rejectCliWebsocket('missing-token');
    return c.json({ success: false, error: 'Missing or malformed Authorization header' }, 401);
  }

  const ctx = requestContext(c);

  let auth;
  let deletionAudience = false;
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
        return c.json(
          { success: false, error: 'Deletion token cannot be used for this request' },
          403
        );
      }
      auth = deletionAuth;
      deletionAudience = true;
    } else if (!strictAccountDeletion) {
      auth = await verifyKiloBearerOrInternalAssertionAgainstCurrentPepper({
        token,
        nextAuthSecret: { get: () => readSessionIngestSecret(c.env, 'NEXTAUTH_SECRET', ctx) },
        connectionString: c.env.HYPERDRIVE.connectionString,
        resourceAudience: { audience: SESSION_INGEST_AUDIENCE, mode: 'allow-legacy' },
      });
    }
  } catch (error) {
    // Secret-store or database failure. Stay retryable: a 401 here would tell
    // the client its credential is bad and stop it from retrying.
    console.error('Auth infrastructure failure', {
      operation: 'kilo-bearer-verify',
      errorClass: error instanceof Error ? error.name : typeof error,
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    return c.json({ success: false, error: 'Service temporarily unavailable' }, 503);
  }

  if (!auth) {
    if (cliWebsocketUpgrade) return rejectCliWebsocket('invalid-token');
    return c.json({ success: false, error: 'Invalid or expired token' }, 401);
  }

  const claims = decodeJwt(token);
  if (
    c.req.method === 'DELETE' &&
    /^\/api\/session\/[^/]+\/managed-personal$/.test(c.req.path) &&
    (claims.apiTokenPepper !== undefined ||
      auth.botId !== undefined ||
      claims.runtimeAuthorization !== undefined)
  ) {
    return c.json({ success: false, error: 'Managed deletion requires a service assertion' }, 403);
  }
  const runtimeAuthorization = CloudAgentNextRuntimeAuthorizationClaimSchema.safeParse(
    claims.runtimeAuthorization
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
      console.error('Auth infrastructure failure', {
        operation: 'runtime-proxy-attestation-verify',
        errorClass: error instanceof Error ? error.name : typeof error,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      return c.json({ success: false, error: 'Service temporarily unavailable' }, 503);
    }
    if (!attested) {
      return c.json({ success: false, error: 'Invalid runtime proxy attestation' }, 401);
    }
  }

  c.set('user_id', auth.userId);
  c.set('deletionAudience', deletionAudience);
  return next();
});
