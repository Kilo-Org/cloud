import { withDORetry } from '@kilocode/worker-utils';
import { STS_SESSION_SYNC_INTERNAL_CALL } from '@kilocode/sts-contracts';
import {
  createInternalServiceReceiver,
  type InternalRouteContract,
} from '@kilocode/worker-utils/internal-service-receiver';
import { Hono } from 'hono';
import { userIDSchema } from './protocol';

import { getTenantStub } from './dos/SessionSyncTenantDO';
import type { Env } from './env';

export const internal = new Hono<{ Bindings: Env }>();

/** `POST /internal/users/:userID/erase`, sent only by the web app's account deletion. */
const USER_ERASE_ROUTE: InternalRouteContract = {
  label: 'user_erase',
  scope: STS_SESSION_SYNC_INTERNAL_CALL.scope,
  workloads: ['web'],
  legacyHeader: 'X-Internal-Secret',
};

/**
 * The internal routes are their own protected resource, `<origin>/internal`: the origin root's
 * metadata names the UTS user resource (src/auth.ts).
 */
export const internalReceiver = createInternalServiceReceiver({
  receiver: 'session-sync',
  audience: STS_SESSION_SYNC_INTERNAL_CALL.audience,
  routes: [USER_ERASE_ROUTE],
  resourcePath: '/internal',
});

internal.post('/users/:userID/erase', async c => {
  const refusal = await internalReceiver.admitSts(c.req.raw, c.env, USER_ERASE_ROUTE, {
    waitUntil: promise => c.executionCtx.waitUntil(promise),
  });
  if (refusal !== null) return refusal;
  const userID = userIDSchema.safeParse(c.req.param('userID'));
  if (!userID.success) return c.json({ error: 'Invalid user ID' }, 400);
  const result = await withDORetry(
    () => getTenantStub(c.env, { type: 'user', id: userID.data }),
    async stub => await stub.eraseUser({ userID: userID.data }),
    'SessionSyncTenantDO.eraseUser'
  );
  return result.ok ? c.json({ accepted: true }, 202) : c.json({ error: result.error.code }, 503);
});
