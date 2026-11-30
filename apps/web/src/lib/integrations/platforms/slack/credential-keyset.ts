import 'server-only';

import { Buffer } from 'node:buffer';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { z } from 'zod';
import { SLACK_CREDENTIAL_KEYSET_JSON } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { stsSecretReadFailureReason } from '@kilocode/web-shared/lib/sts-secret-read-failure';
import type { ActiveEnvelopePublicKey, EnvelopePrivateKeySlots } from '@kilocode/encryption';

/**
 * Slack credential envelope keyset.
 *
 * Web holds both halves here, unlike the GitLab/Bitbucket platform-credential keys
 * where the private half lives only in `git-token-service`. That is a deliberate
 * choice: the Slack webhook is handled in `apps/web` and must decrypt the bot token
 * to call Slack, so an RSA split would mean a service hop per Slack event. The
 * threat this defends is a stolen database dump, not a compromise of web's
 * environment — an attacker holding web's env already holds `SLACK_CLIENT_SECRET`.
 *
 * The keyset form (rather than three flat env vars) is what makes key rotation
 * possible: `decrypt` slots keep old ciphertext readable after `active` moves on.
 */

const ActiveKeySchema = z.object({
  keyId: z.string().min(1),
  publicKeyPem: z.string().min(1),
});

const DecryptKeySchema = z.object({
  keyId: z.string().min(1),
  privateKeyPem: z.string().min(1).optional(),
});

const KeysetSchema = z.object({
  active: ActiveKeySchema,
  decrypt: z.array(DecryptKeySchema).default([]),
});

const Base64Schema = z
  .string()
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/);

export class SlackCredentialKeysetError extends Error {
  constructor(message = 'Slack credential encryption is not configured') {
    super(message);
    this.name = 'SlackCredentialKeysetError';
  }
}

export class SlackCredentialKeysetReadError extends Error {
  constructor() {
    super('Slack credential encryption keyset is unavailable');
    this.name = 'SlackCredentialKeysetReadError';
  }
}

type SlackCredentialKeyset = {
  active: ActiveEnvelopePublicKey & { keyId: string };
  privateKeys: EnvelopePrivateKeySlots;
};

function parseJsonOrBase64Json(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    try {
      Base64Schema.parse(value);
      return JSON.parse(Buffer.from(value, 'base64').toString('utf8'));
    } catch {
      throw new SlackCredentialKeysetError(
        'SLACK_CREDENTIAL_KEYSET_JSON must contain valid JSON or base64-encoded JSON'
      );
    }
  }
}

function assertRsaPublicKey(pem: string): void {
  if (pem.includes('PRIVATE KEY')) {
    throw new SlackCredentialKeysetError('Active public key must not contain private material');
  }
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== 'rsa') {
    throw new SlackCredentialKeysetError('Active key must be an RSA public key');
  }
}

function assertRsaPrivateKey(pem: string): void {
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== 'rsa') {
    throw new SlackCredentialKeysetError('Decrypt keys must be RSA private keys');
  }
}

/**
 * A matching key ID is not proof of a matching key pair. If the active private slot
 * holds an unrelated RSA key, encryption still succeeds against the active public key
 * and every later decryption fails, so the mismatch would only surface once something
 * tried to read a credential we had already written. Compare the SPKI of the declared
 * public key with the public half derived from the private key instead.
 */
function assertActiveKeyPairMatches(publicKeyPem: string, privateKeyPem: string): void {
  const declared = createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' });
  const derived = createPublicKey(createPrivateKey(privateKeyPem)).export({
    type: 'spki',
    format: 'der',
  });
  if (!declared.equals(derived)) {
    throw new SlackCredentialKeysetError(
      'SLACK_CREDENTIAL_KEYSET_JSON active public key does not match its private key'
    );
  }
}

function buildKeyset(raw: string): SlackCredentialKeyset {
  const parsed = KeysetSchema.safeParse(parseJsonOrBase64Json(raw));
  if (!parsed.success) {
    throw new SlackCredentialKeysetError('SLACK_CREDENTIAL_KEYSET_JSON has an unexpected shape');
  }

  const { active, decrypt } = parsed.data;

  // `decryptKeyedEnvelope` resolves the private half for `active.keyId` from the
  // `decrypt` slots when `active` carries no private key, so the active key must
  // appear in `decrypt` for web to be able to read what it just wrote.
  const activePrivateKeyPem = decrypt.find(
    slot => slot.keyId === active.keyId && slot.privateKeyPem
  )?.privateKeyPem;
  if (!activePrivateKeyPem) {
    throw new SlackCredentialKeysetError(
      'SLACK_CREDENTIAL_KEYSET_JSON must include a private key for the active key ID'
    );
  }

  try {
    assertRsaPublicKey(active.publicKeyPem);
    for (const slot of decrypt) {
      if (slot.privateKeyPem) assertRsaPrivateKey(slot.privateKeyPem);
    }
    assertActiveKeyPairMatches(active.publicKeyPem, activePrivateKeyPem);
  } catch (error) {
    if (error instanceof SlackCredentialKeysetError) throw error;
    throw new SlackCredentialKeysetError('SLACK_CREDENTIAL_KEYSET_JSON contains an unusable key');
  }

  return {
    active: { keyId: active.keyId, publicKeyPem: active.publicKeyPem },
    privateKeys: { active: { keyId: active.keyId }, decrypt },
  };
}

let cached: { raw: string; keyset: SlackCredentialKeyset } | undefined;

export async function requireSlackCredentialKeyset(): Promise<SlackCredentialKeyset> {
  const raw = await readServerSecret(
    'SLACK_CREDENTIAL_KEYSET_JSON',
    SLACK_CREDENTIAL_KEYSET_JSON
  ).catch((error: unknown) => {
    const reason = stsSecretReadFailureReason(error);
    if (reason === 'unavailable' || reason === 'transport') {
      throw new SlackCredentialKeysetReadError();
    }
    throw new SlackCredentialKeysetError('Slack credential encryption keyset could not be read');
  });
  if (!raw) throw new SlackCredentialKeysetError();
  if (cached?.raw === raw) return cached.keyset;
  const keyset = buildKeyset(raw);
  cached = { raw, keyset };
  return keyset;
}

/** Test-only: clears the memoized keyset so env changes take effect. */
export function resetSlackCredentialKeysetCacheForTests(): void {
  cached = undefined;
}
