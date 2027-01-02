import type Stripe from 'stripe';

export const ISO_CURRENCY_PATTERN = /^[a-z]{3}$/;

export type StripePage<T> = {
  data: readonly T[];
  has_more: boolean;
};

export async function listAllStripePages<T extends { id: string }>(
  listPage: (startingAfter: string | undefined) => PromiseLike<StripePage<T>>,
  missingCursorError = 'stripe page is marked has_more without a cursor'
): Promise<T[]> {
  const rows: T[] = [];
  let startingAfter: string | undefined;

  for (;;) {
    const page = await listPage(startingAfter);
    rows.push(...page.data);
    if (!page.has_more) return rows;
    const cursor = page.data.at(-1)?.id;
    if (!cursor) {
      throw new Error(missingCursorError);
    }
    startingAfter = cursor;
  }
}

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

export function failureCodeFromUnknown(error: unknown, fallback: string): string {
  if (error instanceof Error && isServiceFeeFailureCode(error.message)) {
    return error.message;
  }
  return fallback;
}

export function customerId(
  customer: string | Stripe.Customer | Stripe.DeletedCustomer | null | undefined
): string | null {
  if (typeof customer === 'string' && customer.trim()) return customer;
  if (customer && typeof customer === 'object' && 'id' in customer && customer.id) {
    return customer.id;
  }
  return null;
}

export function unixToDate(value: number | null | undefined): Date | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return new Date(value * 1000);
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
