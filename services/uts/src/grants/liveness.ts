import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

/**
 * A first-party refresh grant and its device session are both live: each row is active and the
 * grant's idle and absolute deadlines have not passed. Account state stays separate so callers
 * can distinguish a prepared-hold mask from a dead grant.
 */
export function firstPartyGrantLiveSql(c: {
  grantStatus: SQLWrapper;
  grantExpiresAt: SQLWrapper;
  grantIdleExpiresAt: SQLWrapper;
  deviceSessionStatus: SQLWrapper;
}): SQL<boolean> {
  return sql<boolean>`(${c.grantStatus} = 'active' AND ${c.deviceSessionStatus} = 'active' AND ${c.grantExpiresAt} > now() AND ${c.grantIdleExpiresAt} > now())`;
}
