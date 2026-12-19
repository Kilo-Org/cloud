import {
  createGcpKmsDecrypter,
  createGcpKmsEncrypter,
  parseGcpKmsEnvelope,
  type GcpFederatedBinding,
  type GcpKmsDecrypter,
} from '@kilocode/encryption';
import { crc32c } from '@kilocode/encryption/gcp-kms';
import type { CloudAgentSecretSealer } from './secret-sealing';

/** Cloud KMS stand-in: refuses an unwrap under any AAD other than the one it wrapped with. */
export function inMemoryKms(): GcpFederatedBinding {
  const wrapped = new Map<string, { aad: string; dek: string }>();
  const crc = (value: string) => String(crc32c(Buffer.from(value, 'base64')));
  return {
    async fetch(input, init) {
      const url = String(input instanceof Request ? input.url : input);
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '') as Record<
        string,
        string
      >;
      if (url.endsWith(':encrypt')) {
        const ciphertext = Buffer.from(crypto.getRandomValues(new Uint8Array(48))).toString(
          'base64'
        );
        wrapped.set(ciphertext, { aad: body.additionalAuthenticatedData, dek: body.plaintext });
        return Response.json({
          name: `${url.slice(url.indexOf('/v1/') + 4, -':encrypt'.length)}/cryptoKeyVersions/1`,
          ciphertext,
          ciphertextCrc32c: crc(ciphertext),
          verifiedPlaintextCrc32c: true,
          verifiedAdditionalAuthenticatedDataCrc32c: true,
        });
      }
      const entry = wrapped.get(body.ciphertext);
      if (!entry || entry.aad !== body.additionalAuthenticatedData) {
        return Response.json(
          { error: { code: 400, message: 'Decryption failed' } },
          { status: 400 }
        );
      }
      return Response.json({ plaintext: entry.dek, plaintextCrc32c: crc(entry.dek) });
    },
  };
}

export const CLOUD_AGENT_ENV_TEST_KEY =
  'projects/kilocode/locations/europe-west3/keyRings/kilo-envelopes/cryptoKeys/cloud-agent-env';

/** A `cloud-agent-env` sealer and its matching decrypter over one in-memory Cloud KMS. */
export function inMemoryKmsSealer(onSeal?: () => void): {
  sealer: CloudAgentSecretSealer;
  decrypter: GcpKmsDecrypter;
} {
  const kms = inMemoryKms();
  const encrypter = createGcpKmsEncrypter({
    keyName: CLOUD_AGENT_ENV_TEST_KEY,
    federatedBinding: kms,
  });
  return {
    sealer: {
      async seal(plaintext, aad) {
        onSeal?.();
        return parseGcpKmsEnvelope(await encrypter.encrypt(plaintext, aad));
      },
    },
    decrypter: createGcpKmsDecrypter({ keyName: CLOUD_AGENT_ENV_TEST_KEY, federatedBinding: kms }),
  };
}
