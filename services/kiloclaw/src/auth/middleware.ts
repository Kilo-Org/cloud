import type { Context, Next } from 'hono';
import { getCookie } from 'hono/cookie';
import { findActiveDeviceSession } from '@kilocode/worker-utils/device-session-auth';
import { timingSafeEqual } from '@kilocode/encryption';
import type { AppEnv } from '../types';
import { KILOCLAW_AUTH_COOKIE } from '../config';
import { isKiloUserCredentialPepperCurrent } from '@kilocode/worker-utils/kilo-token-pepper';
import { validateKiloToken } from './jwt';
import { getWorkerDb, findPepperByUserId } from '../db';
import {
  createInternalServiceReceiver,
  type LegacyInternalRouteContract,
} from '@kilocode/worker-utils/internal-service-receiver';
import {
  INTERNAL_CALLER_HEADER,
  callerLabel,
  observeInternalAuth,
} from '@kilocode/worker-utils/internal-auth-observation';
import { KILOCLAW_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  STS_KILOCLAW_PLATFORM_GATEWAY_TOKEN_READ,
  STS_KILOCLAW_PLATFORM_GMAIL_HISTORY_WRITE,
  STS_KILOCLAW_PLATFORM_GMAIL_OIDC_READ,
  STS_KILOCLAW_PLATFORM_INBOUND_EMAIL_DELIVER,
  STS_KILOCLAW_PLATFORM_LIFECYCLE_WRITE,
  STS_KILOCLAW_PLATFORM_STATUS_READ,
} from '@kilocode/sts-contracts';

const PLATFORM_STATUS_ROUTE: LegacyInternalRouteContract = {
  label: 'platform_status',
  scope: STS_KILOCLAW_PLATFORM_STATUS_READ.scope,
  workloads: ['cloudflare-gmail-push'],
  legacyHeader: 'x-internal-api-key',
};
const PLATFORM_GATEWAY_TOKEN_ROUTE: LegacyInternalRouteContract = {
  label: 'platform_gateway_token',
  scope: STS_KILOCLAW_PLATFORM_GATEWAY_TOKEN_READ.scope,
  workloads: ['cloudflare-gmail-push'],
  legacyHeader: 'x-internal-api-key',
};
const PLATFORM_GMAIL_HISTORY_ROUTE: LegacyInternalRouteContract = {
  label: 'platform_gmail_history',
  scope: STS_KILOCLAW_PLATFORM_GMAIL_HISTORY_WRITE.scope,
  workloads: ['cloudflare-gmail-push'],
  legacyHeader: 'x-internal-api-key',
};
const PLATFORM_GMAIL_OIDC_ROUTE: LegacyInternalRouteContract = {
  label: 'platform_gmail_oidc',
  scope: STS_KILOCLAW_PLATFORM_GMAIL_OIDC_READ.scope,
  workloads: ['cloudflare-gmail-push'],
  legacyHeader: 'x-internal-api-key',
};
const PLATFORM_INBOUND_EMAIL_ROUTE: LegacyInternalRouteContract = {
  label: 'platform_inbound_email',
  scope: STS_KILOCLAW_PLATFORM_INBOUND_EMAIL_DELIVER.scope,
  workloads: ['kiloclaw-inbound-email'],
  legacyHeader: 'x-internal-api-key',
};
const PLATFORM_LIFECYCLE_ROUTE: LegacyInternalRouteContract = {
  label: 'platform_lifecycle',
  scope: STS_KILOCLAW_PLATFORM_LIFECYCLE_WRITE.scope,
  workloads: ['kiloclaw-billing'],
  legacyHeader: 'x-internal-api-key',
};

/**
 * The STS contract of one platform route, or null for a route that keeps only the legacy
 * shared secret in this expand phase. `gateway-token` and `gmail-history-id` carry their own
 * scopes, granted only to Gmail Push, never to KiloClaw Billing's lifecycle scope.
 */
export function kiloclawPlatformRouteContract(
  method: string,
  pathname: string
): LegacyInternalRouteContract | null {
  const key = `${method.toUpperCase()} ${pathname}`;
  switch (key) {
    case 'GET /api/platform/status':
      return PLATFORM_STATUS_ROUTE;
    case 'GET /api/platform/gateway-token':
      return PLATFORM_GATEWAY_TOKEN_ROUTE;
    case 'POST /api/platform/gmail-history-id':
      return PLATFORM_GMAIL_HISTORY_ROUTE;
    case 'GET /api/platform/gmail-oidc-email':
      return PLATFORM_GMAIL_OIDC_ROUTE;
    case 'POST /api/platform/inbound-email':
      return PLATFORM_INBOUND_EMAIL_ROUTE;
    case 'POST /api/platform/start':
    case 'POST /api/platform/start-async':
    case 'POST /api/platform/stop':
    case 'POST /api/platform/destroy':
      return PLATFORM_LIFECYCLE_ROUTE;
    default:
      return null;
  }
}

export const kiloclawServiceReceiver = createInternalServiceReceiver({
  receiver: 'kiloclaw',
  audience: KILOCLAW_AUDIENCE,
  routes: [
    PLATFORM_STATUS_ROUTE,
    PLATFORM_GATEWAY_TOKEN_ROUTE,
    PLATFORM_GMAIL_HISTORY_ROUTE,
    PLATFORM_GMAIL_OIDC_ROUTE,
    PLATFORM_INBOUND_EMAIL_ROUTE,
    PLATFORM_LIFECYCLE_ROUTE,
  ],
  resourcePath: '/api/platform',
});

