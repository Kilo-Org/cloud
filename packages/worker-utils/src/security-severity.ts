import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import {
  isSecuritySeverity,
  SECURITY_SEVERITIES,
  SecuritySeverity,
  SecuritySeveritySchema,
} from '@kilocode/app-shared/security-agent';

export { SECURITY_SEVERITIES, SecuritySeveritySchema, isSecuritySeverity };

export type SecuritySeverityRank = 0 | 1 | 2 | 3;

export const LOWEST_SECURITY_SEVERITY_RANK: SecuritySeverityRank = 3;

export const SECURITY_SEVERITY_RANKS = {
  [SecuritySeverity.CRITICAL]: 0,
  [SecuritySeverity.HIGH]: 1,
  [SecuritySeverity.MEDIUM]: 2,
  [SecuritySeverity.LOW]: LOWEST_SECURITY_SEVERITY_RANK,
} as const satisfies Record<SecuritySeverity, SecuritySeverityRank>;

export function getSecuritySeverityRank(severity: string | null): SecuritySeverityRank | null {
  if (!severity || !isSecuritySeverity(severity)) return null;
  return SECURITY_SEVERITY_RANKS[severity];
}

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

export type SecuritySeverityThreshold = SecuritySeverity | 'all';

export function getSecuritySeverityThresholdRank(
  threshold: SecuritySeverityThreshold
): SecuritySeverityRank {
  return threshold === 'all' ? LOWEST_SECURITY_SEVERITY_RANK : SECURITY_SEVERITY_RANKS[threshold];
}
