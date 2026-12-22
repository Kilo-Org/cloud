import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';

import {
  codingPlanCredentialFingerprint,
  requireCodingPlanFingerprintKey,
} from './coding-plan-fingerprint';

const RAW_KEY = Buffer.alloc(32, 7).toString('base64');

test('validates BYOK_ENCRYPTION_KEY is present and decodes to 32 bytes', () => {
  assert.throws(() => requireCodingPlanFingerprintKey({}), /BYOK_ENCRYPTION_KEY is not configured/);
  assert.throws(
    () =>
      requireCodingPlanFingerprintKey({
        BYOK_ENCRYPTION_KEY: Buffer.alloc(16).toString('base64'),
      }),
    /BYOK_ENCRYPTION_KEY must decode to 32 bytes/
  );
  assert.equal(requireCodingPlanFingerprintKey({ BYOK_ENCRYPTION_KEY: RAW_KEY }), RAW_KEY);
});

test('fingerprints with the raw BYOK_ENCRYPTION_KEY string, matching the application', () => {
  const plaintext = 'dev-seed:coding-plans:scenario:1';
  const expected = createHmac('sha256', RAW_KEY).update(plaintext).digest('hex');

  assert.equal(codingPlanCredentialFingerprint(RAW_KEY, plaintext), expected);
  assert.notEqual(
    codingPlanCredentialFingerprint(RAW_KEY, plaintext),
    createHmac('sha256', Buffer.from(RAW_KEY, 'base64')).update(plaintext).digest('hex')
  );
});
