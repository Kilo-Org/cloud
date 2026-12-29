import {
  PAYMENT_METHOD_BADGE_VARIANTS,
  PAYMENT_METHOD_STATUS_DESCRIPTIONS,
  clearMicrodollarFormatterCache,
  formatMicrodollars,
  getPaymentMethodBadgeVariant,
  getPaymentMethodStatusDescription,
} from '@/lib/admin-utils';
import {
  PAYMENT_METHOD_STATUS,
  type PaymentMethodStatus,
} from '@kilocode/web-shared/lib/payment-method-status';

const expectedDescriptions: Record<PaymentMethodStatus, string> = {
  'stytch welcome credits': 'User has received all free welcome credits from Stytch approval',
  'has hold': 'User has a novel payment method with a successful hold',
  none: 'User has no payment methods on file',
  'eligible for hold':
    'User has a payment method eligible for free tier credits, but has no hold yet',
  'prev. eligible': 'User previously had a free-tier eligible payment method but removed it',
  'all deleted': 'User had payment methods but all have been removed; none were free-tier eligible',
  'has ineligible':
    'User has active payment methods, but none eligible for free credits (that requires a not-seen-before payment method and successful hold)',
};

const expectedVariants: Record<PaymentMethodStatus, 'default' | 'secondary' | 'outline'> = {
  'stytch welcome credits': 'outline',
  'has hold': 'default',
  none: 'outline',
  'eligible for hold': 'default',
  'prev. eligible': 'secondary',
  'all deleted': 'outline',
  'has ineligible': 'outline',
};

describe('admin-utils payment method status presentation', () => {
  it('defines a description and badge variant for every canonical status', () => {
    for (const status of PAYMENT_METHOD_STATUS) {
      expect(getPaymentMethodStatusDescription(status)).toBe(expectedDescriptions[status]);
      expect(getPaymentMethodBadgeVariant(status)).toBe(expectedVariants[status]);
      expect(PAYMENT_METHOD_STATUS_DESCRIPTIONS[status]).toBe(expectedDescriptions[status]);
      expect(PAYMENT_METHOD_BADGE_VARIANTS[status]).toBe(expectedVariants[status]);
    }
  });

  it('falls back safely for missing or unexpected runtime statuses', () => {
    const unexpectedStatuses = [
      'future status',
      'toString',
      'constructor',
      '__proto__',
      'hasOwnProperty',
    ] as unknown as PaymentMethodStatus[];

    expect(getPaymentMethodStatusDescription()).toBeNull();
    expect(getPaymentMethodBadgeVariant()).toBe('outline');

    for (const status of unexpectedStatuses) {
      expect(getPaymentMethodStatusDescription(status)).toBeNull();
      expect(getPaymentMethodBadgeVariant(status)).toBe('outline');
    }
  });
});

const MICRODOLLAR_FORMATTER_CACHE_MAX_SIZE = 16;
const MICRODOLLAR_FORMATTER_CACHE_TTL_MS = 60 * 60 * 1000;

