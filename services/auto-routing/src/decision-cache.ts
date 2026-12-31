import {
  BenchmarkPairSchema,
  ClassifierOutputSchema,
  DEFAULT_AUTO_ROUTER,
  type ClassifierOutput,
} from '@kilocode/auto-routing-contracts';
import {
  UsageRecordRequestSchema,
  toUsageRecordWireBody,
  type UsageRecordRequest,
} from '@kilocode/usage-contracts';
import { formatError, isStalePastAlarm } from '@kilocode/worker-utils';
import { USAGE_WRITER_TIMEOUT_MS } from '@kilocode/worker-utils/usage-writer-client';
import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import * as z from 'zod';
import { writeClassifierUsage, type ClassifierUsageWire } from './classifier-usage';
import { decisionCacheObjectName, type DecisionScope } from './decision-cache-scope';
import { assertDoCapability, doCapability, type DoCapabilityEnv } from './do-capability';

export { customRouterDecisionScope, type DecisionScope } from './decision-cache-scope';

const CLASSIFICATION_HOT_CACHE_LIMIT = 5000;
const ENTRY_TTL_MS = 30 * 60 * 1000;
const STICKY_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const USAGE_RETRY_BASE_MS = 1000;
const USAGE_RETRY_MAX_MS = 15 * 60 * 1000;
const USAGE_RETRY_RETENTION_MS = 24 * 60 * 60 * 1000;
const USAGE_PREFIX = 'usage:';

const UsageRetryEntrySchema = z.object({
  usage: UsageRecordRequestSchema,
  attempts: z.number().int().nonnegative(),
  firstAttemptAt: z.number().finite(),
  nextAttemptAt: z.number().finite(),
});
type UsageRetryEntry = z.infer<typeof UsageRetryEntrySchema>;

// Stored with the retired usage keys, so a rolled-back version can still parse retry entries.
function storedRetryEntry(entry: UsageRetryEntry): UsageRetryEntry {
  return { ...entry, usage: toUsageRecordWireBody(entry.usage) };
}
// Cloudflare caps storage.delete() and storage.put() at 128 keys per call.
const STORAGE_BATCH_SIZE = 128;
const LIST_PAGE_SIZE = 128;
// Bound concurrent classifier-usage deliveries to avoid a thundering herd of writer requests.
const USAGE_RETRY_CONCURRENCY = 6;

type UsageDeliveryResult =
  | { kind: 'delete'; key: string }
  | { kind: 'retry'; key: string; stored: UsageRetryEntry; nextAttemptAt: number };

// Workers RPC maps non-serializable method types to never, so use a concrete
// union rather than unknown. Persisted values are still validated on read.
type StoredValue = ClassifierOutput | StickyDecision;

type StoredEntry = {
  value: StoredValue;
  storedAt: number;
  stickyGeneration?: number;
};

type StoredConversationState = {
  classification: StoredEntry | null;
  sticky: StoredValue | null;
};

type StickyWritePlan =
  | { kind: 'reject' }
  | { kind: 'noop' }
  | { kind: 'advance'; entry: StoredEntry }
  | { kind: 'write'; entry: StoredEntry };

function stickyVariant(value: StoredValue): string | null {
  return 'variant' in value ? (value.variant ?? null) : null;
}

function stickyRouteKey(value: StoredValue): string | null {
  return 'routeKey' in value ? (value.routeKey ?? null) : null;
}

function isSameStickyValue(current: StoredValue, next: StickyDecision): boolean {
  if (!('model' in current)) return false;
  return (
    current.model === next.model &&
    stickyVariant(current) === (next.variant ?? null) &&
    stickyRouteKey(current) === (next.routeKey ?? null)
  );
}

const STICKY_DECISION_KEY = 'sticky';

const classificationHotCache = new Map<string, { value: ClassifierOutput; storedAt: number }>();

