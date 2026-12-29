import { Hono } from 'hono';

import { authorize } from '../auth';
import { getSessionNotificationsDOStub } from '../dos/SessionNotificationsDO';
import type { Env } from '../env';
import { authorizeSocketTicket, mintTicket } from '../live/ticket';
import { NOTIFICATION_SOCKET_CONTRACT } from './protocol';
import { requestMetrics } from '../metrics';
import { rateLimit } from '../rate-limit';
import { sanitizeTraceRequest } from '../trace';
import { honoExecutionCtx } from '@kilocode/worker-utils/sts-sender';

export const notifications = new Hono<{ Bindings: Env }>();

notifications.post('/notifications/ticket', async c => {
  const principal = await authorize(c.req.raw, c.env, honoExecutionCtx(c));
  if (principal instanceof Response) return principal;
  const metrics = requestMetrics(c.req.raw);
  if (metrics) metrics.tenant = principal.tenant.type;
  const denied = await rateLimit(c.env.USER_REQUEST_LIMITER, principal.userID);
  if (denied) return denied;
  return c.json(
    await mintTicket(
      c.req.raw,
      c.env,
      principal,
      NOTIFICATION_SOCKET_CONTRACT.audience,
      NOTIFICATION_SOCKET_CONTRACT.role,
      undefined,
      honoExecutionCtx(c)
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
