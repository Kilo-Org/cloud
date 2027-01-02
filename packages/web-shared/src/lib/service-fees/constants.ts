export const SERVICE_FEE_RATE_BASIS_POINTS = 500;
export const SERVICE_FEE_RATE_DENOMINATOR = 10_000;
export const SERVICE_FEE_ACTIVATION_UNIX_SECONDS = 4_070_908_800; // 2099-01-01T00:00:00Z: fee collection disabled
export const SERVICE_FEE_DESCRIPTION = 'Service fee (5%)';
export const SERVICE_FEE_METADATA_TYPE = 'kilo-service-fee';
export const SERVICE_FEE_VERSION = '2026-11-01-v1';
export const SERVICE_FEE_ROLLBACK_MAX_BATCH_SIZE = 50;

export const SERVICE_FEE_ROLLBACK_ROW_STATUSES = [
  'refunded',
  'already_refunded',
  'skipped',
  'failed',
  'outcome_unknown',
  'claimed_elsewhere',
] as const;

export type ServiceFeeRollbackRowStatus = (typeof SERVICE_FEE_ROLLBACK_ROW_STATUSES)[number];

export const SERVICE_FEE_ROLLBACK_RECONCILE_STATUSES = [
  'succeeded',
  'failed',
  'pending',
  'error',
] as const;

export type ServiceFeeRollbackReconcileStatus =
  (typeof SERVICE_FEE_ROLLBACK_RECONCILE_STATUSES)[number];

export type ServiceFeeRollbackStatus =
  | ServiceFeeRollbackRowStatus
  | ServiceFeeRollbackReconcileStatus;

export const ORGANIZATION_SERVICE_FEE_EXEMPTION_REASON_MIN_LENGTH = 3;
export const ORGANIZATION_SERVICE_FEE_EXEMPTION_REASON_MAX_LENGTH = 500;

export const SERVICE_FEE_ASSESSMENT_METADATA_KEYS = {
  RATE_DEVIATION: 'service_fee_rate_deviation',
  REFUND_ALLOCATION_UNRESOLVED: 'refund_allocation_unresolved',
  PRE_SETTLEMENT_CHARGE_REFUNDED_GROSS: 'pre_settlement_charge_refunded_gross_minor',
  PRE_SETTLEMENT_CREDIT_NOTE_REFUNDS: 'pre_settlement_credit_note_refunds',
} as const;

export type ServiceFeeAssessmentMetadataKey =
  (typeof SERVICE_FEE_ASSESSMENT_METADATA_KEYS)[keyof typeof SERVICE_FEE_ASSESSMENT_METADATA_KEYS];

export const SERVICE_FEE_ASSESSMENT_METADATA_KEY_LIST = Object.values(
  SERVICE_FEE_ASSESSMENT_METADATA_KEYS
) as readonly ServiceFeeAssessmentMetadataKey[];

export type ServiceFeePreSettlementCreditNoteRefund = {
  grossMinor: number;
  productMinor: number;
  feeMinor: number;
  complete: boolean;
  chargeRefundedMinor?: number;
};

export type ServiceFeeAssessmentMetadata = {
  service_fee_rate_deviation?: true;
  refund_allocation_unresolved?: true;
  pre_settlement_charge_refunded_gross_minor?: number;
  pre_settlement_credit_note_refunds?: Record<string, ServiceFeePreSettlementCreditNoteRefund>;
};

export const SERVICE_FEE_FAILURE_APPLICATION = 'fee_application_failed' as const;
export const SERVICE_FEE_FAILURE_ACTIVATION_BOUNDARY =
  'activation_boundary_replace_failed' as const;
export const SERVICE_FEE_FAILURE_MISSING_ASSESSMENT = 'missing_assessment' as const;
export const SERVICE_FEE_FAILURE_PRINCIPAL_UNTRUSTED = 'principal_untrusted' as const;
export const SERVICE_FEE_FAILURE_RATE_DEVIATION = 'service_fee_rate_deviation' as const;
export const SERVICE_FEE_FAILURE_INVOICE_NOT_DRAFT = 'invoice_not_draft' as const;
export const SERVICE_FEE_REFUND_ALLOCATION_UNRESOLVED =
  SERVICE_FEE_ASSESSMENT_METADATA_KEYS.REFUND_ALLOCATION_UNRESOLVED;