function cacheClassification(key: string, value: ClassifierOutput, storedAt: number): void {
  classificationHotCache.delete(key);
  classificationHotCache.set(key, { value, storedAt });
  if (classificationHotCache.size > CLASSIFICATION_HOT_CACHE_LIMIT) {
    const oldestKey = classificationHotCache.keys().next().value;
    if (oldestKey !== undefined) classificationHotCache.delete(oldestKey);
  }
}

export function clearClassificationHotCache(): void {
  classificationHotCache.clear();
}

/**
 * Internal helpers are ECMAScript-private: Workers RPC exposes every other prototype method,
 * including one marked TypeScript `private`, and a helper checks no capability.
 */
export class AutoRoutingDecisionCacheDO extends DurableObject<Env> {
  private scheduledAlarm: number | null | undefined;
  private stickyEntry: StoredEntry | null | undefined;

  static {
    /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
    // Pure read: one storage.get batch, and the TTL filter rewrites only the returned Map.
    retryable(this.prototype.readConversationState);
    /* oxlint-enable typescript/unbound-method */
  }

  async readConversationState(
    classificationKey: string,
    capability?: string
  ): Promise<StoredConversationState> {
    await assertDoCapability(
      this.env,
      'AutoRoutingDecisionCacheDO',
      'readConversationState',
      this.ctx,
      capability
    );
    const entries = await this.ctx.storage.get<StoredEntry>([
      classificationKey,
      STICKY_DECISION_KEY,
    ]);
    const now = Date.now();
    for (const [key, entry] of entries) {
      if (now - entry.storedAt >= ENTRY_TTL_MS) entries.delete(key);
    }
    const stickyEntry = entries.get(STICKY_DECISION_KEY);
    return {
      classification: entries.get(classificationKey) ?? null,
      sticky: stickyEntry?.value ?? null,
    };
  }

  async recordClassifierUsage(input: UsageRecordRequest, capability?: string): Promise<void> {
    await assertDoCapability(
      this.env,
      'AutoRoutingDecisionCacheDO',
      'recordClassifierUsage',
      this.ctx,
      capability
    );
    const usage = UsageRecordRequestSchema.parse(input);
    const key = `${USAGE_PREFIX}${usage.core.id}`;
    if (await this.ctx.storage.get(key)) return;
    const now = Date.now();
    const entry: UsageRetryEntry = {
      usage,
      attempts: 0,
      firstAttemptAt: now,
      nextAttemptAt: now + USAGE_WRITER_TIMEOUT_MS,
    };
    await this.ctx.storage.put(key, storedRetryEntry(entry));
    await this.#scheduleAlarm(entry.nextAttemptAt);
    this.#enqueueUsageDelivery(key, entry);
  }

