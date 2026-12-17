import { like, sql, type Column } from 'drizzle-orm';
import {
  GONE_OR_DELETING_BLOCK_REASON_PREFIXES,
  RETIRED_INTERNAL_BOT_BLOCK_REASON_PREFIX,
} from './user-soft-delete-reasons';

// Server path: this module imports drizzle-orm. Browser code must import
// `@kilocode/db/user-soft-delete-reasons` instead.
export * from './user-soft-delete-reasons';

function sqlStringLiteral(value: string) {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * The SQL form of `isGoneOrDeletingBlockedReason`: one literal prefix match per entry
 * of the shared prefix list, so both predicates always cover the same set. The LIKE
 * patterns are emitted as SQL literals rather than bind parameters so PostgreSQL can
 * prove partial-index predicate implication under both custom and generic plans.
 */
export function goneOrDeletingBlockedReasonSql(column: Column) {
  return sql`(${sql.join(
    GONE_OR_DELETING_BLOCK_REASON_PREFIXES.map(
      prefix => sql`${column} LIKE ${sql.raw(sqlStringLiteral(`${prefix}%`))}`
    ),
    sql` OR `
  )})`;
}

/** SQL form of `isRetiredInternalBotBlockedReason`. */
export function retiredInternalBotBlockedReasonSql(column: Column) {
  return like(column, `${RETIRED_INTERNAL_BOT_BLOCK_REASON_PREFIX}%`);
}
