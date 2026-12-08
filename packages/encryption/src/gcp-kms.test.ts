import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  classifyEnvelope,
  createGcpKmsDecrypter,
  createGcpKmsEncrypter,
  decryptDualEnvelope,
  GCP_KMS_ENVELOPE_SCHEME,
  GCP_KMS_IV_BYTES,
  GCP_KMS_TAG_BYTES,
  isGcpKmsEnvelope,
  isLegacyRsaEnvelope,
  parseGcpKmsEnvelope,
  type GcpKmsCommonOptions,
  type GcpKmsDekCacheOptions,
} from './gcp-kms';
import {
  GcpKmsAuthError,
  GcpKmsConfigurationError,
  GcpKmsFormatError,
  GcpKmsIntegrityError,
  GcpKmsRejectedError,
  GcpKmsTransientError,
} from './gcp-kms-errors';
import { decryptKeyedEnvelope, encryptKeyedEnvelope } from './keyed-envelope';
import { assertEncryptedEnvelope, decryptWithPrivateKey, encryptWithPublicKey } from './encryption';

const KEY_NAME =
  'projects/kilo-test/locations/europe-west3/keyRings/kilo-envelopes/cryptoKeys/scm-oauth';
const OTHER_KEY_NAME =
  'projects/kilo-test/locations/europe-west3/keyRings/kilo-envelopes/cryptoKeys/slack-oauth';
const KEY_VERSION = `${KEY_NAME}/cryptoKeyVersions/7`;
const OTHER_KEY_VERSION = `${OTHER_KEY_NAME}/cryptoKeyVersions/3`;
const ACCESS_TOKEN = 'ya29.test-token';
const AAD = 'github-user-authorization:v1:user-1:standard:101:access';

type KmsCall = {
  operation: 'encrypt' | 'decrypt';
  name: string;
  body: Record<string, string>;
  authorization: string;
};

type KmsOverride = (call: KmsCall) => Response | undefined | Promise<Response | undefined>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function concatenate(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const combined = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    combined.set(part, offset);
    offset += part.length;
  }
  return combined;
}

function flipLastByte(value: string): string {
  const bytes = Uint8Array.from(Buffer.from(value, 'base64'));
  bytes[bytes.length - 1] ^= 0x01;
  return Buffer.from(bytes).toString('base64');
}

type KmsMock = {
  fetch: typeof fetch;
  calls: KmsCall[];
  setOverride(next: KmsOverride | undefined): void;
};

function createKmsMock(): KmsMock {
  const wrappingKey = crypto.getRandomValues(new Uint8Array(32));
  const calls: KmsCall[] = [];
  let override: KmsOverride | undefined;

  async function wrap(dek: Uint8Array<ArrayBuffer>, aad: Uint8Array<ArrayBuffer>): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await crypto.subtle.importKey('raw', wrappingKey, { name: 'AES-GCM' }, false, [
      'encrypt',
    ]);
    const sealed = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 },
        key,
        dek
      )
    );
    return Buffer.from(concatenate(iv, sealed)).toString('base64');
  }

  async function unwrap(
    ciphertext: string,
    aad: Uint8Array<ArrayBuffer>
  ): Promise<Uint8Array<ArrayBuffer> | undefined> {
    const combined = Uint8Array.from(Buffer.from(ciphertext, 'base64'));
    if (combined.length < 28) return undefined;
    const key = await crypto.subtle.importKey('raw', wrappingKey, { name: 'AES-GCM' }, false, [
      'decrypt',
    ]);
    try {
      return new Uint8Array(
        await crypto.subtle.decrypt(
          {
            name: 'AES-GCM',
            iv: combined.subarray(0, 12),
            additionalData: aad,
            tagLength: 128,
          },
          key,
          combined.subarray(12)
        )
      );
    } catch {
      return undefined;
    }
  }

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    );
    const operation = url.pathname.endsWith(':encrypt')
      ? 'encrypt'
      : url.pathname.endsWith(':decrypt')
        ? 'decrypt'
        : undefined;
    if (!operation) return json({ error: 'unknown operation' }, 404);

    const name = url.pathname.slice('/v1/'.length, -`:${operation}`.length);
    const rawBody = init?.body;
    const body = JSON.parse(
      typeof rawBody === 'string' ? rawBody : '{}'
    ) as Record<string, string>;
    const call: KmsCall = {
      operation,
      name,
      body,
      authorization: new Headers(init?.headers).get('authorization') ?? '',
    };
    calls.push(call);

    const custom = await override?.(call);
    if (custom) return custom;

    const aad = Uint8Array.from(Buffer.from(body.additionalAuthenticatedData ?? '', 'base64'));
    if (operation === 'encrypt') {
      const dek = Uint8Array.from(Buffer.from(body.plaintext ?? '', 'base64'));
      return json({ name: KEY_VERSION, ciphertext: await wrap(dek, aad) });
    }

    const dek = await unwrap(body.ciphertext ?? '', aad);
    if (!dek) return json({ error: { code: 400, message: 'Decryption failed' } }, 400);
    return json({ plaintext: Buffer.from(dek).toString('base64') });
  };

  return {
    fetch: fetchImpl,
    calls,
    setOverride(next: KmsOverride | undefined) {
      override = next;
    },
  };
}

