/**
 * The e2e-only Hono surface. It is mounted exclusively from `src/e2e-entry.ts`,
 * which the production entry (`src/index.ts`) never imports, so these routes are
 * unreachable on the production Worker by construction rather than by a flag.
 *
 * Every `/__e2e/*` route passes two independent gates, in this order:
 *
 * 1. `e2eSurfaceSecretMiddleware` compares the presented `x-internal-api-key`
 *    against the Worker's `INTERNAL_API_SECRET` with a constant-time compare. An
 *    unset or empty binding, or a missing/mismatched header, fails closed with
 *    401 before any JWT verification and before `authMiddleware` dereferences
 *    `c.env.HYPERDRIVE`.
 * 2. `authMiddleware` runs the production Kilo JWT check. A valid JWT never
 *    substitutes for the secret and a correct secret never substitutes for the
 *    JWT.
 *
 * Exactly one method+path is exempt from both gates: `POST /__e2e/callbacks/:token`,
 * callback ingest, authorized by its own unguessable path token because
 * `src/callbacks/delivery.ts` sends no Kilo credential and treats a 401 as
 * non-retryable. Its route is registered before the `/__e2e/*` gates so its
 * handler responds first. `POST /__e2e/callbacks` (mint), `GET`/`DELETE` on the
 * same path, and any extra or trailing path segment stay behind both gates.
 */

import { Hono } from 'hono';
import { createMiddleware } from 'hono/factory';
import type { Context, Next } from 'hono';
import { timingSafeEqual } from '@kilocode/encryption';
import { LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import { authMiddleware } from '../middleware/auth.js';
import { readCloudAgentNextSecret } from '../secrets.js';
import { requestContext } from '../request-context.js';
import type { HonoContext } from '../hono-context.js';
import { handleAllocationInspect } from './allocation.js';
import { verifyLocalFixture } from './local-sts';
import {
  handleCallbackDelete,
  handleCallbackIngest,
  handleCallbackMint,
  handleCallbackRead,
} from './callbacks.js';

const INTERNAL_API_KEY_HEADER = 'x-internal-api-key';

/**
 * Gate one: the e2e-scoped internal API secret. It runs before the JWT gate, so
 * a bad secret is rejected without verifying a token or touching Hyperdrive,
 * and a Worker with no usable Hyperdrive still returns 401 rather than a
 * framework 500.
 */
export const e2eSurfaceSecretMiddleware = createMiddleware<HonoContext>(
  async (c: Context<HonoContext>, next: Next) => {
    if (c.env.STS_ISSUER === LOCAL_STS_ISSUER) {
      if (!(await verifyLocalFixture(c.req.raw, promise => c.executionCtx.waitUntil(promise)))) {
        return new Response('Unauthorized', { status: 401 });
      }
      await next();
      return;
    }
    const expected = await readCloudAgentNextSecret(
      c.env,
      'INTERNAL_API_SECRET',
      requestContext(c)
    ).catch(() => undefined);
    const presented = c.req.header(INTERNAL_API_KEY_HEADER);
    if (!expected || !presented || !timingSafeEqual(presented, expected)) {
      return new Response('Unauthorized', { status: 401 });
    }
    await next();
  }
);

export const e2eSurfaceApp = new Hono<HonoContext>();

// The one exemption: registered before the `/__e2e/*` gates so its handler
// short-circuits the chain. Every other `/__e2e/*` route runs both gates.
e2eSurfaceApp.post('/__e2e/callbacks/:token', handleCallbackIngest);

e2eSurfaceApp.use('/__e2e/*', e2eSurfaceSecretMiddleware);
e2eSurfaceApp.use('/__e2e/*', authMiddleware);

e2eSurfaceApp.get('/__e2e/inspect/allocation/:cloudAgentSessionId', handleAllocationInspect);
e2eSurfaceApp.post('/__e2e/callbacks', handleCallbackMint);
e2eSurfaceApp.get('/__e2e/callbacks/:token', handleCallbackRead);
e2eSurfaceApp.delete('/__e2e/callbacks/:token', handleCallbackDelete);
