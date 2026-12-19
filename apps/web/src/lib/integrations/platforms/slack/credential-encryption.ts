import 'server-only';

import {
  classifyEnvelope,
  decryptKeyedEnvelope,
  encryptKeyedEnvelope,
  GcpKmsError,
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
import { createWebSlackKmsDecrypter, isWebGcpKmsEnabled } from '@/lib/gcp/kms-envelope';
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

export function encryptSlackCredentialSecret(
  value: string,
  identity: SlackCredentialIdentity,
  kind: SlackOAuthSecretKind,
  activeKey: ActiveEnvelopePublicKey
): string {
  return encryptKeyedEnvelope(
    value,
    SLACK_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
    activeKey,
    buildSlackOAuthCredentialAad({ ...identity, kind })
  );
}

/**
 * Reads a legacy RSA envelope or a `gcp-kms-aes-256-gcm` envelope on `slack-oauth`.
 * A KMS row never loads the RSA keyset and never falls back to it. A Cloud KMS
 * outage throws `SlackCredentialKeysetReadError`, the same retryable signal as a
 * keyset read outage; every other KMS failure is a `SlackCredentialDecryptionError`.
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
      if (error instanceof GcpKmsError && error.kind === 'transient') {
        throw new SlackCredentialKeysetReadError();
      }
      // Do not retain provider-controlled envelope internals in the cause chain.
      throw new SlackCredentialDecryptionError(kind);
    }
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
