/**
 * Envelope encryption structure for RSA + AES encryption.
 *
 * Kept free of Node builtins so edge- and browser-safe subpaths (such as
 * `@kilocode/encryption/gcp-kms`) can validate the legacy envelope shape
 * without pulling `node:crypto` into client bundles.
 */
export const ENCRYPTED_ENVELOPE_ALGORITHM = 'rsa-aes-256-gcm';
export const ENCRYPTED_ENVELOPE_VERSION = 1;

export type EncryptedEnvelope = {
  encryptedData: string; // AES-encrypted value (base64)
  encryptedDEK: string; // RSA-encrypted DEK (base64)
  algorithm: typeof ENCRYPTED_ENVELOPE_ALGORITHM;
  version: typeof ENCRYPTED_ENVELOPE_VERSION;
};
