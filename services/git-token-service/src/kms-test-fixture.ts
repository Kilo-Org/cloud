import type { GcpFederatedBinding } from '@kilocode/encryption';
import { createGitTokenKmsEncrypter } from './kms-envelope';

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

/**
 * Fake Cloud KMS behind a federated binding: wraps a DEK under (key, AAD) in
 * memory and refuses an unwrap under any other key or AAD, as Cloud KMS does.
 * `failWith` answers every later call with that HTTP status (`Retry-After: 0`).
 */
export function fakeKmsBinding() {
  const calls: FakeKmsCall[] = [];
  const wrapped = new Map<string, { key: string; aad: string; dek: string }>();
  let failureStatus: number | null = null;
  const binding: GcpFederatedBinding = {
    async fetch(input, init) {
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
  return {
    binding,
    calls,
    failWith(status: number | null) {
      failureStatus = status;
    },
    /** Writes a `gcp-kms` envelope through the production `scm-oauth` encrypter. */
    async seal(plaintext: string, aad: string): Promise<string> {
      const encrypter = createGitTokenKmsEncrypter({ KMS_GCP: binding });
      if (!encrypter) throw new Error('KMS_GCP binding is required');
      return encrypter.encrypt(plaintext, aad);
    },
  };
}

/** Flips one byte of the sealed payload while keeping the `gcp-kms` scheme. */
export function tamperKmsEnvelope(envelope: string): string {
  const parsed = JSON.parse(envelope) as { ciphertext: string };
  const bytes = unb64(parsed.ciphertext);
  bytes[0] ^= 0xff;
  return JSON.stringify({ ...parsed, ciphertext: b64(bytes) });
}

/** An STS binding that fails the test if any secret (an RSA private key) is read. */
export function forbiddenSts() {
  const reads: string[] = [];
  return {
    reads,
    sts: {
      getBundle: async () => {
        reads.push('getBundle');
        throw new Error('A KMS read must not load a legacy RSA private key');
      },
      mintTokens: async () => ({ status: 'unavailable' as const, retryAfterSeconds: 30 }),
    },
  };
}
