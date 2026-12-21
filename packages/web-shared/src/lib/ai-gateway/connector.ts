import 'server-only';
import { isGoneOrDeletingBlockedReason } from '@kilocode/db/user-soft-delete';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { readDb, type db } from '@kilocode/web-shared/lib/drizzle';

/**
 * The person a connection row names as the one whose delegated account it
 * holds. An organization connection's credential is that person's account, so
 * it needs them to still be usable.
 */
export type ConnectionConnector =
  /** The row names no connector; an older release did not record one. */
  | { kind: 'unrecorded' }
  /** The connector resolves to an account that is still usable. */
  | { kind: 'present' }
  /**
   * The connector is gone: the account row is missing, the account is
   * soft-deleted or being deleted, or it holds no usable email.
   */
  | { kind: 'gone' };

/** The connector columns a connection query projects from `kilocode_users`. */
export type ConnectionConnectorUser = {
  id: string;
  google_user_email: string | null;
  blocked_reason: string | null;
};

/**
 * Classifies a connector from the account row it names, or from the columns a
 * connection query projected. `createdBy` being absent means an older release
 * did not record a connector; a missing row, gone/deleting account, or blank
 * email means the connector is gone; any other account with an email is present.
 */
export function classifyConnectionConnector(
  createdBy: string | null | undefined,
  user: ConnectionConnectorUser | null | undefined
): ConnectionConnector {
  if (!createdBy) return { kind: 'unrecorded' };
  if (!user || isGoneOrDeletingBlockedReason(user.blocked_reason)) return { kind: 'gone' };
  const email = user.google_user_email?.trim();
  return email ? { kind: 'present' } : { kind: 'gone' };
}

/** The connector columns a projection selects alongside the connector id. */
export type ProjectedConnectionConnectorColumns = {
  connector_id: string | null;
  connector_google_user_email: string | null;
  connector_blocked_reason: string | null;
};

/** Classifies a connector from the columns a connection query projected. */
export function classifyConnectionConnectorColumns(
  createdBy: string | null | undefined,
  columns: ProjectedConnectionConnectorColumns
): ConnectionConnector {
  return classifyConnectionConnector(
    createdBy,
    columns.connector_id == null
      ? null
      : {
          id: columns.connector_id,
          google_user_email: columns.connector_google_user_email,
          blocked_reason: columns.connector_blocked_reason,
        }
  );
}

/**
 * Resolves the connector recorded on a connection. It is gone when the lookup
 * yields no account row, when the account is soft-deleted or being deleted, and
 * when it holds no usable trimmed email. Account erasure keeps the
 * `kilocode_users` row and replaces it with a placeholder address and a
 * soft-deleted reason, so an erased account is still caught by that reason
 * rather than by the row's absence.
 */
export async function resolveConnectionConnector(
  createdBy: string | null | undefined,
  fromDb: typeof db = readDb
): Promise<ConnectionConnector> {
  if (!createdBy) return { kind: 'unrecorded' };
  const user = await findUserById(createdBy, fromDb);
  return classifyConnectionConnector(createdBy, user);
}
