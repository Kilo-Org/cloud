import { DeviceSessionLookupError } from '@kilocode/worker-utils/device-session-auth';
import type { Context, Next } from 'hono';
import { createMiddleware } from 'hono/factory';
import {
  findKiloUserPepper,
  verifyKiloBearerAgainstCurrentPepper,
  type KiloBearerAuthResult,
  type KiloUserPepperResult,
} from '@kilocode/worker-utils/kilo-token-auth';
import { extractBearerToken } from '@kilocode/worker-utils';
import { SecretUnavailableError } from '@kilocode/secrets-client';
import { STS_UTS_FEED_WIDGET_READ } from '@kilocode/sts-contracts';
import { NOTIFICATIONS_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  NOTIFICATIONS_BADGES_READ_SCOPE,
  NOTIFICATIONS_BADGES_WRITE_SCOPE,
  isInteractiveLegacyCredential,
} from '@kilocode/uts-contracts';
import {
  RESOURCE_METADATA_PATH,
  createUtsUserGate,
  readWidgetGrantRevocations,
  stsFeedAuthFromEnv,
  type StsFeedEnv,
  type UserBearerEnv,
  type UtsFeedBinding,
  type UtsUserGate,
  type UtsUserRoute,
} from '@kilocode/worker-uts-auth';
import {
  logCredentialRefused,
  logSecretUnavailable,
  readNotificationsSecret,
  secretRefusal,
  secretsSource,
  secretsSourceLabel,
  type GuardRoute,
} from './secrets';
import { logger } from './util/logger';

export type AuthContext = {
  callerId: string;
  callerKind: 'user';
};

type BadgeRouteDefinition = {
  methods: readonly string[];
  path: string;
  guard: GuardRoute;
  uts: UtsUserRoute;
};

/**
 * The single definition of each public badge route: HTTP methods, path, legacy guard log label,
 * and UTS contract. Routing, guard labels and UTS matching are all derived from this table.
 */
export const badgeRoutes = {
  badgesRead: {
    methods: ['GET', 'HEAD'],
    path: '/v1/badges',
    guard: 'badges',
    uts: { scope: NOTIFICATIONS_BADGES_READ_SCOPE, requiresSession: true, org: 'forbidden' },
  },
  badgesWrite: {
    methods: ['POST'],
    path: '/v1/badges/mark-read',
    guard: 'badges_mark_read',
    uts: { scope: NOTIFICATIONS_BADGES_WRITE_SCOPE, requiresSession: true, org: 'forbidden' },
  },
} as const satisfies Record<string, BadgeRouteDefinition>;

export type NotificationsUserRoute = keyof typeof badgeRoutes;

const BADGE_ROUTE_ENTRIES = Object.entries(badgeRoutes) as unknown as [
  NotificationsUserRoute,
  BadgeRouteDefinition,
][];

/** Fixed log labels for the `/v1/*` paths; the request path itself is never logged. */
const V1_ROUTES: Partial<Record<string, GuardRoute>> = Object.fromEntries(
  BADGE_ROUTE_ENTRIES.map(([, route]) => [route.path, route.guard])
);

/** Seconds a client waits before it retries while the account check cannot answer. */
const ACCOUNT_CHECK_RETRY_AFTER_SECONDS = 5;

/** Seconds a client waits before it retries while STS cannot serve the signer. */
const SIGNER_RETRY_AFTER_SECONDS = 5;

/**
 * The UTS contract of each public user route: the caller's own badges, so a token bound to an
 * organization or acting for someone else is refused (`@kilocode/worker-uts-auth`).
 */
export const notificationsUserGate = createUtsUserGate({
  audience: NOTIFICATIONS_AUDIENCE,
  routes: Object.fromEntries(BADGE_ROUTE_ENTRIES.map(([id, route]) => [id, route.uts])) as Record<
    NotificationsUserRoute,
    UtsUserRoute
  >,
});

/** The UTS route of a registered `/v1` method and path; any other request has none. */
function utsRouteOf(method: string, path: string): NotificationsUserRoute | null {
  for (const [id, route] of BADGE_ROUTE_ENTRIES) {
    if (route.path === path && route.methods.includes(method)) return id;
  }
  return null;
}

/** A UTS-side refusal: fixed labels only, never the token, a claim or the request path. */
function logUtsRefused(route: GuardRoute, reason: string): void {
  console.warn('notifications_uts_refused', { route, reason });
}

/**
 * The bindings the user routes read for UTS: the feed binding (entrypoint `FeedReader`,
 * `props.caller` "notifications"). Declared here rather than on the global
 * `Env`, so a program that compiles this module against its own `Env` (session-ingest's tests)
 * needs no copy of them.
 */
export type UserBearerBindings = Pick<Env, 'WORKER_ENV'> &
  StsFeedEnv & {
    UTS_FEED?: UtsFeedBinding;
  };

