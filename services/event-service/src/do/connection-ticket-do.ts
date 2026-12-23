import { DurableObject } from 'cloudflare:workers';
import { scheduleAlarmAt } from '@kilocode/worker-utils';
import { z } from 'zod';
import { utsSessionSchema, type UtsSession } from '../uts-session';

const ticketStateSchema = z.object({
  userId: z.string().min(1),
  deviceSessionId: z.string().min(1).optional(),
  secret: z.string().min(1),
  expiresAt: z.number().int(),
  mintedAt: z.number().int().optional(),
  utsSession: utsSessionSchema.optional(),
});

export const connectionTicketConsumeResponseSchema = z.object({
  userId: z.string().min(1),
  deviceSessionId: z.string().min(1).optional(),
  mintedAt: z.number().int().optional(),
  utsSession: utsSessionSchema.optional(),
});

type TicketState = z.infer<typeof ticketStateSchema>;
export type TicketMintRequest = TicketState;
export type ConnectionTicketConsumeResponse = z.infer<typeof connectionTicketConsumeResponseSchema>;
export type { UtsSession };

const encoder = new TextEncoder();

const legacyTicketKey = 'ticket';
const ticketKeyPrefix = 'ticket:';
const shardMarkerKey = '_shard';
const TICKET_SWEEP_BUCKET_MS = 10_000;
const STORAGE_LIST_PAGE_SIZE = 128;
const STORAGE_DELETE_BATCH_SIZE = 128;

async function ticketStorageKey(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(secret));
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join(
    ''
  );
  return `${ticketKeyPrefix}${hex}`;
}

function bucketSweepAt(expiresAt: number): number {
  return Math.ceil(expiresAt / TICKET_SWEEP_BUCKET_MS) * TICKET_SWEEP_BUCKET_MS;
}

function secretsMatch(stored: string, presented: string): boolean {
  const a = encoder.encode(stored);
  const b = encoder.encode(presented);
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
}

/**
 * Warm named shards (`ticket-shard-0..15`) store single-use connection tickets
 * under per-secret SHA-256 storage keys (`ticket:<sha256(secret)>`) alongside a
 * durable `_shard` marker and a 10s-bucketed expiry sweep alarm. Each sharded
 * redemption consumes only the matching secret's key inside a storage
 * transaction, leaving sibling tickets and the warm shard intact; only a
 * matching, unexpired secret returns the `userId`.
 *
 * Pre-cutover `newUniqueId()` objects without `_shard` remain supported: any
 * redemption burns and `deleteAll()`s the legacy object so in-flight tickets
 * drain cleanly across deploys and rollbacks.
 */
export class ConnectionTicketDO extends DurableObject<Env> {
  private isShardCached = false;
  private mintGeneration = 0;
  private alarmQueue: Promise<void> = Promise.resolve();

  private async resolveIsShard(): Promise<boolean> {
    if (this.isShardCached) return true;
    if (this.ctx.id?.name !== undefined) {
      if ((await this.ctx.storage.get<boolean>(shardMarkerKey)) !== true) {
        await this.ctx.storage.put<boolean>(shardMarkerKey, true);
      }
      this.isShardCached = true;
      return true;
    }
    if ((await this.ctx.storage.get<boolean>(shardMarkerKey)) === true) {
      this.isShardCached = true;
      return true;
    }
    return false;
  }

  private armAlarm(targetMs: number): Promise<void> {
    const run = this.alarmQueue.then(async () => {
      await scheduleAlarmAt(this.ctx.storage, targetMs);
    });
    this.alarmQueue = run.catch(() => {});
    return run;
  }

  private clearAlarmIfIdle(genBefore: number): Promise<void> {
    const run = this.alarmQueue.then(async () => {
      if (this.mintGeneration !== genBefore) return;
      await this.ctx.storage.deleteAlarm();
    });
    this.alarmQueue = run.catch(() => {});
    return run;
  }

  private async deleteKeysInBatches(keys: string[]): Promise<void> {
    for (let index = 0; index < keys.length; index += STORAGE_DELETE_BATCH_SIZE) {
      await this.ctx.storage.delete(keys.slice(index, index + STORAGE_DELETE_BATCH_SIZE));
    }
  }

  private consumeResponse(stored: unknown, secret: string): ConnectionTicketConsumeResponse | null {
    const parsed = ticketStateSchema.safeParse(stored);
    if (
      !parsed.success ||
      parsed.data.expiresAt <= Date.now() ||
      !secretsMatch(parsed.data.secret, secret)
    ) {
      return null;
    }

    const utsSession: UtsSession | undefined = parsed.data.utsSession;
    if (
      utsSession !== undefined &&
      (utsSession.sub !== parsed.data.userId || utsSession.expiresAt * 1000 <= Date.now())
    ) {
      return null;
    }

    return {
      userId: parsed.data.userId,
      ...(parsed.data.deviceSessionId ? { deviceSessionId: parsed.data.deviceSessionId } : {}),
      ...(parsed.data.mintedAt !== undefined ? { mintedAt: parsed.data.mintedAt } : {}),
      ...(utsSession !== undefined ? { utsSession } : {}),
    };
  }

