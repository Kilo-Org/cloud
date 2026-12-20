import {
  INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
  UTS_KEYS_REVOKE_KID_SCOPE,
} from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import {
  isStaffStepUpPurpose,
  stepUpPurposeForAdminPath,
  stepUpPurposeForScope,
} from '../../src/signin/step-up-purpose';

describe('staff step-up purpose lookup', () => {
  it('maps only explicitly registered scopes', () => {
    expect(stepUpPurposeForScope(INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE)).toBe(
      INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE
    );
    expect(stepUpPurposeForScope(UTS_KEYS_REVOKE_KID_SCOPE)).toBe(UTS_KEYS_REVOKE_KID_SCOPE);
    for (const scope of [
      'constructor',
      'toString',
      '__proto__',
      'hasOwnProperty',
      'uts:keys.unknown',
    ]) {
      expect(stepUpPurposeForScope(scope)).toBeNull();
    }
  });

  it('accepts only the registered purpose strings', () => {
    for (const value of [
      null,
      undefined,
      'generic',
      'staff',
      'constructor',
      'toString',
      '__proto__',
    ]) {
      expect(isStaffStepUpPurpose(value)).toBe(false);
    }
    for (const value of [INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE, UTS_KEYS_REVOKE_KID_SCOPE]) {
      expect(isStaffStepUpPurpose(value)).toBe(true);
    }
  });

  it('maps configured admin paths and their subpaths only', () => {
    expect(stepUpPurposeForAdminPath('/admin/read-proxy')).toBe(
      INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE
    );
    expect(stepUpPurposeForAdminPath('/admin/read-proxy/token')).toBe(
      INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE
    );
    expect(stepUpPurposeForAdminPath('/admin/signing-keys')).toBe(UTS_KEYS_REVOKE_KID_SCOPE);
    expect(stepUpPurposeForAdminPath('/admin/signing-keys/')).toBe(UTS_KEYS_REVOKE_KID_SCOPE);
    for (const pathname of [
      '/admin',
      '/admin/users',
      '/admin/read-proxy-v2',
      '/admin/signing-keys-v2',
    ]) {
      expect(stepUpPurposeForAdminPath(pathname)).toBeNull();
    }
  });
});
