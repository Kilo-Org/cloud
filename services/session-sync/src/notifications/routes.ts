import { Hono } from 'hono';

import { authorize, authorizeUtsAccount } from '../auth';
import { getSessionNotificationsDOStub } from '../dos/SessionNotificationsDO';
import type { Env } from '../env';
import { requireWebSocketUpgrade, socketTicket } from '../live/protocol';
import { forwardLiveTicket, mintTicket, redeemLiveTicket, verifyTicket } from '../live/ticket';
import { isUtsTicket } from '@kilocode/worker-uts-auth/ticket';
import { rateLimit } from '../rate-limit';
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
      'session-notifications',
      'viewer',
      undefined,
      honoExecutionCtx(c)
    )
  );
});

notifications.get('/notifications', async c => {
  const upgradeRequired = requireWebSocketUpgrade(c.req.raw);
  if (upgradeRequired) return upgradeRequired;
  const token = socketTicket(c.req.raw);
  const invalid = () =>
    c.json(
      { error: { code: 'invalid_ticket', message: 'A notification ticket is required' } },
      401
    );
  if (!token) return invalid();
  if (isUtsTicket(token)) {
    const redeemed = await redeemLiveTicket(
      c.env,
      token,
      'session-notifications',
      'viewer',
      undefined,
      { waitUntil: promise => c.executionCtx.waitUntil(promise) }
    );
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
    const ticket = redeemed.ticket;
    const denied =
      (await rateLimit(c.env.USER_REQUEST_LIMITER, ticket.userID)) ??
      (await authorizeUtsAccount(c.env, ticket));
    if (denied) return denied;
    return getSessionNotificationsDOStub(c.env, ticket.userID).fetch(
      await forwardLiveTicket(c.req.raw, c.env, ticket, honoExecutionCtx(c))
    );
  }
  const ticket = await verifyTicket(token, c.env, 'session-notifications', honoExecutionCtx(c));
  if (!ticket) return invalid();
  return getSessionNotificationsDOStub(c.env, ticket.userID).fetch(c.req.raw);
});
