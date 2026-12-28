import { DurableObject } from 'cloudflare:workers';
import { timingSafeEqual } from '@kilocode/encryption';
import {
  CONNECTION_TICKET_KEY_PREFIX,
  CONNECTION_TICKET_SHARD_MARKER_KEY,
  CONNECTION_TICKET_SWEEP_BUCKET_MS,
  connectionTicketStorageKey,
  connectionTicketSweepTarget,
  deleteConnectionTicketStorageKeysInBatches,
  hashedStorageKey,
  scheduleAlarmAt,
} from '@kilocode/worker-utils';
import { ssoOrganizationIdSchema } from '@kilocode/worker-utils/kilo-token';
import { z } from 'zod';

import type { Env } from '../env';
import { sessionGrantSchema } from '../types/session-grant';
import { interruptTicketSchema, type InterruptTicket } from '../types/tenant-roster';

const LEGACY_TICKET_KEY = 'ticket';
const LEGACY_INTERRUPT_KEY = 'interrupt';
const TICKET_KEY_PREFIX = CONNECTION_TICKET_KEY_PREFIX;
const INTERRUPT_KEY_PREFIX = 'interrupt:';
const SHARD_MARKER_KEY = CONNECTION_TICKET_SHARD_MARKER_KEY;
const STORAGE_LIST_PAGE_SIZE = 1_000;
export const SHARD_SWEEP_INTERVAL_MS = CONNECTION_TICKET_SWEEP_BUCKET_MS;

function ticketStorageKey(secret: string): Promise<string> {
  return connectionTicketStorageKey(secret);
}

function interruptStorageKey(secret: string): Promise<string> {
  return hashedStorageKey(INTERRUPT_KEY_PREFIX, secret);
}

const ticketStateSchema = z
  .object({
    // The account this ticket relays for. The relay is account-wide by contract, so the tenant is
    // explicit and never inferred from a heartbeat.
    tenant: z.literal('account').default('account'),
    userId: z.string().min(1),
    deviceSessionId: z.uuid().optional(),
    expiresAt: z.number().int(),
    secret: z.string().min(1),
    // Present when the mint verified a UTS `live.connect` grant; absent on the legacy internal
    // token path, which names only the account.
    session: sessionGrantSchema.optional(),
    // Present when the mint verified an unbound interactive legacy Kilo user credential.
    legacyInteractive: z.boolean().optional(),
    legacySsoOrganizationId: ssoOrganizationIdSchema.optional(),
    // Present when the mint verified a UTS `live.connect`/`live-command` grant with SSO proof.
    grantSsoAuthenticated: z.boolean().optional(),
    grantSsoOrganizationId: ssoOrganizationIdSchema.optional(),
  })
  .refine(
    state => state.grantSsoOrganizationId === undefined || state.grantSsoAuthenticated === true,
    { path: ['grantSsoOrganizationId'], message: 'SSO organization requires SSO authentication' }
  );

type TicketState = z.infer<typeof ticketStateSchema>;
export type TicketMintRequest = TicketState;
export type TicketMintCorrelation = { mintId: string; attempt: number };
export type ConnectionTicketConsumeResponse = {
  userId: string;
  tenant: TicketState['tenant'];
  deviceSessionId?: string;
  session?: z.infer<typeof sessionGrantSchema>;
  legacyInteractive?: boolean;
  legacySsoOrganizationId?: string;
  grantSsoAuthenticated?: boolean;
  grantSsoOrganizationId?: string;
};

export class ConnectionTicketDO extends DurableObject<Env> {
  private shardMarkerWritten = false;
  private mintGeneration = 0;

  private async resolveIsShard(): Promise<boolean> {
    if (this.shardMarkerWritten) return true;
    if (this.ctx.id?.name !== undefined) {
      await this.ctx.storage.put(SHARD_MARKER_KEY, true);
      this.shardMarkerWritten = true;
      return true;
    }
    if ((await this.ctx.storage.get(SHARD_MARKER_KEY)) !== undefined) {
      this.shardMarkerWritten = true;
      return true;
    }
    return false;
  }

  private async armAlarmFor(expiresAt: number, isShard: boolean): Promise<void> {
    const target = isShard ? connectionTicketSweepTarget(expiresAt) : expiresAt;
    await scheduleAlarmAt(this.ctx.storage, target);
  }

