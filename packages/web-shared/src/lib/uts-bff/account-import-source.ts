import 'server-only';
import { AccountImportRequestSchema } from '@kilocode/uts-contracts';
import type { AccountSnapshotRefusal, AccountSnapshotResult } from './account-snapshot';

export function classifyUtsImport(source: AccountSnapshotResult, id: string) {
  if (source.outcome !== 'snapshot') return source;
  return source.snapshot.app_user_id === id &&
    AccountImportRequestSchema.safeParse(source.snapshot).success
    ? source
    : ({ outcome: 'unsupported_snapshot', reason: 'invalid_snapshot_contract' } as const);
}

export type SourceRefusal = AccountSnapshotRefusal['reason'];

export type DeferredUtsImportSource =
  | 'account_deletion_requested'
  | 'mailbox_proof_pending'
  | 'mailbox_proof_correction_pending'
  | 'mailbox_proof_refresh_required'
  | 'authority_not_enrolled'
  | 'authority_work_pending'
  | 'sso_policy_misconfigured';

export function isDeferredUtsImportSource(
  reason: SourceRefusal
): reason is DeferredUtsImportSource {
  return (
    reason === 'account_deletion_requested' ||
    reason === 'mailbox_proof_pending' ||
    reason === 'mailbox_proof_correction_pending' ||
    reason === 'mailbox_proof_refresh_required' ||
    reason === 'authority_not_enrolled' ||
    reason === 'authority_work_pending' ||
    reason === 'sso_policy_misconfigured'
  );
}