describe('formatMicrodollars', () => {
  const OriginalNumberFormat = Intl.NumberFormat;
  let formatCtorCount = 0;

  beforeEach(() => {
    formatCtorCount = 0;
    clearMicrodollarFormatterCache();
    Intl.NumberFormat = function (
      locale?: Intl.LocalesArgument,
      options?: Intl.NumberFormatOptions
    ) {
      formatCtorCount++;
      return new OriginalNumberFormat(locale, options);
    } as unknown as typeof Intl.NumberFormat;
  });

  afterEach(() => {
    Intl.NumberFormat = OriginalNumberFormat;
    jest.restoreAllMocks();
  });

  it('preserves formatted currency output across precisions', () => {
    expect(formatMicrodollars(1_500_000)).toBe('$1.50');
    expect(formatMicrodollars(1_500_000, 2)).toBe('$1.50');
    expect(formatMicrodollars(2_000_000, 0)).toBe('$2');
    expect(formatMicrodollars(1_500_000, 4)).toBe('$1.5000');

    for (const value of [-1_500_000, -1, 0, -0]) {
      const expected = new OriginalNumberFormat(undefined, {
        style: 'currency',
        currency: 'USD',
        minimumFractionDigits: 0,
        maximumFractionDigits: 0,
      }).format(value / 1_000_000);
      expect(formatMicrodollars(value, 0)).toBe(expected);
    }
  });

  it('reuses cached formatters per precision and shares default with explicit 2', () => {
    expect(formatMicrodollars(1_000_000)).toBe('$1.00');
    expect(formatCtorCount).toBe(1);

    expect(formatMicrodollars(2_000_000)).toBe('$2.00');
    expect(formatMicrodollars(2_000_000, 2)).toBe('$2.00');
    expect(formatMicrodollars(2_000_000, 2)).toBe('$2.00');
    expect(formatCtorCount).toBe(1);

    expect(formatMicrodollars(2_000_000, 4)).toBe('$2.0000');
    expect(formatMicrodollars(2_000_000, 0)).toBe('$2');
    expect(formatCtorCount).toBe(3);
  });

  it('expires cached formatters after the TTL boundary', () => {
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);

    formatMicrodollars(1_000_000, 2);
    expect(formatCtorCount).toBe(1);

    now += MICRODOLLAR_FORMATTER_CACHE_TTL_MS - 1;
    formatMicrodollars(1_000_000, 2);
    expect(formatCtorCount).toBe(1);

    now += 1;
    formatMicrodollars(1_000_000, 2);
    expect(formatCtorCount).toBe(2);

    formatMicrodollars(1_000_000, 2);
    expect(formatCtorCount).toBe(2);
  });

  it('invalidates cached formatters via clearMicrodollarFormatterCache', () => {
    formatMicrodollars(1_000_000, 2);
    expect(formatCtorCount).toBe(1);

    clearMicrodollarFormatterCache();
    formatMicrodollars(1_000_000, 2);
    expect(formatCtorCount).toBe(2);
  });

  it('evicts the least recently used precision when the cache is full', () => {
    for (let digits = 0; digits < MICRODOLLAR_FORMATTER_CACHE_MAX_SIZE; digits++) {
      formatMicrodollars(1_000_000, digits);
    }
    expect(formatCtorCount).toBe(MICRODOLLAR_FORMATTER_CACHE_MAX_SIZE);

    // Refresh precision 0 so precision 1 becomes the oldest entry.
    formatMicrodollars(1_000_000, 0);
    expect(formatCtorCount).toBe(MICRODOLLAR_FORMATTER_CACHE_MAX_SIZE);

    // Inserting precision 16 evicts precision 1.
    formatMicrodollars(1_000_000, MICRODOLLAR_FORMATTER_CACHE_MAX_SIZE);
    expect(formatCtorCount).toBe(MICRODOLLAR_FORMATTER_CACHE_MAX_SIZE + 1);

    formatMicrodollars(1_000_000, 0);
    expect(formatCtorCount).toBe(MICRODOLLAR_FORMATTER_CACHE_MAX_SIZE + 1);

    formatMicrodollars(1_000_000, 1);
    expect(formatCtorCount).toBe(MICRODOLLAR_FORMATTER_CACHE_MAX_SIZE + 2);

    formatMicrodollars(1_000_000, MICRODOLLAR_FORMATTER_CACHE_MAX_SIZE);
    expect(formatCtorCount).toBe(MICRODOLLAR_FORMATTER_CACHE_MAX_SIZE + 2);
  });

  it('propagates RangeError for invalid precisions without polluting or evicting the cache', () => {
    formatMicrodollars(1_000_000, 2);
    expect(formatCtorCount).toBe(1);

    for (const invalid of [-1, 101, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => formatMicrodollars(1_000_000, invalid)).toThrow(RangeError);
    }

    formatMicrodollars(1_000_000, 2);
    expect(formatCtorCount).toBe(5);

    for (let digits = 0; digits < MICRODOLLAR_FORMATTER_CACHE_MAX_SIZE; digits++) {
      formatMicrodollars(1_000_000, digits);
    }
    const countAfterFill = formatCtorCount;
    expect(() => formatMicrodollars(1_000_000, -1)).toThrow(RangeError);
    expect(formatCtorCount).toBe(countAfterFill + 1);

    // Cached precisions remain usable after the failed construction.
    formatMicrodollars(1_000_000, 0);
    formatMicrodollars(1_000_000, 2);
    expect(formatCtorCount).toBe(countAfterFill + 1);
  });
});
