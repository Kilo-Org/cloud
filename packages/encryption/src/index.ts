export {
  // Error classes
  EncryptionConfigurationError,
  EncryptionFormatError,

  // RSA envelope encryption
  ENCRYPTED_ENVELOPE_ALGORITHM,
  ENCRYPTED_ENVELOPE_VERSION,
  assertEncryptedEnvelope,
  encryptWithPublicKey,
  decryptEnvelopeDek,
  decryptEnvelopeWithDek,
  decryptWithPrivateKey,

  // Symmetric encryption
  encryptWithSymmetricKey,
  decryptWithSymmetricKey,

  // Batch helpers
  decryptSecrets,
  mergeEnvVarsWithSecrets,
} from './encryption';

export type { EncryptedEnvelope, EnvelopePrivateKey } from './encryption';

export { timingSafeEqual } from './timing-safe-equal';

export {
  serializeKeyedEnvelope,
  parseKeyedEnvelope,
  encryptKeyedEnvelope,
  decryptKeyedEnvelope,
  hasKeyedEnvelopePrivateKey,
} from './keyed-envelope';

export type {
  KeyedEnvelope,
  ActiveEnvelopePublicKey,
  EnvelopePrivateKeySlot,
  EnvelopePrivateKeySlots,
} from './keyed-envelope';

export {
  KILO_KMS_KEY_RING,
  KILO_KMS_KEY_NAMES,
  GCP_KMS_ENVELOPE_SCHEME,
  GCP_KMS_ENVELOPE_VERSION,
  GCP_KMS_IV_BYTES,
  GCP_KMS_TAG_BYTES,
  gcpKmsEnvelopeSchema,
  parseGcpKmsEnvelope,
  createGcpKmsEncrypter,
  createGcpKmsDecrypter,
  createGcpKmsDekSingleFlight,
  isLegacyRsaEnvelope,
  isGcpKmsEnvelope,
  classifyEnvelope,
  decryptDualEnvelope,
  createEncryptedEnvelopeSchema,
  encryptedEnvelopeSchema,
  anyEncryptedEnvelopeSchema,
  aadBoundGcpKmsEnvelopeSchema,
  aadBoundEnvelopeSchema,
  bindEnvelopeAad,
  buildAgentEnvVarAad,
  buildAgentNetworkSecretAad,
  buildAgentProfileVarAad,
  buildAgentProfileNetworkSecretAad,
  buildAgentProfileMcpSecretAad,
  buildAwsEc2PutSecretAad,
} from './gcp-kms';

export type {
  KiloKmsKeyName,
  AnyEncryptedEnvelope,
  EncryptedEnvelopeSchemaOptions,
  AadBoundGcpKmsEnvelope,
  AadBoundEnvelope,
  AgentProfileMcpSection,
  AgentEnvironmentAadOwner,
  GcpKmsEnvelope,
  GcpKmsEncrypter,
  PreparedGcpKmsSeal,
  GcpKmsDecrypter,
  GcpKmsCommonOptions,
  GcpKmsAuthOptions,
  GcpKmsTokenSourceAuth,
  GcpKmsFederatedAuth,
  GcpFederatedBinding,
  GcpKmsDecrypterOptions,
  GcpKmsDekCacheOptions,
  GcpKmsDekCache,
  GcpKmsDekFlight,
  GcpKmsDekSingleFlightOptions,
  GcpKmsDekSingleFlight,
  EnvelopeClassification,
  DualEnvelopeDecryptOptions,
} from './gcp-kms';

export { KMS_CALL_CONCURRENCY, mapWithKmsConcurrency } from './kms-concurrency';

export {
  GCP_CLOUD_PLATFORM_SCOPE,
  GCP_TOKEN_EXPIRY_MARGIN_MS,
  GCP_BEARER_TOKEN_PATTERN,
  gcpBearerTokenSchema,
  createVercelWifAccessTokenSource,
} from './gcp-kms-auth';

export type {
  GcpAccessToken,
  GcpAccessTokenSource,
  GcpFetch,
  VercelWifTokenMinter,
  VercelWifAccessTokenSourceOptions,
} from './gcp-kms-auth';

export {
  GcpKmsError,
  GcpKmsConfigurationError,
  GcpKmsFormatError,
  GcpKmsAuthError,
  GcpKmsRejectedError,
  GcpKmsIntegrityError,
  GcpKmsTransientError,
} from './gcp-kms-errors';

export type { GcpKmsErrorKind, GcpKmsIntegrityReason } from './gcp-kms-errors';

export {
  GITHUB_USER_TOKEN_ENVELOPE_SCHEME,
  buildGitHubUserTokenAad,
} from './github-user-token-envelope';

export type { GitHubUserTokenKind, GitHubUserTokenAppType } from './github-user-token-envelope';

export {
  SshSigningError,
  parseOpenSshEd25519PrivateKey,
  parseOpenSshEd25519PublicKey,
  parseOpenSshP384PublicKey,
  sshEd25519PublicKeyFromSpkiDer,
  sshP384PublicKeyFromSpkiDer,
  p384SshSignatureFromDer,
  generateOpenSshEd25519KeyPair,
  validateGitCommitForSigning,
  buildGitCommitSshSigPreimage,
  verifyGitCommitSshSigRawSignature,
  verifyGitCommitSshSig,
  signGitCommitSshSigWithRawSigner,
  signGitCommitSshSigWithP384Key,
  signGitCommitSshSig,
} from './ssh-signing';

export type {
  ParsedOpenSshEd25519PrivateKey,
  ParsedOpenSshEd25519PublicKey,
  RawEd25519Signer,
  SshSigningFailureReason,
  GitCommitValidationFailureReason,
  GitCommitValidationOptions,
  GitCommitValidationResult,
} from './ssh-signing';
