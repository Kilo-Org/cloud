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
  inspectBearerScope,
  type LegacyInternalRouteContract,
} from '@kilocode/worker-utils/internal-service-receiver';
import {
  INTERNAL_CALLER_HEADER,
  callerLabel,
  observeInternalAuth,
} from '@kilocode/worker-utils/internal-auth-observation';
import { KILOCLAW_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  STS_KILOCLAW_KMS_BACKFILL,
  STS_KILOCLAW_PLATFORM_GATEWAY_TOKEN_READ,
  STS_KILOCLAW_PLATFORM_GMAIL_HISTORY_WRITE,
  STS_KILOCLAW_PLATFORM_GMAIL_OIDC_READ,
  STS_KILOCLAW_PLATFORM_INBOUND_EMAIL_DELIVER,
  STS_KILOCLAW_PLATFORM_LIFECYCLE_WRITE,
  STS_KILOCLAW_PLATFORM_STATUS_READ,
  STS_KILOCLAW_PLATFORM_WEB_CALL,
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

/** IMP-19 Phase 4 operator backfill: only Web's dedicated scope, never `platform.web.call`. */
const PLATFORM_KMS_BACKFILL_ROUTE: LegacyInternalRouteContract = {
  label: 'platform_kms_backfill',
  scope: STS_KILOCLAW_KMS_BACKFILL.scope,
  workloads: ['web'],
  legacyHeader: 'x-internal-api-key',
};

const PLATFORM_WEB_ROUTE: LegacyInternalRouteContract = {
  label: 'platform_web',
  scope: STS_KILOCLAW_PLATFORM_WEB_CALL.scope,
  workloads: ['web'],
  legacyHeader: 'x-internal-api-key',
};
const PLATFORM_WEB_STATUS_ROUTE = { ...PLATFORM_WEB_ROUTE, label: PLATFORM_STATUS_ROUTE.label };
const PLATFORM_WEB_LIFECYCLE_ROUTE = {
  ...PLATFORM_WEB_ROUTE,
  label: PLATFORM_LIFECYCLE_ROUTE.label,
};

/** Default contract for the exact method/path; shared routes also admit the Web contract below. */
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
    case 'POST /api/platform/operator/kms-backfill':
      return PLATFORM_KMS_BACKFILL_ROUTE;
    case 'POST /api/platform/start':
    case 'POST /api/platform/start-async':
    case 'POST /api/platform/stop':
    case 'POST /api/platform/destroy':
      return PLATFORM_LIFECYCLE_ROUTE;
    case 'GET /api/platform/versions':
    case 'GET /api/platform/versions/latest':
    case 'GET /api/platform/morning-briefing/status':
    case 'GET /api/platform/morning-briefing/read/today':
    case 'GET /api/platform/morning-briefing/read/yesterday':
    case 'GET /api/platform/debug-status':
    case 'GET /api/platform/registry-entries':
    case 'GET /api/platform/volume-snapshots':
    case 'GET /api/platform/pairing':
    case 'GET /api/platform/device-pairing':
    case 'GET /api/platform/doctor-controller/status':
    case 'GET /api/platform/kilo-cli-run/status':
    case 'GET /api/platform/gateway/status':
    case 'GET /api/platform/gateway/ready':
    case 'GET /api/platform/controller-version':
    case 'GET /api/platform/openclaw-config':
    case 'GET /api/platform/agents':
    case 'GET /api/platform/files/tree':
    case 'GET /api/platform/files/read':
    case 'GET /api/platform/candidate-volumes':
    case 'GET /api/platform/admin/orphan-volume-scan':
    case 'GET /api/platform/regions':
    case 'GET /api/platform/providers/rollout':
    case 'POST /api/platform/versions/rollout':
    case 'POST /api/platform/versions/mark-latest':
    case 'POST /api/platform/versions/disable-with-clear':
    case 'POST /api/platform/versions/apply-pin':
    case 'POST /api/platform/scheduled-action/wake':
    case 'POST /api/platform/scheduled-action/run-notice-sweep':
    case 'POST /api/platform/provision':
    case 'POST /api/platform/provision/repair-reservation':
    case 'POST /api/platform/provision/release-reservation':
    case 'POST /api/platform/morning-briefing/enable':
    case 'POST /api/platform/morning-briefing/disable':
    case 'POST /api/platform/morning-briefing/run':
    case 'POST /api/platform/morning-briefing/onboarding-briefing':
    case 'POST /api/platform/morning-briefing/interests':
    case 'POST /api/platform/morning-briefing/user-location':
    case 'POST /api/platform/pairing/approve':
    case 'POST /api/platform/device-pairing/approve':
    case 'POST /api/platform/doctor':
    case 'POST /api/platform/doctor-controller/start':
    case 'POST /api/platform/doctor-controller/cancel':
    case 'POST /api/platform/kilo-cli-run/start':
    case 'POST /api/platform/kilo-cli-run/cancel':
    case 'POST /api/platform/gateway/start':
    case 'POST /api/platform/gateway/stop':
    case 'POST /api/platform/gateway/restart':
    case 'POST /api/platform/config/restore':
    case 'POST /api/platform/openclaw-config':
    case 'POST /api/platform/agents':
    case 'POST /api/platform/files/write':
    case 'POST /api/platform/files/write-openclaw-config':
    case 'POST /api/platform/files/import-openclaw-workspace':
    case 'POST /api/platform/files/export-openclaw-workspace':
    case 'POST /api/platform/google-credentials':
    case 'POST /api/platform/google-oauth-connection':
    case 'POST /api/platform/gmail-notifications':
    case 'POST /api/platform/force-retry-recovery':
    case 'POST /api/platform/cleanup-recovery-previous-volume':
    case 'POST /api/platform/admin/orphan-volume-destroy':
    case 'POST /api/platform/reassociate-volume':
    case 'POST /api/platform/resize-machine':
    case 'POST /api/platform/admin-size-override/set':
    case 'POST /api/platform/admin-size-override/clear':
    case 'POST /api/platform/restore-volume-snapshot':
    case 'POST /api/platform/destroy-fly-machine':
    case 'POST /api/platform/extend-volume':
    case 'PATCH /api/platform/kilocode-config':
    case 'PATCH /api/platform/web-search-config':
    case 'PATCH /api/platform/channels':
    case 'PATCH /api/platform/exec-preset':
    case 'PATCH /api/platform/bot-identity':
    case 'PATCH /api/platform/secrets':
    case 'PATCH /api/platform/openclaw-config':
    case 'PATCH /api/platform/agent-defaults':
    case 'PUT /api/platform/regions':
    case 'PUT /api/platform/providers/rollout':
    case 'DELETE /api/platform/google-credentials':
    case 'DELETE /api/platform/google-oauth-connection':
    case 'DELETE /api/platform/gmail-notifications':
      return PLATFORM_WEB_ROUTE;
    default:
      if (
        /^(GET|PATCH|DELETE) \/api\/platform\/agents\/[^/]+$/.test(key) ||
        /^PUT \/api\/platform\/agents\/[^/]+\/bindings$/.test(key) ||
        /^POST \/api\/platform\/users\/[^/]+\/kiloclaw-early-access$/.test(key)
      ) {
        return PLATFORM_WEB_ROUTE;
      }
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
    PLATFORM_KMS_BACKFILL_ROUTE,
    PLATFORM_WEB_ROUTE,
  ],
  resourcePath: '/api/platform',
  // Only local development reads the selector; any other WORKER_ENV, unset included, is STS-only.
  production: env => env.WORKER_ENV !== 'development',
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
 * Unless `WORKER_ENV=development`, this admits only a scoped STS token from the route's
 * workloads (wrong workload 403, bad token 401, verifier/JWKS unavailable 503) and refuses
 * `x-internal-api-key`, including on unmapped routes. In local development the
 * `INTERNAL_CREDENTIAL_ACCEPT` selector (default `legacy-only`) keeps the
 * `x-internal-api-key` check against INTERNAL_API_SECRET. Applied INSTEAD of authMiddleware;
 * users cannot call these routes even with a valid JWT, and userId comes from the request body.
 */
