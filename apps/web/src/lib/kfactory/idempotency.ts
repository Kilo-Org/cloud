import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { KFactoryDatabase, KFactoryTransaction } from './database';
import { idempotencyRecords } from './schema';

export const kfactoryIdempotencyKeySchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[\x21-\x7E]+$/);

const kfactoryIdempotencyScopeSchema = z.string().min(1).max(200);

export type KFactoryIdempotentWriteResult<T> =
  | { status: 'applied'; response: T }
  | { status: 'replayed'; response: T }
  | { status: 'conflict' };

export type KFactoryIdempotentPreflightResult<T> =
  | { status: 'absent' }
  | { status: 'replayed'; response: T }
  | { status: 'conflict' };

function parseKFactoryIdempotencyActor(ownerId: string, actorValue?: string) {
  if (actorValue === undefined) {
    if (ownerId.startsWith('org:')) {
      throw new Error('KFactory organization writes require an actor user id');
    }
    return ownerId;
  }
  if (typeof actorValue !== 'string' || actorValue.length === 0) {
    throw new Error('KFactory idempotency actor is invalid');
  }
  return actorValue;
}

export function kfactoryStoredIdempotencyScope(scope: string, actorId: string): string {
  const actorSuffix = createHash('sha256').update(actorId).digest('hex').slice(0, 32);
  return `${scope}:${actorSuffix}`;
}

function parseKFactoryIdempotentIdentity(keyValue: string, scopeValue: string) {
  const key = kfactoryIdempotencyKeySchema.safeParse(keyValue);
  if (!key.success) throw new Error('KFactory idempotency key is invalid');
  const scope = kfactoryIdempotencyScopeSchema.safeParse(scopeValue);
  if (!scope.success) throw new Error('KFactory idempotency scope is invalid');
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

export function hashKFactoryRequest(payload: unknown): string {
  const serialized = JSON.stringify(sortJsonValue(payload));
  return createHash('sha256')
    .update(serialized ?? 'null')
    .digest('hex');
}

export async function checkKFactoryIdempotentWrite<T>(input: {
  db: KFactoryDatabase;
  ownerId: string;
  actorId?: string;
  scope: string;
  key: string;
  request: unknown;
  storedResponseSchema: z.ZodType<T>;
}): Promise<KFactoryIdempotentPreflightResult<T>> {
  const { key, scope } = parseKFactoryIdempotentIdentity(input.key, input.scope);
  const actorId = parseKFactoryIdempotencyActor(input.ownerId, input.actorId);
  const storedScope = kfactoryStoredIdempotencyScope(scope, actorId);
  const requestHash = hashKFactoryRequest(input.request);
  const [existing] = await input.db
    .select({
      requestHash: idempotencyRecords.requestHash,
      response: idempotencyRecords.response,
    })
    .from(idempotencyRecords)
    .where(
      and(
        eq(idempotencyRecords.ownerId, input.ownerId),
        eq(idempotencyRecords.actorId, actorId),
        eq(idempotencyRecords.scope, storedScope),
        eq(idempotencyRecords.key, key)
      )
    )
    .limit(1);
  if (!existing) return { status: 'absent' };
  if (existing.requestHash !== requestHash) return { status: 'conflict' };
  return { status: 'replayed', response: input.storedResponseSchema.parse(existing.response) };
}

export async function runKFactoryIdempotentWrite<T>(input: {
  db: KFactoryDatabase;
  ownerId: string;
  actorId?: string;
  scope: string;
  key: string;
  request: unknown;
  responseSchema: z.ZodType<T>;
  storedResponseSchema: z.ZodType<T>;
  write: (tx: KFactoryTransaction) => Promise<T>;
}): Promise<KFactoryIdempotentWriteResult<T>> {
  const { key, scope } = parseKFactoryIdempotentIdentity(input.key, input.scope);
  const actorId = parseKFactoryIdempotencyActor(input.ownerId, input.actorId);
  const storedScope = kfactoryStoredIdempotencyScope(scope, actorId);
  const requestHash = hashKFactoryRequest(input.request);
  const recordKey = {
    ownerId: input.ownerId,
    actorId,
    scope: storedScope,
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
            eq(idempotencyRecords.actorId, recordKey.actorId),
            eq(idempotencyRecords.scope, recordKey.scope),
            eq(idempotencyRecords.key, recordKey.key)
          )
        )
        .returning({ key: idempotencyRecords.key });
      if (updated.length !== 1) throw new Error('KFactory idempotency record is unavailable');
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
          eq(idempotencyRecords.actorId, recordKey.actorId),
          eq(idempotencyRecords.scope, recordKey.scope),
          eq(idempotencyRecords.key, recordKey.key)
        )
      )
      .limit(1);
    if (!existing) throw new Error('KFactory idempotency record is unavailable');
    if (existing.requestHash !== requestHash) return { status: 'conflict' };
    return { status: 'replayed', response: input.storedResponseSchema.parse(existing.response) };
  });
}
