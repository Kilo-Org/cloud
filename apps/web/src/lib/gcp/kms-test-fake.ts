import { createGcpKmsDecrypter, type VercelWifTokenMinter } from '@kilocode/encryption';
import { WEB_KMS_KEY_NAMES } from './kms-envelope';

/**
 * Test-only fake Cloud KMS REST endpoint and Vercel WIF minter.
 *
 * The fake wraps a DEK under (CryptoKey, AAD) in memory and refuses an unwrap
 * under any other key or AAD, as Cloud KMS does. `failWith` answers every later
 * call with that HTTP status (`Retry-After: 0`, so retries finish at once).
 */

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

export const FAKE_GCP_ACCESS_TOKEN = 'ya29.fake-kms-web-token';

export type FakeGcpKms = {
  calls: FakeKmsCall[];
  mintCalls: Array<{ serviceAccountEmail: string; scopes: string[] }>;
  options: { fetch: typeof fetch; mint: VercelWifTokenMinter };
  failWith(status: number | null): void;
};

export function fakeGcpKms(): FakeGcpKms {
  const calls: FakeKmsCall[] = [];
  const mintCalls: Array<{ serviceAccountEmail: string; scopes: string[] }> = [];
  const wrapped = new Map<string, { key: string; aad: string; dek: string }>();
  let failureStatus: number | null = null;

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ url, authorization: new Headers(init?.headers).get('authorization') });
    if (failureStatus !== null) {
      return Response.json(
        { error: { code: failureStatus, message: 'synthetic failure' } },
        { status: failureStatus, headers: { 'Retry-After': '0' } }
      );
    }
    const match = /^https:\/\/cloudkms\.googleapis\.com\/v1\/(.+):(encrypt|decrypt)$/.exec(url);
    if (!match) return new Response('not found', { status: 404 });
    const [, key, operation] = match;
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
      string,
      string
    >;
    if (operation === 'encrypt') {
      const ciphertext = b64(crypto.getRandomValues(new Uint8Array(48)));
      wrapped.set(ciphertext, { key, aad: body.additionalAuthenticatedData, dek: body.plaintext });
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
      return Response.json({ error: { code: 400, message: 'Decryption failed' } }, { status: 400 });
    }
    return Response.json({ plaintext: entry.dek, plaintextCrc32c: crc32c(unb64(entry.dek)) });
  };

  const mint: VercelWifTokenMinter = async options => {
    mintCalls.push(options);
    return { accessToken: FAKE_GCP_ACCESS_TOKEN, expiresAt: Date.now() + 60 * 60 * 1000 };
  };

  return {
    calls,
    mintCalls,
    options: { fetch: fetchImpl, mint },
    failWith(status: number | null) {
      failureStatus = status;
    },
  };
}

/**
 * The unwrap git-token-service performs on `scm-oauth`, against the same fake.
 * Web holds no `scm-oauth` decrypter, so writer tests prove readability with this.
 */
export function fakeScmOauthReader(kms: { options: { fetch: typeof fetch } }) {
  return createGcpKmsDecrypter({
    keyName: WEB_KMS_KEY_NAMES['scm-oauth'],
    fetch: kms.options.fetch,
    getAccessToken: async () => ({
      accessToken: FAKE_GCP_ACCESS_TOKEN,
      expiresAt: Date.now() + 60 * 60 * 1000,
    }),
  });
}

/** Flips one byte of the sealed payload while keeping the `gcp-kms` scheme. */
export function tamperKmsEnvelope(envelope: string): string {
  const parsed = JSON.parse(envelope) as { ciphertext: string };
  const bytes = unb64(parsed.ciphertext);
  bytes[0] ^= 0xff;
  return JSON.stringify({ ...parsed, ciphertext: b64(bytes) });
}
