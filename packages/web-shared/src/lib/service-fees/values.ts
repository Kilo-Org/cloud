export const ISO_CURRENCY_PATTERN = /^[a-z]{3}$/;

export const SERVICE_FEE_FAILURE_APPLICATION = 'fee_application_failed' as const;
export const SERVICE_FEE_FAILURE_ACTIVATION_BOUNDARY =
  'activation_boundary_replace_failed' as const;
export const SERVICE_FEE_FAILURE_MISSING_ASSESSMENT = 'missing_assessment' as const;
export const SERVICE_FEE_FAILURE_PRINCIPAL_UNTRUSTED = 'principal_untrusted' as const;
export const SERVICE_FEE_FAILURE_RATE_DEVIATION = 'service_fee_rate_deviation' as const;
export const SERVICE_FEE_FAILURE_INVOICE_NOT_DRAFT = 'invoice_not_draft' as const;

const SERVICE_FEE_FAILURE_CODE_PATTERN = /^[a-z][a-z0-9_]{0,99}$/;

/** Trimmed text, or null when the value is not a string or trims to nothing. */
export function trimToNull(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function isServiceFeeFailureCode(value: string): boolean {
  return SERVICE_FEE_FAILURE_CODE_PATTERN.test(value);
}

export function assertNonNegativeSafeInteger(value: number, label: string): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative safe integer`);
  }
}

/** UTC ISO-8601 for a `Date` or a database timestamptz string. */
export function toIsoTimestamp(value: Date | string, label = 'service fee'): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`${label} timestamp is invalid`);
  }
  return date.toISOString();
}