/**
 * Auth middleware for user-facing routes.
 *
 * 1. Extract JWT from Authorization: Bearer header
 * 2. Fallback: extract from kilo-worker-auth cookie
 * 3. Verify HS256 with NEXTAUTH_SECRET; check version and env
 * 4. Validate apiTokenPepper against DB via Hyperdrive
 * 5. Reject the request when the user is blocked
 * 6. Validate any device session against its current record and owner
 * 7. Set ctx.userId, ctx.authToken on context
 */
export async function authMiddleware(c: Context<AppEnv>, next: Next) {
  const secret = c.env.NEXTAUTH_SECRET;
  if (!secret) {
    console.error('[auth] NEXTAUTH_SECRET not configured');
    return c.json({ error: 'Server configuration error' }, 500);
  }

  // Extract token: Bearer header first, then cookie fallback
  let token: string | undefined;
  const authHeader = c.req.header('authorization');
  if (authHeader?.toLowerCase().startsWith('bearer ')) {
    token = authHeader.substring(7);
  }
  if (!token) {
    token = getCookie(c, KILOCLAW_AUTH_COOKIE);
  }

  if (!token) {
    return c.json({ error: 'Authentication required' }, 401);
  }

  const result = await validateKiloToken(token, secret, c.env.WORKER_ENV);
  if (!result.success) {
    console.warn('[auth] Token validation failed:', result.error);
    return c.json({ error: 'Authentication failed' }, 401);
  }

  // The token must carry the account's current pepper (`isKiloUserCredentialPepperCurrent`).
  if (!c.env.HYPERDRIVE?.connectionString) {
    console.error('[auth] HYPERDRIVE not configured -- cannot validate token pepper');
    return c.json({ error: 'Server configuration error' }, 500);
  }

  try {
    const db = getWorkerDb(c.env.HYPERDRIVE.connectionString);
    const user = await findPepperByUserId(db, result.userId);
    if (!user) {
      console.warn('[auth] User not found in DB:', result.userId);
      return c.json({ error: 'User not found' }, 401);
    }
    if (
      !isKiloUserCredentialPepperCurrent({ apiTokenPepper: result.pepper }, user.api_token_pepper)
    ) {
      console.warn('[auth] Pepper mismatch for user:', result.userId);
      return c.json({ error: 'Token revoked' }, 401);
    }
    // A blocked user must not keep access through an unrotated token.
    if (user.blocked_reason) {
      console.warn('[auth] Blocked user rejected:', result.userId);
      return c.json({ error: 'Token revoked' }, 401);
    }
  } catch (err) {
    console.error('[auth] Pepper validation failed:', err);
    return c.json({ error: 'Authentication service unavailable' }, 500);
  }

  if (result.deviceSessionId !== undefined) {
    try {
      const active = await findActiveDeviceSession(
        c.env.HYPERDRIVE.connectionString,
        result.deviceSessionId,
        result.userId
      );
      if (!active) {
        console.warn(
          JSON.stringify({
            event: 'device_session_revoked',
            receiver: 'kiloclaw',
            stage: 'legacy_auth',
          })
        );
        return c.json({ error: 'Token revoked' }, 401);
      }
    } catch {
      console.error(
        JSON.stringify({
          event: 'device_session_check_failed',
          receiver: 'kiloclaw',
          stage: 'legacy_auth',
        })
      );
      return c.json({ error: 'Authentication service unavailable' }, 503);
    }
  }

  c.set('userId', result.userId);
  c.set('authToken', result.token);

  return next();
}

/**
 * Internal API middleware for backend-to-backend routes (platform API).
 *
 * Dual-accept (expand phase): a request with `Authorization: Bearer <STS token>` on a mapped
 * route needs a scoped STS token from that route's workloads (wrong workload 403, bad token
 * 401, verifier/JWKS unavailable 503); one without it runs the legacy `x-internal-api-key`
 * check against INTERNAL_API_SECRET. Both arms log `observeInternalAuth`, so legacy traffic
 * must read zero before senders flip and the legacy arm is removed. Unmapped routes keep the
 * legacy check only. Applied INSTEAD of authMiddleware; users cannot call these routes even
 * with a valid JWT, and userId comes from the request body, not from a JWT.
 */
export async function internalApiMiddleware(c: Context<AppEnv>, next: Next) {
  const pathname = new URL(c.req.url).pathname;
  const route = kiloclawPlatformRouteContract(c.req.method, pathname);
  const legacyLabel = route?.label ?? 'platform_legacy';

  const legacy = async (): Promise<Response | null> => {
    const secret = c.env.INTERNAL_API_SECRET;
    if (!secret) {
      console.error('[auth] INTERNAL_API_SECRET not configured');
      return c.json({ error: 'Server configuration error' }, 500);
    }
    const apiKey = c.req.header('x-internal-api-key');
    if (!apiKey || !timingSafeEqual(apiKey, secret)) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
    observeInternalAuth(
      'kiloclaw',
      legacyLabel,
      'legacy_shared_secret',
      callerLabel(c.req.header(INTERNAL_CALLER_HEADER))
    );
    return null;
  };

  if (route === null) {
    const refusal = await legacy();
    return refusal ?? next();
  }

  let refusal: Response | null;
  try {
    refusal = await kiloclawServiceReceiver.admit(c.req.raw, c.env, route, legacy, {
      waitUntil: promise => {
        try {
          c.executionCtx.waitUntil(promise);
        } catch {
          void promise.catch(() => undefined);
        }
      },
    });
  } catch {
    return c.json({ error: 'Authentication service unavailable' }, 503, { 'Retry-After': '30' });
  }
  return refusal ?? next();
}
