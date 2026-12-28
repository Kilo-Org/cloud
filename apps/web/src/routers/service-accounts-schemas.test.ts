import { TRPCError } from '@trpc/server';
import {
  ServiceAccountLimitReachedError,
  ServiceAccountNotFoundError,
} from '@/lib/service-accounts/service-account-service';
import {
  SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD,
  SERVICE_ACCOUNT_DESCRIPTION_MAX_LENGTH,
  SERVICE_ACCOUNT_MONTHLY_LIMIT_MAX_USD,
  SERVICE_ACCOUNT_NAME_MAX_LENGTH,
} from '@/lib/service-accounts/service-account-limits';
import {
  DailyLimitUsdSchema,
  mapServiceAccountError,
  MonthlyLimitUsdSchema,
  ServiceAccountDescriptionSchema,
  ServiceAccountNameSchema,
  ServiceAccountStatusSchema,
} from './service-accounts-schemas';

describe('service account schemas', () => {
  it('validates names with the canonical bounds and visible-text rule', () => {
    expect(ServiceAccountNameSchema.safeParse('ci-bot').success).toBe(true);
    expect(ServiceAccountNameSchema.safeParse('   ').success).toBe(false);
    expect(ServiceAccountNameSchema.safeParse('ci\u0007bot').success).toBe(false);
    expect(
      ServiceAccountNameSchema.safeParse('a'.repeat(SERVICE_ACCOUNT_NAME_MAX_LENGTH)).success
    ).toBe(true);
    expect(
      ServiceAccountNameSchema.safeParse('a'.repeat(SERVICE_ACCOUNT_NAME_MAX_LENGTH + 1)).success
    ).toBe(false);
  });

  it('validates descriptions with the canonical max length', () => {
    expect(ServiceAccountDescriptionSchema.safeParse(undefined).success).toBe(true);
    expect(ServiceAccountDescriptionSchema.safeParse(null).success).toBe(true);
    expect(
      ServiceAccountDescriptionSchema.safeParse('a'.repeat(SERVICE_ACCOUNT_DESCRIPTION_MAX_LENGTH))
        .success
    ).toBe(true);
    expect(
      ServiceAccountDescriptionSchema.safeParse(
        'a'.repeat(SERVICE_ACCOUNT_DESCRIPTION_MAX_LENGTH + 1)
      ).success
    ).toBe(false);
  });

  it('validates daily and monthly USD limits with the canonical caps', () => {
    expect(DailyLimitUsdSchema.safeParse(undefined).success).toBe(true);
    expect(DailyLimitUsdSchema.safeParse(null).success).toBe(true);
    expect(DailyLimitUsdSchema.safeParse(-1).success).toBe(false);
    expect(DailyLimitUsdSchema.safeParse(2000).success).toBe(true);
    expect(DailyLimitUsdSchema.safeParse(2000.01).success).toBe(false);
    expect(DailyLimitUsdSchema.safeParse(SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD).success).toBe(true);
    expect(DailyLimitUsdSchema.safeParse(SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD + 1).success).toBe(
      false
    );

    expect(MonthlyLimitUsdSchema.safeParse(undefined).success).toBe(true);
    expect(MonthlyLimitUsdSchema.safeParse(null).success).toBe(true);
    expect(MonthlyLimitUsdSchema.safeParse(-1).success).toBe(false);
    expect(MonthlyLimitUsdSchema.safeParse(SERVICE_ACCOUNT_MONTHLY_LIMIT_MAX_USD).success).toBe(
      true
    );
    expect(MonthlyLimitUsdSchema.safeParse(SERVICE_ACCOUNT_MONTHLY_LIMIT_MAX_USD + 1).success).toBe(
      false
    );
  });

  it('validates service account statuses with the canonical enum', () => {
    expect(ServiceAccountStatusSchema.safeParse('active').success).toBe(true);
    expect(ServiceAccountStatusSchema.safeParse('suspended').success).toBe(true);
    expect(ServiceAccountStatusSchema.safeParse('deleted').success).toBe(false);
  });

  it('maps service account errors to tRPC errors and rethrows unknown errors', () => {
    const notFound = new ServiceAccountNotFoundError();
    try {
      mapServiceAccountError(notFound);
      throw new Error('expected mapServiceAccountError to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(TRPCError);
      expect((err as TRPCError).code).toBe('NOT_FOUND');
      expect((err as TRPCError).message).toBe(notFound.message);
    }

    const limitReached = new ServiceAccountLimitReachedError(10);
    try {
      mapServiceAccountError(limitReached);
      throw new Error('expected mapServiceAccountError to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(TRPCError);
      expect((err as TRPCError).code).toBe('PRECONDITION_FAILED');
      expect((err as TRPCError).message).toBe(limitReached.message);
    }

    const original = new Error('unexpected');
    expect(() => mapServiceAccountError(original)).toThrow(original);
  });
});
