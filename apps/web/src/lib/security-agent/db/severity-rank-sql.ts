import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import {
  LOWEST_SECURITY_SEVERITY_RANK,
  SECURITY_SEVERITY_RANKS,
} from '@kilocode/worker-utils/security-severity';

// Severities outside the canonical vocabulary sort after the lowest severity.
const UNKNOWN_SECURITY_SEVERITY_RANK = LOWEST_SECURITY_SEVERITY_RANK + 1;

function buildSecuritySeverityRankCase(
  severity: SQLWrapper,
  mapRank: (rank: number) => number,
  unknownRank: number
): SQL {
  const branches = Object.entries(SECURITY_SEVERITY_RANKS).map(
    ([value, rank]) =>
      sql`WHEN ${severity} = ${sql`${value}`.inlineParams()} THEN ${sql`${mapRank(rank)}`.inlineParams()}`
  );
  return sql`CASE ${sql.join(branches, sql` `)} ELSE ${sql`${unknownRank}`.inlineParams()} END`;
}

/** Ascending priority rank: critical 0 through low 3, unknown 4. */
export function buildSecuritySeverityRankSql(severity: SQLWrapper): SQL {
  return buildSecuritySeverityRankCase(severity, rank => rank, UNKNOWN_SECURITY_SEVERITY_RANK);
}

/** Descending display order: critical 1 through low 4, unknown 5. */
export function buildSecuritySeverityDescOrderSql(severity: SQLWrapper): SQL {
  return buildSecuritySeverityRankCase(
    severity,
    rank => rank + 1,
    UNKNOWN_SECURITY_SEVERITY_RANK + 1
  );
}

/** Ascending display order: low 1 through critical 4, unknown 0. */
export function buildSecuritySeverityAscOrderSql(severity: SQLWrapper): SQL {
  return buildSecuritySeverityRankCase(
    severity,
    rank => LOWEST_SECURITY_SEVERITY_RANK - rank + 1,
    0
  );
}

/** Queue rank: critical 0 through low 3, with unknown treated as the lowest severity. */
export function buildSecuritySeverityQueueRankSql(severity: SQLWrapper): SQL {
  return buildSecuritySeverityRankCase(severity, rank => rank, LOWEST_SECURITY_SEVERITY_RANK);
}
