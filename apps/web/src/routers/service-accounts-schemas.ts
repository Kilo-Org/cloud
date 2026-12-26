import { hasVisibleText } from '@kilocode/app-shared/text';
import type { OrganizationServiceAccountStatus } from '@kilocode/db/schema';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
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

export const ServiceAccountNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(SERVICE_ACCOUNT_NAME_MAX_LENGTH)
  .refine(
    // eslint-disable-next-line no-control-regex -- reject control characters in trimmed names
    value => !/[\u0000-\u001f\u007f]/.test(value),
    'Name must not contain control characters'
  )
  .refine(hasVisibleText, 'Name is required');

export const ServiceAccountDescriptionSchema = z
  .string()
  .trim()
  .max(SERVICE_ACCOUNT_DESCRIPTION_MAX_LENGTH)
  .nullable()
  .optional();

export const DailyLimitUsdSchema = z
  .number()
  .min(0)
  .max(SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD)
  .nullable()
  .optional();

export const MonthlyLimitUsdSchema = z
  .number()
  .min(0)
  .max(SERVICE_ACCOUNT_MONTHLY_LIMIT_MAX_USD)
  .nullable()
  .optional();

const SERVICE_ACCOUNT_STATUS_VALUES = [
  'active',
  'suspended',
] as const satisfies readonly OrganizationServiceAccountStatus[];

export const ServiceAccountStatusSchema = z.enum(SERVICE_ACCOUNT_STATUS_VALUES);

export function mapServiceAccountError(err: unknown): never {
  if (err instanceof ServiceAccountNotFoundError) {
    throw new TRPCError({ code: 'NOT_FOUND', message: err.message });
  }
  if (err instanceof ServiceAccountLimitReachedError) {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: err.message });
  }
  throw err;
}
