import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import {
  uts_auth_import_handoffs,
  uts_mailbox_proof_corrections,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { hasPendingWebAuthorityEffectsSql } from '@kilocode/web-shared/lib/uts-bff/account-import-outbox';
import type { DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import type { MailboxHandoffReceipt } from './verified-address';

/**
 * Canonical SQL predicates for the UTS mailbox-proof quarantine state enforced by every live
 * sign-in, enrollment, write-fence, WorkOS settlement, and mirror delivery path.
 */

export function authorityVersionDeletedSql(userId: string | SQLWrapper): SQL {
  return sql`EXISTS (
    SELECT 1 FROM ${uts_web_authority_versions}
    WHERE ${uts_web_authority_versions.stream} = 'user'
      AND ${uts_web_authority_versions.subject} = ${userId}
      AND ${uts_web_authority_versions.deleted}
  )`;
}

export function authorityVersionMailboxUnconfirmedSql(userId: string | SQLWrapper): SQL {
  return sql`EXISTS (
    SELECT 1 FROM ${uts_web_authority_versions}
    WHERE ${uts_web_authority_versions.stream} = 'user'
      AND ${uts_web_authority_versions.subject} = ${userId}
      AND ${uts_web_authority_versions.mailbox_unconfirmed}
  )`;
}

export function authorityVersionHoldRequiredSql(userId: string | SQLWrapper): SQL {
  return sql`EXISTS (
    SELECT 1 FROM ${uts_web_authority_versions}
    WHERE ${uts_web_authority_versions.stream} = 'user'
      AND ${uts_web_authority_versions.subject} = ${userId}
      AND ${uts_web_authority_versions.hold_required}
  )`;
}

/** Any authority-version quarantine flag (deleted, unconfirmed mailbox, hold required). */
export function authorityQuarantineSql(userId: string | SQLWrapper): SQL {
  return sql`EXISTS (
    SELECT 1 FROM ${uts_web_authority_versions}
    WHERE ${uts_web_authority_versions.stream} = 'user'
      AND ${uts_web_authority_versions.subject} = ${userId}
      AND (
        ${uts_web_authority_versions.deleted}
        OR ${uts_web_authority_versions.mailbox_unconfirmed}
        OR ${uts_web_authority_versions.hold_required}
      )
  )`;
}

export function mailboxProofCorrectionPendingSql(userId: string | SQLWrapper): SQL {
  return sql`EXISTS (
    SELECT 1 FROM ${uts_mailbox_proof_corrections}
    WHERE ${uts_mailbox_proof_corrections.user_id} = ${userId}
  )`;
}

export function activeImportHandoffHoldSql(userId: string | SQLWrapper): SQL {
  return sql`EXISTS (
    SELECT 1 FROM ${uts_auth_import_handoffs}
    WHERE ${uts_auth_import_handoffs.user_id} = ${userId}
      AND ${uts_auth_import_handoffs.cancelled} = false
      AND ${uts_auth_import_handoffs.hold_until} > now()
  )`;
}

export function mailboxHandoffReceiptsSql(userId: string | SQLWrapper): SQL {
  return sql`coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'provider', ${uts_auth_import_handoffs.receipt_provider},
      'providerAccountId', ${uts_auth_import_handoffs.receipt_method},
      'receiptAt', cast(${uts_auth_import_handoffs.receipt_at} as text)
    ))
    FROM ${uts_auth_import_handoffs}
    WHERE ${uts_auth_import_handoffs.user_id} = ${userId}
      AND ${uts_auth_import_handoffs.cancelled} = false
      AND ${uts_auth_import_handoffs.receipt_at} IS NOT NULL
  ), '[]'::jsonb)`;
}

export type MailboxProofQuarantineState = {
  authDeleted: boolean;
  authMailboxUnconfirmed: boolean;
  authHoldRequired: boolean;
  pendingAuthority: boolean;
  correctionPending: boolean;
  handoffHold: boolean;
  handoffReceipts: MailboxHandoffReceipt[];
};

/** Reads the granular UTS mailbox-proof quarantine state in one statement. */
export async function readMailboxProofQuarantineState(
  executor: DrizzleConnection,
  userId: string
): Promise<MailboxProofQuarantineState> {
  const { rows } = await executor.execute<{
    auth_deleted: boolean;
    auth_mailbox_unconfirmed: boolean;
    auth_hold_required: boolean;
    pending_authority: boolean;
    correction_pending: boolean;
    handoff_hold: boolean;
    handoff_receipts: MailboxHandoffReceipt[] | null;
  }>(sql`
    SELECT
      ${authorityVersionDeletedSql(userId)} AS auth_deleted,
      ${authorityVersionMailboxUnconfirmedSql(userId)} AS auth_mailbox_unconfirmed,
      ${authorityVersionHoldRequiredSql(userId)} AS auth_hold_required,
      ${hasPendingWebAuthorityEffectsSql(userId)} AS pending_authority,
      ${mailboxProofCorrectionPendingSql(userId)} AS correction_pending,
      ${activeImportHandoffHoldSql(userId)} AS handoff_hold,
      ${mailboxHandoffReceiptsSql(userId)} AS handoff_receipts
  `);
  const row = rows[0];
  return {
    authDeleted: Boolean(row?.auth_deleted),
    authMailboxUnconfirmed: Boolean(row?.auth_mailbox_unconfirmed),
    authHoldRequired: Boolean(row?.auth_hold_required),
    pendingAuthority: Boolean(row?.pending_authority),
    correctionPending: Boolean(row?.correction_pending),
    handoffHold: Boolean(row?.handoff_hold),
    handoffReceipts: row?.handoff_receipts ?? [],
  };
}
