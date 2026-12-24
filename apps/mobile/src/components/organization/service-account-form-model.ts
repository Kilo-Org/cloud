/**
 * The service account form's rules, apart from the screen so they can be tested
 * without a renderer: the bounds the server enforces on
 * `organizations.serviceAccounts.create` and `update`.
 */

import { hasVisibleText } from '@kilocode/app-shared/text';
import * as z from 'zod';

/** `ServiceAccountNameSchema.max(100)` on the server, and the field's `maxLength`. */
export const SERVICE_ACCOUNT_NAME_MAX_LENGTH = 100;

/** `ServiceAccountDescriptionSchema.max(500)` on the server. */
export const SERVICE_ACCOUNT_DESCRIPTION_MAX_LENGTH = 500;

/** `DailyLimitUsdSchema.max(2000)` on the server. */
export const SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD = 2000;

/** `MonthlyLimitUsdSchema.max(100_000)` on the server. */
export const SERVICE_ACCOUNT_MONTHLY_LIMIT_MAX_USD = 100_000;

/** A service account form's durable draft: its four text fields. */
export type ServiceAccountFormDraft = {
  name: string;
  description: string;
  dailyLimit: string;
  monthlyLimit: string;
};

const serviceAccountFormDraftSchema = z.strictObject({
  name: z.string(),
  description: z.string(),
  dailyLimit: z.string(),
  monthlyLimit: z.string(),
});

/** Shape guard for a stored service account form draft; another build's value is refused. */
export function isServiceAccountFormDraft(value: unknown): value is ServiceAccountFormDraft {
  return serviceAccountFormDraftSchema.safeParse(value).success;
}

export type ServiceAccountNameError = 'required' | 'controlCharacters' | 'tooLong' | null;

// eslint-disable-next-line no-control-regex -- reject control characters in trimmed names
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F]/;

/**
 * The name verdict the form shows, matching `ServiceAccountNameSchema`: trimmed
 * non-empty visible text with no ASCII control characters, at most 100 chars.
 */
export function serviceAccountNameError(name: string): ServiceAccountNameError {
  const trimmed = name.trim();
  if (!hasVisibleText(trimmed)) {
    return 'required';
  }
  if (CONTROL_CHARACTERS.test(trimmed)) {
    return 'controlCharacters';
  }
  return trimmed.length > SERVICE_ACCOUNT_NAME_MAX_LENGTH ? 'tooLong' : null;
}

export type OptionalLimitError = 'invalid' | 'outOfRange';

type OptionalLimitResult =
  | { readonly ok: true; readonly value: number | null }
  | { readonly ok: false; readonly error: OptionalLimitError };

/**
 * Parse an optional USD limit field. A blank value clears the limit to `null`;
 * anything else must be a finite number within the server's inclusive bounds.
 */
export function parseOptionalLimitUsd(raw: string, max: number): OptionalLimitResult {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return { ok: true, value: null };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return { ok: false, error: 'invalid' };
  }
  if (parsed < 0 || parsed > max) {
    return { ok: false, error: 'outOfRange' };
  }
  return { ok: true, value: parsed };
}

/** Whether a service account form holds a change against the account it opened with. */
export function isServiceAccountFormDirty(
  values: ServiceAccountFormDraft,
  initial: ServiceAccountFormDraft | null
): boolean {
  if (initial === null) {
    return (
      values.name.trim().length > 0 ||
      values.description.trim().length > 0 ||
      values.dailyLimit.trim().length > 0 ||
      values.monthlyLimit.trim().length > 0
    );
  }
  return (
    values.name !== initial.name ||
    values.description !== initial.description ||
    values.dailyLimit.trim() !== initial.dailyLimit.trim() ||
    values.monthlyLimit.trim() !== initial.monthlyLimit.trim()
  );
}

/** The text input value for a saved limit, or blank when the account is unlimited. */
export function limitInputValue(limitUsd: number | null): string {
  return limitUsd === null ? '' : String(limitUsd);
}