/** The deployment's user-bearer configuration, from its own bindings only, never the request. */
export function userBearerEnv(env: UserBearerBindings): UserBearerEnv {
  return {
    environment: env.WORKER_ENV,
    feed: env.UTS_FEED,
    feedAuth: stsFeedAuthFromEnv(env, env.WORKER_ENV, 'notifications'),
  };
}

/**
 * Which stored widget grants the identity store no longer holds as active, read through the feed
 * Worker's widget-specific lookup (never the shared short-lived revocation feed). The answer also
 * names the grants a prepared authority hold masks, which delivery suppresses without retiring.
 */
export function checkWidgetGrantRevocations(env: UserBearerBindings, sids: readonly string[]) {
  return readWidgetGrantRevocations(
    env.UTS_FEED,
    sids,
    { held: true },
    stsFeedAuthFromEnv(env, env.WORKER_ENV, 'notifications', STS_UTS_FEED_WIDGET_READ)
  );
}

/**
 * Public HTTP auth for the notifications worker — humans only. It accepts both bearer families: a
 * legacy Kilo JWT verified with NEXTAUTH_SECRET from the source `WORKER_ENV` fixes, or a UTS
 * access token for the route's own scope from this environment's issuer, whose account must still
 * exist and be unblocked. A `/v1` request with no registered UTS route takes only the legacy path.
 * Every legacy 401 logs one line of fixed labels: route, secret name, source and reason.
 *
 * The worker also exposes RPC methods to other workers (e.g. kilo-chat). RPC
 * callers don't go through this middleware.
 */
export function createAuthMiddleware(
  gate: UtsUserGate<NotificationsUserRoute> = notificationsUserGate
) {
  return createMiddleware<{ Bindings: Env; Variables: AuthContext }>(async (c, next) => {
    const route = V1_ROUTES[c.req.path] ?? 'v1_other';
    const token = extractBearerToken(c.req.header('authorization'));
    const utsRoute = utsRouteOf(c.req.method, c.req.path);
    const bearerEnv = userBearerEnv(c.env);
    if (utsRoute === null) return legacyAuth(c, next, route, token);
    // A missing bearer reaches no verifier, feed or database: it answers `legacy`.
    const decision = await gate.decide(token, bearerEnv, utsRoute, promise =>
      c.executionCtx.waitUntil(promise)
    );
    if (decision.kind === 'legacy') {
      const response = await legacyAuth(c, next, route, token);
      if (token === null && response) await advertiseMetadata(response, gate, bearerEnv);
      return response;
    }
    if (decision.kind === 'refused') {
      logUtsRefused(route, decision.reason);
      return decision.response;
    }

    const userId = decision.caller.userId;
    let account: KiloUserPepperResult | null | undefined;
    try {
      account = await findKiloUserPepper(c.env.HYPERDRIVE.connectionString, userId);
    } catch {
      logUtsRefused(route, 'account_check_failed');
      return c.json({ error: 'Account checks are temporarily unavailable' }, 503, {
        'retry-after': String(ACCOUNT_CHECK_RETRY_AFTER_SECONDS),
      });
    }
    if (!account || account.blocked) {
      logUtsRefused(route, account ? 'account_blocked' : 'account_missing');
      return c.json({ error: 'Unauthorized' }, 401);
    }
    c.set('callerId', userId);
    c.set('callerKind', 'user');
    logger.setTags({ callerId: userId, callerKind: 'user' });
    return next();
  });
}

/**
 * Names the served resource metadata on the legacy missing-bearer 401, so a UTS client can find
 * the issuer. `metadata` reads configuration only and answers 404 in `legacy-only` and in any
 * deployment without a complete UTS configuration, so those answers stay byte-for-byte the
 * legacy ones.
 */
async function advertiseMetadata(
  response: Response,
  gate: UtsUserGate<NotificationsUserRoute>,
  bearerEnv: UserBearerEnv
): Promise<void> {
  const metadata = gate.metadata(bearerEnv);
  if (!metadata.ok) return;
  const { resource } = await metadata.json<{ resource: string }>();
  response.headers.set(
    'www-authenticate',
    `Bearer resource_metadata="${resource}${RESOURCE_METADATA_PATH}"`
  );
}

export const authMiddleware = createAuthMiddleware();

type AuthCtx = Context<{ Bindings: Env; Variables: AuthContext }>;

type VerifiedJwtClaims = Parameters<
  NonNullable<Parameters<typeof verifyKiloBearerAgainstCurrentPepper>[0]['allowVerifiedPayload']>
>[0];