  #enqueueUsageDelivery(key: string, entry: UsageRetryEntry): void {
    const delivery = this.#attemptUsage(key, entry).catch(error => {
      console.error(
        JSON.stringify({
          event: 'auto_routing_classifier_usage_delivery_failed',
          usageId: entry.usage.core.id,
          error: error instanceof Error ? error.message : String(error),
        })
      );
    });
    this.ctx.waitUntil(delivery);
  }

  /** Returns the next retry time it stored, or null once the entry is gone. */
  async #attemptUsage(key: string, entry: UsageRetryEntry): Promise<number | null> {
    const result = await this.#deliverUsage(key, entry);
    // External I/O may have raced with concurrent storage writes or alarm changes.
    this.scheduledAlarm = undefined;
    this.stickyEntry = undefined;
    if (result.kind === 'delete') {
      await this.ctx.storage.delete(result.key);
      return null;
    }
    await this.ctx.storage.put(result.key, result.stored);
    await this.#scheduleAlarm(result.nextAttemptAt);
    return result.nextAttemptAt;
  }

  async #deliverUsage(key: string, entry: UsageRetryEntry): Promise<UsageDeliveryResult> {
    const outcome = await writeClassifierUsage(this.env, entry.usage, this.ctx);
    if (outcome.kind !== 'unavailable') return { kind: 'delete', key };
    const now = Date.now();
    const attempts = entry.attempts + 1;
    if (now - entry.firstAttemptAt >= USAGE_RETRY_RETENTION_MS) {
      console.error(
        JSON.stringify({
          event: 'auto_routing_classifier_usage_dropped',
          usageId: entry.usage.core.id,
          attempts,
          reason: outcome.reason,
        })
      );
      return { kind: 'delete', key };
    }
    const nextAttemptAt = Math.min(
      now + Math.min(USAGE_RETRY_BASE_MS * 2 ** Math.min(attempts - 1, 20), USAGE_RETRY_MAX_MS),
      entry.firstAttemptAt + USAGE_RETRY_RETENTION_MS
    );
    return {
      kind: 'retry',
      key,
      stored: storedRetryEntry({ ...entry, attempts, nextAttemptAt }),
      nextAttemptAt,
    };
  }

  async #deleteKeys(keys: string[]): Promise<void> {
    for (let start = 0; start < keys.length; start += STORAGE_BATCH_SIZE) {
      await this.ctx.storage.delete(keys.slice(start, start + STORAGE_BATCH_SIZE));
    }
  }

  async #putUsageEntries(entries: Record<string, UsageRetryEntry>): Promise<void> {
    const keys = Object.keys(entries);
    for (let start = 0; start < keys.length; start += STORAGE_BATCH_SIZE) {
      const batch: Record<string, UsageRetryEntry> = {};
      const end = Math.min(start + STORAGE_BATCH_SIZE, keys.length);
      for (let index = start; index < end; index += 1) {
        const key = keys[index];
        batch[key] = entries[key];
      }
      await this.ctx.storage.put(batch);
    }
  }

  async #scheduleAlarm(time: number): Promise<void> {
    const now = Date.now();
    let alarm = this.scheduledAlarm;
    if (alarm === undefined || (alarm !== null && alarm <= now)) {
      alarm = await this.ctx.storage.getAlarm();
    }
    if (alarm !== null && !isStalePastAlarm(alarm, now) && time >= alarm) {
      this.scheduledAlarm = alarm;
      return;
    }
    try {
      await this.ctx.storage.setAlarm(time);
    } catch (error) {
      this.scheduledAlarm = undefined;
      throw error;
    }
    this.scheduledAlarm = time;
  }

  async #getStickyEntry(): Promise<StoredEntry | null> {
    if (this.stickyEntry === undefined) {
      this.stickyEntry = (await this.ctx.storage.get<StoredEntry>(STICKY_DECISION_KEY)) ?? null;
    }
    return this.stickyEntry;
  }

  #planStickyWrite(
    current: StoredEntry | null,
    value: StickyDecision,
    generation: number,
    now: number
  ): StickyWritePlan {
    const currentGeneration = current?.stickyGeneration ?? 0;
    if (generation < currentGeneration) return { kind: 'reject' };
    if (
      current &&
      isSameStickyValue(current.value, value) &&
      now - current.storedAt < STICKY_REFRESH_INTERVAL_MS
    ) {
      if (generation === currentGeneration) return { kind: 'noop' };
      // Persist the advanced generation so an older request settling later cannot overwrite it.
      return { kind: 'advance', entry: { ...current, stickyGeneration: generation } };
    }
    return { kind: 'write', entry: { value, storedAt: now, stickyGeneration: generation } };
  }

  async putStickyDecision(
    value: StickyDecision,
    generation: number,
    capability?: string
  ): Promise<void> {
    await assertDoCapability(
      this.env,
      'AutoRoutingDecisionCacheDO',
      'putStickyDecision',
      this.ctx,
      capability
    );
    const now = Date.now();
    const current = await this.#getStickyEntry();
    const plan = this.#planStickyWrite(current, value, generation, now);
    if (plan.kind === 'reject' || plan.kind === 'noop') return;
    try {
      await this.ctx.storage.put(STICKY_DECISION_KEY, plan.entry);
    } catch (error) {
      this.stickyEntry = undefined;
      throw error;
    }
    this.stickyEntry = plan.entry;
    if (plan.kind === 'write') await this.#scheduleAlarm(now + ENTRY_TTL_MS);
  }

  async putConversationState(
    classificationKey: string,
    classification: ClassifierOutput,
    sticky: StickyDecision | null,
    generation: number,
    usageOrCapability?: UsageRecordRequest | string,
    capability?: string
  ): Promise<boolean> {
    // Older Workers pass the capability string as the fifth argument; newer Workers pass the
    // usage payload there and the capability string last.
    const legacyCapability = typeof usageOrCapability === 'string' ? usageOrCapability : capability;
    const usageInput = typeof usageOrCapability === 'string' ? undefined : usageOrCapability;
    await assertDoCapability(
      this.env,
      'AutoRoutingDecisionCacheDO',
      'putConversationState',
      this.ctx,
      legacyCapability
    );
    const now = Date.now();
    const classificationEntry = { value: classification, storedAt: now } satisfies StoredEntry;
    const usage = usageInput === undefined ? undefined : UsageRecordRequestSchema.parse(usageInput);
    const usageKey = usage ? `${USAGE_PREFIX}${usage.core.id}` : null;
    let currentSticky: StoredEntry | null = null;
    let usageExists = false;
    const needsStickyRead = sticky !== null && this.stickyEntry === undefined;
    if (usageKey !== null && needsStickyRead) {
      const entries = await this.ctx.storage.get<StoredEntry>([STICKY_DECISION_KEY, usageKey]);
      currentSticky = entries.get(STICKY_DECISION_KEY) ?? null;
      this.stickyEntry = currentSticky;
      usageExists = Boolean(entries.get(usageKey));
    } else {
      if (needsStickyRead) {
        currentSticky = await this.#getStickyEntry();
      } else if (sticky !== null) {
        currentSticky = this.stickyEntry ?? null;
      }
      if (usageKey !== null) {
        usageExists = Boolean(await this.ctx.storage.get(usageKey));
      }
    }
    let stickyToWrite: StoredEntry | null = null;
    if (sticky !== null) {
      const plan = this.#planStickyWrite(currentSticky, sticky, generation, now);
      if (plan.kind === 'advance' || plan.kind === 'write') stickyToWrite = plan.entry;
    }
    const entries: Record<string, StoredEntry | UsageRetryEntry> = {
      [classificationKey]: classificationEntry,
      ...(stickyToWrite ? { [STICKY_DECISION_KEY]: stickyToWrite } : {}),
    };
    let usageEntry: UsageRetryEntry | null = null;
    if (usage && usageKey !== null && !usageExists) {
      usageEntry = {
        usage,
        attempts: 0,
        firstAttemptAt: now,
        nextAttemptAt: now + USAGE_WRITER_TIMEOUT_MS,
      };
      entries[usageKey] = storedRetryEntry(usageEntry);
    }
    try {
      await this.ctx.storage.put(entries);
    } catch (error) {
      this.stickyEntry = undefined;
      throw error;
    }
    if (stickyToWrite) this.stickyEntry = stickyToWrite;
    const ttlAlarm = now + ENTRY_TTL_MS;
    await this.#scheduleAlarm(usageEntry ? Math.min(ttlAlarm, usageEntry.nextAttemptAt) : ttlAlarm);
    if (usageEntry && usageKey !== null) this.#enqueueUsageDelivery(usageKey, usageEntry);
    return usageInput !== undefined;
  }

  async putEntry(key: string, value: StoredValue, capability?: string): Promise<void> {
    await assertDoCapability(
      this.env,
      'AutoRoutingDecisionCacheDO',
      'putEntry',
      this.ctx,
      capability
    );
    const storedAt = Date.now();
    const entry = { value, storedAt } satisfies StoredEntry;
    try {
      await this.ctx.storage.put(key, entry);
    } catch (error) {
      this.stickyEntry = undefined;
      throw error;
    }
    if (key === STICKY_DECISION_KEY) this.stickyEntry = entry;
    await this.#scheduleAlarm(storedAt + ENTRY_TTL_MS);
  }

  async alarm(): Promise<void> {
    // The runtime clears the firing alarm before invoking alarm(); cached state is stale.
    this.scheduledAlarm = undefined;
    this.stickyEntry = undefined;
    // One paginated list pass feeds both the expired sweep and the next alarm; a usage retry
    // that lands during the run reports its own next attempt instead of forcing a second scan.
    const now = Date.now();
    const expiredKeys: string[] = [];
    const dueUsage: Array<[string, UsageRetryEntry]> = [];
    let nextAlarm = Infinity;
    let canReclaim = true;
    let cursor: string | undefined;
    for (;;) {
      const page = await this.ctx.storage.list<StoredEntry | UsageRetryEntry>({
        ...(cursor === undefined ? {} : { startAfter: cursor }),
        limit: LIST_PAGE_SIZE,
      });
      let lastKey: string | undefined;
      for (const [key, entry] of page) {
        lastKey = key;
        if (key.startsWith(USAGE_PREFIX)) {
          canReclaim = false;
          const retry = UsageRetryEntrySchema.parse(entry);
          if (retry.nextAttemptAt <= now) dueUsage.push([key, retry]);
          else nextAlarm = Math.min(nextAlarm, retry.nextAttemptAt);
          continue;
        }
        if (!('storedAt' in entry)) {
          canReclaim = false;
          continue;
        }
        if (now - entry.storedAt >= ENTRY_TTL_MS) expiredKeys.push(key);
        else {
          canReclaim = false;
          nextAlarm = Math.min(nextAlarm, entry.storedAt + ENTRY_TTL_MS);
        }
      }
      if (page.size < LIST_PAGE_SIZE || lastKey === undefined || lastKey === cursor) break;
      cursor = lastKey;
    }
    if (dueUsage.length === 0 && canReclaim) {
      await this.ctx.storage.deleteAll();
      this.scheduledAlarm = undefined;
      this.stickyEntry = undefined;
      return;
    }
    await this.#deleteKeys(expiredKeys);
    for (let start = 0; start < dueUsage.length; start += USAGE_RETRY_CONCURRENCY) {
      const wave = dueUsage.slice(start, start + USAGE_RETRY_CONCURRENCY);
      const leaseUntil = Date.now() + USAGE_WRITER_TIMEOUT_MS;
      const leases: Record<string, UsageRetryEntry> = {};
      for (const [key, retry] of wave) {
        leases[key] = storedRetryEntry({ ...retry, nextAttemptAt: leaseUntil });
      }
      await this.#putUsageEntries(leases);
      const results = await Promise.all(wave.map(([key, retry]) => this.#deliverUsage(key, retry)));
      // External I/O may have raced with concurrent storage writes or alarm changes.
      this.scheduledAlarm = undefined;
      this.stickyEntry = undefined;
      const keysToDelete: string[] = [];
      const entriesToPut: Record<string, UsageRetryEntry> = {};
      for (const result of results) {
        if (result.kind === 'delete') keysToDelete.push(result.key);
        else {
          entriesToPut[result.key] = result.stored;
          nextAlarm = Math.min(nextAlarm, result.nextAttemptAt);
        }
      }
      await this.#deleteKeys(keysToDelete);
      await this.#putUsageEntries(entriesToPut);
    }
    if (!Number.isFinite(nextAlarm)) {
      // Usage deliveries awaited external I/O, so re-check for writes that landed meanwhile.
      if (dueUsage.length > 0) {
        const remaining = await this.ctx.storage.list({ limit: 1 });
        if (remaining.size === 0) {
          if ((await this.ctx.storage.getAlarm()) !== null) {
            await this.ctx.storage.deleteAlarm();
          }
          await this.ctx.storage.deleteAll();
          this.scheduledAlarm = undefined;
          this.stickyEntry = undefined;
        }
      }
      return;
    }
    // Usage deliveries await external I/O, so a concurrent write may have armed an earlier run
    // (including one that already became due while awaiting); never overwrite it.
    await this.#scheduleAlarm(nextAlarm);
  }
}

type DecisionCacheEnv = Pick<Env, 'AUTO_ROUTING_DECISION_CACHE'> & DoCapabilityEnv;

type CacheRpcMethod =
  | 'readConversationState'
  | 'recordClassifierUsage'
  | 'putStickyDecision'
  | 'putConversationState'
  | 'putEntry';

function cacheObject(env: DecisionCacheEnv, conversationKey: string, scope: DecisionScope) {
  const namespace = env.AUTO_ROUTING_DECISION_CACHE;
  const id = namespace.idFromName(decisionCacheObjectName(scope, conversationKey));
  return {
    stub: namespace.get(id),
    capability: (method: CacheRpcMethod) =>
      doCapability(env, 'AutoRoutingDecisionCacheDO', method, id),
  };
}

function entryKey(contentHash: string, classifierModel: string, scope: DecisionScope): string {
  return `${scope}:${classifierModel}:${contentHash}`;
}

export function getHotCachedClassification(
  exactHash: string,
  classifierModel: string,
  scope: DecisionScope = DEFAULT_AUTO_ROUTER
): ClassifierOutput | null {
  const key = entryKey(exactHash, classifierModel, scope);
  const entry = classificationHotCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.storedAt > ENTRY_TTL_MS) {
    classificationHotCache.delete(key);
    return null;
  }
  return entry.value;
}

