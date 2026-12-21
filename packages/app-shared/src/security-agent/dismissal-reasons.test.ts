import { describe, expect, it } from 'vitest';

import {
  isSecurityDismissalReason,
  SECURITY_DISMISSAL_REASONS,
  SecurityDismissalReasonSchema,
} from './dismissal-reasons';
import { getDismissalReasonLabel } from './presentation';

describe('security dismissal reasons contract', () => {
  it('keeps the stored GitHub reason codes in their stable order', () => {
    expect(SECURITY_DISMISSAL_REASONS).toEqual([
      'fix_started',
      'no_bandwidth',
      'tolerable_risk',
      'inaccurate',
      'not_used',
    ]);
  });

  it('accepts every canonical reason in the schema and rejects unknown codes', () => {
    for (const reason of SECURITY_DISMISSAL_REASONS) {
      expect(SecurityDismissalReasonSchema.parse(reason)).toBe(reason);
      expect(isSecurityDismissalReason(reason)).toBe(true);
    }
    expect(SecurityDismissalReasonSchema.safeParse('unknown_reason').success).toBe(false);
    expect(isSecurityDismissalReason('unknown_reason')).toBe(false);
  });

  it('has distinct presentation copy for every canonical reason so labels cannot drift', () => {
    for (const reason of SECURITY_DISMISSAL_REASONS) {
      expect(getDismissalReasonLabel(reason)).not.toBe(reason.replaceAll('_', ' '));
    }
  });
});
