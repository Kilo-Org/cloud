import { Hono } from 'hono';

import { authorize } from '../auth';
import { getSessionNotificationsDOStub } from '../dos/SessionNotificationsDO';
import type { Env } from '../env';
import { socketTicket } from '../live/protocol';
import { LiveTicketError, issueTicket, mintTicket, verifyTicket } from '../live/ticket';
import {
  NOTIFICATIONS_TICKET_RESOURCE,
  isOpaqueUtsTicket,
  redeemUtsTicket,
} from '../live/uts-ticket';
import { principalSchema } from '../protocol';
import { rateLimit } from '../rate-limit';
import { requestContext } from '../request-context';

export const notifications = new Hono<{ Bindings: Env }>();

notifications.post('/notifications/ticket', async c => {
  const principal = await authorize(c.req.raw, c.env, requestContext(c));
  if (principal instanceof Response) return principal;
  const denied = await rateLimit(c.env.USER_REQUEST_LIMITER, principal.userID);
  if (denied) return denied;
  return c.json(
    await mintTicket(
      c.req.raw,
      c.env,
      principal,
      'session-notifications',
      'viewer',
      undefined,
      requestContext(c)
    )
  );
});

notifications.get('/notifications', async c => {
  const token = socketTicket(c.req.raw);
  const invalid = () =>
    c.json(
      { error: { code: 'invalid_ticket', message: 'A notification ticket is required' } },
      401
    );
  if (!token) return invalid();
  if (isOpaqueUtsTicket(token)) {
    const redeemed = await redeemUtsTicket(c.env, token, NOTIFICATIONS_TICKET_RESOURCE);
    if (!redeemed.ok) {
      return redeemed.retryable
        ? c.json(
            {
              error: {
                code: 'auth_unavailable',
                message: 'Authentication is temporarily unavailable',
              },
            },
            503
          )
        : invalid();
    }
    const principal = principalSchema.safeParse({
      userID: redeemed.redemption.sub,
      tenant:
        redeemed.redemption.org === undefined
          ? { type: 'user', id: redeemed.redemption.sub }
          : { type: 'organization', id: redeemed.redemption.org },
    });
    if (!principal.success) return invalid();
    const denied = await rateLimit(c.env.USER_REQUEST_LIMITER, principal.data.userID);
    if (denied) return denied;
    let internal: { ticket: string };
    try {
      internal = await issueTicket(
        c.env,
        {
          audience: 'session-notifications',
          role: 'viewer',
          tenant: principal.data.tenant,
          userID: principal.data.userID,
          sid: redeemed.redemption.sid,
        },
        Math.floor(Date.now() / 1000) + 120,
        requestContext(c)
      );
    } catch (thrown) {
      if (thrown instanceof LiveTicketError)
        return c.json(
          { error: { code: thrown.code, message: thrown.message } },
          thrown.status === 503 ? 503 : thrown.status === 401 ? 401 : 400
        );
      throw thrown;
    }
    const headers = new Headers(c.req.raw.headers);
    headers.set('authorization', `Bearer ${internal.ticket}`);
    return getSessionNotificationsDOStub(c.env, principal.data.userID).fetch(
      new Request(c.req.raw, { headers })
    );
  }
  const ticket = await verifyTicket(token, c.env, 'session-notifications', requestContext(c));
  if (!ticket) return invalid();
  return getSessionNotificationsDOStub(c.env, ticket.userID).fetch(c.req.raw);
});
