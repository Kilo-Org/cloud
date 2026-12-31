/* eslint-disable import/no-nodejs-modules -- parity check reads native sources at test time, never bundled into the app */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  checkGoogleSignInErrorCodes,
  generateSwiftSource,
  validateGoogleSignInErrorCodes,
} from '../../scripts/generate-google-signin-error-codes.mjs';
import { GOOGLE_SIGN_IN_ERROR_CODES } from './src/google-signin-error-codes';

const catalog: string[] = JSON.parse(
  readFileSync(new URL('google-signin-error-codes.json', import.meta.url), 'utf8')
);

describe('Google Sign-In error code catalog parity', () => {
  it('keeps the canonical catalog unique and in the expected order', () => {
    expect(new Set(catalog).size).toBe(catalog.length);
    expect(catalog).toEqual([
      'ERR_GOOGLE_SIGN_IN_INVALID_ARGUMENT',
      'ERR_GOOGLE_SIGN_IN_NO_ACTIVITY',
      'ERR_GOOGLE_SIGN_IN_NO_PRESENTER',
      'ERR_GOOGLE_SIGN_IN_CANCELED',
      'ERR_GOOGLE_SIGN_IN_MISSING_TOKEN',
      'ERR_GOOGLE_SIGN_IN_UNAVAILABLE',
      'ERR_GOOGLE_SIGN_IN_FAILED',
    ]);
  });

  it('matches the generated TypeScript GOOGLE_SIGN_IN_ERROR_CODES object', () => {
    expect(GOOGLE_SIGN_IN_ERROR_CODES).toEqual({
      invalidArgument: 'ERR_GOOGLE_SIGN_IN_INVALID_ARGUMENT',
      noActivity: 'ERR_GOOGLE_SIGN_IN_NO_ACTIVITY',
      noPresenter: 'ERR_GOOGLE_SIGN_IN_NO_PRESENTER',
      canceled: 'ERR_GOOGLE_SIGN_IN_CANCELED',
      missingToken: 'ERR_GOOGLE_SIGN_IN_MISSING_TOKEN',
      unavailable: 'ERR_GOOGLE_SIGN_IN_UNAVAILABLE',
      failed: 'ERR_GOOGLE_SIGN_IN_FAILED',
    });
  });

  it('keeps generated constants and native/TypeScript consumers aligned with google-signin-error-codes.json', () => {
    expect(checkGoogleSignInErrorCodes()).toEqual([]);
  });

  it('escapes Swift reserved keywords in generated constants', () => {
    const catalogWithKeyword = validateGoogleSignInErrorCodes(['ERR_GOOGLE_SIGN_IN_DEFAULT']);
    const swift = generateSwiftSource(catalogWithKeyword);
    expect(swift).toContain('static let `default` = "ERR_GOOGLE_SIGN_IN_DEFAULT"');
  });

  it('rejects duplicate and malformed codes', () => {
    expect(() =>
      validateGoogleSignInErrorCodes(['ERR_GOOGLE_SIGN_IN_AB', 'ERR_GOOGLE_SIGN_IN_AB'])
    ).toThrow(/duplicate Google Sign-In error code/);
    expect(() => validateGoogleSignInErrorCodes(['NOT_A_GOOGLE_CODE'])).toThrow(
      /ERR_GOOGLE_SIGN_IN_<SCREAMING_SNAKE> code/
    );
    expect(() => validateGoogleSignInErrorCodes([])).toThrow(/expected at least one/);
  });
});
