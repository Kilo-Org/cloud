import { canonicalOrganizationIdSchema } from '@kilocode/app-shared/organizations';
import { findActiveDeviceSession } from '@kilocode/worker-utils/device-session-auth';
import { createMiddleware } from 'hono/factory';
import { extractBearerToken, hasEffectiveOrganizationAccess } from '@kilocode/worker-utils';
import { readInteractiveOrganizationAccess } from '@kilocode/worker-utils/organization-sso';
import { readVerifiedControlTokenSsoOrganizationId } from '@kilocode/worker-utils/kilo-token-policy';
import { getWorkerDb } from '@kilocode/db/client';
import {
  SESSION_INGEST_AUDIENCE,
  SESSION_INGEST_USER_DELETION_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  verifyKiloBearerOrInternalAssertionAgainstCurrentPepper,
  type KiloBearerRefusal,
} from '@kilocode/worker-utils/kilo-token-auth';
import {
  CloudAgentNextRuntimeAuthorizationClaimSchema,
  RUNTIME_PROXY_ATTESTATION_HEADER,
  verifyRuntimeProxyAttestation,
} from '@kilocode/worker-utils/runtime-proxy-attestation';
import { observeUserAuth } from '@kilocode/worker-utils/user-auth-observation';
import { decodeJwt, decodeProtectedHeader, type JWTPayload } from 'jose';
import {
  kiloTokenPayload,
  RelayGrantClaimSchema,
  ssoOrganizationIdSchema,
} from '@kilocode/worker-utils/kilo-token';
import { z } from 'zod';
import { userBearerFamily } from '@kilocode/worker-uts-auth';
import {
  SESSION_INGEST_DEV_CONNECTIONS_MANAGE_SCOPE,
  SESSION_INGEST_DIFF_SCOPE,
  SESSION_INGEST_RENAME_NOTIFY_SCOPE,
  SESSION_INGEST_RUNTIME_WRITE_SCOPE,
  SessionIngestRootSessionIdSchema,
  amrSatisfiesSso,
  isInteractiveLegacyCredential,
  isInteractiveUserUtsGrant,
  signerOfTokenKid,
} from '@kilocode/uts-contracts';
import { PAT_PREFIX } from '@kilocode/verify';

import type { Env } from '../env';
import { readSessionIngestSecret } from '../secrets';
import { requestContext } from '../request-context';
import {
  readKiloUserAuthWithDeviceSession,
  readKiloUserPepper,
} from '../services/kilo-user-pepper';
import { admitVerifiedUtsUser } from '../services/uts-user-admission';
import { describeDbFailure, isDbFailureReported } from '../util/db-failure';
import { parseConnectionTicket, resolveConnectionTicket } from '../dos/connection-ticket';
import { cliRelayGrantSchema, type CliRelayGrant } from '../dos/cli-relay-grant';
import type { SessionGrant } from '../types/session-grant';
import {
  checkUtsSession,
  developmentUserGate,
  userBearerEnv,
  userGate,
  type SessionIngestUserRoute,
  type SessionIngestUtsRoute,
} from '../uts-user-gate';
import {
  isActiveSessionsRead,
  observeActiveSessionsAuthRefusal,
} from '../active-sessions-auth-observation';
import { webRouteCredentialMetadata } from '../web-route-auth';
import type { RuntimeIngestSession } from '../runtime-ingest';
import {
  ACTIVE_SESSIONS_PATH,
  CLI_WEBSOCKET_PATH,
  INSTANCES_ACTIVE_PATH,
  RELAY_TICKET_MINT_PATHS,
  SESSION_RENAME_NOTIFY_PATH,
  WEB_WEBSOCKET_PATH,
} from '../routes/paths';

/** The verified grant a relay ticket was minted for, as the ticket and its socket keep it. */
export type TicketSession = SessionGrant;

export type KiloJwtAuthVariables = {
  user_id: string;
  device_session_id?: string;
  deletionAudience?: boolean;
  utsRoute?: SessionIngestUtsRoute;
  userBearer?: 'uts';
  webSubscriptionOnly?: true;
  /** The verified browser grant behind a relay or scoped command ticket (UTC seconds). */
  utsSession?: Omit<TicketSession, 'sub'>;
  /** Whether a verified UTS grant carries an interactive SSO sign-in (`amr` includes `sso`). */
  grantSsoAuthenticated?: boolean;
  /** Verified WorkOS SSO organization provenance of a UTS grant ticket. */
  grantSsoOrganizationId?: string;
  /** The grant a redeemed relay ticket names, after the redemption re-check. */
  ticketSession?: TicketSession & { confirmedAt: number };
  utsUploadOrganizationId?: string | null;
  /** The verified tenant of an `active-sessions.read` token: `null` is personal. */
  utsOrganizationId?: string | null;
  /** The legacy bearer verified as a server-minted internal-service assertion. */
  internalAssertion?: boolean;
  /** The lowercased organization an organization-scoped legacy Kilo JWT binds. */
  legacyOrganizationId?: string;
  /** Whether a verified legacy Kilo JWT represents an interactive user credential. */
  legacyInteractive?: boolean;
  /** Verified WorkOS SSO organization provenance of an interactive legacy credential. */
  legacySsoOrganizationId?: string;
  /** The one root session and tenant a verified runtime Session Ingest token is bound to. */
  runtimeSession?: RuntimeIngestSession;

  cliRelayGrant?: CliRelayGrant;
};

