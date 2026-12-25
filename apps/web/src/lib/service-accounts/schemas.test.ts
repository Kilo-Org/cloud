import {
  SERVICE_ACCOUNT_DESCRIPTION_MAX_LENGTH,
  SERVICE_ACCOUNT_MAX_DAILY_LIMIT_USD,
  SERVICE_ACCOUNT_MAX_MONTHLY_LIMIT_USD,
  SERVICE_ACCOUNT_MIN_LIMIT_USD,
  SERVICE_ACCOUNT_NAME_MAX_LENGTH,
  SERVICE_ACCOUNT_NAME_MIN_LENGTH,
} from './limits';
import {
  DailyLimitUsdSchema,
  MonthlyLimitUsdSchema,
  ServiceAccountDescriptionSchema,
  ServiceAccountNameSchema,
} from './schemas';

describe('service-account limits', () => {
  it('keeps the canonical boundary values stable', () => {
    expect({
      nameMin: SERVICE_ACCOUNT_NAME_MIN_LENGTH,
      nameMax: SERVICE_ACCOUNT_NAME_MAX_LENGTH,
      descriptionMax: SERVICE_ACCOUNT_DESCRIPTION_MAX_LENGTH,
      minLimitUsd: SERVICE_ACCOUNT_MIN_LIMIT_USD,
      maxDailyLimitUsd: SERVICE_ACCOUNT_MAX_DAILY_LIMIT_USD,
      maxMonthlyLimitUsd: SERVICE_ACCOUNT_MAX_MONTHLY_LIMIT_USD,
    }).toEqual({
      nameMin: 1,
      nameMax: 100,
      descriptionMax: 500,
      minLimitUsd: 0,
      maxDailyLimitUsd: 2_000,
      maxMonthlyLimitUsd: 100_000,
    });
  });
});

describe('service-account input schemas', () => {
  it('accepts service-account names at the canonical length boundaries', () => {
    expect(ServiceAccountNameSchema.safeParse('A').success).toBe(true);
    expect(ServiceAccountNameSchema.safeParse('A'.repeat(100)).success).toBe(true);
    expect(ServiceAccountNameSchema.safeParse('').success).toBe(false);
    expect(ServiceAccountNameSchema.safeParse('   ').success).toBe(false);
    expect(ServiceAccountNameSchema.safeParse('A'.repeat(101)).success).toBe(false);
    expect(ServiceAccountNameSchema.safeParse('bad\u0000name').success).toBe(false);
  });

  it('trims names and descriptions before validating length', () => {
    expect(ServiceAccountNameSchema.parse('  Runner  ')).toBe('Runner');
    expect(ServiceAccountDescriptionSchema.parse(`  ${'D'.repeat(500)}  `)).toBe('D'.repeat(500));
    expect(ServiceAccountDescriptionSchema.safeParse('D'.repeat(501)).success).toBe(false);
    expect(ServiceAccountDescriptionSchema.parse(null)).toBeNull();
  });

  it('enforces the daily USD limit boundaries', () => {
    expect(DailyLimitUsdSchema.safeParse(0).success).toBe(true);
    expect(DailyLimitUsdSchema.safeParse(2_000).success).toBe(true);
    expect(DailyLimitUsdSchema.safeParse(-1).success).toBe(false);
    expect(DailyLimitUsdSchema.safeParse(2_001).success).toBe(false);
    expect(DailyLimitUsdSchema.parse(null)).toBeNull();
  });

  it('enforces the monthly USD limit boundaries', () => {
    expect(MonthlyLimitUsdSchema.safeParse(0).success).toBe(true);
    expect(MonthlyLimitUsdSchema.safeParse(100_000).success).toBe(true);
    expect(MonthlyLimitUsdSchema.safeParse(-1).success).toBe(false);
    expect(MonthlyLimitUsdSchema.safeParse(100_001).success).toBe(false);
    expect(MonthlyLimitUsdSchema.parse(null)).toBeNull();
  });
});
