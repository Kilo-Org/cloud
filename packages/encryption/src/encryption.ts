import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  generateKeySync,
  publicEncrypt,
  privateDecrypt,
  constants,
  type KeyObject,
} from 'node:crypto';

export class EncryptionConfigurationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'EncryptionConfigurationError';
  }
}

export class EncryptionFormatError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'EncryptionFormatError';
  }
}

/**
 * Envelope encryption structure for RSA + AES encryption
 */
export const ENCRYPTED_ENVELOPE_ALGORITHM = 'rsa-aes-256-gcm';
export const ENCRYPTED_ENVELOPE_VERSION = 1;

export type EncryptedEnvelope = {
  encryptedData: string; // AES-encrypted value (base64)
  encryptedDEK: string; // RSA-encrypted DEK (base64)
  algorithm: typeof ENCRYPTED_ENVELOPE_ALGORITHM;
  version: typeof ENCRYPTED_ENVELOPE_VERSION;
};

export type EnvelopePrivateKey = string | Buffer | KeyObject;

/**
 * Validates the serialized envelope shape, naming the field that is wrong.
 * Parsing and decryption validate through it; construction builds from the same
 * constants, so the accepted and decryptable shapes cannot diverge.
 */
export function assertEncryptedEnvelope(value: unknown): asserts value is EncryptedEnvelope {
  if (value === null || typeof value !== 'object') {
    throw new EncryptionFormatError('Invalid envelope: must be an object');
  }

  const envelope = value as Record<string, unknown>;

  if (envelope.algorithm !== ENCRYPTED_ENVELOPE_ALGORITHM) {
    throw new EncryptionFormatError(
      `Unsupported algorithm: ${String(envelope.algorithm)}. Expected: ${ENCRYPTED_ENVELOPE_ALGORITHM}`
    );
  }

  if (envelope.version !== ENCRYPTED_ENVELOPE_VERSION) {
    throw new EncryptionFormatError(
      `Unsupported version: ${String(envelope.version)}. Expected: ${ENCRYPTED_ENVELOPE_VERSION}`
    );
  }

  if (
    typeof envelope.encryptedData !== 'string' ||
    envelope.encryptedData.length === 0 ||
    typeof envelope.encryptedDEK !== 'string' ||
    envelope.encryptedDEK.length === 0
  ) {
    throw new EncryptionFormatError('Invalid envelope: missing encryptedData or encryptedDEK');
  }
}

// ---- RSA envelope encryption (asymmetric) ----

/**
 * Encrypts data using envelope encryption (AES + RSA)
 * 1. Generate random AES-256 key (DEK - Data Encryption Key)
 * 2. Encrypt value with DEK using AES-256-GCM
 * 3. Encrypt DEK with RSA public key
 * 4. Return both encrypted data and encrypted DEK
 */
export function encryptWithPublicKey(
  value: string,
  publicKeyPem: string | Buffer,
  aad?: string
): EncryptedEnvelope {
  if (!publicKeyPem) {
    throw new EncryptionConfigurationError('Public key parameter is required');
  }

  try {
    const dek = generateKeySync('aes', { length: 256 });
    const dekBuffer = dek.export();

    const iv = randomBytes(16);
    const cipher = createCipheriv('aes-256-gcm', dekBuffer, iv);
    if (aad !== undefined) {
      cipher.setAAD(Buffer.from(aad, 'utf8'));
    }

    let encrypted = cipher.update(value, 'utf8');
    encrypted = Buffer.concat([encrypted, cipher.final()]);

    const authTag = cipher.getAuthTag();

    const encryptedDataBuffer = Buffer.concat([iv, encrypted, authTag]);
    const encryptedData = encryptedDataBuffer.toString('base64');

    const encryptedDEKBuffer = publicEncrypt(
      {
        key: publicKeyPem,
        padding: constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256',
      },
      dekBuffer
    );
    const encryptedDEK = encryptedDEKBuffer.toString('base64');

    return {
      encryptedData,
      encryptedDEK,
      algorithm: ENCRYPTED_ENVELOPE_ALGORITHM,
      version: ENCRYPTED_ENVELOPE_VERSION,
    };
  } catch (error) {
    if (error instanceof Error) {
      throw new EncryptionConfigurationError(`Encryption failed: ${error.message}`, {
        cause: error,
      });
    }
    throw new EncryptionConfigurationError('Encryption failed with unknown error');
  }
}

/**
 * Unwraps the envelope DEK with the RSA private key. Callers that cache the
 * unwrapped key are responsible for zeroing it once it is no longer needed.
 */
export function decryptEnvelopeDek(encryptedDEK: string, privateKey: EnvelopePrivateKey): Buffer {
  return privateDecrypt(
    {
      key: privateKey,
      padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256',
    },
    Buffer.from(encryptedDEK, 'base64')
  );
}

/**
 * Decrypts envelope data with an already-unwrapped DEK. Shared by the
 * private-key and cached-key paths so the wire layout cannot diverge.
 */
