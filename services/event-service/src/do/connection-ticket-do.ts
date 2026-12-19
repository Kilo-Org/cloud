import { DurableObject } from 'cloudflare:workers';
import { z } from 'zod';
import { utsSessionSchema } from '../auth';

const ticketStateSchema = z.object({
  userId: z.string().min(1),
  deviceSessionId: z.string().min(1).optional(),
  secret: z.string().min(1),
  expiresAt: z.number().int(),
  utsSession: utsSessionSchema.optional(),
});

export const connectionTicketConsumeResponseSchema = z.object({
  userId: z.string().min(1),
  deviceSessionId: z.string().min(1).optional(),
  utsSession: utsSessionSchema.optional(),
});

type TicketState = z.infer<typeof ticketStateSchema>;
export type TicketMintRequest = TicketState;
export type ConnectionTicketConsumeResponse = z.infer<typeof connectionTicketConsumeResponseSchema>;

const encoder = new TextEncoder();

function secretsMatch(stored: string, presented: string): boolean {
  const a = encoder.encode(stored);
  const b = encoder.encode(presented);
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
}

/**
 * One object per ticket. The Worker addresses it with `newUniqueId()`, so the
 * object id is not a secret on its own: a ticket is the object id joined with
 * its own `secret`. The mint path in `index.ts` builds both in one place and
 * returns them in one response to the authenticated caller, so the object id
 * never travels apart from its secret.
 *
 * A ticket is single use: any redemption attempt burns it, whether or not the
 * presented secret matches, so a wrong secret cannot be retried. Only a
 * matching, unexpired secret returns the `userId`.
 */
export class ConnectionTicketDO extends DurableObject<Env> {
  async mint(input: TicketMintRequest): Promise<void> {
    const expiresAt = input.utsSession
      ? Math.min(input.expiresAt, input.utsSession.expiresAt * 1000)
      : input.expiresAt;
    const state: TicketState = { ...input, expiresAt };
    await Promise.all([
      this.ctx.storage.put<TicketState>('ticket', state),
      this.ctx.storage.setAlarm(expiresAt),
    ]);
  }

  async consume(secret: string): Promise<ConnectionTicketConsumeResponse | null> {
    // The object is single-use: reading the ticket and deleting all state in the same
    // turn lets Durable Object input gates serialize concurrent redemptions without a
    // transaction. `deleteAll()` also clears the SQLite metadata Cloudflare keeps for
    // the object, which a bare `delete()` left behind for every per-connect object.
    const stored = await this.ctx.storage.get<TicketState>('ticket');
    const parsed = ticketStateSchema.safeParse(stored);
    await Promise.all([this.ctx.storage.deleteAlarm(), this.ctx.storage.deleteAll()]);

    if (
      !parsed.success ||
      parsed.data.expiresAt <= Date.now() ||
      !secretsMatch(parsed.data.secret, secret)
    ) {
      return null;
    }
    const { utsSession } = parsed.data;
    if (
      utsSession &&
      (utsSession.sub !== parsed.data.userId || utsSession.expiresAt * 1000 <= Date.now())
    ) {
      return null;
    }

    return {
      userId: parsed.data.userId,
      ...(parsed.data.deviceSessionId ? { deviceSessionId: parsed.data.deviceSessionId } : {}),
      ...(utsSession ? { utsSession } : {}),
    };
  }

  async alarm(): Promise<void> {
    const stored = await this.ctx.storage.get<TicketState>('ticket');
    const parsed = ticketStateSchema.safeParse(stored);
    if (
      !parsed.success ||
      parsed.data.expiresAt <= Date.now() ||
      (parsed.data.utsSession !== undefined &&
        parsed.data.utsSession.expiresAt * 1000 <= Date.now())
    ) {
      await this.ctx.storage.deleteAll();
    }
  }
}