function tokenSource() {
  return async () => ({ accessToken: ACCESS_TOKEN, expiresAt: Date.now() + 3_600_000 });
}

function encrypter(mock: KmsMock, overrides: Partial<GcpKmsCommonOptions> = {}) {
  return createGcpKmsEncrypter({
    keyName: KEY_NAME,
    getAccessToken: tokenSource(),
    fetch: mock.fetch,
    baseRetryDelayMs: 0,
    ...overrides,
  });
}

function decrypter(mock: KmsMock, options: { dekCache?: GcpKmsDekCacheOptions } = {}) {
  return createGcpKmsDecrypter({
    keyName: KEY_NAME,
    getAccessToken: tokenSource(),
    fetch: mock.fetch,
    baseRetryDelayMs: 0,
    ...options,
  });
}

async function sampleEnvelope(mock: KmsMock, plaintext = 'secret-token', aad = AAD) {
  const raw = await encrypter(mock).encrypt(plaintext, aad);
  return { raw, envelope: parseGcpKmsEnvelope(raw) };
}

function createTestKeyPair() {
  return generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected the operation to fail');
}

afterEach(() => {
  vi.useRealTimers();
});

describe('GCP KMS envelope round trip', () => {
  test('wraps a fresh 32-byte DEK with native AAD and decrypts the payload', async () => {
    const mock = createKmsMock();
    const encrypt = encrypter(mock);

    const raw = await encrypt.encrypt('secret-token', AAD);
    const envelope = parseGcpKmsEnvelope(raw);

    expect(envelope.scheme).toBe(GCP_KMS_ENVELOPE_SCHEME);
    expect(envelope.version).toBe(1);
    expect(envelope.kmsKeyVersionName).toBe(KEY_VERSION);
    expect(Buffer.from(envelope.iv, 'base64')).toHaveLength(GCP_KMS_IV_BYTES);
    expect(Buffer.from(envelope.tag, 'base64')).toHaveLength(GCP_KMS_TAG_BYTES);

    const [call] = mock.calls;
    expect(call.operation).toBe('encrypt');
    expect(call.name).toBe(KEY_NAME);
    expect(call.authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(call.body.additionalAuthenticatedData).toBe(Buffer.from(AAD).toString('base64'));
    expect(Buffer.from(call.body.plaintext, 'base64')).toHaveLength(32);

    await expect(decrypter(mock).decrypt(raw, AAD)).resolves.toBe('secret-token');
    expect(mock.calls[1]).toMatchObject({ operation: 'decrypt', name: KEY_VERSION });
    expect(mock.calls[1].body.additionalAuthenticatedData).toBe(
      Buffer.from(AAD).toString('base64')
    );
  });

  test('uses a fresh DEK and IV for every encryption', async () => {
    const mock = createKmsMock();
    const encrypt = encrypter(mock);
    const first = parseGcpKmsEnvelope(await encrypt.encrypt('same', AAD));
    const second = parseGcpKmsEnvelope(await encrypt.encrypt('same', AAD));

    expect(first.wrappedDek).not.toBe(second.wrappedDek);
    expect(first.iv).not.toBe(second.iv);
    expect(first.ciphertext).not.toBe(second.ciphertext);
  });

  test('round-trips an empty plaintext', async () => {
    const mock = createKmsMock();
    const { raw, envelope } = await sampleEnvelope(mock, '');
    expect(envelope.ciphertext).toBe('');
    await expect(decrypter(mock).decrypt(raw, AAD)).resolves.toBe('');
  });

  test('rejects an empty AAD on encrypt and decrypt before any KMS call', async () => {
    const mock = createKmsMock();
    const encrypt = encrypter(mock);
    await expect(encrypt.encrypt('value', '')).rejects.toBeInstanceOf(GcpKmsConfigurationError);
    expect(mock.calls).toHaveLength(0);

    const raw = await encrypt.encrypt('value', AAD);
    await expect(decrypter(mock).decrypt(raw, '')).rejects.toBeInstanceOf(
      GcpKmsConfigurationError
    );
  });
});

describe('AAD binding', () => {
  test('Cloud KMS rejects a different AAD at the wrap layer', async () => {
    const mock = createKmsMock();
    const { raw } = await sampleEnvelope(mock);

    const error = await captureRejection(
      decrypter(mock).decrypt(raw, 'github-user-authorization:v1:user-1:standard:101:refresh')
    );

    expect(error).toBeInstanceOf(GcpKmsRejectedError);
    expect(error).toMatchObject({ status: 400, retryable: false });
  });

  test('a warm DEK cache still rejects a different AAD at the local GCM layer', async () => {
    const mock = createKmsMock();
    const { raw } = await sampleEnvelope(mock);
    const decrypt = decrypter(mock, { dekCache: { ttlMs: 60_000, maxEntries: 10 } });

    await expect(decrypt.decrypt(raw, AAD)).resolves.toBe('secret-token');
    const decryptCalls = mock.calls.filter(call => call.operation === 'decrypt').length;

    const error = await captureRejection(decrypt.decrypt(raw, `${AAD}:refresh`));

    expect(error).toBeInstanceOf(GcpKmsIntegrityError);
    expect(mock.calls.filter(call => call.operation === 'decrypt')).toHaveLength(decryptCalls);
  });

  test('rejects a tampered ciphertext at the local GCM layer', async () => {
    const mock = createKmsMock();
    const { envelope } = await sampleEnvelope(mock);
    const tampered = { ...envelope, ciphertext: flipLastByte(envelope.ciphertext) };

    await expect(decrypter(mock).decrypt(tampered, AAD)).rejects.toBeInstanceOf(
      GcpKmsIntegrityError
    );
  });

  test('rejects a tampered wrapped DEK at Cloud KMS', async () => {
    const mock = createKmsMock();
    const { envelope } = await sampleEnvelope(mock);
    const tampered = { ...envelope, wrappedDek: flipLastByte(envelope.wrappedDek) };

    await expect(decrypter(mock).decrypt(tampered, AAD)).rejects.toBeInstanceOf(
      GcpKmsRejectedError
    );
  });

  test('rejects an envelope wrapped by a different CryptoKey without a network call', async () => {
    const mock = createKmsMock();
    const { envelope } = await sampleEnvelope(mock);
    const foreign = { ...envelope, kmsKeyVersionName: OTHER_KEY_VERSION };
    const before = mock.calls.length;

    await expect(decrypter(mock).decrypt(foreign, AAD)).rejects.toBeInstanceOf(GcpKmsFormatError);
    expect(mock.calls).toHaveLength(before);
  });
});

describe('envelope format validation', () => {
  test.each(['not JSON', '[]', JSON.stringify({ scheme: 'other', version: 1 })])(
    'rejects %s',
    value => {
      expect(() => parseGcpKmsEnvelope(value)).toThrow(GcpKmsFormatError);
    }
  );

  test('rejects a non-12-byte IV and a non-16-byte tag', async () => {
    const mock = createKmsMock();
    const { envelope } = await sampleEnvelope(mock);
    expect(() =>
      parseGcpKmsEnvelope({ ...envelope, iv: Buffer.alloc(16).toString('base64') })
    ).toThrow(/iv must be 12 bytes/u);
    expect(() =>
      parseGcpKmsEnvelope({ ...envelope, tag: Buffer.alloc(8).toString('base64') })
    ).toThrow(/tag must be 16 bytes/u);
  });

  test('rejects an unknown version and a non-base64 field', async () => {
    const mock = createKmsMock();
    const { envelope } = await sampleEnvelope(mock);
    expect(() => parseGcpKmsEnvelope({ ...envelope, version: 2 })).toThrow(GcpKmsFormatError);
    expect(() => parseGcpKmsEnvelope({ ...envelope, wrappedDek: 'not base64!' })).toThrow(
      GcpKmsFormatError
    );
  });

  test('validates construction options at the boundary', () => {
    const mock = createKmsMock();
    expect(() =>
      createGcpKmsEncrypter({
        keyName: `${KEY_NAME}/cryptoKeyVersions/1`,
        getAccessToken: tokenSource(),
        fetch: mock.fetch,
      })
    ).toThrow(GcpKmsConfigurationError);
    expect(() =>
      createGcpKmsDecrypter({
        keyName: KEY_NAME,
        getAccessToken: tokenSource(),
        fetch: mock.fetch,
        dekCache: { ttlMs: 0, maxEntries: 1 },
      })
    ).toThrow(GcpKmsConfigurationError);
  });
});

describe('Cloud KMS error handling', () => {
  test('retries a 429 with Retry-After and succeeds', async () => {
    const mock = createKmsMock();
    mock.setOverride(() =>
      mock.calls.length === 1
        ? new Response('{}', { status: 429, headers: { 'retry-after': '0' } })
        : undefined
    );

    const raw = await encrypter(mock).encrypt('value', AAD);
    expect(mock.calls.filter(call => call.operation === 'encrypt')).toHaveLength(2);
    await expect(decrypter(mock).decrypt(raw, AAD)).resolves.toBe('value');
  });

  test('retries a 503 and reports the transient kind after the bound', async () => {
    const mock = createKmsMock();
    mock.setOverride(() => new Response('{}', { status: 503 }));

    const error = await captureRejection(encrypter(mock).encrypt('value', AAD));

    expect(error).toBeInstanceOf(GcpKmsTransientError);
    expect(error).toMatchObject({ status: 503, retryable: true });
    expect(mock.calls).toHaveLength(3);
  });

  test('retries a transport failure', async () => {
    const mock = createKmsMock();
    mock.setOverride(() => {
      if (mock.calls.length === 1) throw new Error('connection reset');
      return undefined;
    });

    const raw = await encrypter(mock).encrypt('value', AAD);
    expect(mock.calls).toHaveLength(2);
    await expect(decrypter(mock).decrypt(raw, AAD)).resolves.toBe('value');
  });

  test('does not retry a 403 and reports the auth kind', async () => {
    const mock = createKmsMock();
    mock.setOverride(() => new Response('{}', { status: 403 }));

    const error = await captureRejection(encrypter(mock).encrypt('value', AAD));

    expect(error).toBeInstanceOf(GcpKmsAuthError);
    expect(error).toMatchObject({ status: 403, retryable: false });
    expect(mock.calls).toHaveLength(1);
  });

  test('does not retry a 400 and reports the rejected kind', async () => {
    const mock = createKmsMock();
    mock.setOverride(() => new Response('{}', { status: 400 }));

    const error = await captureRejection(encrypter(mock).encrypt('value', AAD));

    expect(error).toBeInstanceOf(GcpKmsRejectedError);
    expect(error).toMatchObject({ status: 400 });
    expect(mock.calls).toHaveLength(1);
  });

  test('reports an unusable token source as auth without a request', async () => {
    const mock = createKmsMock();
    const error = await captureRejection(
      createGcpKmsEncrypter({
        keyName: KEY_NAME,
        getAccessToken: async () => {
          throw new Error('no token');
        },
        fetch: mock.fetch,
      }).encrypt('value', AAD)
    );

    expect(error).toBeInstanceOf(GcpKmsAuthError);
    expect(mock.calls).toHaveLength(0);
  });

  test('reports a malformed 200 response as a format error', async () => {
    const mock = createKmsMock();
    mock.setOverride(() => new Response('not json', { status: 200 }));

    await expect(encrypter(mock).encrypt('value', AAD)).rejects.toBeInstanceOf(GcpKmsFormatError);
  });

  test('rejects a response naming a different key version', async () => {
    const mock = createKmsMock();
    mock.setOverride(() => json({ name: OTHER_KEY_VERSION, ciphertext: 'AAAA' }));

    await expect(encrypter(mock).encrypt('value', AAD)).rejects.toBeInstanceOf(GcpKmsFormatError);
  });
});

describe('client separation', () => {
  test('the encrypter has no decrypt path and the decrypter has no encrypt path', () => {
    const mock = createKmsMock();
    expect('decrypt' in encrypter(mock)).toBe(false);
    expect('encrypt' in decrypter(mock)).toBe(false);
  });

  test('a decrypt-only client never issues an encrypt request', async () => {
    const mock = createKmsMock();
    const { raw } = await sampleEnvelope(mock);
    mock.calls.length = 0;

    await expect(decrypter(mock).decrypt(raw, AAD)).resolves.toBe('secret-token');
    expect(mock.calls.map(call => call.operation)).toEqual(['decrypt']);
  });
});

describe('bounded DEK cache', () => {
  test('reuses an unwrapped DEK while it is valid', async () => {
    const mock = createKmsMock();
    const { raw } = await sampleEnvelope(mock);
    const decrypt = decrypter(mock, { dekCache: { ttlMs: 60_000, maxEntries: 10 } });

    await decrypt.decrypt(raw, AAD);
    await decrypt.decrypt(raw, AAD);

    expect(mock.calls.filter(call => call.operation === 'decrypt')).toHaveLength(1);
  });

  test('does not cache by default', async () => {
    const mock = createKmsMock();
    const { raw } = await sampleEnvelope(mock);
    const decrypt = decrypter(mock);

    await decrypt.decrypt(raw, AAD);
    await decrypt.decrypt(raw, AAD);

    expect(mock.calls.filter(call => call.operation === 'decrypt')).toHaveLength(2);
  });

  test('re-unwraps after the TTL', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const mock = createKmsMock();
    const { raw } = await sampleEnvelope(mock);
    const decrypt = decrypter(mock, { dekCache: { ttlMs: 1_000, maxEntries: 10 } });

    await decrypt.decrypt(raw, AAD);
    vi.setSystemTime(Date.now() + 1_001);
    await decrypt.decrypt(raw, AAD);

    expect(mock.calls.filter(call => call.operation === 'decrypt')).toHaveLength(2);
  });

  test('evicts the least recently used entry at the size cap', async () => {
    const mock = createKmsMock();
    const first = await sampleEnvelope(mock, 'first');
    const second = await sampleEnvelope(mock, 'second');
    const decrypt = decrypter(mock, { dekCache: { ttlMs: 60_000, maxEntries: 1 } });

    await decrypt.decrypt(first.raw, AAD);
    await decrypt.decrypt(second.raw, AAD);
    await expect(decrypt.decrypt(first.raw, AAD)).resolves.toBe('first');

    expect(mock.calls.filter(call => call.operation === 'decrypt')).toHaveLength(3);
  });
});