  async mint(input: TicketMintRequest, options?: { sharded?: boolean }): Promise<void> {
    if (options?.sharded === true) {
      const key = await ticketStorageKey(input.secret);
      const firstWrite = !this.isShardCached;
      await this.ctx.storage.put<TicketState | boolean>(
        firstWrite ? { [shardMarkerKey]: true, [key]: input } : { [key]: input }
      );
      this.isShardCached = true;
      this.mintGeneration += 1;
      await this.armAlarm(bucketSweepAt(input.expiresAt));
      return;
    }
    // Dual-write the legacy slot so rolled-back code can still redeem, and never mark a
    // legacy per-ticket object as a shard. Issue the legacy write and alarm in the same
    // turn while SHA-256 derives the keyed slot.
    const keyPromise = ticketStorageKey(input.secret);
    const legacyWrite = this.ctx.storage.put<TicketState>(legacyTicketKey, input);
    const alarmWrite = this.ctx.storage.setAlarm(input.expiresAt);
    const key = await keyPromise;
    await Promise.all([legacyWrite, alarmWrite, this.ctx.storage.put<TicketState>(key, input)]);
  }

  async consume(secret: string): Promise<ConnectionTicketConsumeResponse | null> {
    const key = await ticketStorageKey(secret);
    const result = await this.ctx.storage.transaction(async txn => {
      const isNamedShard = this.ctx.id?.name !== undefined;
      let isShard = this.isShardCached || isNamedShard;
      if (!isShard && (await txn.get<boolean>(shardMarkerKey)) === true) {
        isShard = true;
      }
      if (isShard) {
        if (isNamedShard && (await txn.get<boolean>(shardMarkerKey)) !== true) {
          await txn.put<boolean>(shardMarkerKey, true);
        }
        // A shard holds many tickets at once: burn only the matching key and leave the
        // marker, alarm, and every sibling ticket untouched.
        const stored = await txn.get<TicketState>(key);
        if (stored !== undefined) await txn.delete(key);
        return {
          isShard: true,
          value: stored === undefined ? null : this.consumeResponse(stored, secret),
        };
      }

      // Legacy objects are single-use. The legacy slot stays authoritative when valid;
      // a malformed slot or missing keyed copy still lets a valid keyed ticket redeem.
      const legacy = await txn.get<TicketState>(legacyTicketKey);
      const legacyParsed = ticketStateSchema.safeParse(legacy);
      const chosen = legacyParsed.success ? legacy : await txn.get<TicketState>(key);
      await txn.delete(legacyTicketKey);
      await txn.delete(key);
      return { isShard: false, value: this.consumeResponse(chosen, secret) };
    });

    if (result.isShard) {
      this.isShardCached = true;
      return result.value;
    }
    // `deleteAll()` also clears the SQLite metadata Cloudflare keeps for the object,
    // which a bare `delete()` left behind for every per-connect object.
    await Promise.all([this.ctx.storage.deleteAlarm(), this.ctx.storage.deleteAll()]);
    return result.value;
  }

  async alarm(): Promise<void> {
    if (await this.resolveIsShard()) {
      await this.sweepShard();
      return;
    }

    const stored = await this.ctx.storage.get<TicketState>(legacyTicketKey);
    const parsed = ticketStateSchema.safeParse(stored);
    if (parsed.success) {
      if (parsed.data.expiresAt <= Date.now()) {
        await this.ctx.storage.deleteAll();
      } else {
        await this.armAlarm(parsed.data.expiresAt);
      }
      return;
    }

    // No usable legacy slot: keep the object alive only if a keyed ticket is still live.
    let nextExpiry: number | null = null;
    const page = await this.ctx.storage.list<TicketState>({ prefix: ticketKeyPrefix });
    for (const [, value] of page) {
      const keyed = ticketStateSchema.safeParse(value);
      if (keyed.success && keyed.data.expiresAt > Date.now()) {
        nextExpiry =
          nextExpiry === null ? keyed.data.expiresAt : Math.min(nextExpiry, keyed.data.expiresAt);
      }
    }
    if (nextExpiry !== null) {
      await this.armAlarm(nextExpiry);
      return;
    }
    await this.ctx.storage.deleteAll();
  }

  private async sweepShard(): Promise<void> {
    const now = Date.now();
    const genBefore = this.mintGeneration;
    let nextExpiry: number | null = null;
    let startAfter: string | undefined;

    while (true) {
      const page = await this.ctx.storage.list<TicketState>({
        prefix: ticketKeyPrefix,
        limit: STORAGE_LIST_PAGE_SIZE,
        ...(startAfter !== undefined ? { startAfter } : {}),
      });
      const pageExpired: string[] = [];
      let lastKey: string | undefined;
      for (const [key, value] of page) {
        lastKey = key;
        const parsed = ticketStateSchema.safeParse(value);
        if (parsed.success && parsed.data.expiresAt > now) {
          nextExpiry =
            nextExpiry === null
              ? parsed.data.expiresAt
              : Math.min(nextExpiry, parsed.data.expiresAt);
        } else {
          pageExpired.push(key);
        }
      }
      if (pageExpired.length > 0) await this.deleteKeysInBatches(pageExpired);
      if (page.size < STORAGE_LIST_PAGE_SIZE) break;
      startAfter = lastKey;
    }

    if (nextExpiry !== null) {
      await this.armAlarm(bucketSweepAt(nextExpiry));
    } else {
      // Keep the shard and its marker warm; never `deleteAll()` a named shard.
      await this.clearAlarmIfIdle(genBefore);
    }
  }
}
