import { createMiddleware } from 'hono/factory';
import type { Context } from 'hono';
import { timingSafeEqual } from '@kilocode/encryption';
import {
  INTERNAL_CALLER_HEADER,
  callerLabel,
  observeInternalAuth,
} from '@kilocode/worker-utils/internal-auth-observation';
import { internalCredentialAcceptance } from '@kilocode/worker-utils/internal-service-receiver';
import { logger } from './logger';
import { compareAdmittedSecret, readAiAttributionSecret, requestContext } from '../secrets';
import type { HonoContext } from '../ai-attribution.worker';
import {
  ADMIN_SECRET_HEADER,
  adminReceiver,
  adminReceiverEnv,
  adminRouteFor,
} from './admin-credential';

export function validateAdminSecret(
  secretHeader: string | null,
  expectedSecret: string
): { success: true } | { success: false; error: string } {
  if (!secretHeader) {
    return { success: false, error: `Missing ${ADMIN_SECRET_HEADER} header` };
  }

  if (!timingSafeEqual(secretHeader, expectedSecret)) {
    return { success: false, error: 'Invalid admin secret' };
  }

  return { success: true };
}

/**
 * The pre-phase-4 check, unchanged: the shared secret in `X-Admin-Secret`, read from the source
 * `SECRETS_SOURCE` selects. Still run for a route with no STS contract and, in the legacy modes,
 * for every admin request.
 */
async function legacyAdminCheck(c: Context<HonoContext>) {
  const secretHeader = c.req.header(ADMIN_SECRET_HEADER);
  const ctx = requestContext(c);
  const expectedSecret = await readAiAttributionSecret(c.env, 'AI_ATTRIBUTION_ADMIN_SECRET', ctx);

  const result = validateAdminSecret(secretHeader ?? null, expectedSecret);

  if (!result.success) {
    logger.warn('Admin authentication failed', { error: result.error });
    return c.json({ success: false, error: result.error }, 401);
  }
  compareAdmittedSecret(c.env, ctx, 'AI_ATTRIBUTION_ADMIN_SECRET', expectedSecret);

  logger.info('Admin request authenticated');
  observeInternalAuth(
    'ai-attribution',
    'admin',
    'legacy_shared_secret',
    callerLabel(c.req.header(INTERNAL_CALLER_HEADER) ?? null)
  );

  return null;
}

const NO_STORE = { 'cache-control': 'no-store' };

export const adminAuthMiddleware = createMiddleware<HonoContext>(async (c, next) => {
  const receiverEnv = adminReceiverEnv(c.env);
  const route = adminRouteFor(c.req.method, c.req.path);

  if (route !== null) {
    const refusal = await adminReceiver.admit(
      c.req.raw,
      receiverEnv,
      route,
      () => legacyAdminCheck(c),
      {
        // Hono's `executionCtx` getter throws outside a request context, which is how unit tests
        // call the routes; a missing context only drops the verifier's waitUntil keep-alive.
        waitUntil: promise => {
          const ctx = requestContext(c);
          if (ctx !== undefined) ctx.waitUntil(promise);
          else void promise.catch(() => undefined);
        },
      }
    );
    if (refusal !== null) return refusal;
    await next();
    return;
  }

  // `/admin/*` routes outside the two the web app calls have no STS contract: they keep the
  // legacy check, and an STS mode that no longer admits the legacy secret refuses them.
  const acceptance = internalCredentialAcceptance(receiverEnv.INTERNAL_CREDENTIAL_ACCEPT);
  if (acceptance === null) {
    return c.json({ success: false, error: 'server_misconfigured' }, 500);
  }
  if (!acceptance.legacy) {
    return c.json({ success: false, error: 'Unauthorized' }, 401, NO_STORE);
  }
  const refusal = await legacyAdminCheck(c);
  if (refusal !== null) return refusal;
  await next();
});
