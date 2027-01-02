import * as z from 'zod';

export const CLOUD_BILLING_SKU_ID_MAX_LENGTH = 80;
export const CLOUD_BILLING_SKU_NAME_MAX_LENGTH = 120;
export const CLOUD_BILLING_SKU_DESCRIPTION_MAX_LENGTH = 1000;
export const CLOUD_BILLING_SKU_UNIT = 'second' as const;
export const CLOUD_BILLING_SKU_MAX_EXAMPLE_MINUTES = 525_600;

export const CLOUD_BILLING_SKU_ID_PATTERN = new RegExp(
  `^[a-z0-9][a-z0-9-]{2,${CLOUD_BILLING_SKU_ID_MAX_LENGTH - 1}}$`
);
export const CLOUD_BILLING_SKU_RATE_PATTERN = /^(?:0|[1-9]\d{0,11})(?:\.\d{1,12})?$/;

export const MAX_USAGE_SEARCH_ID_LENGTH = 512;
export const MAX_USAGE_SUBJECT_ID_LENGTH = 256;

export const MAX_USAGE_WINDOW_DAYS = 31;
export const MAX_USAGE_WINDOW_MS = MAX_USAGE_WINDOW_DAYS * 24 * 60 * 60 * 1_000;
export const USAGE_WINDOW_ORDER_ERROR = 'End must be after start';
export const USAGE_WINDOW_RANGE_ERROR = `Usage windows may not exceed ${MAX_USAGE_WINDOW_DAYS} days`;
export const CHARGE_FILTER_EXCLUSIVITY_ERROR =
  'Filter by either a user or an organization, not both';

export const BILLING_HEALTH_WINDOW_HOURS = 24;
export const BILLING_HEALTH_WINDOW_MS = BILLING_HEALTH_WINDOW_HOURS * 60 * 60 * 1_000;
export const STALE_OPEN_INTERVAL_MINUTES = 15;
export const STALE_OPEN_INTERVAL_MS = STALE_OPEN_INTERVAL_MINUTES * 60 * 1_000;

/** Returns the validation error for an epoch-millisecond usage window, or undefined when valid. */
export function validateUsageWindowBounds(startMs: number, endMs: number): string | undefined {
  if (endMs <= startMs) return USAGE_WINDOW_ORDER_ERROR;
  if (endMs - startMs > MAX_USAGE_WINDOW_MS) return USAGE_WINDOW_RANGE_ERROR;
  return undefined;
}

/** Rejects filters that target both a user and an organization. */
export function validateChargeFilterExclusivity(
  userId: string,
  organizationId: string
): string | undefined {
  if (userId.trim() && organizationId.trim()) return CHARGE_FILTER_EXCLUSIVITY_ERROR;
  return undefined;
}

export const cloudBillingSkuRateSchema = z
  .string()
  .regex(
    CLOUD_BILLING_SKU_RATE_PATTERN,
    'Rate must be a positive decimal with at most 12 decimal places'
  )
  .refine(value => !/^0(?:\.0+)?$/.test(value), 'Rate must be greater than zero');

export const createCloudBillingSkuInputSchema = z.object({
  id: z
    .string()
    .regex(
      CLOUD_BILLING_SKU_ID_PATTERN,
      `ID must be 3-${CLOUD_BILLING_SKU_ID_MAX_LENGTH} lowercase letters, numbers, or hyphens`
    ),
  name: z.string().trim().min(1, 'Name is required').max(CLOUD_BILLING_SKU_NAME_MAX_LENGTH),
  description: z
    .string()
    .trim()
    .min(1, 'Description cannot be empty')
    .max(CLOUD_BILLING_SKU_DESCRIPTION_MAX_LENGTH)
    .nullable(),
  unit: z.literal(CLOUD_BILLING_SKU_UNIT),
  rate_cents_per_unit: cloudBillingSkuRateSchema,
});

export type CreateCloudBillingSkuInput = z.infer<typeof createCloudBillingSkuInputSchema>;
export const cloudBillingSkuIdSchema = createCloudBillingSkuInputSchema.shape.id;

export function normalizeCloudBillingSkuRate(value: string): string {
  const [integer, fraction = ''] = value.split('.');
  const normalizedFraction = fraction.replace(/0+$/, '');
  return normalizedFraction ? `${integer}.${normalizedFraction}` : integer;
}

export function multiplyCloudBillingRate(rate: string, quantity: number): string {
  const parsed = cloudBillingSkuRateSchema.parse(rate);
  if (!Number.isSafeInteger(quantity) || quantity < 0 || quantity > 1_000_000_000) {
    throw new Error('Quantity must be an integer between zero and one billion');
  }
  const [integer, fraction = ''] = parsed.split('.');
  const digits = `${integer}${fraction.padEnd(12, '0')}`.split('').map(Number);
  let carry = 0;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    const product = digits[index] * quantity + carry;
    digits[index] = product % 10;
    carry = Math.floor(product / 10);
  }
  while (carry > 0) {
    digits.unshift(carry % 10);
    carry = Math.floor(carry / 10);
  }
  const padded = digits.join('').padStart(13, '0');
  const whole = padded.slice(0, -12).replace(/^0+(?=\d)/, '');
  const remainder = padded.slice(-12).replace(/0+$/, '');
  return remainder ? `${whole}.${remainder}` : whole;
}

/** Calculates the ledger's whole-microdollar debit with decimal string arithmetic. */
export function cloudBillingAmountMicrodollars(rate: string, quantity: number): number {
  const cents = multiplyCloudBillingRate(rate, quantity);
  const [whole, fraction = ''] = cents.split('.');
  const amount = Number(`${whole}${fraction.padEnd(4, '0').slice(0, 4)}`);
  if (!Number.isSafeInteger(amount)) throw new Error('Calculated microdollar amount is unsafe');
  return amount;
}

/** Formats an integer microdollar amount without converting it through a float. */
export function formatMicrodollars(amount: number): string {
  if (!Number.isSafeInteger(amount)) {
    throw new Error('Microdollar amount must be a safe integer');
  }
  const sign = amount < 0 ? '-' : '';
  const absolute = Math.abs(amount);
  const dollars = Math.trunc(absolute / 1_000_000);
  const fractional = String(absolute % 1_000_000)
    .padStart(6, '0')
    .replace(/0+$/, '');
  return `${sign}$${dollars}${fractional ? `.${fractional}` : ''}`;
}
