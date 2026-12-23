import { createMiddleware } from 'hono/factory';
import { honoExecutionCtx } from '@kilocode/worker-utils/sts-sender';
import type { HonoContext } from '../ai-attribution.worker';
import { adminReceiver, adminReceiverEnv, adminRouteFor } from './admin-credential';

const NO_STORE = { 'cache-control': 'no-store' };

export const adminAuthMiddleware = createMiddleware<HonoContext>(async (c, next) => {
  const receiverEnv = adminReceiverEnv(c.env);
  const route = adminRouteFor(c.req.method, c.req.path);

  if (route !== null) {
    const refusal = await adminReceiver.admitSts(c.req.raw, receiverEnv, route, {
      // Hono's `executionCtx` getter throws outside a request context, which is how unit tests
      // call the routes; a missing context only drops the verifier's waitUntil keep-alive.
      waitUntil: promise => {
        const ctx = honoExecutionCtx(c);
        if (ctx !== undefined) ctx.waitUntil(promise);
        else void promise.catch(() => undefined);
      },
    });
    if (refusal !== null) return refusal;
    await next();
    return;
  }

  // Every `/admin/*` route the Worker serves has an STS contract, so this branch sees only a
  // method/path pair the receiver does not register.
  return c.json({ success: false, error: 'Unauthorized' }, 401, NO_STORE);
});
