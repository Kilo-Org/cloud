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
 * An HTTP status for every later call (`Retry-After: 0`), a 200 whose body is not a
 * decrypt answer (`malformed`), or a decrypt answer whose plaintext CRC32C is wrong
 * (`bad_crc`).
 */
export type FakeKmsFailure = number | 'malformed' | 'bad_crc';
type FakeKmsOperation = 'encrypt' | 'decrypt';

/**
 * Fake Cloud KMS behind a federated binding: wraps a DEK under (key, AAD) in
 * memory and refuses an unwrap under any other key or AAD, as Cloud KMS does.
 */
export function fakeKmsBinding() {
  const calls: FakeKmsCall[] = [];
  const wrapped = new Map<string, { key: string; aad: string; dek: string }>();
  let failed: { value: FakeKmsFailure | null; operation?: FakeKmsOperation } = { value: null };
  const binding: GcpFederatedBinding = {
    async fetch(input, init) {
      const url = String(input instanceof Request ? input.url : input);
      calls.push({ url, authorization: new Headers(init?.headers).get('authorization') });
      const failure =
        failed.operation === undefined || url.endsWith(`:${failed.operation}`)
          ? failed.value
          : null;
      if (typeof failure === 'number') {
        return Response.json(
          { error: { code: failure, message: 'synthetic failure' } },
          { status: failure, headers: { 'Retry-After': '0' } }
        );
      }
      if (failure === 'malformed') return Response.json({ unexpected: true });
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
      const plaintextCrc32c = crc32c(unb64(entry.dek));
      return Response.json({
        plaintext: entry.dek,
        plaintextCrc32c:
          failure === 'bad_crc' ? String((Number(plaintextCrc32c) + 1) % 2 ** 32) : plaintextCrc32c,
      });
    },
  };
  return {
    binding,
    calls,
    failWith(value: FakeKmsFailure | null, operation?: FakeKmsOperation) {
      failed = { value, operation };
    },
    /** Writes a `gcp-kms` envelope through the production `scm-oauth` encrypter. */
    async seal(plaintext: string, aad: string): Promise<string> {
      const encrypter = createGitTokenKmsEncrypter({ KMS_GCP: binding });
      if (!encrypter) throw new Error('KMS_GCP binding is required');
      return encrypter.encrypt(plaintext, aad);
    },
  };
}

/** Re-labels a sealed envelope as wrapped by another kilo-envelopes CryptoKey. */
export function relabelKmsEnvelopeKey(envelope: string): string {
  const parsed = JSON.parse(envelope) as { kmsKeyVersionName: string };
  return JSON.stringify({
    ...parsed,
    kmsKeyVersionName: parsed.kmsKeyVersionName.replace(
      '/cryptoKeys/scm-oauth/',
      '/cryptoKeys/byoc-credentials/'
    ),
  });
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
