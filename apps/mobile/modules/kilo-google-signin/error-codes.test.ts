/* eslint-disable import/no-nodejs-modules -- parity check reads native sources at test time, never bundled into the app */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  checkGoogleSignInErrorCodes,
  validateGoogleSignInErrorCodes,
} from '../../scripts/generate-google-signin-error-codes.mjs';
import { GOOGLE_SIGN_IN_ERROR_CODES } from './src/google-signin-error-codes';

const catalog: string[] = JSON.parse(
  readFileSync(new URL('google-signin-error-codes.json', import.meta.url), 'utf8')
);
const kotlinModuleSource = readFileSync(
  new URL(
    'android/src/main/java/expo/modules/kilogooglesignin/KiloGoogleSignInModule.kt',
    import.meta.url
  ),
  'utf8'
);
const swiftModuleSource = readFileSync(
  new URL('ios/KiloGoogleSignInModule.swift', import.meta.url),
  'utf8'
);
const clientSource = readFileSync(
  new URL('../../src/lib/auth/google-signin-client.ts', import.meta.url),
  'utf8'
);

function toScreamingSnake(name: string): string {
  return name
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replaceAll(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toUpperCase();
}

describe('Google Sign-In error code catalog parity', () => {
  it('keeps the canonical catalog unique and in the expected order', () => {
    expect(catalog).toEqual([
      'InvalidArgument',
      'NoActivity',
      'NoPresenter',
      'Canceled',
      'Unavailable',
      'MissingToken',
      'Failed',
    ]);
  });

  it('matches the generated TypeScript error code mapping', () => {
    expect(GOOGLE_SIGN_IN_ERROR_CODES).toEqual({
      INVALID_ARGUMENT: 'ERR_GOOGLE_SIGN_IN_INVALID_ARGUMENT',
      NO_ACTIVITY: 'ERR_GOOGLE_SIGN_IN_NO_ACTIVITY',
      NO_PRESENTER: 'ERR_GOOGLE_SIGN_IN_NO_PRESENTER',
      CANCELED: 'ERR_GOOGLE_SIGN_IN_CANCELED',
      UNAVAILABLE: 'ERR_GOOGLE_SIGN_IN_UNAVAILABLE',
      MISSING_TOKEN: 'ERR_GOOGLE_SIGN_IN_MISSING_TOKEN',
      FAILED: 'ERR_GOOGLE_SIGN_IN_FAILED',
    });
  });

  it('derives every wire code from the canonical catalog', () => {
    for (const name of catalog) {
      const key = toScreamingSnake(name);
      expect(GOOGLE_SIGN_IN_ERROR_CODES[key as keyof typeof GOOGLE_SIGN_IN_ERROR_CODES]).toBe(
        `ERR_GOOGLE_SIGN_IN_${key}`
      );
    }
  });

  it('references generated constants without hardcoded literals in every consumer', () => {
    expect(kotlinModuleSource).toContain('GoogleSignInErrorCodes.');
    expect(kotlinModuleSource).not.toContain('ERR_GOOGLE_SIGN_IN_');
    expect(swiftModuleSource).toContain('GoogleSignInErrorCodes.');
    expect(swiftModuleSource).not.toContain('ERR_GOOGLE_SIGN_IN_');
    expect(clientSource).toContain('GOOGLE_SIGN_IN_ERROR_CODES.');
    expect(clientSource).not.toContain('ERR_GOOGLE_SIGN_IN_');
  });

  it('keeps generated constants and handwritten consumers aligned with the catalog', () => {
    expect(checkGoogleSignInErrorCodes()).toEqual([]);
  });

  it('rejects malformed, duplicate, or identifier-colliding category names', () => {
    expect(() => validateGoogleSignInErrorCodes('Canceled' as unknown as string[])).toThrow(
      /expected an array/
    );
    expect(() => validateGoogleSignInErrorCodes([])).toThrow(/at least one/);
    expect(() => validateGoogleSignInErrorCodes(['canceled'])).toThrow(/PascalCase/);
    expect(() => validateGoogleSignInErrorCodes(['Canceled', 'Canceled'])).toThrow(/duplicate/);
    expect(() => validateGoogleSignInErrorCodes(['Ab', 'AB'])).toThrow(
      /both derive the SCREAMING_SNAKE identifier "AB"/
    );
  });
});