  async mintInterrupt(ticket: InterruptTicket): Promise<void> {
    const key = await interruptStorageKey(ticket.secret);
    const isShard = await this.resolveIsShard();
    if (isShard) {
      await this.ctx.storage.put(key, ticket);
    } else {
      // Dual-write the legacy slot so rolled-back code can still redeem (and reaps both keys).
      await this.ctx.storage.put<InterruptTicket>({
        [key]: ticket,
        [LEGACY_INTERRUPT_KEY]: ticket,
      });
    }
    this.mintGeneration += 1;
    await this.armAlarmFor(ticket.expiresAt, isShard);
  }

  async consumeInterrupt(secret: string): Promise<InterruptTicket | null> {
    const key = await interruptStorageKey(secret);
    const result = await this.ctx.storage.transaction(async txn => {
      let isShard = this.shardMarkerWritten || this.ctx.id?.name !== undefined;
      if (!isShard && (await txn.get(SHARD_MARKER_KEY)) !== undefined) {
        isShard = true;
        this.shardMarkerWritten = true;
      }
      const keyed = await txn.get(key);
      if (keyed !== undefined) {
        await txn.delete(key);
        if (!isShard) {
          const legacy = await txn.get(LEGACY_INTERRUPT_KEY);
          if (legacy !== undefined) {
            const legacyParsed = interruptTicketSchema.safeParse(legacy);
            if (legacyParsed.success && timingSafeEqual(legacyParsed.data.secret, secret)) {
              await txn.delete(LEGACY_INTERRUPT_KEY);
            }
          }
        }
        const parsed = interruptTicketSchema.safeParse(keyed);
        const valid =
          parsed.success &&
          parsed.data.expiresAt > Date.now() &&
          timingSafeEqual(parsed.data.secret, secret);
        return { value: valid && parsed.success ? parsed.data : null, deleted: true, isShard };
      }
      if (isShard) return { value: null, deleted: false, isShard };
      const legacy = await txn.get(LEGACY_INTERRUPT_KEY);
      if (legacy !== undefined) {
        await txn.delete(LEGACY_INTERRUPT_KEY);
        const parsed = interruptTicketSchema.safeParse(legacy);
        const valid =
          parsed.success &&
          parsed.data.expiresAt > Date.now() &&
          timingSafeEqual(parsed.data.secret, secret);
        return { value: valid && parsed.success ? parsed.data : null, deleted: true, isShard };
      }
      return { value: null, deleted: false, isShard };
    });
    if (result.deleted && !result.isShard) {
      await this.syncExpiryAlarm();
    }
    return result.value;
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
    const stored: TicketState = { ...input };
    if (stored.grantSsoAuthenticated !== true) delete stored.grantSsoOrganizationId;
    const key = await ticketStorageKey(input.secret);
    const isShard = await this.resolveIsShard();
    if (isShard) {
      await this.ctx.storage.put<TicketState>(key, stored);
    } else {
      // Dual-write the legacy slot so rolled-back code can still redeem (and reaps both keys).
      await this.ctx.storage.put<TicketState>({ [key]: stored, [LEGACY_TICKET_KEY]: stored });
    }
    this.mintGeneration += 1;
    logPhase('put_complete');
    await this.armAlarmFor(input.expiresAt, isShard);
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
    const key = await ticketStorageKey(secret);
    const result = await this.ctx.storage.transaction(async txn => {
      let isShard = this.shardMarkerWritten || this.ctx.id?.name !== undefined;
      if (!isShard && (await txn.get(SHARD_MARKER_KEY)) !== undefined) {
        isShard = true;
        this.shardMarkerWritten = true;
      }
      const keyed = await txn.get<TicketState>(key);
      if (keyed !== undefined) {
        await txn.delete(key);
        if (!isShard) {
          const legacy = await txn.get<TicketState>(LEGACY_TICKET_KEY);
          if (legacy !== undefined) {
            const legacyParsed = ticketStateSchema.safeParse(legacy);
            if (legacyParsed.success && timingSafeEqual(legacyParsed.data.secret, secret)) {
              await txn.delete(LEGACY_TICKET_KEY);
            }
          }
        }
        const parsed = ticketStateSchema.safeParse(keyed);
        const valid =
          parsed.success &&
          parsed.data.expiresAt > Date.now() &&
          timingSafeEqual(parsed.data.secret, secret);
        return { value: valid && parsed.success ? parsed.data : null, deleted: true, isShard };
      }
      if (isShard) return { value: null, deleted: false, isShard };
      const legacy = await txn.get<TicketState>(LEGACY_TICKET_KEY);
      if (legacy !== undefined) {
        // Legacy single-slot tickets burn on any attempt, so a wrong secret cannot be retried.
        await txn.delete(LEGACY_TICKET_KEY);
        const parsed = ticketStateSchema.safeParse(legacy);
        const valid =
          parsed.success &&
          parsed.data.expiresAt > Date.now() &&
          timingSafeEqual(parsed.data.secret, secret);
        return { value: valid && parsed.success ? parsed.data : null, deleted: true, isShard };
      }
      return { value: null, deleted: false, isShard };
    });

    if (result.deleted && !result.isShard) {
      await this.syncExpiryAlarm();
    }
    const stored = result.value;
    if (!stored) {
      return null;
    }

    return {
      userId: stored.userId,
      tenant: stored.tenant,
      ...(stored.deviceSessionId ? { deviceSessionId: stored.deviceSessionId } : {}),
      ...(stored.session ? { session: stored.session } : {}),
      ...(stored.legacyInteractive === true ? { legacyInteractive: true } : {}),
      ...(stored.legacySsoOrganizationId !== undefined
        ? { legacySsoOrganizationId: stored.legacySsoOrganizationId }
        : {}),
      ...(stored.grantSsoAuthenticated === true ? { grantSsoAuthenticated: true } : {}),
      ...(stored.grantSsoAuthenticated === true && stored.grantSsoOrganizationId !== undefined
        ? { grantSsoOrganizationId: stored.grantSsoOrganizationId }
        : {}),
    } satisfies ConnectionTicketConsumeResponse;
  }

