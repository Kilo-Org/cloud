import { z } from 'zod';
import {
  billingActorSchema,
  billingEpochMsSchema,
  billingSeqSchema,
  billingSubjectSchema,
  billingUsageSinceLastSchema,
  stopDetailsSchema,
  usageContextFingerprint,
  usageContextSchema,
  type UsageContext,
} from './contracts';

const BILLING_CONTEXT_STORAGE_KEY = 'container-usage:billing-context:v1';

const persistedBillingSubjectSchema = billingSubjectSchema.loose();
const persistedBillingActorSchema = billingActorSchema.loose();

export const billingPendingHeartbeatSchema = z
  .object({
    seq: billingSeqSchema,
    usageSinceLast: billingUsageSinceLastSchema,
    measuredAtMs: billingEpochMsSchema,
  })
  .loose();

export const billingPendingStopSchema = stopDetailsSchema
  .extend({
    seq: billingSeqSchema,
    usageSinceLast: billingUsageSinceLastSchema,
    measuredAtMs: billingEpochMsSchema,
  })
  .loose();

export const billingContextSchema = usageContextSchema
  .safeExtend({
    subject: persistedBillingSubjectSchema,
    actor: persistedBillingActorSchema,
    onBehalfOf: persistedBillingSubjectSchema.optional(),
    startEpochMs: billingEpochMsSchema,
    generation: z.uuid(),
    measurementStarted: z.boolean(),
    nextSeq: billingSeqSchema.default(1),
    usageMeasuredAtMs: billingEpochMsSchema,
    stoppedObservedAtMs: billingEpochMsSchema.optional(),
    pendingHeartbeat: billingPendingHeartbeatSchema.optional(),
    pendingStop: billingPendingStopSchema.optional(),
  })
  .loose();
export type BillingContext = z.infer<typeof billingContextSchema>;
export type SetBillingContextInput = UsageContext & { startEpochMs: number };

export type BillingContextStorage = {
  get: <T = unknown>(key: string) => Promise<T | undefined>;
  put: (key: string, value: unknown) => Promise<void>;
  delete: (key: string) => Promise<boolean>;
};

export async function setBillingContext(
  storage: BillingContextStorage,
  input: SetBillingContextInput
): Promise<BillingContext> {
  const { startEpochMs, ...candidateContext } = input;
  const usageContext = usageContextSchema.parse(candidateContext);
  const existing = await getBillingContext(storage);
  if (
    existing &&
    existing.service === usageContext.service &&
    existing.instanceId === usageContext.instanceId &&
    existing.startEpochMs === startEpochMs
  ) {
    const [existingFingerprint, candidateFingerprint] = await Promise.all([
      usageContextFingerprint(usageContextFromBillingContext(existing)),
      usageContextFingerprint(usageContext),
    ]);
    if (existingFingerprint !== candidateFingerprint) {
      throw new Error('Billing context cannot change within an active interval');
    }
    return existing;
  }

  const context = billingContextSchema.parse({
    ...usageContext,
    startEpochMs,
    generation: crypto.randomUUID(),
    measurementStarted: false,
    nextSeq: 1,
    usageMeasuredAtMs: Date.now(),
    stoppedObservedAtMs: undefined,
    pendingHeartbeat: undefined,
    pendingStop: undefined,
  });
  await storage.put(BILLING_CONTEXT_STORAGE_KEY, context);
  return context;
}

export async function getBillingContext(
  storage: BillingContextStorage
): Promise<BillingContext | undefined> {
  const stored = await storage.get(BILLING_CONTEXT_STORAGE_KEY);
  if (stored === undefined) return undefined;
  return billingContextSchema.parse(stored);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function additiveTopLevelFields(record: unknown): Record<string, unknown> {
  if (!isRecord(record)) return {};
  const knownKeys = billingContextSchema.shape;
  return Object.fromEntries(Object.entries(record).filter(([key]) => !(key in knownKeys)));
}

export async function updateBillingContext(
  storage: BillingContextStorage,
  context: BillingContext
): Promise<void> {
  const parsed = billingContextSchema.parse(context);
  const stored = await storage.get(BILLING_CONTEXT_STORAGE_KEY);
  let next: BillingContext = parsed;
  if (stored !== undefined) {
    const existing = billingContextSchema.safeParse(stored);
    if (existing.success && existing.data.generation === parsed.generation) {
      next = {
        ...additiveTopLevelFields(stored),
        ...parsed,
      };
    }
  }
  await storage.put(BILLING_CONTEXT_STORAGE_KEY, next);
}

export async function writeBillingContext(
  storage: BillingContextStorage,
  context: BillingContext
): Promise<void> {
  await storage.put(BILLING_CONTEXT_STORAGE_KEY, context);
}

export async function clearBillingContext(storage: BillingContextStorage): Promise<void> {
  await storage.delete(BILLING_CONTEXT_STORAGE_KEY);
}

export function isSameBillingGeneration(left: BillingContext, right: BillingContext): boolean {
  return left.generation === right.generation;
}

export function usageContextFromBillingContext(context: BillingContext): UsageContext {
  return usageContextSchema.parse({
    service: context.service,
    instanceId: context.instanceId,
    sku: context.sku,
    subject: { type: context.subject.type, id: context.subject.id },
    actor: { type: context.actor.type, id: context.actor.id },
    onBehalfOf: context.onBehalfOf
      ? { type: context.onBehalfOf.type, id: context.onBehalfOf.id }
      : undefined,
    sessionId: context.sessionId,
    workspaceId: context.workspaceId,
    metadata: context.metadata,
  });
}
