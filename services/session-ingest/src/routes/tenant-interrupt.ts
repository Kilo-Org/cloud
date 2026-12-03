import { getWorkerDb } from '@kilocode/db/client';
import { Hono } from 'hono';
import { z } from 'zod';
import { getTenantConnection } from '../dos/TenantConnectionDO';
import { createConnectionTicket, resolveConnectionTicket } from '../dos/connection-ticket';
import type { Env } from '../env';
import type { KiloJwtAuthVariables } from '../middleware/kilo-jwt-auth';
import { liveRosterEnabled, readInterruptFence } from '../services/live-roster';
import { rosterSelectionSchema } from '../types/tenant-roster';

const ticketPath = '/sessions/active/scoped/interrupt-ticket';
const dispatchPath = '/sessions/active/scoped/interrupt';
const interruptTicketRequestSchema = rosterSelectionSchema.extend({
  command: z.literal('interrupt'),
});
const interruptRequestSchema = z.strictObject({
  ticket: z.string().regex(/^[\da-f]{64}\.[\da-f-]{36}$/u),
});

export const tenantInterruptApi = new Hono<{ Bindings: Env; Variables: KiloJwtAuthVariables }>();

tenantInterruptApi.post(ticketPath, async c => {
  c.header('cache-control', 'no-store');
  if (!liveRosterEnabled(c.env)) return c.notFound();
  const session = c.get('utsSession');
  if (c.get('userBearer') !== 'uts' || !session) return c.json({ error: 'Unauthorized' }, 401);
  const parsed = interruptTicketRequestSchema.safeParse(await c.req.json().catch(() => undefined));
  if (!parsed.success) return c.json({ error: 'Invalid interrupt selection' }, 400);
  const selection = parsed.data;
  if (c.get('utsOrganizationId') !== selection.organizationId) {
    return c.json({ error: 'Unauthorized' }, 403);
  }
  const userId = c.get('user_id');
  try {
    const db = getWorkerDb(c.env.HYPERDRIVE.connectionString);
    const row = await readInterruptFence(db, userId, selection);
    if (!row) return c.json({ error: 'Roster selection is stale' }, 409);
    const instanceId = await getTenantConnection(
      c.env,
      userId,
      selection.organizationId
    ).instanceForSelection(userId, selection);
    const now = Date.now();
    const expiresAt = Math.min(now + 5_000, row.leaseExpiresAt, session.expiresAt * 1000);
    if (!instanceId || expiresAt <= now) return c.json({ error: 'Roster selection is stale' }, 409);
    const { ticket, secret, getStub } = createConnectionTicket(c.env.CONNECTION_TICKET_DO);
    await getStub().mintInterrupt({
      secret,
      expiresAt,
      grant: { ...session, sub: userId, organizationId: selection.organizationId },
      target: { ...selection, instanceId, ...row },
    });
    return c.json({ ticket }, 201);
  } catch {
    return c.json({ error: 'Roster unavailable' }, 503);
  }
});

tenantInterruptApi.post(dispatchPath, async c => {
  c.header('cache-control', 'no-store');
  if (!liveRosterEnabled(c.env)) return c.notFound();
  const session = c.get('utsSession');
  if (c.get('userBearer') !== 'uts' || !session) return c.json({ error: 'Unauthorized' }, 401);
  const parsed = interruptRequestSchema.safeParse(await c.req.json().catch(() => undefined));
  if (!parsed.success) return c.json({ error: 'Invalid interrupt request' }, 400);
  try {
    const resolved = resolveConnectionTicket(c.env.CONNECTION_TICKET_DO, parsed.data.ticket);
    const ticket = resolved ? await resolved.stub.consumeInterrupt(resolved.secret) : null;
    if (
      !ticket ||
      ticket.grant.sid !== session.sid ||
      ticket.grant.sub !== c.get('user_id') ||
      ticket.grant.organizationId !== c.get('utsOrganizationId')
    ) {
      return c.json({ error: 'Invalid or expired interrupt ticket' }, 403);
    }
    const result = await getTenantConnection(
      c.env,
      ticket.grant.sub,
      ticket.target.organizationId
    ).dispatchInterrupt(ticket);
    switch (result) {
      case 'interrupted':
        return c.body(null, 204);
      case 'stale':
        return c.json({ error: 'Roster selection is stale' }, 409);
      case 'denied':
        return c.json({ error: 'Unauthorized' }, 403);
      case 'unconfirmed':
        return c.json({ error: 'CLI did not confirm the interrupt' }, 504);
      case 'unavailable':
        return c.json({ error: 'Roster unavailable' }, 503);
    }
  } catch {
    return c.json({ error: 'Roster unavailable' }, 503);
  }
});