type KiloJwtAuthEnv = { Bindings: Env; Variables: KiloJwtAuthVariables };

const LEGACY_ORG_ACCESS_CACHE_MAX_ENTRIES = 1_024;
const LEGACY_ORG_ACCESS_CACHE_TTL_MS = 2_000;

type CachedLegacyOrgAccess = {
  expiresAt: number;
  kiloUserId: string;
  organizationId: string;
};

/**
 * Admitted legacy organization access decisions keyed by the full authorization context. Denials
 * and database failures are never stored; the short TTL matches account-row revalidation so a
 * membership revocation reaches warm isolates promptly even without explicit invalidation.
 */
const legacyOrgAccessCache = new Map<string, CachedLegacyOrgAccess>();

/** Bumped on every invalidation so a racing database check cannot repopulate a stale decision. */
let legacyOrgAccessCacheGeneration = 0;

function legacyOrgAccessCacheKey(
  connectionString: string,
  interactive: boolean,
  kiloUserId: string,
  organizationId: string,
  ssoOrganizationId: string | undefined
): string {
  return JSON.stringify([
    connectionString,
    interactive,
    kiloUserId,
    organizationId,
    ssoOrganizationId ?? null,
  ]);
}

/** Removes admitted legacy organization access decisions for the named scope, or all entries. */
export function invalidateLegacyOrgAccessCache(userId?: string, organizationId?: string): void {
  legacyOrgAccessCacheGeneration += 1;
  if (userId === undefined) {
    legacyOrgAccessCache.clear();
    return;
  }
  for (const [key, entry] of legacyOrgAccessCache) {
    if (
      entry.kiloUserId === userId &&
      (organizationId === undefined || entry.organizationId === organizationId)
    ) {
      legacyOrgAccessCache.delete(key);
    }
  }
}

function isLegacyOrgAccessCached(key: string): boolean {
  const cached = legacyOrgAccessCache.get(key);
  if (cached === undefined) return false;
  if (cached.expiresAt <= Date.now()) {
    legacyOrgAccessCache.delete(key);
    return false;
  }
  // Refresh insertion order so the map evicts the least recently used entry first.
  legacyOrgAccessCache.delete(key);
  legacyOrgAccessCache.set(key, cached);
  return true;
}

function cacheLegacyOrgAccess(key: string, kiloUserId: string, organizationId: string): void {
  legacyOrgAccessCache.delete(key);
  legacyOrgAccessCache.set(key, {
    expiresAt: Date.now() + LEGACY_ORG_ACCESS_CACHE_TTL_MS,
    kiloUserId,
    organizationId,
  });
  while (legacyOrgAccessCache.size > LEGACY_ORG_ACCESS_CACHE_MAX_ENTRIES) {
    const oldest = legacyOrgAccessCache.keys().next().value;
    if (oldest === undefined) break;
    legacyOrgAccessCache.delete(oldest);
  }
}

/**
 * One decision for rename discovery and admission. `off` keeps the legacy behavior; `ready` is a
 * fully configured scoped arm; `refuse` is an opted-in arm the Worker cannot serve (invalid user
 * mode, or an STS receiver mode that cannot verify the workload proof), which must never fall
 * back to the legacy path.
 */
export function renameArm(env: Env): 'ready' | 'refuse' {
  return webRouteCredentialMetadata(env) === null ? 'refuse' : 'ready';
}

export function checkCliRelayGrant(
  env: Env,
  sub: string,
  grant: CliRelayGrant,
  waitUntil: (p: Promise<unknown>) => void
) {
  return userGate.checkTokenRecord(
    { sub, sid: grant.sid, kid: grant.kid, issuedAt: grant.issuedAt },
    userBearerEnv(env),
    waitUntil
  );
}

export async function userBearerMetadata(env: Env): Promise<Response | null> {
  const gate = env.WORKER_ENV === 'development' ? developmentUserGate : userGate;
  const response = gate.metadata(userBearerEnv(env));
  if (!response.ok) return null;
  const metadata = z
    .looseObject({ scopes_supported: z.array(z.string()) })
    .parse(await response.json());
  // Advertise the rename scope only while its receiver is ready.
  metadata.scopes_supported = metadata.scopes_supported.filter(
    scope => scope !== SESSION_INGEST_RENAME_NOTIFY_SCOPE || renameArm(env) === 'ready'
  );
  return Response.json(metadata, { headers: response.headers });
}

/**
 * The tenant-scoped live roster route. One route accepts a personal token (no
 * `org` claim) or an organization-bound token; when the request names an
 * organization, the token's own organization must equal it.
 */
export function selectUtsActiveSessionsRoute() {
  return createMiddleware<KiloJwtAuthEnv>((c, next) => {
    if (c.req.raw.method === 'GET') c.set('utsRoute', 'active-sessions');
    return next();
  });
}

