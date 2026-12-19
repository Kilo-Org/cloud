import { DurableObject } from 'cloudflare:workers';
import { z } from 'zod';
import { utsSessionSchema } from '../auth';

const ticketStateSchema = z.object({
  userId: z.string().min(1),
  deviceSessionId: z.string().min(1).optional(),
  session: utsSessionSchema.optional(),
  secret: z.string().min(1),
  expiresAt: z.number().int(),
});

export const connectionTicketConsumeResponseSchema = z.object({
  userId: z.string().min(1),
  deviceSessionId: z.string().min(1).optional(),
  session: utsSessionSchema.optional(),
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
  async mint(input: TicketMintRequest): Promise<boolean> {
    let expiresAt = input.expiresAt;
    if (input.session !== undefined) {
      if (input.session.sub !== input.userId || input.session.expiresAt * 1000 <= Date.now()) {
        return false;
      }
      expiresAt = Math.min(expiresAt, input.session.expiresAt * 1000);
    }
    const ticket = expiresAt === input.expiresAt ? input : { ...input, expiresAt };
    await Promise.all([
      this.ctx.storage.put<TicketState>('ticket', ticket),
      this.ctx.storage.setAlarm(expiresAt),
    ]);
    return true;
  }

  async consume(secret: string): Promise<ConnectionTicketConsumeResponse | null> {
    // The object is single-use: reading the ticket and deleting all state in the same
    // turn lets Durable Object input gates serialize concurrent redemptions without a
    // transaction. `deleteAll()` also clears the SQLite metadata Cloudflare keeps for
    // the object, which a bare `delete()` left behind for every per-connect object.
    const stored = await this.ctx.storage.get<TicketState>('ticket');
    const parsed = ticketStateSchema.safeParse(stored);
    await Promise.all([this.ctx.storage.deleteAlarm(), this.ctx.storage.deleteAll()]);

    const now = Date.now();
    if (
      !parsed.success ||
      parsed.data.expiresAt <= now ||
      (parsed.data.session !== undefined &&
        (parsed.data.session.sub !== parsed.data.userId ||
          parsed.data.session.expiresAt * 1000 <= now)) ||
      !secretsMatch(parsed.data.secret, secret)
    ) {
      return null;
    }

    return {
      userId: parsed.data.userId,
      ...(parsed.data.deviceSessionId ? { deviceSessionId: parsed.data.deviceSessionId } : {}),
      ...(parsed.data.session ? { session: parsed.data.session } : {}),
    };
  }

  async alarm(): Promise<void> {
    const stored = await this.ctx.storage.get<TicketState>('ticket');
    const parsed = ticketStateSchema.safeParse(stored);
    const now = Date.now();
    if (
      !parsed.success ||
      parsed.data.expiresAt <= now ||
      (parsed.data.session !== undefined &&
        (parsed.data.session.sub !== parsed.data.userId ||
          parsed.data.session.expiresAt * 1000 <= now))
    ) {
      await this.ctx.storage.deleteAll();
    }
  }
}
