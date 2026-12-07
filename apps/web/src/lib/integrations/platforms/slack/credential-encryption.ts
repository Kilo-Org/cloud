import 'server-only';

import {
  decryptKeyedEnvelope,
  encryptKeyedEnvelope,
  type ActiveEnvelopePublicKey,
  type EnvelopePrivateKeySlots,
} from '@kilocode/encryption';
import {
  SLACK_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
  buildSlackOAuthCredentialAad,
  type SlackOAuthCredentialAadInput,
  type SlackOAuthSecretKind,
} from '@kilocode/worker-utils/slack-credential';
import { requireSlackCredentialKeyset } from './credential-keyset';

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

export async function decryptSlackCredentialSecret(
  ciphertext: string,
  identity: SlackCredentialIdentity,
  kind: SlackOAuthSecretKind,
  privateKeys?: EnvelopePrivateKeySlots
): Promise<string> {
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
