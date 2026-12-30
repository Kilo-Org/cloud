import { describe, expect, it } from 'vitest';
import {
  ENCRYPTED_ENVELOPE_ALGORITHM,
  ENCRYPTED_ENVELOPE_VERSION,
} from '../../src/encrypted-envelope';
import {
  classifyEnvelope,
  createEncryptedEnvelopeSchema,
  isLegacyRsaEnvelope,
} from '../../src/gcp-kms';

/**
 * Runs in real `workerd` without `nodejs_compat` (see `wrangler.test.jsonc`).
 * The `@kilocode/encryption/gcp-kms` subpath is imported by browser bundles and
 * Workers, so it must not transitively require Node builtins such as
 * `node:crypto`.
 */
describe('gcp-kms envelope helpers in workerd', () => {
  const legacyEnvelope = {
    encryptedData: 'ZGF0YQ==',
    encryptedDEK: 'ZGVr',
    algorithm: ENCRYPTED_ENVELOPE_ALGORITHM,
    version: ENCRYPTED_ENVELOPE_VERSION,
  };

  it('parses a legacy RSA envelope with the shared schema', () => {
    const parsed = createEncryptedEnvelopeSchema().parse(legacyEnvelope);
    expect(parsed).toEqual(legacyEnvelope);
  });

  it('classifies a legacy RSA envelope without the Node entrypoint', () => {
    expect(isLegacyRsaEnvelope(legacyEnvelope)).toBe(true);
    expect(classifyEnvelope(legacyEnvelope)).toBe('legacy-rsa');
  });
});
