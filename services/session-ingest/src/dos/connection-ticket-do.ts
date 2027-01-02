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
  replaceAlarmAt,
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
// Rolled-back pre-index workers rewrite the shard marker to `true` on mint. A versioned marker
// lets the indexed code detect that a payload may have been minted without an expiry index entry
// even though `_expiry_index` is still set, and reconcile the payload keyspace before trusting it.
const SHARD_MARKER_VERSION = 'expiry-index-v2';
const STORAGE_LIST_PAGE_SIZE = 1_000;
const EXPIRY_INDEX_PREFIX = '_expiry:';
const EXPIRY_INDEX_MARKER_KEY = '_expiry_index';
const EXPIRY_INDEX_CURSOR_KEY = '_expiry_index_cursor';
const INDEX_ENTRY_BATCH_SIZE = 64;
const STORAGE_PUT_BATCH_SIZE = 128;
const STORAGE_DELETE_BATCH_SIZE = 128;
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

type ExpiryIndexValue = { expiresAt: number };

function formatExpiryBucket(bucket: number): string {
  return bucket.toString().padStart(16, '0');
}

function expiryBucketPrefix(bucket: number): string {
  return `${EXPIRY_INDEX_PREFIX}${formatExpiryBucket(bucket)}:`;
}

function expiryIndexKey(payloadKey: string, expiresAt: number): string {
  return `${expiryBucketPrefix(connectionTicketSweepTarget(expiresAt))}${payloadKey}`;
}

function parseExpiryIndexKey(key: string): { bucket: number; payloadKey: string } | null {
  if (!key.startsWith(EXPIRY_INDEX_PREFIX)) return null;
  const rest = key.slice(EXPIRY_INDEX_PREFIX.length);
  const separator = rest.indexOf(':');
  if (separator <= 0) return null;
  const bucketText = rest.slice(0, separator);
  if (!/^\d+$/.test(bucketText)) return null;
  const bucket = Number(bucketText);
  if (!Number.isSafeInteger(bucket) || formatExpiryBucket(bucket) !== bucketText) return null;
  const payloadKey = rest.slice(separator + 1);
  if (payloadKey.length === 0) return null;
  return { bucket, payloadKey };
}

function parseExpiryIndexValue(value: unknown): ExpiryIndexValue | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const expiresAt = (value as { expiresAt?: unknown }).expiresAt;
  if (typeof expiresAt !== 'number' || !Number.isInteger(expiresAt)) return null;
  return { expiresAt };
}

function payloadKindForKey(key: string): 'ticket' | 'interrupt' | null {
  if (key === LEGACY_TICKET_KEY || key.startsWith(TICKET_KEY_PREFIX)) return 'ticket';
  if (key === LEGACY_INTERRUPT_KEY || key.startsWith(INTERRUPT_KEY_PREFIX)) return 'interrupt';
  return null;
}

function parsePayloadForKey(
  key: string,
  value: unknown
): { valid: true; expiresAt: number } | { valid: false } | null {
  const kind = payloadKindForKey(key);
  if (kind === null) return null;
  const parsed =
    kind === 'ticket' ? ticketStateSchema.safeParse(value) : interruptTicketSchema.safeParse(value);
  if (!parsed.success) return { valid: false };
  return { valid: true, expiresAt: parsed.data.expiresAt };
}

function isExpiryIndexKey(key: string): boolean {
  return key.startsWith(EXPIRY_INDEX_PREFIX);
}

function isInternalIndexKey(key: string): boolean {
  return (
    key === EXPIRY_INDEX_MARKER_KEY || key === EXPIRY_INDEX_CURSOR_KEY || isExpiryIndexKey(key)
  );
}

export class ConnectionTicketDO extends DurableObject<Env> {
  private shardMarkerWritten = false;
  private indexReady = false;
  private indexMigration: Promise<number | null> | null = null;
  private mintGeneration = 0;
  private pendingMints = 0;
  private alarmQueue: Promise<void> = Promise.resolve();

  private enqueueAlarm<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.alarmQueue.then(operation, operation);
    this.alarmQueue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  private async resolveIsShard(): Promise<boolean> {
    if (this.shardMarkerWritten) return true;
    if (this.ctx.id?.name !== undefined) {
      const existingMarker = await this.ctx.storage.get(SHARD_MARKER_KEY);
      if (existingMarker === undefined) {
        // A brand-new named shard starts with an authoritative empty expiry index.
        await this.ctx.storage.put({
          [SHARD_MARKER_KEY]: SHARD_MARKER_VERSION,
          [EXPIRY_INDEX_MARKER_KEY]: true,
        });
        this.indexReady = true;
      }
      this.shardMarkerWritten = true;
      return true;
    }
    if ((await this.ctx.storage.get(SHARD_MARKER_KEY)) !== undefined) {
      this.shardMarkerWritten = true;
      return true;
    }
    return false;
  }