const StickyDecisionSchema = BenchmarkPairSchema.extend({
  // Taxonomy route the model was decided on, for route-change telemetry.
  // Nullable/defaulted so entries written before the field existed parse.
  routeKey: z.string().min(1).nullish().default(null),
  // Exact catalog variant the model was decided with. Null for legacy
  // model-only sticky records and for candidates without a variant.
  variant: z.string().min(1).nullish().default(null),
});
export type StickyDecision = z.infer<typeof StickyDecisionSchema>;

export type ConversationState = {
  classification: ClassifierOutput | null;
  sticky: StickyDecision | null;
};

export async function readConversationState(
  env: DecisionCacheEnv,
  conversationKey: string,
  exactHash: string,
  classifierModel: string,
  scope: DecisionScope = DEFAULT_AUTO_ROUTER
): Promise<ConversationState> {
  try {
    const key = entryKey(exactHash, classifierModel, scope);
    const { stub, capability } = cacheObject(env, conversationKey, scope);
    const state = await stub.readConversationState(
      key,
      ...(await capability('readConversationState'))
    );
    let classification = getHotCachedClassification(exactHash, classifierModel, scope);
    if (!classification) {
      const parsed = ClassifierOutputSchema.safeParse(state.classification?.value);
      if (parsed.success && state.classification) {
        classification = parsed.data;
        cacheClassification(key, classification, state.classification.storedAt);
      }
    }
    const sticky = StickyDecisionSchema.safeParse(state.sticky);
    return {
      classification,
      sticky: sticky.success ? sticky.data : null,
    };
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'auto_routing_decision_cache_read_failed',
        operation: 'readConversationState',
        ...formatError(error),
      })
    );
    return { classification: null, sticky: null };
  }
}

