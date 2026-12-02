import { DurableObject } from 'cloudflare:workers';
import { timingSafeEqual } from '@kilocode/encryption';
import { z } from 'zod';

import type { Env } from '../env';

/**
 * The verified grant a relay ticket was minted for. `sid` is the UTS grant (a browser or device
 * session), `issuedAt` and `expiresAt` are its access token's UTC seconds, and `sub` the owner.
 */
const ticketSessionSchema = z.object({
  sub: z.string().min(1),
  sid: z.string().min(1),
  issuedAt: z.number().int(),
  expiresAt: z.number().int(),
});

const ticketStateSchema = z.object({
  // The account this ticket relays for. The relay is account-wide by contract, so the tenant is
  // explicit and never inferred from a heartbeat.
  tenant: z.literal('account').default('account'),
  userId: z.string().min(1),
  expiresAt: z.number().int(),
  secret: z.string().min(1),
  // Present when the mint verified a UTS `live.connect` grant; absent on the legacy internal
  // token path, which names only the account.
  session: ticketSessionSchema.optional(),
});

type TicketState = z.infer<typeof ticketStateSchema>;
export type TicketMintRequest = TicketState;
export type ConnectionTicketConsumeResponse = {
  userId: string;
  tenant: TicketState['tenant'];
  session?: z.infer<typeof ticketSessionSchema>;
};

export class ConnectionTicketDO extends DurableObject<Env> {
  async mint(input: TicketMintRequest): Promise<void> {
    await this.ctx.storage.put<TicketState>('ticket', input);
    await this.ctx.storage.setAlarm(input.expiresAt);
  }

  async consume(secret: string): Promise<ConnectionTicketConsumeResponse | null> {
    const stored = await this.ctx.storage.transaction(async txn => {
      const stored = await txn.get<TicketState>('ticket');
      // Any attempt burns the ticket, so a wrong secret cannot be retried.
      await txn.delete('ticket');
      const parsed = ticketStateSchema.safeParse(stored);
      if (
        !parsed.success ||
        parsed.data.expiresAt <= Date.now() ||
        !timingSafeEqual(parsed.data.secret, secret)
      ) {
        return null;
      }
      return parsed.data;
    });

    if (!stored) {
      return null;
    }

    await this.ctx.storage.deleteAlarm();
    return {
      userId: stored.userId,
      tenant: stored.tenant,
      ...(stored.session ? { session: stored.session } : {}),
    } satisfies ConnectionTicketConsumeResponse;
  }

  async alarm(): Promise<void> {
    const stored = await this.ctx.storage.get<TicketState>('ticket');
    const parsed = ticketStateSchema.safeParse(stored);
    if (!parsed.success || parsed.data.expiresAt <= Date.now()) {
      await this.ctx.storage.delete('ticket');
    }
  }
}
