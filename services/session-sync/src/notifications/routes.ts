import { Hono } from 'hono';

import { authorizeSyncCredential } from '../auth';
import { getSessionNotificationsDOStub } from '../dos/SessionNotificationsDO';
import type { Env } from '../env';
import { authorizeSocketTicket, mintTicketFromGrant } from '../live/ticket';
import { NOTIFICATION_SOCKET_CONTRACT } from './protocol';
import { requestMetrics } from '../metrics';
import { rateLimit } from '../rate-limit';
import { sanitizeTraceRequest } from '../trace';
import { honoExecutionCtx } from '@kilocode/worker-utils/sts-sender';

export const notifications = new Hono<{ Bindings: Env }>();

notifications.post('/notifications/ticket', async c => {
  const credential = await authorizeSyncCredential(c.req.raw, c.env, honoExecutionCtx(c));
  if (credential instanceof Response) return credential;
  const metrics = requestMetrics(c.req.raw);
  if (metrics) metrics.tenant = credential.principal.tenant.type;
  const denied = await rateLimit(c.env.USER_REQUEST_LIMITER, credential.principal.userID);
  if (denied) return denied;
  return c.json(
    await mintTicketFromGrant(
      c.env,
      credential,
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