describe('dual-read and envelope classification', () => {
  const legacyScheme = 'github-user-token-rsa-aes-256-gcm';

  test('classifies legacy RSA envelopes, including keyed wrappers and JSONB objects', () => {
    const { publicKey, privateKey } = createTestKeyPair();
    const legacy = encryptKeyedEnvelope(
      'legacy-token',
      legacyScheme,
      { keyId: 'rsa-1', publicKeyPem: publicKey },
      AAD
    );
    const rawEnvelope = encryptWithPublicKey('raw-token', publicKey, AAD);

    expect(isLegacyRsaEnvelope(legacy)).toBe(true);
    expect(isLegacyRsaEnvelope(JSON.parse(legacy) as unknown)).toBe(true);
    expect(isLegacyRsaEnvelope(rawEnvelope)).toBe(true);
    expect(classifyEnvelope(legacy)).toBe('legacy-rsa');
    expect(isGcpKmsEnvelope(legacy)).toBe(false);

    expect(
      decryptKeyedEnvelope(
        legacy,
        legacyScheme,
        { active: { keyId: 'rsa-1', privateKeyPem: privateKey } },
        AAD
      )
    ).toBe('legacy-token');
  });

  test('reads a legacy RSA row and a new KMS row through the same helper', async () => {
    const { publicKey, privateKey } = createTestKeyPair();
    const legacy = encryptKeyedEnvelope(
      'legacy-token',
      legacyScheme,
      { keyId: 'rsa-1', publicKeyPem: publicKey },
      AAD
    );
    const mock = createKmsMock();
    const { raw } = await sampleEnvelope(mock, 'kms-token');
    const decrypt = decrypter(mock);

    const legacyDecrypt = (value: unknown, aad: string) =>
      decryptKeyedEnvelope(
        typeof value === 'string' ? value : JSON.stringify(value),
        legacyScheme,
        { active: { keyId: 'rsa-1', privateKeyPem: privateKey } },
        aad
      );

    await expect(
      decryptDualEnvelope(legacy, { aad: AAD, gcp: decrypt, legacy: legacyDecrypt })
    ).resolves.toBe('legacy-token');
    await expect(
      decryptDualEnvelope(JSON.parse(legacy) as unknown, {
        aad: AAD,
        gcp: decrypt,
        legacy: legacyDecrypt,
      })
    ).resolves.toBe('legacy-token');
    await expect(
      decryptDualEnvelope(raw, { aad: AAD, gcp: decrypt, legacy: legacyDecrypt })
    ).resolves.toBe('kms-token');
    expect(isGcpKmsEnvelope(raw)).toBe(true);
  });

  test('reads a raw RSA envelope through a caller that owns the private key', async () => {
    const { publicKey, privateKey } = createTestKeyPair();
    const rawEnvelope = encryptWithPublicKey('raw-token', publicKey, AAD);
    const mock = createKmsMock();

    await expect(
      decryptDualEnvelope(rawEnvelope, {
        aad: AAD,
        gcp: decrypter(mock),
        legacy: (value, aad) => {
          assertEncryptedEnvelope(value);
          return decryptWithPrivateKey(value, privateKey, aad);
        },
      })
    ).resolves.toBe('raw-token');
  });

  test('classifies a tampered GCP envelope as GCP so its format error survives', () => {
    expect(classifyEnvelope({ scheme: GCP_KMS_ENVELOPE_SCHEME, version: 1 })).toBe('gcp-kms');
    expect(classifyEnvelope('nonsense')).toBe('unknown');
    expect(classifyEnvelope(JSON.stringify({ scheme: 'other', version: 1 }))).toBe('unknown');
  });

  test('rejects an unrecognized envelope in the dual-read helper', async () => {
    const mock = createKmsMock();
    await expect(
      decryptDualEnvelope('nonsense', {
        aad: AAD,
        gcp: decrypter(mock),
        legacy: () => 'never',
      })
    ).rejects.toBeInstanceOf(GcpKmsFormatError);
  });
});
