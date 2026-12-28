import { ORGANIZATION_SEAT_EXEMPT_ROLES } from '@kilocode/app-shared/organizations';
import { notInArray, type SQL, type SQLWrapper } from 'drizzle-orm';

/**
 * SQL predicate matching roles that consume an organization seat, derived from
 * the canonical seat-exempt role list. Works for typed Drizzle columns and
 * aliased raw SQL column expressions.
 */
export function isSeatConsumingRoleSql(roleColumn: SQLWrapper): SQL {
  return notInArray<SQL>(roleColumn as SQL, [...ORGANIZATION_SEAT_EXEMPT_ROLES]);
}
