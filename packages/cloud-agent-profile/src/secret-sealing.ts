import { TRPCError } from '@trpc/server';
import {
  encryptWithPublicKey,
  mapWithKmsConcurrency,
  type AnyEncryptedEnvelope,
  type GcpKmsEnvelope,
} from '@kilocode/encryption';

/** Seals one secret under its row-identity AAD as a GCP Cloud KMS envelope. */
export type CloudAgentSecretSealer = {
  seal(plaintext: string, aad: string): Promise<GcpKmsEnvelope>;
};

/**
 * How a writer seals secrets: a Cloud KMS sealer, or the legacy RSA public key (base64) where
 * Cloud KMS is not available (local development). A sealer never falls back to RSA: a Cloud KMS
 * failure fails the write.
 */
export type SecretEncryption = string | CloudAgentSecretSealer;

/**
 * Whether a write seals with Cloud KMS. A KMS writer checks, unlocked, that the caller holds the
 * target row before its first seal, so a refused request costs no Cloud KMS call.
 */
export function sealsWithKms(encryption: SecretEncryption): encryption is CloudAgentSecretSealer {
  return typeof encryption !== 'string';
}

/**
 * Seals one secret. The AAD is derived only for a Cloud KMS write; a legacy RSA envelope carries
 * none.
 */
export async function sealSecret(
  encryption: SecretEncryption,
  plaintext: string,
  aad: () => string
): Promise<AnyEncryptedEnvelope> {
  if (typeof encryption !== 'string') return encryption.seal(plaintext, aad());
  if (!encryption) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Agent environment encryption key not configured',
    });
  }
  return encryptWithPublicKey(plaintext, Buffer.from(encryption, 'base64'));
}

/**
 * Seals every listed secret now and returns an encryption that hands those envelopes back
 * without a Cloud KMS call. A caller that must hold row locks while it writes seals first, so
 * no lock is held across a Cloud KMS round trip. A seal of anything not listed fails closed.
 * The last entry for an AAD wins, as in a change list. At most `KMS_CALL_CONCURRENCY` seals run
 * at once, and the first failure starts no further seal. The caller bounds the list before this
 * call. The legacy RSA key is local and returned unchanged.
 */
export async function presealSecrets(
  encryption: SecretEncryption,
  secrets: readonly { plaintext: string; aad: () => string }[]
): Promise<SecretEncryption> {
  if (typeof encryption === 'string') return encryption;
  const plaintextByAad = new Map(secrets.map(({ plaintext, aad }) => [aad(), plaintext]));
  const sealed = new Map(
    await mapWithKmsConcurrency(
      [...plaintextByAad],
      async ([aad, plaintext]) =>
        [aad, { plaintext, envelope: await encryption.seal(plaintext, aad) }] as const
    )
  );
  return {
    async seal(plaintext, aad) {
      const entry = sealed.get(aad);
      if (entry === undefined || entry.plaintext !== plaintext) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Secret was not sealed before the write',
        });
      }
      return entry.envelope;
    },
  };
}
