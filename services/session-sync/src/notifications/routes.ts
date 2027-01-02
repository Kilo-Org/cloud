import { Hono } from 'hono';

import { authorizeLegacySyncGrant } from '../auth';
import { getSessionNotificationsDOStub } from '../dos/SessionNotificationsDO';
import type { Env } from '../env';
import { authorizeSocketTicket, mintTicketFromCredential } from '../live/ticket';
import { NOTIFICATION_SOCKET_CONTRACT } from './protocol';
import { requestMetrics } from '../metrics';
import { rateLimit } from '../rate-limit';
import { sanitizeTraceRequest } from '../trace';
import { honoExecutionCtx } from '@kilocode/worker-utils/sts-sender';

export const notifications = new Hono<{ Bindings: Env }>();

notifications.post('/notifications/ticket', async c => {
  const ctx = honoExecutionCtx(c);
  const verified = await authorizeLegacySyncGrant(c.req.raw, c.env, ctx);
  if (verified instanceof Response) return verified;
  const { credential, key } = verified;
  const metrics = requestMetrics(c.req.raw);
  if (metrics) metrics.tenant = credential.principal.tenant.type;
  const denied = await rateLimit(c.env.USER_REQUEST_LIMITER, credential.principal.userID);
  if (denied) return denied;
  return c.json(
    await mintTicketFromCredential(
      c.env,
      credential,
      NOTIFICATION_SOCKET_CONTRACT.audience,
      NOTIFICATION_SOCKET_CONTRACT.role,
      undefined,
      ctx,
      key
    )
  );
});

notifications.get('/notifications', async c => {
  const authorized = await authorizeSocketTicket(c.req.raw, c.env, {
    audience: NOTIFICATION_SOCKET_CONTRACT.audience,
    invalidMessage: 'A notification ticket is required',
    scope: () => ({ role: NOTIFICATION_SOCKET_CONTRACT.role }),
    ctx: honoExecutionCtx(c),
  });
  if (authorized instanceof Response) return authorized;
  return getSessionNotificationsDOStub(c.env, authorized.ticket.userID).fetch(
    sanitizeTraceRequest(authorized.request)
  );
});
