import { unblockedAccountSql } from '@kilocode/db';

/**
 * The account availability condition for a SQL join against `kilocode_users`.
 * This package does not depend on `@kilocode/web-shared`, so the rule is applied here.
 */
export function availableAccountCondition() {
  return unblockedAccountSql();
}
