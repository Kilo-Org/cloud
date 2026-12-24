import { i18n } from '@/i18n';
import { formatNumber, normalizeLocalizedNumber, parseLocalizedNumber } from '@/lib/format';
import { knownServerErrorMessage } from '@/lib/server-error-copy';
import { readTrpcErrorField } from '@/lib/trpc-error';

export type MemberLimitPeriod = 'daily' | 'monthly';

const maxLimitUsd = { daily: 2000, monthly: 100_000 };

function rangeError(period: MemberLimitPeriod): string {
  return i18n.t('organization.memberLimit.rangeError', {
    max: formatNumber(maxLimitUsd[period], i18n.language),
  });
}

// A blank field disables Save — it does NOT remove the limit. Removal only
// happens via the explicit "Remove limit" button, so clearing the input by
// mistake can never silently drop a configured money limit on Save.
export function limitError(
  value: string,
  hasCurrentLimit: boolean,
  period: MemberLimitPeriod = 'daily'
): string | null {
  const trimmed = value.trim();
  if (trimmed === '') {
    // Only a member that already has a limit sees the "Remove limit" button, so
    // the blank message must not point at it when the button is absent.
    if (hasCurrentLimit) {
      return i18n.t('organization.memberLimit.blankError');
    }
    return period === 'monthly'
      ? rangeError(period)
      : i18n.t('organization.memberLimit.blankWithoutLimitError', {
          max: formatNumber(maxLimitUsd.daily, i18n.language),
        });
  }
  const normalized = normalizeLocalizedNumber(trimmed, i18n.language);
  if (normalized === null) {
    return rangeError(period);
  }
  const parsed = Number(normalized);
  if (parsed < 0 || parsed > maxLimitUsd[period]) {
    return rangeError(period);
  }
  const fraction = normalized.split('.')[1];
  if (fraction !== undefined && /[1-9]/.test(fraction.slice(2))) {
    return i18n.t('organization.memberLimit.centPrecisionError');
  }
  return null;
}

export function parseLimit(value: string): number | null {
  const trimmed = value.trim();
  return trimmed === '' ? null : parseLocalizedNumber(trimmed, i18n.language);
}

/** Where a failed save belongs and what it says, both localized. */
export type SaveErrorCopy = Readonly<{
  field: 'limit' | 'form';
  message: string;
}>;

/**
 * A save rejected by the input schema is a value outside the allowed range, so
 * it belongs on the field, with the sentence the field's own rule uses. Another
 * failure the app can name — a lapsed plan, a lost authority — gets its own
 * line; everything else falls back to the settings line. The raw server message
 * never reaches the UI: a schema rejection carries a JSON array of zod issues,
 * not a sentence.
 *
 * `canManageBilling` picks the reader's copy for the one sentence that depends
 * on the role: the plan refusal offers the step to a reader who can take it and
 * names the owner who can to everyone else.
 */
export function saveErrorCopy(
  error: unknown,
  canManageBilling = false,
  period: MemberLimitPeriod = 'daily'
): SaveErrorCopy {
  if (readTrpcErrorField(error, 'code') === 'BAD_REQUEST') {
    return {
      field: 'limit',
      message: rangeError(period),
    };
  }
  return {
    field: 'form',
    message:
      knownServerErrorMessage(error, canManageBilling) ?? i18n.t('common.couldNotSaveSetting'),
  };
}
