import type { Context, Next } from 'hono';
import { getCookie } from 'hono/cookie';
import { findActiveDeviceSession } from '@kilocode/worker-utils/device-session-auth';
import { timingSafeEqual } from '@kilocode/encryption';
import type { AppEnv } from '../types';
import { KILOCLAW_AUTH_COOKIE } from '../config';
import { isKiloUserCredentialPepperCurrent } from '@kilocode/worker-utils/kilo-token-pepper';
import { validateKiloToken } from './jwt';
import { getWorkerDb, findPepperByUserId } from '../db';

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
 * 1. Check x-internal-api-key header against INTERNAL_API_SECRET
 * 2. Applied INSTEAD of authMiddleware (not stacked on top)
 * 3. userId comes from the request body, not from a JWT
 * 4. Users cannot call these routes even with a valid JWT
 */
export async function internalApiMiddleware(c: Context<AppEnv>, next: Next) {
  const secret = c.env.INTERNAL_API_SECRET;
  if (!secret) {
    console.error('[auth] INTERNAL_API_SECRET not configured');
    return c.json({ error: 'Server configuration error' }, 500);
  }

  const apiKey = c.req.header('x-internal-api-key');
  if (!apiKey) {
    return c.json({ error: 'Forbidden' }, 403);
  }

  if (!timingSafeEqual(apiKey, secret)) {
    return c.json({ error: 'Forbidden' }, 403);
  }

  return next();
}
