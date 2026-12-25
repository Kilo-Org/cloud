/**
 * Canonical passkey-management operation vocabulary.
 *
 * Kept dependency-free so the database schema (type + CHECK constraint), web
 * API validation, and mobile client all consume one ordered list without
 * pulling in app or server-only logic.
 */
export const PASSKEY_MANAGEMENT_OPERATIONS = ['enroll', 'rename', 'remove'] as const;

export type PasskeyManagementOperation = (typeof PASSKEY_MANAGEMENT_OPERATIONS)[number];

function operationSqlList(operations: readonly PasskeyManagementOperation[]): string {
  return operations.map(operation => `'${operation}'`).join(', ');
}

/** SQL list literal derived from the ordered canonical operation list. */
export const PASSKEY_MANAGEMENT_OPERATION_SQL = operationSqlList(PASSKEY_MANAGEMENT_OPERATIONS);
