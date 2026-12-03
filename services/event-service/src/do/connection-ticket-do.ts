import { DurableObject } from 'cloudflare:workers';
import { z } from 'zod';
import { utsSocketCredentialSchema } from '../socket-credential';

const ticketOwnerSchema = z.object({
  userId: z.string().min(1),
  uts: utsSocketCredentialSchema.nullable(),
});

const ticketStateSchema = ticketOwnerSchema.extend({
  secret: z.string().min(1),
  expiresAt: z.number().int(),
});

export type TicketMintRequest = z.infer<typeof ticketStateSchema>;
export type ConnectionTicketOwner = z.infer<typeof ticketOwnerSchema>;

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
 * matching, unexpired secret returns the authenticated owner and its UTS credential record.
 */
export class ConnectionTicketDO extends DurableObject<Env> {
  async mint(input: TicketMintRequest): Promise<void> {
    await this.ctx.storage.put('ticket', input);
    await this.ctx.storage.setAlarm(input.expiresAt);
  }

  async consume(secret: string): Promise<ConnectionTicketOwner | null> {
    const owner = await this.ctx.storage.transaction(async txn => {
      const stored: unknown = await txn.get('ticket');
      const parsed = ticketStateSchema.safeParse(stored);
      await txn.delete('ticket');
      if (
        !parsed.success ||
        parsed.data.expiresAt <= Date.now() ||
        !secretsMatch(parsed.data.secret, secret)
      ) {
        return null;
      }

      return { userId: parsed.data.userId, uts: parsed.data.uts };
    });

    if (owner === null) return null;

    await this.ctx.storage.deleteAlarm();
    return owner;
  }

  async alarm(): Promise<void> {
    const stored: unknown = await this.ctx.storage.get('ticket');
    const parsed = ticketStateSchema.safeParse(stored);
    if (!parsed.success || parsed.data.expiresAt <= Date.now()) {
      await this.ctx.storage.delete('ticket');
    }
  }
}
