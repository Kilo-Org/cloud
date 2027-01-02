/**
 * Shared RSA envelope constants and wire shape. Kept free of Node built-ins so
 * entry points consumed by browser or Worker bundles can reuse them without
 * pulling `node:crypto` into the module graph.
 */
export const ENCRYPTED_ENVELOPE_ALGORITHM = 'rsa-aes-256-gcm';
export const ENCRYPTED_ENVELOPE_VERSION = 1;

export type EncryptedEnvelope = {
  encryptedData: string; // AES-encrypted value (base64)
  encryptedDEK: string; // RSA-encrypted DEK (base64)
  algorithm: typeof ENCRYPTED_ENVELOPE_ALGORITHM;
  version: typeof ENCRYPTED_ENVELOPE_VERSION;
};
