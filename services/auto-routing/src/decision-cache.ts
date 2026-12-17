import {
  BenchmarkPairSchema,
  ClassifierOutputSchema,
  DEFAULT_AUTO_ROUTER,
  type AutoRouter,
  type ClassifierOutput,
} from '@kilocode/auto-routing-contracts';
import {
  UsageRecordRequestSchema,
  toUsageRecordWireBody,
  type UsageRecordRequest,
} from '@kilocode/usage-contracts';
import { USAGE_WRITER_TIMEOUT_MS } from '@kilocode/worker-utils/usage-writer-client';
import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import * as z from 'zod';
import { writeClassifierUsage } from './classifier-usage';

const CLASSIFICATION_HOT_CACHE_LIMIT = 5000;
const ENTRY_TTL_MS = 30 * 60 * 1000;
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
// Cloudflare caps storage.delete() at 128 keys per call.
const DELETE_BATCH_SIZE = 128;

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

export class AutoRoutingDecisionCacheDO extends DurableObject<Env> {
  static {
    /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
    // Pure read: one storage.get batch, and the TTL filter rewrites only the returned Map.
    retryable(this.prototype.readConversationState);
    /* oxlint-enable typescript/unbound-method */
  }

  async readConversationState(classificationKey: string): Promise<StoredConversationState> {
    const entries = await this.ctx.storage.get<StoredEntry>([
      classificationKey,
      STICKY_DECISION_KEY,
    ]);
    const now = Date.now();
    for (const [key, entry] of entries) {
      if (now - entry.storedAt >= ENTRY_TTL_MS) entries.delete(key);
    }
    return {
      classification: entries.get(classificationKey) ?? null,
      sticky: entries.get(STICKY_DECISION_KEY)?.value ?? null,
    };
  }

  async recordClassifierUsage(input: UsageRecordRequest): Promise<void> {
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
    await this.scheduleAlarm(entry.nextAttemptAt);
    await this.attemptUsage(key, entry);
  }

  /** Returns the next retry time it stored, or null once the entry is gone. */
  private async attemptUsage(key: string, entry: UsageRetryEntry): Promise<number | null> {
    const outcome = await writeClassifierUsage(this.env, entry.usage, this.ctx);
    if (outcome.kind !== 'unavailable') {
      await this.ctx.storage.delete(key);
      return null;
    }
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
      await this.ctx.storage.delete(key);
      return null;
    }
    const nextAttemptAt = Math.min(
      now + Math.min(USAGE_RETRY_BASE_MS * 2 ** Math.min(attempts - 1, 20), USAGE_RETRY_MAX_MS),
      entry.firstAttemptAt + USAGE_RETRY_RETENTION_MS
    );
    await this.ctx.storage.put(key, storedRetryEntry({ ...entry, attempts, nextAttemptAt }));
    await this.scheduleAlarm(nextAttemptAt);
    return nextAttemptAt;
  }

  private async scheduleAlarm(time: number): Promise<void> {
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || time < alarm) {
      await this.ctx.storage.setAlarm(time);
    }
  }

  async putStickyDecision(value: StickyDecision, generation: number): Promise<void> {
    const current = await this.ctx.storage.get<StoredEntry>(STICKY_DECISION_KEY);
    if (generation < (current?.stickyGeneration ?? 0)) return;
    await this.ctx.storage.put(STICKY_DECISION_KEY, {
      value,
      storedAt: Date.now(),
      stickyGeneration: generation,
    } satisfies StoredEntry);
    await this.scheduleAlarm(Date.now() + ENTRY_TTL_MS);
  }

  async putEntry(key: string, value: StoredValue): Promise<void> {
    await this.ctx.storage.put(key, { value, storedAt: Date.now() } satisfies StoredEntry);
    await this.scheduleAlarm(Date.now() + ENTRY_TTL_MS);
  }

  async alarm(): Promise<void> {
    // One list pass feeds both the expired sweep and the next alarm; a usage retry that lands
    // during the run reports its own next attempt instead of forcing a second scan.
    const entries = await this.ctx.storage.list<StoredEntry | UsageRetryEntry>();
    const now = Date.now();
    const expiredKeys: string[] = [];
    const dueUsage: Array<[string, UsageRetryEntry]> = [];
    let nextAlarm = Infinity;
    let canReclaim = true;
    for (const [key, entry] of entries) {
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
    if (dueUsage.length === 0 && canReclaim) {
      await this.ctx.storage.deleteAll();
      return;
    }
    for (let start = 0; start < expiredKeys.length; start += DELETE_BATCH_SIZE) {
      await this.ctx.storage.delete(expiredKeys.slice(start, start + DELETE_BATCH_SIZE));
    }
    for (const [key, retry] of dueUsage) {
      await this.ctx.storage.put(
        key,
        storedRetryEntry({ ...retry, nextAttemptAt: now + USAGE_WRITER_TIMEOUT_MS })
      );
      const nextAttemptAt = await this.attemptUsage(key, retry);
      if (nextAttemptAt !== null) nextAlarm = Math.min(nextAlarm, nextAttemptAt);
    }
    if (!Number.isFinite(nextAlarm)) {
      // attemptUsage() awaited external I/O, so re-check for writes that landed meanwhile.
      if (dueUsage.length > 0) {
        const remaining = await this.ctx.storage.list({ limit: 1 });
        if (remaining.size === 0) {
          if ((await this.ctx.storage.getAlarm()) !== null) {
            await this.ctx.storage.deleteAlarm();
          }
          await this.ctx.storage.deleteAll();
        }
      }
      return;
    }
    // attemptUsage() awaits external I/O, so a concurrent write may have armed an earlier run
    // (including one that already became due while awaiting); never overwrite it.
    await this.scheduleAlarm(nextAlarm);
  }
}

type DecisionCacheEnv = Pick<Env, 'AUTO_ROUTING_DECISION_CACHE'>;

// A platform router name, or the custom router scope from customRouterDecisionScope.
export type DecisionScope = AutoRouter | `custom:${string}`;

export function customRouterDecisionScope(routerId: string): DecisionScope {
  return `custom:${routerId}`;
}

function cacheStub(env: DecisionCacheEnv, conversationKey: string, scope: DecisionScope) {
  const namespace = env.AUTO_ROUTING_DECISION_CACHE;
  return namespace.get(namespace.idFromName(`${scope}:${conversationKey}`));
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
    const state = await cacheStub(env, conversationKey, scope).readConversationState(key);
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
  } catch {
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
    await cacheStub(env, conversationKey, scope).putStickyDecision(
      { model, variant, routeKey } satisfies StickyDecision,
      generation
    );
  } catch {
    // Sticky writes are best effort and must not fail the decision.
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
    await cacheStub(env, conversationKey, scope).putEntry(key, classification);
    cacheClassification(key, classification, storedAt);
  } catch {
    // Cache writes are best effort and must not fail the decision.
  }
}