  private async isShardObject(): Promise<boolean> {
    if (this.shardMarkerWritten || this.ctx.id?.name !== undefined) return true;
    if ((await this.ctx.storage.get(SHARD_MARKER_KEY)) !== undefined) {
      this.shardMarkerWritten = true;
      return true;
    }
    return false;
  }

  private async armAlarmFor(
    expiresAt: number,
    isShard: boolean,
    migratedEarliestBucket: number | null = null
  ): Promise<void> {
    const requested = isShard ? connectionTicketSweepTarget(expiresAt) : expiresAt;
    const target =
      migratedEarliestBucket !== null && migratedEarliestBucket < requested
        ? migratedEarliestBucket
        : requested;
    await this.enqueueAlarm(() => scheduleAlarmAt(this.ctx.storage, target));
  }

  private async putStorageEntries(entries: Record<string, unknown>): Promise<void> {
    const keys = Object.keys(entries);
    for (let index = 0; index < keys.length; index += STORAGE_PUT_BATCH_SIZE) {
      const batch: Record<string, unknown> = {};
      for (const key of keys.slice(index, index + STORAGE_PUT_BATCH_SIZE)) {
        batch[key] = entries[key];
      }
      await this.ctx.storage.put(batch);
    }
  }

  private async deleteKeysInBatches(
    deleter: { delete(keys: string[]): Promise<unknown> },
    keys: string[]
  ): Promise<void> {
    for (let index = 0; index < keys.length; index += STORAGE_DELETE_BATCH_SIZE) {
      await deleter.delete(keys.slice(index, index + STORAGE_DELETE_BATCH_SIZE));
    }
  }

  async mintInterrupt(ticket: InterruptTicket): Promise<void> {
    const key = await interruptStorageKey(ticket.secret);
    const isShard = await this.resolveIsShard();
    this.mintGeneration += 1;
    this.pendingMints += 1;
    try {
      if (isShard) {
        await this.ctx.storage.put({
          [key]: ticket,
          [expiryIndexKey(key, ticket.expiresAt)]: { expiresAt: ticket.expiresAt },
        });
      } else {
        // Dual-write the legacy slot so rolled-back code can still redeem (and reaps both keys).
        await this.ctx.storage.put<InterruptTicket>({
          [key]: ticket,
          [LEGACY_INTERRUPT_KEY]: ticket,
        });
      }
      await this.armAlarmFor(ticket.expiresAt, isShard);
    } finally {
      this.pendingMints -= 1;
    }
  }

  private async consumeSlot<T extends { expiresAt: number; secret: string }>(
    key: string,
    legacyKey: string,
    schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
    secret: string
  ): Promise<{ value: T | null; deleted: boolean; isShard: boolean }> {
    return this.ctx.storage.transaction(async txn => {
      let isShard = this.shardMarkerWritten || this.ctx.id?.name !== undefined;
      if (!isShard && (await txn.get(SHARD_MARKER_KEY)) !== undefined) {
        isShard = true;
        this.shardMarkerWritten = true;
      }
      const keyed = await txn.get(key);
      if (keyed !== undefined) {
        const parsedBefore = schema.safeParse(keyed);
        await txn.delete(key);
        if (parsedBefore.success && isShard) {
          await txn.delete(expiryIndexKey(key, parsedBefore.data.expiresAt));
        }
        if (!isShard) {
          const legacy = await txn.get(legacyKey);
          if (legacy !== undefined) {
            const legacyParsed = schema.safeParse(legacy);
            if (legacyParsed.success && timingSafeEqual(legacyParsed.data.secret, secret)) {
              await txn.delete(legacyKey);
            }
          }
        }
        const parsed = schema.safeParse(keyed);
        const valid =
          parsed.success &&
          parsed.data.expiresAt > Date.now() &&
          timingSafeEqual(parsed.data.secret, secret);
        return { value: valid && parsed.success ? parsed.data : null, deleted: true, isShard };
      }
      if (isShard) return { value: null, deleted: false, isShard };
      const legacy = await txn.get(legacyKey);
      if (legacy !== undefined) {
        // Legacy single-slot tickets burn on any attempt, so a wrong secret cannot be retried.
        await txn.delete(legacyKey);
        const parsed = schema.safeParse(legacy);
        const valid =
          parsed.success &&
          parsed.data.expiresAt > Date.now() &&
          timingSafeEqual(parsed.data.secret, secret);
        return { value: valid && parsed.success ? parsed.data : null, deleted: true, isShard };
      }
      return { value: null, deleted: false, isShard };
    });
  }

