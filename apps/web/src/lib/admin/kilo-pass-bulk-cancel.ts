export const KILO_PASS_BULK_CANCEL_MAX_EMAILS = 500;
export const KILO_PASS_BULK_CANCEL_MAX_REASON_LENGTH = 500;
export const KILO_PASS_BULK_CANCEL_RESULT_STATUSES = [
  'cancelled',
  'cancelled_and_refunded',
  'skipped_no_user',
  'skipped_no_subscription',
  'skipped_already_canceled',
  'skipped_store_managed',
  'error',
] as const;
export type KiloPassBulkCancelResultStatus = (typeof KILO_PASS_BULK_CANCEL_RESULT_STATUSES)[number];
export type CancelAndRefundKiloPassBlockOutcome =
  | 'blocked'
  | 'already_blocked'
  | 'superadmin_not_blocked';
export type KiloPassBulkCancelResultRow = {
  email: string;
  userId: string | null;
  status: KiloPassBulkCancelResultStatus;
  refundedAmountCents: number | null;
  balanceResetAmountUsd: number | null;
  alreadyBlocked: boolean;
  blockOutcome: CancelAndRefundKiloPassBlockOutcome | null;
  error: string | null;
  /** A stable code for a thrown error (its class or tRPC code), never its message. */
  errorCode?: string;
};
