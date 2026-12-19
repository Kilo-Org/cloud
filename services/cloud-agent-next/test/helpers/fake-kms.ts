import {
  createGcpKmsEncrypter,
  parseGcpKmsEnvelope,
  type GcpFederatedBinding,
  type GcpKmsEnvelope,
} from '@kilocode/encryption';
import {
  CLOUD_AGENT_KMS_BYOC_KEY_NAME,
  CLOUD_AGENT_KMS_ENV_KEY_NAME,
  type CloudAgentKmsKey,
} from '../../src/kms-envelope.js';

function crc32c(bytes: Uint8Array): string {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0x82f63b78 : crc >>> 1;
  }
  return String((crc ^ 0xffffffff) >>> 0);
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const unb64 = (value: string) => Uint8Array.from(Buffer.from(value, 'base64'));

export type FakeKmsCall = { url: string; authorization: string | null };

const KEY_NAMES: Record<CloudAgentKmsKey, string> = {
  'byoc-credentials': CLOUD_AGENT_KMS_BYOC_KEY_NAME,
  'cloud-agent-env': CLOUD_AGENT_KMS_ENV_KEY_NAME,
};

/**
 * Fake Cloud KMS behind a federated `KMS_GCP` binding. It wraps a DEK under (CryptoKey, AAD) in
 * memory and refuses an unwrap under another CryptoKey or AAD, as Cloud KMS does.
 */
export function fakeKmsBinding() {
  const calls: FakeKmsCall[] = [];
  const wrapped = new Map<string, { key: string; aad: string; dek: string }>();
  const binding: GcpFederatedBinding = {
    async fetch(input, init) {
      const url = String(input instanceof Request ? input.url : input);
      calls.push({ url, authorization: new Headers(init?.headers).get('authorization') });
      const match = /^https:\/\/cloudkms\.googleapis\.com\/v1\/(.+):(encrypt|decrypt)$/.exec(url);
      if (!match) return new Response('not found', { status: 404 });
      const [, key, operation] = match;
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
        string,
        string
      >;
      if (operation === 'encrypt') {
        const ciphertext = b64(crypto.getRandomValues(new Uint8Array(48)));
        wrapped.set(ciphertext, {
          key,
          aad: body.additionalAuthenticatedData,
          dek: body.plaintext,
        });
        return Response.json({
          name: `${key}/cryptoKeyVersions/1`,
          ciphertext,
          ciphertextCrc32c: crc32c(unb64(ciphertext)),
          verifiedPlaintextCrc32c: true,
          verifiedAdditionalAuthenticatedDataCrc32c: true,
        });
      }
      const entry = wrapped.get(body.ciphertext);
      if (!entry || entry.key !== key || entry.aad !== body.additionalAuthenticatedData) {
        return Response.json(
          { error: { code: 400, message: 'Decryption failed' } },
          { status: 400 }
        );
      }
      return Response.json({ plaintext: entry.dek, plaintextCrc32c: crc32c(unb64(entry.dek)) });
    },
  };

  /** Seals as the Wave 2 writer will: the encrypt side lives in Web, never in this Worker. */
  async function seal(
    key: CloudAgentKmsKey,
    plaintext: string,
    aad: string
  ): Promise<GcpKmsEnvelope> {
    const raw = await createGcpKmsEncrypter({
      keyName: KEY_NAMES[key],
      federatedBinding: binding,
    }).encrypt(plaintext, aad);
    calls.length = 0;
    return parseGcpKmsEnvelope(raw);
  }

  return { binding, calls, seal };
}
