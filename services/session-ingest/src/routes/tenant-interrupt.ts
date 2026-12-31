import { getWorkerDb } from '@kilocode/db/client';
import {
  rosterSelectionSchema,
  SCOPED_INTERRUPT_ROUTE,
  SCOPED_INTERRUPT_TICKET_ROUTE,
  type InterruptTicketResponse,
  type RosterSelection,
} from '@kilocode/session-ingest-contracts';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { getTenantConnection } from '../dos/TenantConnectionDO';
import {
  createConnectionTicket,
  isConnectionTicketFormat,
  parseConnectionTicket,
  resolveConnectionTicket,
} from '../dos/connection-ticket';
import type { Env } from '../env';
import type { KiloJwtAuthVariables } from '../middleware/kilo-jwt-auth';
import { requestContext } from '../request-context';
import { readSessionIngestSecret } from '../secrets';
import { readInterruptFence } from '../services/live-roster';
import { describeDbFailure } from '../util/db-failure';

const ticketPath = SCOPED_INTERRUPT_TICKET_ROUTE;
const dispatchPath = SCOPED_INTERRUPT_ROUTE;
const MAX_INTERRUPT_BODY_BYTES = 2048;
const interruptBodyLimit = bodyLimit({
  maxSize: MAX_INTERRUPT_BODY_BYTES,
  onError: c => {
    c.header('cache-control', 'no-store');
    return c.json({ error: 'Request body too large' }, 413);
  },
});
const interruptTicketRequestSchema = rosterSelectionSchema.extend({
  command: z.literal('interrupt'),
});
const interruptSelectionSchema = interruptTicketRequestSchema;
const interruptRequestSchema = z.strictObject({
  ticket: z.string().refine(isConnectionTicketFormat, { message: 'Invalid connection ticket' }),
});

type InterruptContext = Context<{ Bindings: Env; Variables: KiloJwtAuthVariables }>;

type InterruptFailureStage =
  | 'resolve_selection'
  | 'read_signing_secret'
  | 'mint_ticket'
  | 'resolve_ticket'
  | 'consume_ticket'
  | 'dispatch_interrupt';

function reportInterruptFailure(stage: InterruptFailureStage, error: unknown): void {
  console.error({
    event: 'tenant_interrupt_unavailable',
    stage,
    ...describeDbFailure(error),
  });
}

async function resolveInterruptSelection(c: InterruptContext, selection: RosterSelection) {
  const session = c.get('utsSession');
  const userId = c.get('user_id');
  if (!session) return null;
  const db = getWorkerDb(c.env.HYPERDRIVE.connectionString);
  const row = await readInterruptFence(db, userId, selection);
  if (!row) return null;
  const connection = getTenantConnection(c.env, userId, selection.organizationId);
  const instanceId = await connection.instanceForSelection(userId, selection);
  const now = Date.now();
  const expiresAt = Math.min(now + 5_000, row.leaseExpiresAt, session.expiresAt * 1000);
  if (!instanceId || expiresAt <= now) return null;
  return { connection, instanceId, expiresAt };
}

function respondToDispatch(
  c: InterruptContext,
  result: 'interrupted' | 'stale' | 'denied' | 'unconfirmed' | 'unavailable'
) {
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
}

export const tenantInterruptApi = new Hono<{ Bindings: Env; Variables: KiloJwtAuthVariables }>();

