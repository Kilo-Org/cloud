import * as z from 'zod';

/**
 * The passkey-management actions a native app may request.
 *
 * Web API routes validate against this tuple, the mobile client narrows its
 * requests with it, and `passkey_management_authorizations.operation` stores
 * its values under a matching CHECK constraint. Both the runtime schema and
 * the type derive from this one list, so the surfaces cannot drift.
 */
export const PASSKEY_MANAGEMENT_OPERATIONS = ['enroll', 'rename', 'remove'] as const;

/** The one passkey-management action a grant authorizes. */
export type PasskeyManagementOperation = (typeof PASSKEY_MANAGEMENT_OPERATIONS)[number];

/** Wire schema for a passkey-management operation. */
export const PasskeyManagementOperationSchema = z.enum(PASSKEY_MANAGEMENT_OPERATIONS);