  async consumeInterrupt(secret: string): Promise<InterruptTicket | null> {
    const key = await interruptStorageKey(secret);
    const result = await this.consumeSlot(key, LEGACY_INTERRUPT_KEY, interruptTicketSchema, secret);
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
    this.mintGeneration += 1;
    this.pendingMints += 1;
    try {
      if (isShard) {
        await this.ctx.storage.put({
          [key]: stored,
          [expiryIndexKey(key, stored.expiresAt)]: { expiresAt: stored.expiresAt },
        });
      } else {
        // Dual-write the legacy slot so rolled-back code can still redeem (and reaps both keys).
        await this.ctx.storage.put<TicketState>({ [key]: stored, [LEGACY_TICKET_KEY]: stored });
      }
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
    } finally {
      this.pendingMints -= 1;
    }
  }

  async consume(secret: string): Promise<ConnectionTicketConsumeResponse | null> {
    const key = await ticketStorageKey(secret);
    const result = await this.consumeSlot(key, LEGACY_TICKET_KEY, ticketStateSchema, secret);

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

  private async ensureExpiryIndexReady(now: number): Promise<number | null> {
    if (this.indexReady) return null;
    if (!this.indexMigration) {
      const migration = this.runIndexMigration(now).then(earliest => {
        this.indexReady = true;
        return earliest;
      });
      this.indexMigration = migration.finally(() => {
        this.indexMigration = null;
      });
    }
    return this.indexMigration;
  }

  /**
   * Scans the full payload keyspace to index live payloads and delete expired/malformed ones.
   * Always scans from the beginning so a rollback that minted unindexed payloads below an old
   * cursor cannot be skipped.
   */
  private async indexExistingPayloads(now: number): Promise<number | null> {
    let earliestLiveBucket: number | null = null;
    let startAfter: string | undefined;

    while (true) {
      const page = await this.ctx.storage.list({
        limit: STORAGE_LIST_PAGE_SIZE,
        ...(startAfter !== undefined ? { startAfter } : {}),
      });
      let lastKey: string | undefined;
      const indexEntries: Record<string, ExpiryIndexValue> = {};
      const deleteCandidates: string[] = [];

      for (const [key, value] of page) {
        lastKey = key;
        if (key === SHARD_MARKER_KEY) {
          this.shardMarkerWritten = true;
          continue;
        }
        if (isInternalIndexKey(key)) continue;
        const parsed = parsePayloadForKey(key, value);
        if (parsed === null) {
          deleteCandidates.push(key);
          continue;
        }
        if (parsed.valid && parsed.expiresAt > now) {
          const bucket = connectionTicketSweepTarget(parsed.expiresAt);
          indexEntries[expiryIndexKey(key, parsed.expiresAt)] = { expiresAt: parsed.expiresAt };
          earliestLiveBucket =
            earliestLiveBucket === null ? bucket : Math.min(earliestLiveBucket, bucket);
        } else {
          deleteCandidates.push(key);
        }
      }

      await this.putStorageEntries(indexEntries);
      const restored = await this.deletePayloadCandidatesSafely(deleteCandidates, now);
      await this.putStorageEntries(restored);
      for (const entry of Object.values(restored)) {
        const bucket = connectionTicketSweepTarget(entry.expiresAt);
        earliestLiveBucket =
          earliestLiveBucket === null ? bucket : Math.min(earliestLiveBucket, bucket);
      }

      if (page.size < STORAGE_LIST_PAGE_SIZE || lastKey === undefined) break;
      startAfter = lastKey;
    }

    return earliestLiveBucket;
  }

  /**
   * Rebuilds an expiry index for shards created before the index existed. The authoritative
   * marker is written only after a complete scan from the start of the keyspace.
   */
  private async runIndexMigration(now: number): Promise<number | null> {
    const [indexMarker, shardMarker] = await Promise.all([
      this.ctx.storage.get(EXPIRY_INDEX_MARKER_KEY),
      this.ctx.storage.get(SHARD_MARKER_KEY),
    ]);
    if (indexMarker === true && shardMarker === SHARD_MARKER_VERSION) return null;
    const earliestLiveBucket = await this.indexExistingPayloads(now);
    await this.ctx.storage.delete(EXPIRY_INDEX_CURSOR_KEY);
    await this.putStorageEntries({
      [EXPIRY_INDEX_MARKER_KEY]: true,
      [SHARD_MARKER_KEY]: SHARD_MARKER_VERSION,
    });
    return earliestLiveBucket;
  }

  /**
   * Deletes expired/malformed payloads only if they still match at transaction time. A payload
   * replaced by a concurrent mint is kept and its index entry is returned to be written.
   */
  private async deletePayloadCandidatesSafely(
    keys: string[],
    now: number
  ): Promise<Record<string, ExpiryIndexValue>> {
    const restored: Record<string, ExpiryIndexValue> = {};
    for (let offset = 0; offset < keys.length; offset += INDEX_ENTRY_BATCH_SIZE) {
      const chunk = keys.slice(offset, offset + INDEX_ENTRY_BATCH_SIZE);
      const chunkRestored: Record<string, ExpiryIndexValue> = {};
      await this.ctx.storage.transaction(async txn => {
        for (const key of Object.keys(chunkRestored)) delete chunkRestored[key];
        const toDelete: string[] = [];
        for (const key of chunk) {
          if (isInternalIndexKey(key) || key === SHARD_MARKER_KEY) continue;
          const current = await txn.get(key);
          if (current === undefined) continue;
          const parsed = parsePayloadForKey(key, current);
          if (parsed === null) {
            toDelete.push(key);
            continue;
          }
          if (parsed.valid && parsed.expiresAt > now) {
            chunkRestored[expiryIndexKey(key, parsed.expiresAt)] = {
              expiresAt: parsed.expiresAt,
            };
            continue;
          }
          toDelete.push(key);
        }
        await this.deleteKeysInBatches(txn, toDelete);
      });
      Object.assign(restored, chunkRestored);
    }
    return restored;
  }

  private async processIndexEntries(
    entries: Array<[string, unknown]>,
    bucket: number,
    now: number
  ): Promise<number | null> {
    let liveBucket: number | null = null;

    for (let offset = 0; offset < entries.length; offset += INDEX_ENTRY_BATCH_SIZE) {
      const chunk = entries.slice(offset, offset + INDEX_ENTRY_BATCH_SIZE);
      const chunkLive = await this.ctx.storage.transaction(async txn => {
        let localLive: number | null = null;
        const toDelete = new Set<string>();

        for (const [rawKey] of chunk) {
          const parsedKey = parseExpiryIndexKey(rawKey);
          if (
            parsedKey === null ||
            parsedKey.bucket !== bucket ||
            payloadKindForKey(parsedKey.payloadKey) === null
          ) {
            // Malformed entry: remove only the index entry, never its suffix.
            toDelete.add(rawKey);
            continue;
          }
          const payloadKey = parsedKey.payloadKey;
          const currentIndexValue = await txn.get(rawKey);
          const currentIndex = parseExpiryIndexValue(currentIndexValue);
          const currentPayload = await txn.get(payloadKey);
          if (currentPayload === undefined) {
            if (currentIndexValue !== undefined) toDelete.add(rawKey);
            continue;
          }
          const parsedPayload = parsePayloadForKey(payloadKey, currentPayload);
          if (parsedPayload === null || !parsedPayload.valid) {
            toDelete.add(payloadKey);
            if (currentIndexValue !== undefined) toDelete.add(rawKey);
            continue;
          }
          if (parsedPayload.expiresAt <= now) {
            toDelete.add(payloadKey);
            if (currentIndexValue !== undefined) toDelete.add(rawKey);
            continue;
          }
          const correctBucket = connectionTicketSweepTarget(parsedPayload.expiresAt);
          const correctKey = expiryIndexKey(payloadKey, parsedPayload.expiresAt);
          const indexMatches =
            currentIndexValue !== undefined &&
            currentIndex !== null &&
            currentIndex.expiresAt === parsedPayload.expiresAt &&
            parsedKey.bucket === correctBucket;
          if (!indexMatches) {
            // Write the replacement before removing the old entry so repair stays atomic.
            await txn.put(correctKey, { expiresAt: parsedPayload.expiresAt });
            if (currentIndexValue !== undefined && rawKey !== correctKey) toDelete.add(rawKey);
          }
          localLive = localLive === null ? correctBucket : Math.min(localLive, correctBucket);
        }

        await this.deleteKeysInBatches(txn, [...toDelete]);
        return localLive;
      });
      if (chunkLive !== null) {
        liveBucket = liveBucket === null ? chunkLive : Math.min(liveBucket, chunkLive);
      }
    }
    return liveBucket;
  }

  private async sweepIndexedShard(now: number, generationBefore: number): Promise<void> {
    const dueEnd = Math.floor(now / SHARD_SWEEP_INTERVAL_MS) * SHARD_SWEEP_INTERVAL_MS;
    let earliestLiveBucket: number | null = null;
    let nextBucket: number | null = null;
    let outerCursor: string | undefined;

    while (true) {
      const found = await this.ctx.storage.list({
        prefix: EXPIRY_INDEX_PREFIX,
        limit: 1,
        ...(outerCursor !== undefined ? { startAfter: outerCursor } : {}),
      });
      if (found.size === 0) break;
      const [firstKey] = [...found.keys()];
      const parsedFirst = parseExpiryIndexKey(firstKey);
      if (parsedFirst === null) {
        await this.deleteKeysInBatches(this.ctx.storage, [firstKey]);
        outerCursor = firstKey;
        continue;
      }
      if (parsedFirst.bucket > dueEnd) {
        nextBucket = parsedFirst.bucket;
        break;
      }

      const bucket = parsedFirst.bucket;
      const prefix = expiryBucketPrefix(bucket);
      let bucketCursor = outerCursor;
      let lastBucketKey: string | undefined;
      while (true) {
        const page = await this.ctx.storage.list({
          prefix,
          limit: STORAGE_LIST_PAGE_SIZE,
          ...(bucketCursor !== undefined ? { startAfter: bucketCursor } : {}),
        });
        if (page.size === 0) break;
        const entries = [...page.entries()];
        const processedLiveBucket = await this.processIndexEntries(entries, bucket, now);
        if (processedLiveBucket !== null) {
          earliestLiveBucket =
            earliestLiveBucket === null
              ? processedLiveBucket
              : Math.min(earliestLiveBucket, processedLiveBucket);
        }
        lastBucketKey = entries[entries.length - 1][0];
        if (page.size < STORAGE_LIST_PAGE_SIZE) break;
        bucketCursor = lastBucketKey;
      }
      outerCursor = lastBucketKey ?? firstKey;
    }

    let target =
      earliestLiveBucket === null
        ? nextBucket
        : nextBucket === null
          ? earliestLiveBucket
          : Math.min(earliestLiveBucket, nextBucket);

    if (target === null) {
      // Before declaring the shard drained, reconcile the payload keyspace. A rolled-back
      // pre-index worker can mint payloads without index entries while leaving the marker set.
      target = await this.indexExistingPayloads(now);
    }

    if (target === null) {
      await this.enqueueAlarm(async () => {
        if (this.mintGeneration !== generationBefore || this.pendingMints > 0) return;
        await this.ctx.storage.deleteAlarm();
      });
      return;
    }

    await this.enqueueAlarm(async () => {
      if (this.mintGeneration !== generationBefore || this.pendingMints > 0) {
        await scheduleAlarmAt(this.ctx.storage, target);
        return;
      }
      await replaceAlarmAt(this.ctx.storage, target);
    });
  }

  /**
   * Arms the alarm for the earliest unexpired ticket, or drops every ticket key and the alarm
   * once no ticket can still be redeemed. A named shard keeps its storage (and marker) so its
   * database stays allocated for the next mint; an unnamed object reaps itself completely.
   */
  private async syncExpiryAlarm(): Promise<void> {
    const now = Date.now();
    const generationBefore = this.mintGeneration;
    const isShard = await this.isShardObject();

    if (isShard) {
      await this.ensureExpiryIndexReady(now);
      await this.sweepIndexedShard(now, generationBefore);
      return;
    }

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
      await this.enqueueAlarm(async () => {
        if (this.mintGeneration !== generationBefore || this.pendingMints > 0) return;
        // Clear the alarm first: `deleteAll` already resets it on the current compatibility date,
        // and deleting after it would leave an empty alarm row behind.
        await this.ctx.storage.deleteAlarm();
        if (this.mintGeneration !== generationBefore || this.pendingMints > 0) return;
        await this.ctx.storage.deleteAll();
      });
      return;
    }

    const target = earliestExpiry;
    await this.enqueueAlarm(async () => {
      if (this.mintGeneration !== generationBefore || this.pendingMints > 0) {
        await scheduleAlarmAt(this.ctx.storage, target);
        return;
      }
      await replaceAlarmAt(this.ctx.storage, target);
    });
  }
}