/** Reads the raw claims of an already verified JWT, or null when its body is malformed. */
function readRawClaims(jwt: string): Record<string, unknown> | null {
  const parts = jwt.split('.');
  if (parts.length !== 3) return null;
  const encoded = parts[1];
  if (!encoded) return null;
  try {
    const base64 = encoded.replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Whether a verified legacy Kilo JWT is a personal user session: no organization scope, bot,
 * delegation, runtime, internal-service or relay-grant claims, an interactive source, and
 * only the personal purposes when a purpose is present.
 */
function isPersonalLegacyJwt(claims: VerifiedJwtClaims, jwt: string): boolean {
  const raw = readRawClaims(jwt);
  if (!raw) return false;
  if (
    claims.organizationId !== undefined ||
    claims.organizationRole !== undefined ||
    claims.ssoOrganizationId !== undefined ||
    claims.botId !== undefined ||
    claims.cloudAgentAuthority !== undefined ||
    claims.runtimeAuthorization !== undefined ||
    claims.runtimeAdmission !== undefined ||
    claims.internalApiUse === true ||
    claims.relayGrant !== undefined ||
    claims.relayGrantKid !== undefined ||
    claims.relayGrantSsoAuthenticated !== undefined ||
    claims.relayGrantSsoOrganizationId !== undefined ||
    raw.org !== undefined ||
    raw.act !== undefined
  ) {
    return false;
  }
  const tokenPurpose = raw.tokenPurpose;
  if (tokenPurpose !== undefined) {
    if (typeof tokenPurpose !== 'string' || !isInteractiveLegacyCredential({ tokenPurpose })) {
      return false;
    }
  }
  return isInteractiveLegacyCredential({ tokenSource: claims.tokenSource });
}

/** The legacy bearer check: a personal Kilo JWT against the current pepper. */
async function legacyAuth(c: AuthCtx, next: Next, route: GuardRoute, token: string | null) {
  const labels = {
    route,
    secret: 'NEXTAUTH_SECRET',
    source: secretsSourceLabel(c.env),
  } as const;
  if (!token) {
    logCredentialRefused({ ...labels, reason: 'missing' });
    return c.json({ error: 'Unauthorized' }, 401);
  }

  // The Secrets Store source (local development) hands the verifier its binding,
  // which keeps the verifier's per-isolate cache and its refusal of an empty value. Production
  // hands it the bundle value, refused here when empty. A failed read answers 401, and so does
  // an unsupported environment, before the verifier or any database read.
  let nextAuthSecret: string | SecretsStoreSecret | undefined;
  try {
    nextAuthSecret =
      secretsSource(c.env) === 'secrets-store'
        ? c.env.NEXTAUTH_SECRET
        : await readNotificationsSecret(c.env, 'NEXTAUTH_SECRET', c.executionCtx);
  } catch (error) {
    const reason = secretRefusal(c.env, 'NEXTAUTH_SECRET', error);
    logSecretUnavailable({ ...labels, reason });
    // Production reads the signer from STS: a bundle STS did not serve is an outage to retry, not
    // an invalid bearer. Missing, ungranted and denied values stay 401: waiting cannot fix them.
    if (
      secretsSource(c.env) === 'sts' &&
      error instanceof SecretUnavailableError &&
      error.retryable
    ) {
      return c.json({ error: 'Signer is temporarily unavailable' }, 503, {
        'cache-control': 'no-store',
        'retry-after': String(SIGNER_RETRY_AFTER_SECONDS),
      });
    }
    return c.json({ error: 'Unauthorized' }, 401);
  }
  if (nextAuthSecret === undefined || nextAuthSecret === '') {
    const reason = nextAuthSecret === undefined ? 'binding_missing' : 'empty';
    logSecretUnavailable({ ...labels, reason });
    return c.json({ error: 'Unauthorized' }, 401);
  }

  let auth: KiloBearerAuthResult | null;
  try {
    auth = await verifyKiloBearerAgainstCurrentPepper({
      token,
      nextAuthSecret,
      workerEnv: c.env.WORKER_ENV,
      connectionString: c.env.HYPERDRIVE.connectionString,
      resourceAudience: { audience: NOTIFICATIONS_AUDIENCE, mode: 'allow-legacy' },
      allowVerifiedPayload: claims => isPersonalLegacyJwt(claims, token),
      onRefusal: reason => {
        if (reason === 'device_session_revoked')
          console.warn(
            JSON.stringify({ event: reason, receiver: 'notifications', stage: 'legacy_auth' })
          );
      },
    });
  } catch (error) {
    if (error instanceof DeviceSessionLookupError) {
      console.error(
        JSON.stringify({
          event: 'device_session_check_failed',
          receiver: 'notifications',
          stage: 'legacy_auth',
        })
      );
      return c.json({ error: 'Authentication is temporarily unavailable' }, 503, {
        'Retry-After': '5',
        'Cache-Control': 'no-store',
      });
    }
    logCredentialRefused({ ...labels, reason: 'verify_failed' });
    return c.json({ error: 'Unauthorized' }, 401);
  }
  if (!auth) {
    logCredentialRefused({ ...labels, reason: 'invalid' });
    return c.json({ error: 'Unauthorized' }, 401);
  }

  c.set('callerId', auth.userId);
  c.set('callerKind', 'user');
  logger.setTags({ callerId: auth.userId, callerKind: 'user' });
  return next();
}
