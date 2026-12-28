import { sql, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';

/**
 * Single source of truth for classifying a code-review failure as
 * model-not-found. Stored `terminal_reason` wins; older rows fall back to the
 * error message.
 */
export const MODEL_NOT_FOUND_TERMINAL_REASON = 'model_not_found';

/**
 * Case-insensitive, whitespace-flexible message pattern shared by the
 * JavaScript predicate and the SQL regex conditions. Word boundaries are added
 * per engine (`\b` in JS, `\y` in PostgreSQL ARE).
 */
export const MODEL_NOT_FOUND_MESSAGE_PATTERN = 'model\\s+not\\s+found';

const MODEL_NOT_FOUND_MESSAGE_REGEX = new RegExp(`\\b${MODEL_NOT_FOUND_MESSAGE_PATTERN}\\b`, 'i');

const terminalReasonSqlLiteral = sql.raw(
  `'${MODEL_NOT_FOUND_TERMINAL_REASON.replaceAll("'", "''")}'`
);
const messagePatternSqlLiteral = sql.raw(`'\\y${MODEL_NOT_FOUND_MESSAGE_PATTERN}\\y'`);

type SqlColumn = PgColumn | SQL;

export function isModelNotFoundFailure(
  terminalReason?: string | null,
  errorMessage?: string | null
): boolean {
  if (terminalReason === MODEL_NOT_FOUND_TERMINAL_REASON) {
    return true;
  }

  return MODEL_NOT_FOUND_MESSAGE_REGEX.test(errorMessage ?? '');
}

export function modelNotFoundSqlCondition(
  terminalReasonColumn: SqlColumn,
  errorMessageColumn: SqlColumn
): SQL {
  return sql`(
    COALESCE(${terminalReasonColumn}, '') = ${terminalReasonSqlLiteral}
    OR COALESCE(${errorMessageColumn}, '') ~* ${messagePatternSqlLiteral}
  )`;
}

export function excludeModelNotFoundSqlCondition(
  terminalReasonColumn: SqlColumn,
  errorMessageColumn: SqlColumn
): SQL {
  return sql`(
    COALESCE(${terminalReasonColumn}, '') <> ${terminalReasonSqlLiteral}
    AND COALESCE(${errorMessageColumn}, '') !~* ${messagePatternSqlLiteral}
  )`;
}
