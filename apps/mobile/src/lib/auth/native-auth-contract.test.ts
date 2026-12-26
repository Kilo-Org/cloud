import { describe, expect, it } from 'vitest';

import { parseAuthError, parseEmailCodeResponse } from '@/lib/auth/native-auth-contract';

describe('parseEmailCodeResponse', () => {
  it('parses success without challengeId (legacy server)', () => {
    expect(parseEmailCodeResponse({ success: true })).toEqual({
      success: true,
      challengeId: undefined,
    });
  });

  it('parses success with challengeId', () => {
    expect(
      parseEmailCodeResponse({
        success: true,
        challengeId: 'c0000000-0000-4000-8000-000000000001',
      })
    ).toEqual({
      success: true,
      challengeId: 'c0000000-0000-4000-8000-000000000001',
    });
  });

  it('rejects success false', () => {
    expect(parseEmailCodeResponse({ success: false })).toBeNull();
  });

  it('rejects invalid challengeId format', () => {
    expect(parseEmailCodeResponse({ success: true, challengeId: 'not-a-uuid' })).toBeNull();
  });

  it.each([undefined, null, {}, { success: 'true' }])('rejects malformed response %j', value => {
    expect(parseEmailCodeResponse(value)).toBeNull();
  });
});

describe('parseAuthError', () => {
  it('returns the code and ssoOrganizationId for an SSO error', () => {
    expect(parseAuthError({ error: 'SSO_ERROR', ssoOrganizationId: 'org_1' })).toEqual({
      code: 'SSO_ERROR',
      ssoOrganizationId: 'org_1',
    });
  });

  it('tolerates the absence of ssoOrganizationId', () => {
    expect(parseAuthError({ error: 'BLOCKED' })).toEqual({ code: 'BLOCKED' });
  });

  it('returns the step-up methods and keeps the code when they are malformed', () => {
    expect(parseAuthError({ error: 'SIGNUP-STEP-UP', methods: ['google', 'apple'] })).toEqual({
      code: 'SIGNUP-STEP-UP',
      signupMethods: ['google', 'apple'],
    });
    expect(parseAuthError({ error: 'SIGNUP-STEP-UP', methods: 'apple' })).toEqual({
      code: 'SIGNUP-STEP-UP',
    });
  });

  it('returns the unknown-key recovery hint when the server names it', () => {
    expect(
      parseAuthError({ error: 'ADMISSION_REQUIRED', recovery: 'IOS_ASSERTION_UNKNOWN_KEY' })
    ).toEqual({ code: 'ADMISSION_REQUIRED', recovery: 'IOS_ASSERTION_UNKNOWN_KEY' });
  });

  it('drops an unrecognised or malformed recovery hint without hiding the code', () => {
    expect(parseAuthError({ error: 'ADMISSION_REQUIRED', recovery: 'SOMETHING_ELSE' })).toEqual({
      code: 'ADMISSION_REQUIRED',
    });
    expect(parseAuthError({ error: 'ADMISSION_REQUIRED', recovery: 42 })).toEqual({
      code: 'ADMISSION_REQUIRED',
    });
    // No hint at all stays byte-identical to the pre-hint shape.
    expect(parseAuthError({ error: 'ADMISSION_REQUIRED' })).toEqual({
      code: 'ADMISSION_REQUIRED',
    });
  });

  it('returns undefined for null, undefined, and non-error objects', () => {
    expect(parseAuthError(null)).toBeUndefined();
    expect(parseAuthError(undefined)).toBeUndefined();
    expect(parseAuthError({ success: true })).toBeUndefined();
  });
});
