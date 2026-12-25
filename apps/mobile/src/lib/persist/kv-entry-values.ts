import { asc, eq } from 'drizzle-orm';
import { type KVValuePair, openDatabase, validateScope } from './encrypted-kv';
import { kv } from './schema';

/**
 * Lists one scope's entries with their values, oldest-first (by `updated_at`) —
 * the full-row read for callers that hydrate a scope from both its keys and
 * stored values, such as session-attention persistence.
 */
export async function listEntryValues(scope: string): Promise<KVValuePair[]> {
  validateScope(scope);
  const db = await openDatabase();
  return db
    .select({ k: kv.k, v: kv.v, updatedAt: kv.updatedAt })
    .from(kv)
    .where(eq(kv.scope, scope))
    .orderBy(asc(kv.updatedAt))
    .all();
}