export function decryptEnvelopeWithDek(
  envelope: EncryptedEnvelope,
  dek: Uint8Array,
  aad?: string
): string {
  assertEncryptedEnvelope(envelope);

  const encryptedDataBuffer = Buffer.from(envelope.encryptedData, 'base64');

  // Extract iv (first 16 bytes), encrypted data, and authTag (last 16 bytes)
  if (encryptedDataBuffer.length < 32) {
    throw new EncryptionFormatError('Invalid encrypted data: too short');
  }

  const iv = encryptedDataBuffer.subarray(0, 16);
  const authTag = encryptedDataBuffer.subarray(encryptedDataBuffer.length - 16);
  const encryptedData = encryptedDataBuffer.subarray(16, encryptedDataBuffer.length - 16);

  const decipher = createDecipheriv('aes-256-gcm', dek, iv);
  if (aad !== undefined) {
    decipher.setAAD(Buffer.from(aad, 'utf8'));
  }
  decipher.setAuthTag(authTag);

  let decrypted = decipher.update(encryptedData, undefined, 'utf8');
  decrypted += decipher.final('utf8');

  return decrypted;
}

/**
 * Decrypts envelope-encrypted data using RSA private key
 * 1. Decrypt DEK using private key
 * 2. Decrypt data using decrypted DEK
 */
export function decryptWithPrivateKey(
  envelope: EncryptedEnvelope,
  privateKeyPem: EnvelopePrivateKey,
  aad?: string
): string {
  if (!privateKeyPem) {
    throw new EncryptionConfigurationError('Private key parameter is required');
  }

  assertEncryptedEnvelope(envelope);

  try {
    const dekBuffer = decryptEnvelopeDek(envelope.encryptedDEK, privateKeyPem);
    return decryptEnvelopeWithDek(envelope, dekBuffer, aad);
  } catch (error) {
    if (error instanceof EncryptionFormatError) {
      throw error;
    }
    if (error instanceof Error) {
      throw new EncryptionConfigurationError(`Decryption failed: ${error.message}`, {
        cause: error,
      });
    }
    throw new EncryptionConfigurationError('Decryption failed with unknown error');
  }
}

// ---- Symmetric encryption ----

/**
 * Encrypts a value using AES-256-GCM with a symmetric key.
 * Format: iv:authTag:encrypted (all base64)
 */
export function encryptWithSymmetricKey(value: string, keyBase64: string): string {
  if (!keyBase64) {
    throw new EncryptionConfigurationError('Encryption key is required');
  }

  const key = Buffer.from(keyBase64, 'base64');
  if (key.length !== 32) {
    throw new EncryptionConfigurationError('Encryption key must be exactly 32 bytes (256 bits)');
  }

  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-gcm', key, iv);

  let encrypted = cipher.update(value, 'utf8', 'base64');
  encrypted += cipher.final('base64');

  const authTag = cipher.getAuthTag();

  return `${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted}`;
}

/**
 * Decrypts a value encrypted with encryptWithSymmetricKey.
 */
export function decryptWithSymmetricKey(encryptedValue: string, keyBase64: string): string {
  if (!keyBase64) {
    throw new EncryptionConfigurationError('Encryption key is required');
  }

  const parts = encryptedValue.split(':');
  if (parts.length !== 3) {
    throw new EncryptionFormatError(
      'Invalid encrypted value format: expected iv:authTag:encrypted'
    );
  }
  const [ivBase64, authTagBase64, encrypted] = parts;

  const iv = Buffer.from(ivBase64, 'base64');
  const authTag = Buffer.from(authTagBase64, 'base64');
  const key = Buffer.from(keyBase64, 'base64');

  if (key.length !== 32) {
    throw new EncryptionConfigurationError('Encryption key must be exactly 32 bytes (256 bits)');
  }

  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);

  let decrypted = decipher.update(encrypted, 'base64', 'utf8');
  decrypted += decipher.final('utf8');

  return decrypted;
}

// ---- Helpers for batch decryption ----

/**
 * Decrypt all encrypted secrets and return them as a plain Record<string, string>.
 */
export function decryptSecrets(
  encryptedSecrets: Record<string, EncryptedEnvelope>,
  privateKeyPem: string | Buffer
): Record<string, string> {
  const result: Record<string, string> = {};

  for (const [key, envelope] of Object.entries(encryptedSecrets)) {
    result[key] = decryptWithPrivateKey(envelope, privateKeyPem);
  }

  return result;
}

/**
 * Merge plaintext env vars with decrypted secrets.
 * Decrypted secrets override plaintext env vars if there are conflicts.
 */
export function mergeEnvVarsWithSecrets(
  envVars: Record<string, string> | undefined,
  encryptedSecrets: Record<string, EncryptedEnvelope> | undefined,
  privateKeyPem: string | Buffer | undefined
): Record<string, string> {
  const result: Record<string, string> = { ...(envVars ?? {}) };

  if (encryptedSecrets && Object.keys(encryptedSecrets).length > 0) {
    if (!privateKeyPem) {
      throw new EncryptionConfigurationError(
        'Private key is required to decrypt encrypted secrets'
      );
    }

    const decrypted = decryptSecrets(encryptedSecrets, privateKeyPem);

    for (const [key, value] of Object.entries(decrypted)) {
      result[key] = value;
    }
  }

  return result;
}
