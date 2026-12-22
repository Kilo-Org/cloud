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

export type FactoryIdempotentPreflightResult<T> =
  | { status: 'absent' }
  | { status: 'replayed'; response: T }
  | { status: 'conflict' };

function parseFactoryIdempotentIdentity(keyValue: string, scopeValue: string) {
  const key = factoryIdempotencyKeySchema.safeParse(keyValue);
  if (!key.success) throw new Error('Factory idempotency key is invalid');
  const scope = factoryIdempotencyScopeSchema.safeParse(scopeValue);
  if (!scope.success) throw new Error('Factory idempotency scope is invalid');
  return { key: key.data, scope: scope.data };
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, item]) => [key, sortJsonValue(item)])
    );
  }
  return value;
}

export function hashFactoryRequest(payload: unknown): string {
  const serialized = JSON.stringify(sortJsonValue(payload));
  return createHash('sha256')
    .update(serialized ?? 'null')
    .digest('hex');
}

export async function checkFactoryIdempotentWrite<T>(input: {
  db: FactoryDatabase;
  ownerId: string;
  scope: string;
  key: string;
  request: unknown;
  storedResponseSchema: z.ZodType<T>;
}): Promise<FactoryIdempotentPreflightResult<T>> {
  const { key, scope } = parseFactoryIdempotentIdentity(input.key, input.scope);
  const requestHash = hashFactoryRequest(input.request);
  const [existing] = await input.db
    .select({
      requestHash: idempotencyRecords.requestHash,
      response: idempotencyRecords.response,
    })
    .from(idempotencyRecords)
    .where(
      and(
        eq(idempotencyRecords.ownerId, input.ownerId),
        eq(idempotencyRecords.scope, scope),
        eq(idempotencyRecords.key, key)
      )
    )
    .limit(1);
  if (!existing) return { status: 'absent' };
  if (existing.requestHash !== requestHash) return { status: 'conflict' };
  return { status: 'replayed', response: input.storedResponseSchema.parse(existing.response) };
}

export async function runFactoryIdempotentWrite<T>(input: {
  db: FactoryDatabase;
  ownerId: string;
  scope: string;
  key: string;
  request: unknown;
  responseSchema: z.ZodType<T>;
  storedResponseSchema: z.ZodType<T>;
  write: (tx: FactoryTransaction) => Promise<T>;
}): Promise<FactoryIdempotentWriteResult<T>> {
  const { key, scope } = parseFactoryIdempotentIdentity(input.key, input.scope);
  const requestHash = hashFactoryRequest(input.request);
  const recordKey = {
    ownerId: input.ownerId,
    scope,
    key,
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
    return { status: 'replayed', response: input.storedResponseSchema.parse(existing.response) };
  });
}
