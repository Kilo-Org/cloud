import { Hono } from 'hono';

import { authorize } from '../auth';
import { getSessionNotificationsDOStub } from '../dos/SessionNotificationsDO';
import type { Env } from '../env';
import { authorizeSocketTicket, mintTicket } from '../live/ticket';
import { rateLimit } from '../rate-limit';
import { SESSION_SYNC_NOTIFICATION_SOCKET } from '@kilocode/worker-utils/cloud-agent-session-sync';
import { honoExecutionCtx } from '@kilocode/worker-utils/sts-sender';

export const notifications = new Hono<{ Bindings: Env }>();

notifications.post('/notifications/ticket', async c => {
  const principal = await authorize(c.req.raw, c.env, honoExecutionCtx(c));
  if (principal instanceof Response) return principal;
  const denied = await rateLimit(c.env.USER_REQUEST_LIMITER, principal.userID);
  if (denied) return denied;
  return c.json(
    await mintTicket(
      c.req.raw,
      c.env,
      principal,
      SESSION_SYNC_NOTIFICATION_SOCKET.audience,
      SESSION_SYNC_NOTIFICATION_SOCKET.role,
      undefined,
      honoExecutionCtx(c)
    )
  );
});

notifications.get('/notifications', async c => {
  const authorized = await authorizeSocketTicket(c.req.raw, c.env, {
    audience: SESSION_SYNC_NOTIFICATION_SOCKET.audience,
    invalidMessage: 'A notification ticket is required',
    scope: () => ({ role: SESSION_SYNC_NOTIFICATION_SOCKET.role }),
    ctx: honoExecutionCtx(c),
  });
  if (authorized instanceof Response) return authorized;
  return getSessionNotificationsDOStub(c.env, authorized.ticket.userID).fetch(authorized.request);
});
