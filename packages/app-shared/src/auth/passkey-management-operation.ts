/**
 * Canonical passkey-management operation vocabulary.
 *
 * Kept runtime-neutral so the database schema, web API validators, approval
 * UI, and mobile client all share the same ordered operation list without
 * pulling in app logic.
 */
import { z } from 'zod';

export const PASSKEY_MANAGEMENT_OPERATIONS = ['enroll', 'rename', 'remove'] as const;

export type PasskeyManagementOperation = (typeof PASSKEY_MANAGEMENT_OPERATIONS)[number];

export const passkeyManagementOperationSchema = z.enum(PASSKEY_MANAGEMENT_OPERATIONS);

function operationSqlList(operations: readonly PasskeyManagementOperation[]): string {
  return operations.map(operation => `'${operation}'`).join(', ');
}

/** SQL list literal derived from the canonical operation list. */
export const PASSKEY_MANAGEMENT_OPERATION_SQL = operationSqlList(PASSKEY_MANAGEMENT_OPERATIONS);
