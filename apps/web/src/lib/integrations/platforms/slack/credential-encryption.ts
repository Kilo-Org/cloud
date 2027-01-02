import 'server-only';

import {
  classifyEnvelope,
  decryptKeyedEnvelope,
  encryptKeyedEnvelope,
  GcpKmsError,
  GcpKmsIntegrityError,
  type ActiveEnvelopePublicKey,
  type EnvelopePrivateKeySlots,
  type GcpKmsDecrypter,
} from '@kilocode/encryption';
import {
  SLACK_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
  buildSlackOAuthCredentialAad,
  type SlackOAuthCredentialAadInput,
  type SlackOAuthSecretKind,
} from '@kilocode/worker-utils/slack-credential';
import {
  createWebSlackKmsDecrypter,
  isWebGcpKmsEnabled,
  resolveWebKmsEncrypter,
  type WebKmsEncrypter,
} from '@/lib/gcp/kms-envelope';
import { requireSlackCredentialKeyset, SlackCredentialKeysetReadError } from './credential-keyset';

/**
 * Encrypt/decrypt for `slack_oauth_credentials` ciphertext columns.
 *
 * Every ciphertext is bound by AAD to its row id, parent integration, Slack team,
 * owner, secret kind, and `credential_version`. Consequences worth stating plainly:
 *
 * - Copying a ciphertext to another row, another workspace, or another owner makes it
 *   undecryptable, so a stolen dump cannot be reassembled into a working credential.
 * - Re-encrypting under a new `credentialVersion` invalidates the previous ciphertext
 *   for that version, so a replayed old row fails authentication rather than
 *   resurrecting a superseded token.
 * - Decryption therefore requires the exact identity fields that were current at
 *   write time. Callers must pass the row's own stored `credential_version`, not a
 *   version they intend to write.
 */

export type SlackCredentialIdentity = Omit<SlackOAuthCredentialAadInput, 'kind'>;

export class SlackCredentialDecryptionError extends Error {
  constructor(readonly kind: SlackOAuthSecretKind) {
    super(`Failed to decrypt Slack ${kind} token`);
    this.name = 'SlackCredentialDecryptionError';
  }
}

/**
 * Cloud KMS refused or could not be reached in a way that says nothing about the
 * stored ciphertext (auth/IAM, configuration, or an unusable response). Callers must
 * treat it as retryable/unreadable-right-now, not as proof the row is broken.
 */
export class SlackCredentialDecryptionUnavailableError extends SlackCredentialDecryptionError {
  constructor(kind: SlackOAuthSecretKind) {
    super(kind);
    this.name = 'SlackCredentialDecryptionUnavailableError';
  }
}

/**
 * The writer for one Slack credential write: a Cloud KMS encrypter on `slack-oauth`
 * in Vercel production (or when injected), otherwise the legacy RSA active key.
 */
export type SlackCredentialWriter =
  | { kmsEncrypter: WebKmsEncrypter; activeKey?: never }
  | { activeKey: ActiveEnvelopePublicKey; kmsEncrypter?: never };

/**
 * Resolves the writer once per credential write. The KMS path never reads the RSA
 * keyset, so a production write succeeds without `SLACK_CREDENTIAL_KEYSET_JSON`.
 */
export async function resolveSlackCredentialWriter(
  override?: WebKmsEncrypter
): Promise<SlackCredentialWriter> {
  const kmsEncrypter = resolveWebKmsEncrypter('slack-oauth', override);
  if (kmsEncrypter) return { kmsEncrypter };
  return { activeKey: (await requireSlackCredentialKeyset()).active };
}

/**
 * A KMS failure propagates as-is and never falls back to RSA: a production write
 * either seals under `slack-oauth` or fails.
 */
export async function encryptSlackCredentialSecret(
  value: string,
  identity: SlackCredentialIdentity,
  kind: SlackOAuthSecretKind,
  writer?: SlackCredentialWriter
): Promise<string> {
  const aad = buildSlackOAuthCredentialAad({ ...identity, kind });
  const resolved = writer ?? (await resolveSlackCredentialWriter());
  if (resolved.kmsEncrypter) return resolved.kmsEncrypter.encrypt(value, aad);
  return encryptKeyedEnvelope(
    value,
    SLACK_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
    resolved.activeKey,
    aad
  );
}

/**
 * Production reads only KMS envelopes on `slack-oauth` and never loads the RSA keyset.
 * A Cloud KMS outage throws `SlackCredentialKeysetReadError`, the same retryable
 * signal as a keyset read outage. A provider/transport integrity failure (CRC32C mismatch)
 * says nothing about the stored envelope and is `SlackCredentialDecryptionUnavailableError`;
 * only an envelope authentication failure or rejected request proves the row is unreadable.
 * Outside Vercel production no WIF identity exists, so without an injected decrypter a
 * KMS row fails as unreadable instead of attempting a Vercel OIDC exchange.
 */
export async function decryptSlackCredentialSecret(
  ciphertext: string,
  identity: SlackCredentialIdentity,
  kind: SlackOAuthSecretKind,
  privateKeys?: EnvelopePrivateKeySlots,
  kmsDecrypter?: Pick<GcpKmsDecrypter, 'decrypt'>
): Promise<string> {
  if (classifyEnvelope(ciphertext) === 'gcp-kms') {
    if (!kmsDecrypter && !isWebGcpKmsEnabled()) throw new SlackCredentialDecryptionError(kind);
    try {
      return await (kmsDecrypter ?? createWebSlackKmsDecrypter()).decrypt(
        ciphertext,
        buildSlackOAuthCredentialAad({ ...identity, kind })
      );
    } catch (error) {
      if (error instanceof GcpKmsError) {
        if (error.kind === 'transient') {
          throw new SlackCredentialKeysetReadError();
        }
        if (
          error.kind === 'auth' ||
          error.kind === 'configuration' ||
          error.kind === 'format' ||
          (error instanceof GcpKmsIntegrityError && error.reason === 'kms_crc32c')
        ) {
          // Do not retain provider-controlled envelope internals in the cause chain.
          throw new SlackCredentialDecryptionUnavailableError(kind);
        }
      }
      // Do not retain provider-controlled envelope internals in the cause chain.
      throw new SlackCredentialDecryptionError(kind);
    }
  }

  if (privateKeys === undefined && isWebGcpKmsEnabled()) {
    throw new SlackCredentialDecryptionError(kind);
  }

  const keys = privateKeys ?? (await requireSlackCredentialKeyset()).privateKeys;
  try {
    return decryptKeyedEnvelope(
      ciphertext,
      SLACK_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
      keys,
      buildSlackOAuthCredentialAad({ ...identity, kind })
    );
  } catch {
    // Do not retain provider-controlled envelope internals in the cause chain.
    throw new SlackCredentialDecryptionError(kind);
  }
}
