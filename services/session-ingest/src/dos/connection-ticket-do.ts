import { DurableObject } from 'cloudflare:workers';
import { timingSafeEqual } from '@kilocode/encryption';
import { z } from 'zod';

import type { Env } from '../env';
import { interruptTicketSchema, type InterruptTicket } from '../types/tenant-roster';

/**
 * The verified grant a relay ticket was minted for. `sid` is the UTS grant (a browser or device
 * session), `issuedAt` and `expiresAt` are its access token's UTC seconds, and `sub` the owner.
 */
const ticketSessionSchema = z.object({
  sub: z.string().min(1),
  sid: z.string().min(1),
  issuedAt: z.number().int(),
  expiresAt: z.number().int(),
  kid: z.string().min(1).optional(),
});

const ticketStateSchema = z.object({
  // The account this ticket relays for. The relay is account-wide by contract, so the tenant is
  // explicit and never inferred from a heartbeat.
  tenant: z.literal('account').default('account'),
  userId: z.string().min(1),
  deviceSessionId: z.uuid().optional(),
  expiresAt: z.number().int(),
  secret: z.string().min(1),
  // Present when the mint verified a UTS `live.connect` grant; absent on the legacy internal
  // token path, which names only the account.
  session: ticketSessionSchema.optional(),
});

type TicketState = z.infer<typeof ticketStateSchema>;
export type TicketMintRequest = TicketState;
export type TicketMintCorrelation = { mintId: string; attempt: number };
export type ConnectionTicketConsumeResponse = {
  userId: string;
  tenant: TicketState['tenant'];
  deviceSessionId?: string;
  session?: z.infer<typeof ticketSessionSchema>;
};

export class ConnectionTicketDO extends DurableObject<Env> {
  async mintInterrupt(ticket: InterruptTicket): Promise<void> {
    await this.ctx.storage.put('interrupt', ticket);
    await this.syncExpiryAlarm();
  }

  async consumeInterrupt(secret: string): Promise<InterruptTicket | null> {
    const ticket = await this.ctx.storage.transaction(async txn => {
      const stored = interruptTicketSchema.safeParse(await txn.get('interrupt'));
      await txn.delete('interrupt');
      if (
        !stored.success ||
        stored.data.expiresAt <= Date.now() ||
        !timingSafeEqual(stored.data.secret, secret)
      ) {
        return null;
      }
      return stored.data;
    });
    await this.syncExpiryAlarm();
    return ticket;
  }

  async mint(input: TicketMintRequest, correlation?: TicketMintCorrelation): Promise<void> {
    const logPhase = (
      phase:
        | 'entered'
        | 'put_complete'
        | 'alarm_complete'
        | 'storage_confirmed'
        | 'confirmation_failed'
    ) => {
      if (!correlation) return;
      console.info({
        event: 'web_ticket_do_mint_phase',
        mintId: correlation.mintId,
        attempt: correlation.attempt,
        phase,
        atMs: Date.now(),
      });
    };

    logPhase('entered');
    await this.ctx.storage.put<TicketState>('ticket', input);
    logPhase('put_complete');
    await this.syncExpiryAlarm();
    logPhase('alarm_complete');
    if (correlation) {
      const observeConfirmation = async () => {
        try {
          await this.ctx.storage.sync();
        } catch {
          logPhase('confirmation_failed');
          return;
        }
        logPhase('storage_confirmed');
      };
      // The output gate already controls the RPC reply. Observe confirmation without gating it again.
      this.ctx.waitUntil(observeConfirmation());
    }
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

    await this.syncExpiryAlarm();
    if (!stored) {
      return null;
    }

    return {
      userId: stored.userId,
      tenant: stored.tenant,
      ...(stored.deviceSessionId ? { deviceSessionId: stored.deviceSessionId } : {}),
      ...(stored.session ? { session: stored.session } : {}),
    } satisfies ConnectionTicketConsumeResponse;
  }

  async alarm(): Promise<void> {
    await this.syncExpiryAlarm();
  }

  /**
   * Arms the alarm for the earliest unexpired ticket, or drops every key and the alarm once no
   * ticket can still be redeemed. The object outlives both hands-off paths: a burned ticket in
   * `consume` and an expired one the alarm swept.
   */
  private async syncExpiryAlarm(): Promise<void> {
    const now = Date.now();
    const ticket = ticketStateSchema.safeParse(await this.ctx.storage.get('ticket'));
    const interrupt = interruptTicketSchema.safeParse(await this.ctx.storage.get('interrupt'));
    const expiries: number[] = [];
    if (ticket.success && ticket.data.expiresAt > now) expiries.push(ticket.data.expiresAt);
    if (interrupt.success && interrupt.data.expiresAt > now) {
      expiries.push(interrupt.data.expiresAt);
    }

    if (expiries.length === 0) {
      // Clear the alarm first: `deleteAll` already resets it on the current compatibility date,
      // and deleting after it would leave an empty alarm row behind. This order is safe on every
      // runtime version and leaves storage empty.
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      return;
    }

    // A spent or malformed sibling would otherwise sit in storage until the object is evicted.
    if (!ticket.success || ticket.data.expiresAt <= now) await this.ctx.storage.delete('ticket');
    if (!interrupt.success || interrupt.data.expiresAt <= now) {
      await this.ctx.storage.delete('interrupt');
    }
    await this.ctx.storage.setAlarm(Math.min(...expiries));
  }
}
