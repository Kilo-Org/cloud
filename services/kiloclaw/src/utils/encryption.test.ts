import { describe, it, expect, beforeAll } from 'vitest';
import { generateKeyPairSync, publicEncrypt, randomBytes, createCipheriv, constants } from 'crypto';
import type { LegacyRsaEnvelope as EncryptedEnvelope } from '../schemas/instance-config';
import {
  decryptWithPrivateKey,
  EncryptionConfigurationError,
  EncryptionFormatError,
} from './encryption';

/**
 * Helper: encrypt a string using the same RSA+AES envelope scheme
 * used by the shared lib (src/lib/encryption.ts). This allows us
 * to test decryption without importing the shared encryption module.
 */
function encryptForTest(value: string, publicKeyPem: string): EncryptedEnvelope {
  const dek = randomBytes(32);
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-gcm', dek, iv);
  let encrypted = cipher.update(value, 'utf8');
  encrypted = Buffer.concat([encrypted, cipher.final()]);
  const authTag = cipher.getAuthTag();
  const encryptedDataBuffer = Buffer.concat([iv, encrypted, authTag]);
  const encryptedDEKBuffer = publicEncrypt(
    { key: publicKeyPem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    dek
  );
  return {
    encryptedData: encryptedDataBuffer.toString('base64'),
    encryptedDEK: encryptedDEKBuffer.toString('base64'),
    algorithm: 'rsa-aes-256-gcm',
    version: 1,
  };
}

describe('encryption utilities', () => {
  let publicKey: string;
  let privateKey: string;
  let wrongPrivateKey: string;

  beforeAll(() => {
    const pair = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    publicKey = pair.publicKey;
    privateKey = pair.privateKey;

    const wrongPair = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    wrongPrivateKey = wrongPair.privateKey;
  });

  describe('decryptWithPrivateKey', () => {
    it('decrypts an encrypted value correctly', () => {
      const envelope = encryptForTest('hello secret', publicKey);
      expect(decryptWithPrivateKey(envelope, privateKey)).toBe('hello secret');
    });

    it('handles empty string', () => {
      const envelope = encryptForTest('', publicKey);
      expect(decryptWithPrivateKey(envelope, privateKey)).toBe('');
    });

    it('handles unicode and special characters', () => {
      const values = ['Hello 世界!', 'Emoji 🔐🚀', 'Special: !@#$%^&*()'];
      for (const value of values) {
        const envelope = encryptForTest(value, publicKey);
        expect(decryptWithPrivateKey(envelope, privateKey)).toBe(value);
      }
    });

    it('handles long strings', () => {
      const longValue = 'x'.repeat(10000);
      const envelope = encryptForTest(longValue, publicKey);
      expect(decryptWithPrivateKey(envelope, privateKey)).toBe(longValue);
    });

    it('throws EncryptionConfigurationError for empty private key', () => {
      const envelope = encryptForTest('test', publicKey);
      expect(() => decryptWithPrivateKey(envelope, '')).toThrow(EncryptionConfigurationError);
      expect(() => decryptWithPrivateKey(envelope, '')).toThrow(
        'Private key parameter is required'
      );
    });

    it('throws EncryptionConfigurationError for wrong private key', () => {
      const envelope = encryptForTest('test', publicKey);
      expect(() => decryptWithPrivateKey(envelope, wrongPrivateKey)).toThrow(
        EncryptionConfigurationError
      );
      expect(() => decryptWithPrivateKey(envelope, wrongPrivateKey)).toThrow('Decryption failed');
    });

    it('throws EncryptionFormatError for null envelope', () => {
      expect(() => decryptWithPrivateKey(null as unknown as EncryptedEnvelope, privateKey)).toThrow(
        EncryptionFormatError
      );
    });

    it('throws EncryptionFormatError for unsupported algorithm', () => {
      const envelope = encryptForTest('test', publicKey);
      const bad = { ...envelope, algorithm: 'aes-128-cbc' } as unknown as EncryptedEnvelope;
      expect(() => decryptWithPrivateKey(bad, privateKey)).toThrow(EncryptionFormatError);
      expect(() => decryptWithPrivateKey(bad, privateKey)).toThrow('Unsupported algorithm');
    });

    it('throws EncryptionFormatError for unsupported version', () => {
      const envelope = encryptForTest('test', publicKey);
      const bad = { ...envelope, version: 2 } as unknown as EncryptedEnvelope;
      expect(() => decryptWithPrivateKey(bad, privateKey)).toThrow(EncryptionFormatError);
      expect(() => decryptWithPrivateKey(bad, privateKey)).toThrow('Unsupported version');
    });

    it('throws EncryptionFormatError for missing encryptedData', () => {
      const envelope = encryptForTest('test', publicKey);
      const bad = { ...envelope, encryptedData: '' };
      expect(() => decryptWithPrivateKey(bad, privateKey)).toThrow(EncryptionFormatError);
    });
  });
});