  async alarm(): Promise<void> {
    await this.syncExpiryAlarm();
  }

  /**
   * Arms the alarm for the earliest unexpired ticket, or drops every ticket key and the alarm
   * once no ticket can still be redeemed. A named shard keeps its storage (and marker) so its
   * database stays allocated for the next mint; an unnamed object reaps itself completely.
   */
  private async syncExpiryAlarm(): Promise<void> {
    const now = Date.now();
    const generationBefore = this.mintGeneration;
    let isShard = this.shardMarkerWritten || this.ctx.id?.name !== undefined;
    let earliestExpiry: number | null = null;
    let startAfter: string | undefined;

    while (true) {
      const page = await this.ctx.storage.list({
        limit: STORAGE_LIST_PAGE_SIZE,
        ...(startAfter !== undefined ? { startAfter } : {}),
      });
      const pageExpiredKeys: string[] = [];
      let lastKey: string | undefined;

      for (const [key, value] of page) {
        lastKey = key;
        if (key === SHARD_MARKER_KEY) {
          isShard = true;
          this.shardMarkerWritten = true;
          continue;
        }
        if (key === LEGACY_TICKET_KEY || key.startsWith(TICKET_KEY_PREFIX)) {
          const parsed = ticketStateSchema.safeParse(value);
          if (parsed.success && parsed.data.expiresAt > now) {
            earliestExpiry =
              earliestExpiry === null
                ? parsed.data.expiresAt
                : Math.min(earliestExpiry, parsed.data.expiresAt);
          } else {
            pageExpiredKeys.push(key);
          }
        } else if (key === LEGACY_INTERRUPT_KEY || key.startsWith(INTERRUPT_KEY_PREFIX)) {
          const parsed = interruptTicketSchema.safeParse(value);
          if (parsed.success && parsed.data.expiresAt > now) {
            earliestExpiry =
              earliestExpiry === null
                ? parsed.data.expiresAt
                : Math.min(earliestExpiry, parsed.data.expiresAt);
          } else {
            pageExpiredKeys.push(key);
          }
        } else {
          pageExpiredKeys.push(key);
        }
      }

      // Flush per page to bound memory; on unnamed objects `deleteAll` below still reaps the rest.
      if (pageExpiredKeys.length > 0) {
        await deleteConnectionTicketStorageKeysInBatches(this.ctx.storage, pageExpiredKeys);
      }
      if (page.size < STORAGE_LIST_PAGE_SIZE) break;
      startAfter = lastKey;
    }

    if (earliestExpiry === null) {
      // A mint that landed during the scan armed its own alarm; never drop it here.
      if (this.mintGeneration !== generationBefore) return;
      // Clear the alarm first: `deleteAll` already resets it on the current compatibility date,
      // and deleting after it would leave an empty alarm row behind.
      await this.ctx.storage.deleteAlarm();
      if (!isShard) {
        await this.ctx.storage.deleteAll();
      }
      return;
    }

    const target = isShard ? connectionTicketSweepTarget(earliestExpiry) : earliestExpiry;
    if (this.mintGeneration !== generationBefore) {
      await scheduleAlarmAt(this.ctx.storage, target);
      return;
    }
    await this.ctx.storage.setAlarm(target);
  }
}
