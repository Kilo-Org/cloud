import { describe, expect, test } from '@jest/globals';
import {
  APPROVAL_CONFIRMATION_EXPIRED_MESSAGE,
  UTS_STEP_UP_REQUIRED_MESSAGE,
} from '@kilocode/web-shared/lib/admin/admin-step-up-messages';
import {
  StsConfirmationExpiredError,
  StsStaffStepUpRequiredError,
} from '@/lib/admin-secrets/sts-secret-crud-client';
import { InternalReadProxyStepUpRequiredError } from '@/lib/internal-read-proxy/client';
import { formatSecretCrudRefusal } from '@/lib/admin-secrets/creation-guidance';

describe('admin step-up messages', () => {
  test('the shared constants keep the existing wire values', () => {
    expect(UTS_STEP_UP_REQUIRED_MESSAGE).toBe('uts_step_up_required');
    expect(APPROVAL_CONFIRMATION_EXPIRED_MESSAGE).toBe('approval_confirmation_expired');
  });

  test('client error classes and refusal guidance use the shared wire messages', () => {
    expect(new StsStaffStepUpRequiredError().message).toBe(UTS_STEP_UP_REQUIRED_MESSAGE);
    expect(new StsConfirmationExpiredError().message).toBe(APPROVAL_CONFIRMATION_EXPIRED_MESSAGE);
    expect(new InternalReadProxyStepUpRequiredError().message).toBe(UTS_STEP_UP_REQUIRED_MESSAGE);
    expect(formatSecretCrudRefusal(UTS_STEP_UP_REQUIRED_MESSAGE, '/workloads/web')).toContain(
      'Sign in again in this browser'
    );
  });
});
