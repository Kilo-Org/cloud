import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { LOWEST_SECURITY_SEVERITY_RANK, SECURITY_SEVERITY_RANKS } from './security-severity';

/**
 * SQL counterpart of `getSecuritySeverityRank`. Ranks are generated from
 * `SECURITY_SEVERITY_RANKS` so SQL selection, ordering, and TS eligibility
 * cannot drift. `fallbackRank` defaults above the lowest severity so unknown
 * severities are ineligible for notification minimums.
 */
export function getSecuritySeverityRankSql(
  severity: SQLWrapper,
  options: { fallbackRank?: number; reversed?: boolean } = {}
): SQL {
  const fallbackRank = options.fallbackRank ?? LOWEST_SECURITY_SEVERITY_RANK + 1;
  const branches = Object.entries(SECURITY_SEVERITY_RANKS).map(([value, rank]) => {
    const renderedRank = options.reversed ? LOWEST_SECURITY_SEVERITY_RANK + 1 - rank : rank;
    return sql`WHEN ${severity} = ${sql`${value}`.inlineParams()} THEN ${sql`${renderedRank}`.inlineParams()}`;
  });
  return sql`CASE ${sql.join(branches, sql` `)} ELSE ${sql`${fallbackRank}`.inlineParams()} END`;
}