export async function putStickyDecision(
  env: DecisionCacheEnv,
  conversationKey: string,
  model: string,
  variant: string | null,
  routeKey: string,
  generation: number,
  scope: DecisionScope = DEFAULT_AUTO_ROUTER
): Promise<void> {
  try {
    const { stub, capability } = cacheObject(env, conversationKey, scope);
    await stub.putStickyDecision(
      { model, variant, routeKey } satisfies StickyDecision,
      generation,
      ...(await capability('putStickyDecision'))
    );
  } catch (error) {
    // Sticky writes are best effort and must not fail the decision.
    console.warn(
      JSON.stringify({
        event: 'auto_routing_decision_cache_write_failed',
        operation: 'putStickyDecision',
        ...formatError(error),
      })
    );
  }
}

export async function putConversationState(
  env: DecisionCacheEnv,
  conversationKey: string,
  contentHash: string,
  classifierModel: string,
  classification: ClassifierOutput,
  sticky: StickyDecision | null,
  generation: number,
  scope: DecisionScope = DEFAULT_AUTO_ROUTER,
  usage?: ClassifierUsageWire
): Promise<void> {
  const key = entryKey(contentHash, classifierModel, scope);
  const storedAt = Date.now();
  const { stub, capability } = cacheObject(env, conversationKey, scope);
  try {
    const result = usage
      ? await stub.putConversationState(
          key,
          classification,
          sticky,
          generation,
          usage,
          ...(await capability('putConversationState'))
        )
      : await stub.putConversationState(
          key,
          classification,
          sticky,
          generation,
          ...(await capability('putConversationState'))
        );
    cacheClassification(key, classification, storedAt);
    if (usage && result !== true) {
      // A rolling-deploy DO ignored the trailing usage payload; deliver it separately.
      try {
        await stub.recordClassifierUsage(usage, ...(await capability('recordClassifierUsage')));
      } catch (error) {
        console.warn(
          JSON.stringify({
            event: 'auto_routing_decision_cache_write_failed',
            operation: 'recordClassifierUsage',
            ...formatError(error),
          })
        );
      }
    }
    return;
  } catch (error) {
    // Rolling deploys can still run a DO class without this batched RPC; fall back to
    // the retained writes instead of dropping the cache update.
    console.warn(
      JSON.stringify({
        event: 'auto_routing_decision_cache_write_failed',
        operation: 'putConversationState',
        ...formatError(error),
      })
    );
  }
  try {
    const [entryCapability, stickyCapability] = await Promise.all([
      capability('putEntry'),
      capability('putStickyDecision'),
    ]);
    const usageCapability = usage ? await capability('recordClassifierUsage') : undefined;
    const operations = [
      'putEntry',
      ...(sticky === null ? [] : ['putStickyDecision']),
      ...(usage ? ['recordClassifierUsage'] : []),
    ];
    const results = await Promise.allSettled([
      stub.putEntry(key, classification, ...entryCapability),
      ...(sticky === null ? [] : [stub.putStickyDecision(sticky, generation, ...stickyCapability)]),
      ...(usage && usageCapability ? [stub.recordClassifierUsage(usage, ...usageCapability)] : []),
    ]);
    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        console.warn(
          JSON.stringify({
            event: 'auto_routing_decision_cache_write_failed',
            operation: operations[index],
            ...formatError(result.reason),
          })
        );
      }
    });
    const [classificationResult] = results;
    if (classificationResult?.status === 'fulfilled') {
      cacheClassification(key, classification, storedAt);
    }
  } catch (error) {
    // Cache writes are best effort and must not fail the decision.
    console.warn(
      JSON.stringify({
        event: 'auto_routing_decision_cache_write_failed',
        operation: 'putConversationState',
        ...formatError(error),
      })
    );
  }
}

export async function putCachedClassification(
  env: DecisionCacheEnv,
  conversationKey: string,
  contentHash: string,
  classifierModel: string,
  classification: ClassifierOutput,
  scope: DecisionScope = DEFAULT_AUTO_ROUTER
): Promise<void> {
  try {
    const key = entryKey(contentHash, classifierModel, scope);
    const storedAt = Date.now();
    const { stub, capability } = cacheObject(env, conversationKey, scope);
    await stub.putEntry(key, classification, ...(await capability('putEntry')));
    cacheClassification(key, classification, storedAt);
  } catch (error) {
    // Cache writes are best effort and must not fail the decision.
    console.warn(
      JSON.stringify({
        event: 'auto_routing_decision_cache_write_failed',
        operation: 'putEntry',
        ...formatError(error),
      })
    );
  }
}

// Manual labels reuse the bounded hot cache only. They never read or update sticky state.
export function putHotCachedClassification(
  hash: string,
  model: string,
  value: ClassifierOutput
): void {
  cacheClassification(entryKey(hash, model, DEFAULT_AUTO_ROUTER), value, Date.now());
}
