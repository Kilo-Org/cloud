import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { FactoryDatabase, FactoryTransaction } from './database';
import { idempotencyRecords } from './schema';

export const factoryIdempotencyKeySchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[\x21-\x7E]+$/);

const factoryIdempotencyScopeSchema = z.string().min(1).max(200);

export type FactoryIdempotentWriteResult<T> =
  | { status: 'applied'; response: T }
  | { status: 'replayed'; response: T }
  | { status: 'conflict' };

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue);
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    const entries = Object.entries(value).sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0
    );
    for (const [key, item] of entries) {
      if (item !== undefined) sorted[key] = sortJsonValue(item);
    }
    return sorted;
  }
  return value;
}

export function hashFactoryRequest(payload: unknown): string {
  const serialized = JSON.stringify(sortJsonValue(payload));
  return createHash('sha256')
    .update(serialized ?? 'null')
    .digest('hex');
}

export async function runFactoryIdempotentWrite<T>(input: {
  db: FactoryDatabase;
  ownerId: string;
  scope: string;
  key: string;
  request: unknown;
  responseSchema: z.ZodType<T>;
  write: (tx: FactoryTransaction) => Promise<T>;
}): Promise<FactoryIdempotentWriteResult<T>> {
  const key = factoryIdempotencyKeySchema.safeParse(input.key);
  if (!key.success) throw new Error('Factory idempotency key is invalid');
  const scope = factoryIdempotencyScopeSchema.safeParse(input.scope);
  if (!scope.success) throw new Error('Factory idempotency scope is invalid');
  const requestHash = hashFactoryRequest(input.request);
  const recordKey = {
    ownerId: input.ownerId,
    scope: scope.data,
    key: key.data,
  };

  return input.db.transaction(async tx => {
    const reserved = await tx
      .insert(idempotencyRecords)
      .values({ ...recordKey, requestHash, response: null })
      .onConflictDoNothing()
      .returning({ key: idempotencyRecords.key });

    if (reserved.length === 1) {
      const response = input.responseSchema.parse(await input.write(tx));
      const updated = await tx
        .update(idempotencyRecords)
        .set({ response })
        .where(
          and(
            eq(idempotencyRecords.ownerId, recordKey.ownerId),
            eq(idempotencyRecords.scope, recordKey.scope),
            eq(idempotencyRecords.key, recordKey.key)
          )
        )
        .returning({ key: idempotencyRecords.key });
      if (updated.length !== 1) throw new Error('Factory idempotency record is unavailable');
      return { status: 'applied', response };
    }

    const [existing] = await tx
      .select({
        requestHash: idempotencyRecords.requestHash,
        response: idempotencyRecords.response,
      })
      .from(idempotencyRecords)
      .where(
        and(
          eq(idempotencyRecords.ownerId, recordKey.ownerId),
          eq(idempotencyRecords.scope, recordKey.scope),
          eq(idempotencyRecords.key, recordKey.key)
        )
      )
      .limit(1);
    if (!existing) throw new Error('Factory idempotency record is unavailable');
    if (existing.requestHash !== requestHash) return { status: 'conflict' };
    return { status: 'replayed', response: input.responseSchema.parse(existing.response) };
  });
}
