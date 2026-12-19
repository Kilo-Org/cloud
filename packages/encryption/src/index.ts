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
} from './keyed-envelope';

export type {
  KeyedEnvelope,
  ActiveEnvelopePublicKey,
  EnvelopePrivateKeySlot,
  EnvelopePrivateKeySlots,
} from './keyed-envelope';

export {
  GCP_KMS_ENVELOPE_SCHEME,
  GCP_KMS_ENVELOPE_VERSION,
  GCP_KMS_IV_BYTES,
  GCP_KMS_TAG_BYTES,
  gcpKmsEnvelopeSchema,
  parseGcpKmsEnvelope,
  createGcpKmsEncrypter,
  createGcpKmsDecrypter,
  isLegacyRsaEnvelope,
  isGcpKmsEnvelope,
  classifyEnvelope,
  decryptDualEnvelope,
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
  AnyEncryptedEnvelope,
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
  EnvelopeClassification,
  DualEnvelopeDecryptOptions,
} from './gcp-kms';

export { KMS_CALL_CONCURRENCY, mapWithKmsConcurrency } from './kms-concurrency';

export {
  KmsBackfillModeSchema,
  KmsBackfillActionSchema,
  KmsBackfillRequestSchema,
  KmsBackfillResponseSchema,
  addKmsBackfillCount,
  encodeKmsBackfillCursor,
  decodeKmsBackfillCursor,
} from './kms-backfill-contract';

export type {
  KmsBackfillMode,
  KmsBackfillAction,
  KmsBackfillRequest,
  KmsBackfillResponse,
  KmsBackfillCounts,
} from './kms-backfill-contract';

export {
  GCP_CLOUD_PLATFORM_SCOPE,
  createServiceAccountJwtTokenSource,
  createVercelWifAccessTokenSource,
} from './gcp-kms-auth';

export type {
  GcpAccessToken,
  GcpAccessTokenSource,
  GcpFetch,
  ServiceAccountJwtTokenSourceOptions,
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
  SshSigningError,
  parseOpenSshEd25519PrivateKey,
  parseOpenSshEd25519PublicKey,
  sshEd25519PublicKeyFromSpkiDer,
  generateOpenSshEd25519KeyPair,
  validateGitCommitForSigning,
  buildGitCommitSshSigPreimage,
  verifyGitCommitSshSigRawSignature,
  signGitCommitSshSigWithRawSigner,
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
