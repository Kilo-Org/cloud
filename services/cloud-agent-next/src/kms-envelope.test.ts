import { describe, expect, it } from 'vitest';
import { createGcpKmsEncrypter, type GcpFederatedBinding } from '@kilocode/encryption';
import {
  CLOUD_AGENT_KMS_BYOC_KEY_NAME,
  CLOUD_AGENT_KMS_ENV_KEY_NAME,
  createCloudAgentKmsDecrypter,
  type CloudAgentKmsKey,
} from './kms-envelope.js';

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

type Call = { url: string; authorization: string | null };

/** Fake Cloud KMS behind a federated binding: wraps a DEK under (key, AAD) in memory. */
function fakeKmsBinding() {
  const calls: Call[] = [];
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
  return { binding, calls };
}

describe('cloud-agent-next KMS envelope decrypter', () => {
  it('returns null without the KMS_GCP binding', () => {
    expect(createCloudAgentKmsDecrypter({}, 'byoc-credentials')).toBeNull();
    expect(createCloudAgentKmsDecrypter({}, 'cloud-agent-env')).toBeNull();
  });

  it.each<[CloudAgentKmsKey, string]>([
    ['byoc-credentials', CLOUD_AGENT_KMS_BYOC_KEY_NAME],
    ['cloud-agent-env', CLOUD_AGENT_KMS_ENV_KEY_NAME],
  ])('decrypts a %s envelope with no bearer token', async (key, keyName) => {
    const { binding, calls } = fakeKmsBinding();
    const aad = `${key}:v1:session-1`;
    // The writer (apps/web) holds the encrypt side; this Worker only decrypts.
    const envelope = await createGcpKmsEncrypter({ keyName, federatedBinding: binding }).encrypt(
      'secret-value',
      aad
    );
    calls.length = 0;

    const plaintext = await createCloudAgentKmsDecrypter({ KMS_GCP: binding }, key)?.decrypt(
      envelope,
      aad
    );

    expect(plaintext).toBe('secret-value');
    expect(calls).toEqual([
      { url: `https://cloudkms.googleapis.com/v1/${keyName}:decrypt`, authorization: null },
    ]);
  });
});