export async function internalApiMiddleware(c: Context<AppEnv>, next: Next) {
  const pathname = new URL(c.req.url).pathname;
  const route = kiloclawPlatformRouteContract(c.req.method, pathname);
  const legacyLabel =
    route === null || route === PLATFORM_WEB_ROUTE ? 'platform_legacy' : route.label;

  const legacy = async (): Promise<Response | null> => {
    if (c.env.WORKER_ENV !== 'development') return c.json({ error: 'Unauthorized' }, 401);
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
    const sharedWebRoute =
      route === PLATFORM_STATUS_ROUTE
        ? PLATFORM_WEB_STATUS_ROUTE
        : route === PLATFORM_LIFECYCLE_ROUTE
          ? PLATFORM_WEB_LIFECYCLE_ROUTE
          : null;
    const inspection =
      sharedWebRoute === null ? null : inspectBearerScope(c.req.header('authorization') ?? null);
    refusal = await kiloclawServiceReceiver.admit(
      c.req.raw,
      c.env,
      sharedWebRoute !== null && inspection?.scopeHint === sharedWebRoute.scope
        ? sharedWebRoute
        : route,
      legacy,
      {
        bearerInspection: inspection ?? undefined,
        waitUntil: promise => {
          try {
            c.executionCtx.waitUntil(promise);
          } catch {
            void promise.catch(() => undefined);
          }
        },
      }
    );
  } catch {
    return c.json({ error: 'Authentication service unavailable' }, 503, { 'Retry-After': '30' });
  }
  return refusal ?? next();
}