export function selectUtsUserRoute(route: NonNullable<SessionIngestUserRoute>) {
  const method =
    route === 'read' || route === 'instances' ? 'GET' : route === 'delete' ? 'DELETE' : 'POST';
  return createMiddleware<KiloJwtAuthEnv>((c, next) => {
    if (route === 'renameNotify') {
      if (renameArm(c.env) !== 'ready' || c.req.raw.method !== method) return next();
      // Only a UTS-family bearer is claimed here; the grandfathered callers keep the legacy
      // path, whose handler applies the personal cutover policy.
      if (!isUtsFamily(extractBearerToken(c.req.header('Authorization')))) return next();
      c.set('utsRoute', route);
      return next();
    }
    if (c.req.raw.method === method) c.set('utsRoute', route);
    return next();
  });
}

/**
 * The unverified `scope` of a presented bearer. It only picks which route's checks a token
 * meets: the gate verifies the token itself, and a token naming any other scope keeps the route
 * the path registered first.
 */
function presentedScope(token: string): string | null {
  try {
    const { scope } = decodeJwt(token);
    return typeof scope === 'string' ? scope : null;
  } catch {
    return null;
  }
}

/**
 * The diff path serves two credentials: the native app's `session-ingest:sessions.diff` alone,
 * and any read credential that reached the diff before that scope existed. The route follows the
 * scope the presented bearer names, so an existing CLI or Web read token keeps the access it has
 * and the app's token still cannot reach the export or the message pages.
 */
export function selectUtsDiffRoute() {
  return createMiddleware<KiloJwtAuthEnv>((c, next) => {
    const token = extractBearerToken(c.req.header('Authorization'));
    if (
      c.req.raw.method === 'GET' &&
      token !== null &&
      presentedScope(token) === SESSION_INGEST_DIFF_SCOPE
    ) {
      c.set('utsRoute', 'diff');
    }
    return next();
  });
}

/**
 * Opts the four runtime routes (`src/runtime-ingest.ts`) into the runtime gate route when a UTS
 * bearer names the runtime scope. The unverified scope only picks the route; the gate verifies the
 * token against that route's scope and workload, so a bearer that lies about its scope is refused.
 * Registered after `selectUtsUserRoute`, it replaces that choice for a runtime token only.
 */
export function selectRuntimeIngestRoute(method: 'GET' | 'POST') {
  return createMiddleware<KiloJwtAuthEnv>((c, next) => {
    // Hono matches HEAD on a GET route; only the route's own method selects the runtime route.
    if (c.req.raw.method !== method || c.env.SESSION_INGEST_RUNTIME_WRITE !== 'on') {
      return next();
    }
    const token = extractBearerToken(c.req.header('Authorization')) ?? undefined;
    if (unverifiedScope(token) === SESSION_INGEST_RUNTIME_WRITE_SCOPE) {
      c.set('utsRoute', 'runtime');
    }
    return next();
  });
}

/**
 * Select the exact verifier route for CLI upgrades. The unverified scope can only select
 * the separate development fixture route, which still verifies its own scope and environment.
 */
export function selectUtsCliRoute() {
  return createMiddleware<KiloJwtAuthEnv>((c, next) => {
    if (c.req.raw.method !== 'GET' || c.req.header('Upgrade') !== 'websocket') return next();
    const token = extractBearerToken(c.req.header('Authorization')) ?? c.req.query('token');
    const fixture =
      c.env.WORKER_ENV === 'development' &&
      unverifiedScope(token) === SESSION_INGEST_DEV_CONNECTIONS_MANAGE_SCOPE;
    c.set('utsRoute', fixture ? 'dev-cli' : 'connect');
    return next();
  });
}

/** The unverified `scope` of a UTS-shaped bearer, read only to pick the verifier route. */
function unverifiedScope(token: string | undefined): string | null {
  if (!token || !isUtsFamily(token)) return null;
  try {
    const claims = decodeJwt(token);
    return typeof claims.scope === 'string' ? claims.scope : null;
  } catch {
    return null;
  }
}

const SESSION_LEAF_DELETE_PATH = /^\/api\/session\/[^/]+$/;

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
  const token = extractBearerToken(c.req.header('Authorization'));
  return token && namesUtsCredential(token) ? refuseUtsBearer() : next();
});

function isUtsFamily(token: string | null | undefined): boolean {
  return !!token && userBearerFamily(token) === 'uts';
}

function readLegacyRuntimeAdmissionSource(value: unknown): 'user' | 'automation' | undefined {
  if (typeof value !== 'object' || value === null || !('source' in value)) return undefined;
  const { source } = value as { source?: unknown };
  return source === 'user' || source === 'automation' ? source : undefined;
}

