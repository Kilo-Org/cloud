import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { SECURITY_SEVERITY_RANKS, LOWEST_SECURITY_SEVERITY_RANK } from './security-severity';
import type {
  SecurityNotificationSeverity,
  SlaNotificationKind,
} from './security-notification-policy';

const UNKNOWN_SECURITY_SEVERITY_RANK = LOWEST_SECURITY_SEVERITY_RANK + 1;

/**
 * SQL counterpart of `getSecurityNotificationSeverityRank`. Ranks come from
 * `SECURITY_SEVERITY_RANKS` so SQL selection and TS eligibility cannot drift; unknown severities
 * rank above the lowest severity and are therefore ineligible.
 */
export function getSecurityNotificationSeverityRankSql(severity: SQLWrapper): SQL {
  const branches = Object.entries(SECURITY_SEVERITY_RANKS).map(
    ([value, rank]) =>
      sql`WHEN ${severity} = ${sql`${value}`.inlineParams()} THEN ${sql`${rank}`.inlineParams()}`
  );
  return sql`CASE ${sql.join(branches, sql` `)} ELSE ${sql`${UNKNOWN_SECURITY_SEVERITY_RANK}`.inlineParams()} END`;
}

/**
 * SQL counterpart of `meetsSecurityNotificationSeverityMinimum`. Compares the generated severity
 * rank against the rank of the policy minimum so both sides share one ordering.
 */
export function meetsSecurityNotificationSeverityMinimumSql(
  severity: SQLWrapper,
  minimumSeverity: SecurityNotificationSeverity
): SQL {
  return sql`${getSecurityNotificationSeverityRankSql(severity)} <= ${SECURITY_SEVERITY_RANKS[minimumSeverity]}`;
}

/**
 * SQL counterpart of `classifySlaNotificationKind`. Returns `sla_breach` at or after the due date,
 * `sla_warning` inside the warning window before it, and NULL for null due dates or earlier times.
 */
export function classifySlaNotificationKindSql(params: {
  now: SQLWrapper;
  slaDueAt: SQLWrapper;
  warningDays: SQLWrapper | number;
}): SQL<SlaNotificationKind | null> {
  const now = sql`(${params.now})::timestamptz`;
  const warningBoundary = sql`(${now} + (${params.warningDays} * interval '1 day'))`;
  return sql<SlaNotificationKind | null>`CASE
    WHEN ${params.slaDueAt} IS NULL THEN NULL
    WHEN ${params.slaDueAt} <= ${now} THEN 'sla_breach'
    WHEN ${params.slaDueAt} <= ${warningBoundary} THEN 'sla_warning'
    ELSE NULL
  END`;
}
