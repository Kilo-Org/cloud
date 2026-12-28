import { describe, expect, it } from '@jest/globals';
import {
  ORGANIZATION_SERVICE_FEE_EXEMPTION_REASON_MAX_LENGTH,
  ORGANIZATION_SERVICE_FEE_EXEMPTION_REASON_MIN_LENGTH,
} from '@kilocode/web-shared/lib/service-fees/constants';
import {
  canSubmitServiceFeeExemption,
  resolveServiceFeeExemptionDialogOpenChange,
  SERVICE_FEE_EXEMPTION_REASON_MAX_LENGTH,
  SERVICE_FEE_EXEMPTION_REASON_MIN_LENGTH,
  shouldBlockServiceFeeExemptionDialogDismiss,
} from './OrganizationAdminServiceFeeExemption.dialog-state';

describe('resolveServiceFeeExemptionDialogOpenChange', () => {
  it('ignores close requests while the mutation is pending', () => {
    expect(
      resolveServiceFeeExemptionDialogOpenChange({ requestedOpen: false, isMutationPending: true })
    ).toBeNull();
  });

  it('ignores reopen requests while the mutation is pending so state is never reset mid-flight', () => {
    expect(
      resolveServiceFeeExemptionDialogOpenChange({ requestedOpen: true, isMutationPending: true })
    ).toBeNull();
  });

  it('resets the mutation only when the dialog opens while idle', () => {
    expect(
      resolveServiceFeeExemptionDialogOpenChange({ requestedOpen: true, isMutationPending: false })
    ).toEqual({ open: true, resetMutation: true });
  });

  it('closes without resetting the mutation while idle', () => {
    expect(
      resolveServiceFeeExemptionDialogOpenChange({
        requestedOpen: false,
        isMutationPending: false,
      })
    ).toEqual({ open: false, resetMutation: false });
  });
});

describe('shouldBlockServiceFeeExemptionDialogDismiss', () => {
  it('blocks Escape, overlay pointer-down, and outside interaction only while pending', () => {
    expect(shouldBlockServiceFeeExemptionDialogDismiss({ isMutationPending: true })).toBe(true);
    expect(shouldBlockServiceFeeExemptionDialogDismiss({ isMutationPending: false })).toBe(false);
  });
});

describe('canSubmitServiceFeeExemption', () => {
  it('exposes the canonical reason length bounds to client components', () => {
    expect(ORGANIZATION_SERVICE_FEE_EXEMPTION_REASON_MIN_LENGTH).toBe(3);
    expect(ORGANIZATION_SERVICE_FEE_EXEMPTION_REASON_MAX_LENGTH).toBe(500);
    expect(SERVICE_FEE_EXEMPTION_REASON_MIN_LENGTH).toBe(
      ORGANIZATION_SERVICE_FEE_EXEMPTION_REASON_MIN_LENGTH
    );
    expect(SERVICE_FEE_EXEMPTION_REASON_MAX_LENGTH).toBe(
      ORGANIZATION_SERVICE_FEE_EXEMPTION_REASON_MAX_LENGTH
    );
  });

  it('rejects a pending mutation even with a valid reason to prevent duplicates', () => {
    expect(
      canSubmitServiceFeeExemption({
        trimmedReasonLength: SERVICE_FEE_EXEMPTION_REASON_MIN_LENGTH,
        isMutationPending: true,
      })
    ).toBe(false);
  });

  it('enforces the trimmed reason length bounds while idle', () => {
    const idle = { isMutationPending: false };
    expect(
      canSubmitServiceFeeExemption({
        trimmedReasonLength: 2,
        ...idle,
      })
    ).toBe(false);
    expect(
      canSubmitServiceFeeExemption({
        trimmedReasonLength: 3,
        ...idle,
      })
    ).toBe(true);
    expect(
      canSubmitServiceFeeExemption({
        trimmedReasonLength: 500,
        ...idle,
      })
    ).toBe(true);
    expect(
      canSubmitServiceFeeExemption({
        trimmedReasonLength: 501,
        ...idle,
      })
    ).toBe(false);
  });
});
