import {
  SUPPORT_REASON_MAX_LENGTH,
  SUPPORT_REASON_MIN_LENGTH,
  validateSupportReason,
} from '@kilocode/web-shared/lib/admin/support-access';

export { SUPPORT_REASON_MAX_LENGTH, SUPPORT_REASON_MIN_LENGTH, validateSupportReason };

export function missingSupportReasonRequirements(reason: string): string[] {
  const reasonResult = validateSupportReason(reason);
  if (reasonResult.valid) return [];
  if (reasonResult.error === 'too_short') {
    const reasonLength = reasonResult.trimmed.length;
    return [
      `Reason needs at least ${SUPPORT_REASON_MIN_LENGTH} characters (${reasonLength}/${SUPPORT_REASON_MIN_LENGTH})`,
    ];
  }
  if (reasonResult.error === 'too_long') {
    return [`Reason must be at most ${SUPPORT_REASON_MAX_LENGTH} characters`];
  }
  return ['Reason must not contain email addresses'];
}

export function missingSupportRequestRequirements(params: {
  organizationId: string;
  reason: string;
  durationError?: string;
}): string[] {
  const missing: string[] = [];
  if (!params.organizationId) missing.push('Select an organization');
  missing.push(...missingSupportReasonRequirements(params.reason));
  if (params.durationError) missing.push(params.durationError);
  return missing;
}