export const rejectUnscopedUtsBearer = createMiddleware<KiloJwtAuthEnv>(async (c, next) => {
  if (c.get('utsRoute') !== undefined) return next();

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
  // The account relay WebSocket consumes a one-use ticket, not a bearer.
  const websocketUpgrade = c.req.header('Upgrade') === 'websocket';
  const cliWebsocketUpgrade =
    websocketUpgrade && c.req.method === 'GET' && c.req.path === CLI_WEBSOCKET_PATH;
  const legacyRefusal = (
    response: Response,
    reason: Parameters<typeof observeActiveSessionsAuthRefusal>[1]
  ) => {
    const observed = activeRead ? observeActiveSessionsAuthRefusal(response, reason) : response;
    if (cliWebsocketUpgrade && (observed.status === 401 || observed.status === 403)) {
      return rejectCliWebsocket('invalid-token');
    }
    return observed;
  };
  if (websocketUpgrade && c.req.method === 'GET' && c.req.path === WEB_WEBSOCKET_PATH) {
    const ticket = c.req.query('ticket');
    if (!ticket) {
      return c.json({ success: false, error: 'Missing or invalid ticket' }, 401);
    }

    const now = Date.now();
    const ticketParts = parseConnectionTicket(ticket);
    if (!ticketParts || ticketParts.expiresAt <= now) {
      return c.json({ success: false, error: 'Invalid or expired ticket' }, 401);
    }
    let signingSecret: string;
    try {
      signingSecret = await readSessionIngestSecret(c.env, 'NEXTAUTH_SECRET', requestContext(c));
    } catch {
      return c.json({ success: false, error: 'Service temporarily unavailable' }, 503, {
        'cache-control': 'no-store',
      });
    }
    if (!signingSecret) {
      return c.json({ success: false, error: 'Service temporarily unavailable' }, 503, {
        'cache-control': 'no-store',
      });
    }

    const resolved = await resolveConnectionTicket(
      c.env.CONNECTION_TICKET_DO,
      ticket,
      signingSecret,
      now
    );
    const consumed = resolved ? await resolved.stub.consume(resolved.secret) : null;
    if (
      !resolved ||
      !consumed ||
      (consumed.session &&
        (consumed.session.sub !== consumed.userId ||
          consumed.session.expiresAt * 1000 <= Date.now()))
    ) {
      return c.json({ success: false, error: 'Invalid or expired ticket' }, 401);
    }

    // A ticket minted for a UTS `live.connect` grant is one-use and short-lived, but the grant
    // may be revoked in the seconds between mint and redemption. Recheck it against the live
    // feed before the socket exists; an unverifiable feed is retryable, never admitted.
    // The device-session lookup is independent of that recheck, so start both before awaiting
    // either and still decide the UTS check first, preserving the error precedence below.
    const ctx = requestContext(c);
    const deviceActive = consumed.deviceSessionId
      ? findActiveDeviceSession(
          c.env.HYPERDRIVE.connectionString,
          consumed.deviceSessionId,
          consumed.userId
        )
      : null;
    // The UTS check may refuse and return before the device lookup settles; keep its rejection
    // observed and attributed, and hold the isolate open until the delayed failure is logged.
    if (deviceActive) {
      const observedDeviceActive = deviceActive.catch(() => {
        console.error(
          JSON.stringify({
            event: 'device_session_check_failed',
            receiver: 'session-ingest',
            stage: 'ticket_redeem',
          })
        );
      });
      ctx?.waitUntil(observedDeviceActive);
    }

    if (consumed.session) {
      const check = await checkUtsSession(
        c.env,
        consumed.session,
        promise => ctx?.waitUntil(promise),
        'refresh'
      );
      if (!check.ok) {
        console.warn({ event: 'session_ingest_relay_ticket_refused', reason: check.reason });
        if (check.status === 503) {
          return c.json({ success: false, error: 'Service temporarily unavailable' }, 503, {
            'cache-control': 'no-store',
            'retry-after': String(check.retryAfterSeconds ?? 5),
          });
        }
        return c.json({ success: false, error: 'Invalid or expired ticket' }, 401);
      }
      if (check.feedHeadAt === undefined) {
        return c.json({ success: false, error: 'Service temporarily unavailable' }, 503, {
          'cache-control': 'no-store',
        });
      }
      c.set('ticketSession', { ...consumed.session, confirmedAt: check.feedHeadAt });
      if (consumed.grantSsoAuthenticated === true) {
        c.set('grantSsoAuthenticated', true);
        if (consumed.grantSsoOrganizationId !== undefined) {
          c.set('grantSsoOrganizationId', consumed.grantSsoOrganizationId);
        }
      }
    }

    if (deviceActive) {
      let active: boolean;
      try {
        active = await deviceActive;
      } catch {
        return c.json({ success: false, error: 'Service temporarily unavailable' }, 503);
      }
      if (!active) {
        console.warn(
          JSON.stringify({
            event: 'device_session_revoked',
            receiver: 'session-ingest',
            stage: 'ticket_redeem',
          })
        );
        return c.json({ success: false, error: 'Invalid or expired ticket' }, 401);
      }
      c.set('device_session_id', consumed.deviceSessionId);
    }
    c.set('user_id', consumed.userId);
    if (resolved.subscriptionOnly) c.set('webSubscriptionOnly', true);
    if (consumed.legacyInteractive === true) {
      c.set('legacyInteractive', true);
      if (consumed.legacySsoOrganizationId !== undefined) {
        c.set('legacySsoOrganizationId', consumed.legacySsoOrganizationId);
      }
    }
    return next();
  }

  let token = extractBearerToken(c.req.header('Authorization'));
  const route = c.get('utsRoute');
  // Local fixtures and older clients can still use the query bearer.
  if (token === null && cliWebsocketUpgrade && (route === 'connect' || route === 'dev-cli')) {
    token = c.req.query('token') ?? null;
  }
  if (route !== undefined && (route !== 'ingest' || (token && isUtsFamily(token)))) {
    const ctx = requestContext(c);
    const bearerEnv = userBearerEnv(c.env);
    const waitUntil = (promise: Promise<unknown>) => ctx?.waitUntil(promise);
    // Only this route reads a named organization; the library refuses a
    // request organization on any other route.
    const requestOrg =
      route === 'active-sessions' ? (c.req.query('organizationId') ?? undefined) : undefined;
    const decision =
      route === 'dev-cli' || c.env.WORKER_ENV === 'development'
        ? await developmentUserGate.decide(token, bearerEnv, route, waitUntil, requestOrg)
        : await userGate.decide(token, bearerEnv, route, waitUntil, requestOrg);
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
      // A browser session names a person. Request- and bot-bound tokens are never
      // the caller of a destructive personal mutation.
      if (
        route === 'delete' &&
        (decision.claims.req !== undefined || decision.claims.bot_user !== undefined)
      ) {
        return refuseUtsBearer();
      }

      if (route === 'connect') {
        if (cliWebsocketUpgrade && decision.caller.clientId !== 'kilo-cli') {
          return rejectCliWebsocket('invalid-token');
        }
        if (!cliWebsocketUpgrade && decision.caller.clientId !== 'kilo-web') {
          return c.json({ success: false, error: 'Invalid token scope' }, 403, {
            'cache-control': 'no-store',
          });
        }
      }

      const userId = decision.caller.userId;
      const admission = await admitVerifiedUtsUser({
        connectionString: c.env.HYPERDRIVE.connectionString,
        userId,
        organizationId: decision.caller.org,
        claims: decision.claims,
      });
      if (admission.kind === 'unavailable') {
        return c.json({ success: false, error: 'Service temporarily unavailable' }, 503, {
          'cache-control': 'no-store',
          'retry-after': '5',
        });
      }
      if (admission.kind === 'account_refused' || admission.kind === 'expired') {
        if (cliWebsocketUpgrade) return rejectCliWebsocket('invalid-token');
        return c.json({ success: false, error: 'Invalid or expired token' }, 401, {
          'cache-control': 'no-store',
        });
      }
      if (admission.kind === 'organization_refused') {
        // The ingest handler resolves session access inside the token's tenant itself and
        // answers 404 for a revoked membership, preserving that route's not-found contract.
        if (route !== 'ingest') {
          if (cliWebsocketUpgrade) return rejectCliWebsocket('invalid-token');
          return c.json({ success: false, error: 'Forbidden' }, 403, {
            'cache-control': 'no-store',
          });
        }
      }
      if (admission.kind === 'sso_required') {
        return c.json({ success: false, error: 'sso_required' }, 403, {
          'cache-control': 'no-store',
        });
      }
      c.set('user_id', userId);
      c.set('userBearer', 'uts');
      const sid = decision.claims.sid;
      if (
        (route === 'connect' || route === 'live-command') &&
        !cliWebsocketUpgrade &&
        typeof sid === 'string'
      ) {
        c.set('utsSession', {
          sid,
          issuedAt: decision.claims.iat,
          expiresAt: decision.claims.exp,
          ...(decision.kid !== undefined && { kid: decision.kid }),
        });
        if (isInteractiveUserUtsGrant(decision.claims) && amrSatisfiesSso(decision.claims.amr)) {
          const ssoOrganizationId =
            decision.claims.sso_org === undefined
              ? undefined
              : ssoOrganizationIdSchema.safeParse(decision.claims.sso_org);
          if (ssoOrganizationId !== undefined && !ssoOrganizationId.success) {
            return c.json({ success: false, error: 'Invalid or expired token' }, 401, {
              'cache-control': 'no-store',
            });
          }
          c.set('grantSsoAuthenticated', true);
          if (ssoOrganizationId?.success) {
            c.set('grantSsoOrganizationId', ssoOrganizationId.data);
          }
        }
      }
      if (route === 'ingest') c.set('utsUploadOrganizationId', decision.caller.org);
      if (route === 'active-sessions' || route === 'live-command') {
        c.set('utsOrganizationId', decision.caller.org);
      }
      if (route === 'runtime') {
        // The gate verified the signature, scope and workload; the root session is this token's
        // own claim, which UTS signed only for a parent lease bound to it.
        const root = SessionIngestRootSessionIdSchema.safeParse(decision.claims.root_session_id);
        if (!root.success) {
          return c.json({ success: false, error: 'Invalid or expired token' }, 401, {
            'cache-control': 'no-store',
          });
        }
        c.set('runtimeSession', { rootSessionId: root.data, organizationId: decision.caller.org });
        c.set('utsUploadOrganizationId', decision.caller.org);
      }
      if (cliWebsocketUpgrade && (route === 'connect' || route === 'dev-cli')) {
        const kid = decision.kid;
        if (kid === undefined) return rejectCliWebsocket('invalid-token');
        const grant = cliRelayGrantSchema.safeParse({
          sid: decision.caller.sessionId,
          kid,
          issuedAt: decision.claims.iat,
          expiresAt: decision.claims.exp,
          personal: route === 'connect',
        });
        if (!grant.success) return rejectCliWebsocket('invalid-token');
        c.set('cliRelayGrant', grant.data);
      }
      observeUserAuth('session-ingest', route ?? 'unknown', 'uts');
      return next();
    }
    // A selected mutation arm accepts only the scoped UTS user bearer; a legacy user
    // assertion never satisfies it, whatever else authenticated the request.
    if (route === 'renameNotify') return refuseUtsBearer();
  }
  // The rename route never falls back: an opted-in arm the Worker cannot serve refuses, and a
  // UTS-only user receiver closes the legacy path even while the scoped selector is off.
  const renamePost = c.req.raw.method === 'POST' && SESSION_RENAME_NOTIFY_PATH.test(c.req.path);
  if (renamePost && route === undefined && renameArm(c.env) === 'refuse' && isUtsFamily(token)) {
    return refuseUtsBearer();
  }
  if (!token && websocketUpgrade) {
    token = c.req.query('token') ?? null;
  }

  if (!token) {
    if (cliWebsocketUpgrade) return rejectCliWebsocket('missing-token');
    const response = c.json(
      { success: false, error: 'Missing or malformed Authorization header' },
      401
    );
    return activeRead ? observeActiveSessionsAuthRefusal(response, 'missing_token') : response;
  }

  const ctx = requestContext(c);

  // The audience selects which verifier runs. It is read from the unverified payload as a
  // routing hint only: the verifier that runs still decides whether the token is admitted.
  let claims: JWTPayload | null = null;
  try {
    claims = decodeJwt(token);
  } catch {
    // An undecodable payload fails both verifiers below; no hint is needed.
  }
  const deletionHint =
    claims !== null &&
    (claims.aud === SESSION_INGEST_USER_DELETION_AUDIENCE ||
      (Array.isArray(claims.aud) && claims.aud.includes(SESSION_INGEST_USER_DELETION_AUDIENCE)));

  let auth;
  let deletionAudience = false;
  const activeReadRefusal: { reason?: KiloBearerRefusal } = {};
  const malformedOrganizationRefusal: { present: boolean } = { present: false };
  let nextAuthSecret: string;
  try {
    nextAuthSecret = await readSessionIngestSecret(c.env, 'NEXTAUTH_SECRET', ctx);
    if (!nextAuthSecret) throw new Error('NEXTAUTH_SECRET is not configured');
    if (deletionHint) {
      auth = await verifyKiloBearerOrInternalAssertionAgainstCurrentPepper({
        token,
        nextAuthSecret,
        connectionString: c.env.HYPERDRIVE.connectionString,
        audience: SESSION_INGEST_USER_DELETION_AUDIENCE,
        allowBlocked: true,
        getUserPepper: readKiloUserPepper,
        allowVerifiedPayload: payload => {
          if (
            payload.organizationId !== undefined &&
            !canonicalOrganizationIdSchema.safeParse(payload.organizationId).success
          ) {
            malformedOrganizationRefusal.present = true;
            return false;
          }
          return true;
        },
      });
      // Only a verified deletion credential is confined to a leaf delete.
      if (auth) {
        if (!isSessionLeafDelete(c.req.method, c.req.path)) {
          const response = c.json(
            { success: false, error: 'Deletion token cannot be used for this request' },
            403
          );
          return activeRead
            ? observeActiveSessionsAuthRefusal(response, 'deletion_credential_not_allowed')
            : response;
        }
        deletionAudience = true;
      }
    } else {
      auth = await verifyKiloBearerOrInternalAssertionAgainstCurrentPepper({
        token,
        nextAuthSecret,
        connectionString: c.env.HYPERDRIVE.connectionString,
        resourceAudience: { audience: SESSION_INGEST_AUDIENCE, mode: 'allow-legacy' },
        getUserPepper: readKiloUserPepper,
        allowVerifiedPayload: payload => {
          if (
            payload.organizationId !== undefined &&
            !canonicalOrganizationIdSchema.safeParse(payload.organizationId).success
          ) {
            malformedOrganizationRefusal.present = true;
            return false;
          }
          return true;
        },
        // A device bearer reads its account row and device session in one query.
        getUserAuthWithDeviceSession: async (...args) => {
          try {
            return await readKiloUserAuthWithDeviceSession(...args);
          } catch (error) {
            console.error(
              JSON.stringify({
                event: 'device_session_check_failed',
                receiver: 'session-ingest',
                stage: 'legacy_auth',
              })
            );
            // Already reported with safe fields; rethrown so the boundary does not log it again.
            throw error;
          }
        },
        onRefusal: reason => {
          if (activeRead) activeReadRefusal.reason = reason;
          if (reason === 'device_session_revoked') {
            console.warn(
              JSON.stringify({ event: reason, receiver: 'session-ingest', stage: 'legacy_auth' })
            );
          }
        },
      });
    }
  } catch (error) {
    // Secret-store or database failure. Stay retryable: a 401 here would tell
    // the client its credential is bad and stop it from retrying.
    const response = c.json({ success: false, error: 'Service temporarily unavailable' }, 503);
    if (activeRead) return observeActiveSessionsAuthRefusal(response, 'verification_unavailable');
    // A database read already reported its own failure with safe fields. Repeating it here would
    // log the Drizzle message, which quotes SQL and bound parameters.
    if (!isDbFailureReported(error)) {
      console.error('Auth infrastructure failure', {
        operation: 'kilo-bearer-verify',
        errorClass: error instanceof Error ? error.name : typeof error,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
    return response;
  }

  if (!auth || claims === null) {
    if (cliWebsocketUpgrade) return rejectCliWebsocket('invalid-token');
    const response = c.json({ success: false, error: 'Invalid or expired token' }, 401);
    return activeRead
      ? observeActiveSessionsAuthRefusal(
          response,
          malformedOrganizationRefusal.present
            ? 'payload_refused'
            : (activeReadRefusal.reason ?? 'bearer_refused')
        )
      : response;
  }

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
  let runtimeAttested = false;
  if (runtimeAuthorization.success) {
    let attested: boolean;
    try {
      attested = await verifyRuntimeProxyAttestation({
        value: c.req.header(RUNTIME_PROXY_ATTESTATION_HEADER),
        secret: nextAuthSecret,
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
    runtimeAttested = true;
  }

  // Legacy credentials that name an organization or a bot carry authority that must be checked
  // before any request is admitted or routed.
  if (
    deletionAudience &&
    (auth.organizationId !== undefined || auth.botId !== undefined || claims.botId !== undefined)
  ) {
    const response = c.json({ success: false, error: 'Forbidden' }, 403, {
      'cache-control': 'no-store',
    });
    return activeRead ? observeActiveSessionsAuthRefusal(response, 'bearer_refused') : response;
  }
  if ((auth.botId !== undefined || claims.botId !== undefined) && !runtimeAttested) {
    const response = c.json({ success: false, error: 'Forbidden' }, 403, {
      'cache-control': 'no-store',
    });
    return legacyRefusal(response, 'bearer_refused');
  }

  const legacyInteractive = isInteractiveLegacyCredential({
    deletionAudience,
    botId: auth.botId,
    cloudAgentAuthority: auth.cloudAgentAuthority,
    internalApiUse: claims.internalApiUse,
    tokenPurpose: typeof claims.tokenPurpose === 'string' ? claims.tokenPurpose : undefined,
    runtimeAdmissionSource: readLegacyRuntimeAdmissionSource(claims.runtimeAdmission),
    tokenSource: typeof claims.tokenSource === 'string' ? claims.tokenSource : undefined,
  });
  const legacySsoOrganizationId = readVerifiedControlTokenSsoOrganizationId(
    claims,
    SESSION_INGEST_AUDIENCE
  );
  let legacyOrganizationId: string | undefined;
  if (auth.organizationId !== undefined) {
    const parsedOrganizationId = canonicalOrganizationIdSchema.safeParse(auth.organizationId);
    if (!parsedOrganizationId.success) {
      if (cliWebsocketUpgrade) return rejectCliWebsocket('invalid-token');
      const response = c.json({ success: false, error: 'Invalid or expired token' }, 401);
      return activeRead ? observeActiveSessionsAuthRefusal(response, 'payload_refused') : response;
    }
    legacyOrganizationId = parsedOrganizationId.data;
  }

  if (legacyOrganizationId !== undefined) {
    const organizationRefusal = () => {
      if (cliWebsocketUpgrade) return rejectCliWebsocket('invalid-token');
      return c.json({ success: false, error: 'Forbidden' }, 403, {
        'cache-control': 'no-store',
      });
    };
    if (
      (c.req.method === 'POST' && RELAY_TICKET_MINT_PATHS.includes(c.req.path)) ||
      ((c.req.method === 'GET' || c.req.method === 'HEAD') &&
        (c.req.path === ACTIVE_SESSIONS_PATH ||
          c.req.path === INSTANCES_ACTIVE_PATH ||
          c.req.path === CLI_WEBSOCKET_PATH)) ||
      (c.req.method === 'DELETE' && /^\/api\/session\/[^/]+\/managed-personal$/.test(c.req.path))
    ) {
      return legacyRefusal(organizationRefusal(), 'bearer_refused');
    }

    const legacyOrgAccessKey = legacyOrgAccessCacheKey(
      c.env.HYPERDRIVE.connectionString,
      legacyInteractive,
      auth.userId,
      legacyOrganizationId,
      legacySsoOrganizationId
    );
    if (!isLegacyOrgAccessCached(legacyOrgAccessKey)) {
      const generation = legacyOrgAccessCacheGeneration;
      try {
        const db = getWorkerDb(c.env.HYPERDRIVE.connectionString, {
          statement_timeout: 2_000,
        });
        if (legacyInteractive) {
          const access = await readInteractiveOrganizationAccess(db, {
            kiloUserId: auth.userId,
            organizationId: legacyOrganizationId,
            amr: legacySsoOrganizationId !== undefined ? ['sso'] : undefined,
            tokenOrganizationId: legacyOrganizationId,
            ...(legacySsoOrganizationId !== undefined && {
              ssoOrganizationId: legacySsoOrganizationId,
            }),
          });
          if (access !== 'admitted') {
            const response = c.json(
              {
                success: false,
                error: access === 'sso_required' ? 'sso_required' : 'Forbidden',
              },
              403,
              { 'cache-control': 'no-store' }
            );
            return legacyRefusal(response, 'bearer_refused');
          }
        } else {
          const member = await hasEffectiveOrganizationAccess(db, {
            kiloUserId: auth.userId,
            organizationId: legacyOrganizationId,
          });
          if (!member) {
            return legacyRefusal(organizationRefusal(), 'bearer_refused');
          }
        }
        if (generation === legacyOrgAccessCacheGeneration) {
          cacheLegacyOrgAccess(legacyOrgAccessKey, auth.userId, legacyOrganizationId);
        }
      } catch (error) {
        const response = c.json({ success: false, error: 'Service temporarily unavailable' }, 503, {
          'cache-control': 'no-store',
          'retry-after': '5',
        });
        if (!isDbFailureReported(error)) {
          console.error({
            event: 'legacy_organization_access_check_failed',
            stage: 'legacy_auth',
            ...describeDbFailure(error),
          });
        }
        return activeRead
          ? observeActiveSessionsAuthRefusal(response, 'verification_unavailable')
          : response;
      }
    }
  }

  // Web's signed internal mint credential may name the verified UTS grant of its caller. Only the
  // relay ticket mints read it, so the ticket records the grant and its redemption and socket
  // recheck revocation exactly as for a `live.connect` ticket.
  if (
    !deletionAudience &&
    RELAY_TICKET_MINT_PATHS.includes(c.req.path) &&
    c.req.method === 'POST'
  ) {
    const relayGrant = RelayGrantClaimSchema.safeParse(claims.relayGrant);
    const kid = kiloTokenPayload.shape.relayGrantKid.safeParse(claims.relayGrantKid);
    const relayGrantSsoAuthenticated =
      claims.relayGrantSsoAuthenticated === undefined
        ? { success: true as const, data: undefined }
        : z.boolean().safeParse(claims.relayGrantSsoAuthenticated);
    const relayGrantSsoOrganizationId =
      claims.relayGrantSsoOrganizationId === undefined
        ? { success: true as const, data: undefined }
        : ssoOrganizationIdSchema.safeParse(claims.relayGrantSsoOrganizationId);
    const hasRelayGrantSsoClaims =
      claims.relayGrantSsoAuthenticated !== undefined ||
      claims.relayGrantSsoOrganizationId !== undefined;
    if (claims.tokenPurpose === 'internal-service' && relayGrant.success) {
      if (
        !kid.success ||
        !relayGrantSsoAuthenticated.success ||
        !relayGrantSsoOrganizationId.success ||
        (relayGrantSsoOrganizationId.data !== undefined && relayGrantSsoAuthenticated.data !== true)
      ) {
        return c.json({ success: false, error: 'Invalid or expired token' }, 401);
      }
      c.set('utsSession', { ...relayGrant.data, ...(kid.data !== undefined && { kid: kid.data }) });
      if (relayGrantSsoAuthenticated.data === true) {
        c.set('grantSsoAuthenticated', true);
        if (relayGrantSsoOrganizationId.data !== undefined) {
          c.set('grantSsoOrganizationId', relayGrantSsoOrganizationId.data);
        }
      }
    } else if (
      claims.relayGrant !== undefined ||
      claims.relayGrantKid !== undefined ||
      hasRelayGrantSsoClaims
    ) {
      return c.json({ success: false, error: 'Invalid or expired token' }, 401);
    }
  }
  c.set('user_id', auth.userId);
  if (auth.deviceSessionId !== undefined) {
    c.set('device_session_id', auth.deviceSessionId);
  }
  c.set('deletionAudience', deletionAudience);
  c.set('legacyInteractive', legacyInteractive);
  if (legacyOrganizationId !== undefined) {
    c.set('legacyOrganizationId', legacyOrganizationId);
  }
  if (legacySsoOrganizationId !== undefined) {
    c.set('legacySsoOrganizationId', legacySsoOrganizationId);
  }
  // The token is verified here, so its purpose claim is authentic. Only a server-minted
  // internal assertion may use the grandfathered personal rename path after cutover.
  c.set('internalAssertion', claims.tokenPurpose === 'internal-service');
  if (
    !deletionAudience &&
    claims.apiTokenPepper !== undefined &&
    claims.tokenPurpose !== 'internal-service'
  ) {
    observeUserAuth('session-ingest', route ?? 'generic', 'legacy');
  }
  return next();
});
