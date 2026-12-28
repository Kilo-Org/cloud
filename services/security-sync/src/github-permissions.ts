import { sql, type SQL } from 'drizzle-orm';
import {
  SECURITY_REVIEW_GITHUB_PERMISSION,
  SECURITY_REVIEW_GITHUB_PERMISSION_DISMISS_LEVEL,
  SECURITY_REVIEW_GITHUB_PERMISSION_LEVELS,
} from '@kilocode/sts-contracts';

export { hasSecurityReviewPermission } from '@kilocode/sts-contracts';

function sqlStringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function securityReviewPermissionColumn(permissions: SQL): SQL {
  return sql`${permissions}->>${sql.raw(sqlStringLiteral(SECURITY_REVIEW_GITHUB_PERMISSION))}`;
}

/** SQL predicate accepting the canonical Security Reviews permission at read or write level. */
export function hasSecurityReviewPermissionSql(permissions: SQL): SQL {
  const levels = SECURITY_REVIEW_GITHUB_PERMISSION_LEVELS.map(sqlStringLiteral).join(', ');
  return sql`${securityReviewPermissionColumn(permissions)} IN (${sql.raw(levels)})`;
}

/** SQL predicate requiring the canonical Security Reviews permission at write level. */
export function hasSecurityReviewDismissPermissionSql(permissions: SQL): SQL {
  return sql`${securityReviewPermissionColumn(permissions)} = ${sql.raw(
    sqlStringLiteral(SECURITY_REVIEW_GITHUB_PERMISSION_DISMISS_LEVEL)
  )}`;
}
