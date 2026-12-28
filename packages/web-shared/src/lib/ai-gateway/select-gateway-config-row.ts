import { ai_gateway_config } from '@kilocode/db/schema';
import { eq, type GetColumnData } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import type { db, DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';

export type GatewayConfigRowDb = Pick<typeof db | DrizzleTransaction, 'select'>;

/**
 * The shared read for single-column readers of the `ai_gateway_config` singleton row, so they share
 * one selection, primary-key match and `limit(1)` instead of duplicating it.
 *
 * Divergent readers still query the row directly: some omit `limit(1)` or join another table, and
 * `providers/ai-gateway-config-row.ts` returns hand-typed per-column values.
 *
 * Two absences reach the caller, and a reader decides what each one means. An absent row returns
 * `undefined`. A stored NULL in a nullable column returns `null`, which is why the result is
 * `GetColumnData<TColumn> | undefined`: that type keeps `null` for a nullable column and drops it
 * for a NOT NULL one, so `config` cannot be confused with an unset value.
 *
 * `providers/ai-gateway-config-row.ts` stays separate on purpose: it deliberately omits the
 * `limit(1)` and returns hand-typed per-column values for its own readers.
 */
export async function selectGatewayConfigRow<TColumn extends PgColumn>(
  fromDb: GatewayConfigRowDb,
  column: TColumn
): Promise<GetColumnData<TColumn> | undefined> {
  const [row] = await fromDb
    .select({ value: column })
    .from(ai_gateway_config)
    .where(eq(ai_gateway_config.id, 1))
    .limit(1);
  return row?.value;
}