tenantInterruptApi.post(ticketPath, interruptBodyLimit, async c => {
  c.header('cache-control', 'no-store');
  const session = c.get('utsSession');
  if (c.get('userBearer') !== 'uts' || !session) return c.json({ error: 'Unauthorized' }, 401);
  const parsed = interruptTicketRequestSchema.safeParse(await c.req.json().catch(() => undefined));
  if (!parsed.success) return c.json({ error: 'Invalid interrupt selection' }, 400);
  const selection = parsed.data;
  if (c.get('utsOrganizationId') !== selection.organizationId) {
    return c.json({ error: 'Unauthorized' }, 403);
  }
  const userId = c.get('user_id');
  let stage: InterruptFailureStage = 'resolve_selection';
  try {
    const resolved = await resolveInterruptSelection(c, selection);
    if (!resolved) return c.json({ error: 'Roster selection is stale' }, 409);
    stage = 'read_signing_secret';
    const signingSecret = await readSessionIngestSecret(
      c.env,
      'NEXTAUTH_SECRET',
      requestContext(c)
    );
    if (signingSecret === '') throw new Error('NEXTAUTH_SECRET is not configured');
    stage = 'mint_ticket';
    const { ticket, secret, getStub } = await createConnectionTicket(
      c.env.CONNECTION_TICKET_DO,
      signingSecret,
      resolved.expiresAt
    );
    await getStub().mintInterrupt({
      secret,
      expiresAt: resolved.expiresAt,
      grant: { ...session, sub: userId, organizationId: selection.organizationId },
      target: { ...selection, instanceId: resolved.instanceId },
    });
    const body: InterruptTicketResponse = { ticket };
    return c.json(body, 201);
  } catch (error) {
    reportInterruptFailure(stage, error);
    return c.json({ error: 'Roster unavailable' }, 503);
  }
});

tenantInterruptApi.post(dispatchPath, interruptBodyLimit, async c => {
  c.header('cache-control', 'no-store');
  const session = c.get('utsSession');
  if (c.get('userBearer') !== 'uts' || !session) return c.json({ error: 'Unauthorized' }, 401);
  const raw: unknown = await c.req.json().catch(() => undefined);
  const selectionParsed = interruptSelectionSchema.safeParse(raw);
  const legacyParsed = selectionParsed.success ? null : interruptRequestSchema.safeParse(raw);
  if (!selectionParsed.success && !legacyParsed?.success) {
    return c.json({ error: 'Invalid interrupt request' }, 400);
  }
  if (
    selectionParsed.success &&
    c.get('utsOrganizationId') !== selectionParsed.data.organizationId
  ) {
    return c.json({ error: 'Unauthorized' }, 403);
  }
  const userId = c.get('user_id');
  let stage: InterruptFailureStage = 'resolve_selection';
  try {
    if (selectionParsed.success) {
      const selection = selectionParsed.data;
      const resolved = await resolveInterruptSelection(c, selection);
      if (!resolved) return c.json({ error: 'Roster selection is stale' }, 409);
      stage = 'dispatch_interrupt';
      const result = await resolved.connection.dispatchInterrupt({
        expiresAt: resolved.expiresAt,
        grant: { ...session, sub: userId, organizationId: selection.organizationId },
        target: { ...selection, instanceId: resolved.instanceId },
      });
      return respondToDispatch(c, result);
    }
    if (!legacyParsed?.success) return c.json({ error: 'Invalid interrupt request' }, 400);
    const parsed = legacyParsed;
    const ticketParts = parseConnectionTicket(parsed.data.ticket);
    if (!ticketParts || ticketParts.expiresAt <= Date.now()) {
      return c.json({ error: 'Invalid or expired interrupt ticket' }, 403);
    }
    stage = 'read_signing_secret';
    const signingSecret = await readSessionIngestSecret(
      c.env,
      'NEXTAUTH_SECRET',
      requestContext(c)
    );
    if (signingSecret === '') throw new Error('NEXTAUTH_SECRET is not configured');
    stage = 'resolve_ticket';
    const resolved = await resolveConnectionTicket(
      c.env.CONNECTION_TICKET_DO,
      parsed.data.ticket,
      signingSecret
    );
    stage = 'consume_ticket';
    const ticket = resolved ? await resolved.stub.consumeInterrupt(resolved.secret) : null;
    if (
      !ticket ||
      ticket.grant.sid !== session.sid ||
      ticket.grant.sub !== userId ||
      ticket.grant.organizationId !== c.get('utsOrganizationId')
    ) {
      return c.json({ error: 'Invalid or expired interrupt ticket' }, 403);
    }
    stage = 'dispatch_interrupt';
    const result = await getTenantConnection(
      c.env,
      ticket.grant.sub,
      ticket.target.organizationId
    ).dispatchInterrupt(ticket);
    return respondToDispatch(c, result);
  } catch (error) {
    reportInterruptFailure(stage, error);
    return c.json({ error: 'Roster unavailable' }, 503);
  }
});
