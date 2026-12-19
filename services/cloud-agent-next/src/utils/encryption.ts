export {
  decryptWithPrivateKey,
  encryptWithPublicKey,
  EncryptionConfigurationError,
  EncryptionFormatError,
} from '@kilocode/encryption';
export type { EncryptedEnvelope } from '@kilocode/encryption';

// Local aliases for backward compatibility
export {
  EncryptionConfigurationError as DecryptionConfigurationError,
  EncryptionFormatError as DecryptionFormatError,
} from '@kilocode/encryption';
export type { EncryptedEnvelope as EncryptedSecretEnvelope } from '@kilocode/encryption';
