import { hasVisibleText } from '@kilocode/app-shared/text';
import * as z from 'zod';
import {
  SERVICE_ACCOUNT_DESCRIPTION_MAX_LENGTH,
  SERVICE_ACCOUNT_MAX_DAILY_LIMIT_USD,
  SERVICE_ACCOUNT_MAX_MONTHLY_LIMIT_USD,
  SERVICE_ACCOUNT_MIN_LIMIT_USD,
  SERVICE_ACCOUNT_NAME_MAX_LENGTH,
  SERVICE_ACCOUNT_NAME_MIN_LENGTH,
} from '@/lib/service-accounts/limits';

export const ServiceAccountNameSchema = z
  .string()
  .trim()
  .min(SERVICE_ACCOUNT_NAME_MIN_LENGTH)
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
  .min(SERVICE_ACCOUNT_MIN_LIMIT_USD)
  .max(SERVICE_ACCOUNT_MAX_DAILY_LIMIT_USD)
  .nullable()
  .optional();

export const MonthlyLimitUsdSchema = z
  .number()
  .min(SERVICE_ACCOUNT_MIN_LIMIT_USD)
  .max(SERVICE_ACCOUNT_MAX_MONTHLY_LIMIT_USD)
  .nullable()
  .optional();
