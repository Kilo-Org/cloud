import 'server-only';

import { decryptKeyedEnvelope, encryptKeyedEnvelope } from '@kilocode/encryption';
import {
  SLACK_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
  buildSlackOAuthCredentialAad,
  type SlackOAuthCredentialAadInput,
  type SlackOAuthSecretKind,
} from '@kilocode/worker-utils/slack-credential';
import { SlackCredentialKeysetError, requireSlackCredentialKeyset } from './credential-keyset';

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
  constructor(
    readonly kind: SlackOAuthSecretKind,
    options?: { cause?: unknown }
  ) {
    super(`Failed to decrypt Slack ${kind} token`);
    this.name = 'SlackCredentialDecryptionError';
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

export async function encryptSlackCredentialSecret(
  value: string,
  identity: SlackCredentialIdentity,
  kind: SlackOAuthSecretKind
): Promise<string> {
  return encryptKeyedEnvelope(
    value,
    SLACK_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
    (await requireSlackCredentialKeyset()).active,
    buildSlackOAuthCredentialAad({ ...identity, kind })
  );
}

export async function decryptSlackCredentialSecret(
  ciphertext: string,
  identity: SlackCredentialIdentity,
  kind: SlackOAuthSecretKind
): Promise<string> {
  // An unusable keyset means "cannot read", as before; a failed secret read is not a property
  // of the stored credential, so it propagates unchanged.
  const keyset = await requireSlackCredentialKeyset().catch((error: unknown) => {
    if (error instanceof SlackCredentialKeysetError) {
      throw new SlackCredentialDecryptionError(kind, { cause: error });
    }
    throw error;
  });
  try {
    return decryptKeyedEnvelope(
      ciphertext,
      SLACK_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
      keyset.privateKeys,
      buildSlackOAuthCredentialAad({ ...identity, kind })
    );
  } catch (error) {
    // Never surface the underlying message: it can carry key IDs and envelope
    // internals. Callers distinguish "cannot read" from "no credential" by type.
    throw new SlackCredentialDecryptionError(kind, { cause: error });
  }
}
