import {
  SUPPORT_REASON_MAX_LENGTH,
  SUPPORT_REASON_MIN_LENGTH,
  validateSupportReason,
} from '@kilocode/web-shared/lib/admin/support-access';

export { SUPPORT_REASON_MAX_LENGTH, SUPPORT_REASON_MIN_LENGTH, validateSupportReason };

export function missingSupportRequestRequirements(params: {
  organizationId: string;
  reason: string;
  durationError?: string;
}): string[] {
  const missing: string[] = [];
  if (!params.organizationId) missing.push('Select an organization');
  const reasonResult = validateSupportReason(params.reason);
  if (!reasonResult.valid) {
    if (reasonResult.error === 'too_short') {
      const reasonLength = reasonResult.trimmed.length;
      missing.push(
        `Reason needs at least ${SUPPORT_REASON_MIN_LENGTH} characters (${reasonLength}/${SUPPORT_REASON_MIN_LENGTH})`
      );
    } else if (reasonResult.error === 'too_long') {
      missing.push(`Reason must be at most ${SUPPORT_REASON_MAX_LENGTH} characters`);
    } else {
      missing.push('Reason must not contain email addresses');
    }
  }
  if (params.durationError) missing.push(params.durationError);
  return missing;
}
