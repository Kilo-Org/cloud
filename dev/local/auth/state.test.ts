import assert from 'node:assert/strict';
import { test } from 'node:test';

import { resolveSharedSecret } from './state.js';

void test('resolveSharedSecret uses the env file value when the environment is unset', () => {
  assert.equal(
    resolveSharedSecret('NEXTAUTH_SECRET', { NEXTAUTH_SECRET: 'from-file' }, {}),
    'from-file'
  );
});

void test('resolveSharedSecret uses an environment value that matches the env file', () => {
  assert.equal(
    resolveSharedSecret(
      'NEXTAUTH_SECRET',
      { NEXTAUTH_SECRET: 'same' },
      { NEXTAUTH_SECRET: 'same' }
    ),
    'same'
  );
});

void test('resolveSharedSecret uses an environment value when the env file omits it', () => {
  assert.equal(
    resolveSharedSecret('NEXTAUTH_SECRET', {}, { NEXTAUTH_SECRET: 'from-env' }),
    'from-env'
  );
});

void test('resolveSharedSecret refuses a conflicting environment value without printing values', () => {
  assert.throws(
    () =>
      resolveSharedSecret(
        'NEXTAUTH_SECRET',
        { NEXTAUTH_SECRET: 'file-value-secret' },
        { NEXTAUTH_SECRET: 'env-value-secret' }
      ),
    error => {
      const message = String((error as Error).message);
      assert.match(message, /NEXTAUTH_SECRET is set in the environment and differs/);
      assert.doesNotMatch(message, /file-value-secret|env-value-secret/);
      return true;
    }
  );
});
