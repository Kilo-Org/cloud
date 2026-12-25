/**
 * Canonical service-account field and spending limits shared by server-side
 * validation schemas and client-side forms.
 *
 * This module must stay free of server-only and runtime dependencies so it can
 * be imported from client components without pulling in server code or Zod.
 */

export const SERVICE_ACCOUNT_NAME_MIN_LENGTH = 1;
export const SERVICE_ACCOUNT_NAME_MAX_LENGTH = 100;
export const SERVICE_ACCOUNT_DESCRIPTION_MAX_LENGTH = 500;
export const SERVICE_ACCOUNT_MIN_LIMIT_USD = 0;
export const SERVICE_ACCOUNT_MAX_DAILY_LIMIT_USD = 2_000;
export const SERVICE_ACCOUNT_MAX_MONTHLY_LIMIT_USD = 100_000;
