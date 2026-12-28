import { describe, expect, it } from '@jest/globals';
import {
  STEP_UP_ERROR_CODES,
  STEP_UP_PURPOSES,
  type StepUpOperationBinding,
} from '@kilocode/web-shared/lib/admin/privileged-access';
import { PASSKEY_STEP_UP_ERROR_CODES } from '@kilocode/web-shared/lib/auth/passkey-step-up-error-codes';
import {
  parseStepUpRequirement,
  stepUpDialogDescription,
  stepUpDialogTitle,
  stepUpRequirementFromError,
} from './step-up-error';

describe('shared passkey and step-up refusal contract', () => {
  it('keeps the guard codes in order and aligned with the shared values', () => {
    expect(STEP_UP_ERROR_CODES).toEqual([
      'MFA_REQUIRED',
      'MFA_EXPIRED',
      PASSKEY_STEP_UP_ERROR_CODES.notEnrolled,
      PASSKEY_STEP_UP_ERROR_CODES.sessionUnbound,
      'BEARER_NOT_ALLOWED',
      'REAUTH_REQUIRED',
      'STEP_UP_UNAVAILABLE',
    ]);
    expect(PASSKEY_STEP_UP_ERROR_CODES.notEnrolled).toBe('NOT_ENROLLED');
    expect(PASSKEY_STEP_UP_ERROR_CODES.sessionUnbound).toBe('SESSION_UNBOUND');
    expect(PASSKEY_STEP_UP_ERROR_CODES.verificationFailed).toBe('VERIFICATION_FAILED');
  });
});

describe('stepUpRequirementFromError', () => {
  it('reads the formatter contract', () => {
    expect(
      stepUpRequirementFromError({
        data: {
          stepUp: {
            code: 'MFA_EXPIRED',
            actionClass: 'sensitive_write',
            purpose: 'operation',
            maxAgeSeconds: 300,
          },
        },
      })
    ).toEqual({
      code: 'MFA_EXPIRED',
      actionClass: 'sensitive_write',
      purpose: 'operation',
      maxAgeSeconds: 300,
    });
  });

  it.each([
    ['a non-object', 'error'],
    ['no data', {}],
    ['no stepUp field', { data: { code: 'FORBIDDEN' } }],
    ['an unknown code', { data: { stepUp: { code: 'SOMETHING_ELSE' } } }],
    ['a missing code', { data: { stepUp: { actionClass: 'platform_read' } } }],
  ])('ignores %s', (_label, error) => {
    expect(stepUpRequirementFromError(error)).toBeNull();
  });
});

describe('parseStepUpRequirement', () => {
  it('accepts every canonical error code and purpose', () => {
    for (const code of STEP_UP_ERROR_CODES) {
      for (const purpose of STEP_UP_PURPOSES) {
        expect(
          parseStepUpRequirement({
            code,
            actionClass: 'sensitive_write',
            purpose,
            maxAgeSeconds: 300,
          })
        ).toEqual({
          code,
          actionClass: 'sensitive_write',
          purpose,
          maxAgeSeconds: 300,
          binding: undefined,
        });
      }
    }
  });

  it('rejects an unknown error code or purpose', () => {
    expect(parseStepUpRequirement({ code: 'SOMETHING_ELSE' })).toBeNull();
    expect(parseStepUpRequirement({ code: 'MFA_REQUIRED', purpose: 'other' })).toBeNull();
  });
});

describe('step-up dialog copy', () => {
  it('names the action for every refusal', () => {
    for (const code of STEP_UP_ERROR_CODES) {
      expect(stepUpDialogTitle({ code })).not.toHaveLength(0);
      expect(stepUpDialogDescription({ code })).not.toHaveLength(0);
    }
  });

  const binding = {
    actionClass: 'sensitive_write',
    surface: 'trpc',
    route: 'admin.users.updateStatus',
    method: 'mutation',
    targetKind: 'user',
    targetId: 'user_123',
  } as const satisfies StepUpOperationBinding;

  it('names the route and target of a bound operation', () => {
    const description = stepUpDialogDescription({
      code: 'MFA_REQUIRED',
      actionClass: 'sensitive_write',
      purpose: 'operation',
      binding,
    });
    expect(description).toContain('Confirm it is you with your passkey to continue.');
    expect(description).toContain('admin.users.updateStatus');
    expect(description).toContain('user_123');
  });

  it('keeps the session sentence with no operation text', () => {
    const description = stepUpDialogDescription({
      code: 'MFA_REQUIRED',
      actionClass: 'sensitive_write',
      purpose: 'session',
    });
    expect(description).toBe('Confirm it is you with your passkey to continue.');
    expect(description).not.toContain('admin.users.updateStatus');
  });

  it('names the route alone when the binding has no target', () => {
    const description = stepUpDialogDescription({
      code: 'MFA_EXPIRED',
      actionClass: 'sensitive_write',
      purpose: 'operation',
      binding: { ...binding, targetKind: 'none', targetId: null },
    });
    expect(description).toContain('admin.users.updateStatus');
    expect(description).not.toContain('null');
  });
});
