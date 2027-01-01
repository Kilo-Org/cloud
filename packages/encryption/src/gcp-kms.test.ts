import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  aadBoundEnvelopeSchema,
  anyEncryptedEnvelopeSchema,
  bindEnvelopeAad,
  buildAgentEnvVarAad,
  buildAgentNetworkSecretAad,
  buildAgentProfileMcpSecretAad,
  buildAgentProfileNetworkSecretAad,
  buildAgentProfileVarAad,
  buildAwsEc2PutSecretAad,
  classifyEnvelope,
  createEncryptedEnvelopeSchema,
  createGcpKmsDecrypter,
  createGcpKmsDekSingleFlight,
  createGcpKmsEncrypter,
  crc32c,
  decryptDualEnvelope,
  GCP_KMS_ENVELOPE_SCHEME,
  GCP_KMS_IV_BYTES,
  GCP_KMS_TAG_BYTES,
  KILO_KMS_KEY_NAMES,
  KILO_KMS_KEY_RING,
  isGcpKmsEnvelope,
  isLegacyRsaEnvelope,
  parseGcpKmsEnvelope,
  parseRetryAfterMs,
  type GcpFederatedBinding,
  type GcpKmsDekCache,
  type GcpKmsDekCacheOptions,
  type GcpKmsEnvelope,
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
import type * as EnvelopeConstantsModule from './envelope-constants';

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
  authorization: string | null;
  redirect: RequestInit['redirect'];
};

type KmsOverride = (call: KmsCall) => Response | undefined | Promise<Response | undefined>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(Buffer.from(value, 'base64'));
}

function crcText(bytes: Uint8Array): string {
  return String(crc32c(bytes));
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
  const bytes = decodeBase64(value);
  bytes[bytes.length - 1] ^= 0x01;
  return encodeBase64(bytes);
}

type KmsMock = {
  fetch: typeof fetch;
  calls: KmsCall[];
  wrapDek(dek: Uint8Array<ArrayBuffer>, aad: Uint8Array<ArrayBuffer>): Promise<string>;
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
    return encodeBase64(concatenate(iv, sealed));
  }

  async function unwrap(
    ciphertext: string,
    aad: Uint8Array<ArrayBuffer>
  ): Promise<Uint8Array<ArrayBuffer> | undefined> {
    const combined = decodeBase64(ciphertext);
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
    const body = JSON.parse(typeof rawBody === 'string' ? rawBody : '{}') as Record<string, string>;
    const call: KmsCall = {
      operation,
      name,
      body,
      authorization: new Headers(init?.headers).get('authorization'),
      redirect: init?.redirect,
    };
    calls.push(call);

    const custom = await override?.(call);
    if (custom) return custom;

    if (operation === 'decrypt' && name.includes('/cryptoKeyVersions/')) {
      return json({ error: 'symmetric decrypt requires the CryptoKey' }, 400);
    }

    const aad = decodeBase64(body.additionalAuthenticatedData ?? '');
    if (body.additionalAuthenticatedDataCrc32c !== crcText(aad)) {
      return json({ error: 'AAD checksum mismatch' }, 400);
    }

    if (operation === 'encrypt') {
      const dek = decodeBase64(body.plaintext ?? '');
      if (body.plaintextCrc32c !== crcText(dek)) {
        return json({ error: 'plaintext checksum mismatch' }, 400);
      }
      const wrapped = await wrap(dek, aad);
      return json({
        name: KEY_VERSION,
        ciphertext: wrapped,
        ciphertextCrc32c: crcText(decodeBase64(wrapped)),
        verifiedPlaintextCrc32c: true,
        verifiedAdditionalAuthenticatedDataCrc32c: true,
      });
    }

    const wrapped = decodeBase64(body.ciphertext ?? '');
    if (body.ciphertextCrc32c !== crcText(wrapped)) {
      return json({ error: 'ciphertext checksum mismatch' }, 400);
    }
    const dek = await unwrap(body.ciphertext ?? '', aad);
    if (!dek) return json({ error: { code: 400, message: 'Decryption failed' } }, 400);
    return json({
      plaintext: encodeBase64(dek),
      plaintextCrc32c: crcText(dek),
    });
  };

  return {
    fetch: fetchImpl,
    calls,
    wrapDek: wrap,
    setOverride(next: KmsOverride | undefined) {
      override = next;
    },
  };
}

function tokenSource() {
  return async () => ({ accessToken: ACCESS_TOKEN, expiresAt: Date.now() + 3_600_000 });
}

function encrypter(mock: KmsMock) {
  return createGcpKmsEncrypter({
    keyName: KEY_NAME,
    getAccessToken: tokenSource(),
    fetch: mock.fetch,
    baseRetryDelayMs: 0,
  });
}

/** A `Fetcher` stand-in that, like workerd, refuses a call detached from its binding. */
function federatedBinding(mock: KmsMock): GcpFederatedBinding {
  const binding: GcpFederatedBinding = {
    fetch(input, init) {
      if (this !== binding) throw new TypeError('Illegal invocation');
      return mock.fetch(input, init);
    },
  };
  return binding;
}

function decrypter(
  mock: KmsMock,
  options: { dekCache?: GcpKmsDekCacheOptions; dekCacheStore?: GcpKmsDekCache } = {}
) {
  return createGcpKmsDecrypter({
    keyName: KEY_NAME,
    getAccessToken: tokenSource(),
    fetch: mock.fetch,
    baseRetryDelayMs: 0,
    ...options,
  });
}

function memoryDekCacheStore() {
  const entries = new Map<string, Uint8Array<ArrayBuffer>>();
  let setCalls = 0;
  const store: GcpKmsDekCache = {
    get(key) {
      return entries.get(key)?.slice();
    },
    set(key, dek) {
      setCalls += 1;
      entries.set(key, dek.slice());
    },
  };
  return { entries, store, setCalls: () => setCalls };
}

function withLookupGate(store: GcpKmsDekCache, expectedLookups: number) {
  let lookups = 0;
  const allLookedUp = Promise.withResolvers<void>();
  const wrapped: GcpKmsDekCache = {
    get(key) {
      const value = store.get(key);
      lookups += 1;
      if (lookups === expectedLookups) allLookedUp.resolve();
      return value;
    },
    set(key, dek) {
      store.set(key, dek);
    },
  };
  return { store: wrapped, allLookedUp: allLookedUp.promise };
}

async function sampleEnvelope(mock: KmsMock, plaintext = 'secret-token', aad = AAD) {
  const raw = await encrypter(mock).encrypt(plaintext, aad);
  return { raw, envelope: parseGcpKmsEnvelope(raw) };
}

async function sealWithDek(
  dek: Uint8Array<ArrayBuffer>,
  aad: string,
  plaintext: string
): Promise<{ iv: string; tag: string; ciphertext: string }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await crypto.subtle.importKey('raw', dek, { name: 'AES-GCM' }, false, ['encrypt']);
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: new TextEncoder().encode(aad),
        tagLength: 128,
      },
      key,
      new TextEncoder().encode(plaintext)
    )
  );
  return {
    iv: encodeBase64(iv),
    tag: encodeBase64(sealed.subarray(sealed.length - GCP_KMS_TAG_BYTES)),
    ciphertext: encodeBase64(sealed.subarray(0, sealed.length - GCP_KMS_TAG_BYTES)),
  };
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
  test('wraps a fresh 32-byte DEK with native AAD and decrypts through the CryptoKey', async () => {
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
    expect(call.body.additionalAuthenticatedData).toBe(encodeBase64(new TextEncoder().encode(AAD)));
    expect(call.body.additionalAuthenticatedDataCrc32c).toBe(
      crcText(new TextEncoder().encode(AAD))
    );
    expect(call.body.plaintextCrc32c).toBe(crcText(decodeBase64(call.body.plaintext)));

    await expect(decrypter(mock).decrypt(raw, AAD)).resolves.toBe('secret-token');

    const decryptCall = mock.calls[1];
    expect(decryptCall.operation).toBe('decrypt');
    // Symmetric decrypt must address the CryptoKey, never a CryptoKeyVersion.
    expect(decryptCall.name).toBe(KEY_NAME);
    expect(decryptCall.name).not.toContain('/cryptoKeyVersions/');
    expect(decryptCall.body.ciphertextCrc32c).toBe(
      crcText(decodeBase64(decryptCall.body.ciphertext))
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

  test('round-trips a leading U+FEFF instead of stripping it', async () => {
    const mock = createKmsMock();
    const { raw } = await sampleEnvelope(mock, '\uFEFFtoken');
    await expect(decrypter(mock).decrypt(raw, AAD)).resolves.toBe('\uFEFFtoken');
  });

  test('rejects an empty AAD on encrypt and decrypt before any KMS call', async () => {
    const mock = createKmsMock();
    const encrypt = encrypter(mock);
    await expect(encrypt.encrypt('value', '')).rejects.toBeInstanceOf(GcpKmsConfigurationError);
    expect(mock.calls).toHaveLength(0);

    const raw = await encrypt.encrypt('value', AAD);
    await expect(decrypter(mock).decrypt(raw, '')).rejects.toBeInstanceOf(GcpKmsConfigurationError);
  });

  test.each([
    { name: 'plaintext', value: '\uD800', aad: AAD },
    { name: 'AAD', value: 'value', aad: '\uDFFF' },
  ])('rejects a lone surrogate in the $name before any KMS call', async ({ value, aad }) => {
    const mock = createKmsMock();
    await expect(encrypter(mock).encrypt(value, aad)).rejects.toBeInstanceOf(
      GcpKmsConfigurationError
    );
    expect(mock.calls).toHaveLength(0);
  });
});

describe('prepared seal', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('wraps before sealing, then seals with no Cloud KMS call', async () => {
    const mock = createKmsMock();
    const prepared = await encrypter(mock).prepareSeal(AAD);
    expect(mock.calls.map(call => call.operation)).toEqual(['encrypt']);

    const raw = await prepared.seal('secret-token');

    expect(mock.calls).toHaveLength(1);
    expect(parseGcpKmsEnvelope(raw).kmsKeyVersionName).toBe(KEY_VERSION);
    await expect(decrypter(mock).decrypt(raw, AAD)).resolves.toBe('secret-token');
    await expect(decrypter(mock).decrypt(raw, `${AAD}:other`)).rejects.toBeInstanceOf(
      GcpKmsRejectedError
    );
  });

  test('is one-shot: a second seal or a seal after wipe throws', async () => {
    const mock = createKmsMock();
    const sealedOnce = await encrypter(mock).prepareSeal(AAD);
    await sealedOnce.seal('first');
    await expect(sealedOnce.seal('second')).rejects.toBeInstanceOf(GcpKmsConfigurationError);

    const wiped = await encrypter(mock).prepareSeal(AAD);
    wiped.wipe();
    await expect(wiped.seal('late')).rejects.toBeInstanceOf(GcpKmsConfigurationError);
  });

  test('zeroes the DEK after seal and after wipe', async () => {
    const mock = createKmsMock();
    const getRandomValues = vi.spyOn(crypto, 'getRandomValues');

    const sealed = await encrypter(mock).prepareSeal(AAD);
    const sealedDek = getRandomValues.mock.calls[0]?.[0] as Uint8Array;
    expect(sealedDek).toHaveLength(32);
    expect(sealedDek.some(byte => byte !== 0)).toBe(true);
    await sealed.seal('secret-token');
    expect(sealedDek.every(byte => byte === 0)).toBe(true);

    getRandomValues.mockClear();
    const wiped = await encrypter(mock).prepareSeal(AAD);
    const wipedDek = getRandomValues.mock.calls[0]?.[0] as Uint8Array;
    expect(wipedDek.some(byte => byte !== 0)).toBe(true);
    wiped.wipe();
    expect(wipedDek.every(byte => byte === 0)).toBe(true);
  });

  test('zeroes the DEK and returns no handle when Cloud KMS refuses the wrap', async () => {
    const mock = createKmsMock();
    mock.setOverride(() => json({ error: { code: 403 } }, 403));
    const getRandomValues = vi.spyOn(crypto, 'getRandomValues');

    await expect(encrypter(mock).prepareSeal(AAD)).rejects.toBeInstanceOf(GcpKmsAuthError);
    const dek = getRandomValues.mock.calls[0]?.[0] as Uint8Array;
    expect(dek.every(byte => byte === 0)).toBe(true);
  });

  test('rejects an empty AAD before any KMS call', async () => {
    const mock = createKmsMock();
    await expect(encrypter(mock).prepareSeal('')).rejects.toBeInstanceOf(GcpKmsConfigurationError);
    expect(mock.calls).toHaveLength(0);
  });
});

describe('CRC32C integrity', () => {
  test('matches the published Castagnoli check value', () => {
    expect(crc32c(new TextEncoder().encode('123456789'))).toBe(0xe3069283);
  });

  test('rejects an encrypt response whose wrapped DEK checksum does not match', async () => {
    const mock = createKmsMock();
    mock.setOverride(() =>
      json({
        name: KEY_VERSION,
        ciphertext: encodeBase64(new Uint8Array(48)),
        ciphertextCrc32c: '1',
        verifiedPlaintextCrc32c: true,
        verifiedAdditionalAuthenticatedDataCrc32c: true,
      })
    );

    await expect(encrypter(mock).encrypt('value', AAD)).rejects.toBeInstanceOf(
      GcpKmsIntegrityError
    );
  });

  test('rejects an encrypt response that does not verify the plaintext checksum', async () => {
    const mock = createKmsMock();
    mock.setOverride(() =>
      json({
        name: KEY_VERSION,
        ciphertext: encodeBase64(new Uint8Array(48)),
        ciphertextCrc32c: crcText(new Uint8Array(48)),
        verifiedPlaintextCrc32c: false,
        verifiedAdditionalAuthenticatedDataCrc32c: true,
      })
    );

    await expect(encrypter(mock).encrypt('value', AAD)).rejects.toBeInstanceOf(GcpKmsFormatError);
  });

  test('rejects a decrypt response whose DEK checksum does not match', async () => {
    const mock = createKmsMock();
    const { raw } = await sampleEnvelope(mock);
    mock.setOverride(call =>
      call.operation === 'decrypt'
        ? json({
            plaintext: encodeBase64(new Uint8Array(32)),
            plaintextCrc32c: '1',
          })
        : undefined
    );

    await expect(decrypter(mock).decrypt(raw, AAD)).rejects.toBeInstanceOf(GcpKmsIntegrityError);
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

  test('a re-wrapped DEK with a different local AAD fails at the local GCM layer', async () => {
    const mock = createKmsMock();
    const dek = crypto.getRandomValues(new Uint8Array(32));
    const wrappedDek = await mock.wrapDek(dek, new TextEncoder().encode('row:kms'));
    const sealed = await sealWithDek(dek, 'row:local', 'secret-token');
    const envelope: GcpKmsEnvelope = {
      scheme: GCP_KMS_ENVELOPE_SCHEME,
      version: 1,
      kmsKeyVersionName: KEY_VERSION,
      wrappedDek,
      ...sealed,
    };

    // The KMS wrap accepts `row:kms`; the payload was sealed under `row:local`.
    await expect(decrypter(mock).decrypt(envelope, 'row:kms')).rejects.toBeInstanceOf(
      GcpKmsIntegrityError
    );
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
    // Length is derived from the canonical base64 shape: padded 16-char IVs and
    // unpadded 24-char tags are rejected even though their character lengths match.
    expect(() => parseGcpKmsEnvelope({ ...envelope, iv: 'AAAAAAAAAAAAAAAA==' })).toThrow(
      /iv must be 12 bytes/u
    );
    expect(() => parseGcpKmsEnvelope({ ...envelope, iv: 'AAAAAAAAAAAAAAA=' })).toThrow(
      /iv must be 12 bytes/u
    );
    expect(() => parseGcpKmsEnvelope({ ...envelope, tag: 'AAAAAAAAAAAAAAAAAAAAAAAA' })).toThrow(
      /tag must be 16 bytes/u
    );
  });

  test('validates envelope fields without base64 decoding', async () => {
    const mock = createKmsMock();
    const { envelope } = await sampleEnvelope(mock);
    const decodeSpy = vi.spyOn(Buffer, 'from');
    const copySpy = vi.spyOn(Uint8Array, 'from');
    try {
      parseGcpKmsEnvelope(JSON.stringify(envelope));
      const calls = decodeSpy.mock.calls as unknown as unknown[][];
      expect(calls.filter(args => args[1] === 'base64')).toHaveLength(0);
      expect(copySpy).not.toHaveBeenCalled();
    } finally {
      decodeSpy.mockRestore();
      copySpy.mockRestore();
    }
  });

  test('cache-hit decrypt decodes each envelope field once without copying', async () => {
    const mock = createKmsMock();
    const { raw } = await sampleEnvelope(mock);
    const client = decrypter(mock, { dekCache: { ttlMs: 60_000, maxEntries: 4 } });
    await expect(client.decrypt(raw, AAD)).resolves.toBe('secret-token');
    const callsBefore = mock.calls.length;

    const decodeSpy = vi.spyOn(Buffer, 'from');
    const copySpy = vi.spyOn(Uint8Array, 'from');
    try {
      await expect(client.decrypt(raw, AAD)).resolves.toBe('secret-token');
      const calls = decodeSpy.mock.calls as unknown as unknown[][];
      expect(calls.filter(args => args[1] === 'base64')).toHaveLength(3);
      expect(copySpy).not.toHaveBeenCalled();
      expect(mock.calls).toHaveLength(callsBefore);
    } finally {
      decodeSpy.mockRestore();
      copySpy.mockRestore();
    }
  });

  test('rejects an unknown version, a non-base64 field, and a non-canonical key version', async () => {
    const mock = createKmsMock();
    const { envelope } = await sampleEnvelope(mock);
    expect(() => parseGcpKmsEnvelope({ ...envelope, version: 2 })).toThrow(GcpKmsFormatError);
    expect(() => parseGcpKmsEnvelope({ ...envelope, wrappedDek: 'not base64!' })).toThrow(
      GcpKmsFormatError
    );
    expect(() =>
      parseGcpKmsEnvelope({
        ...envelope,
        kmsKeyVersionName: `${KEY_NAME}/cryptoKeyVersions/07`,
      })
    ).toThrow(GcpKmsFormatError);
    expect(() =>
      parseGcpKmsEnvelope({
        ...envelope,
        kmsKeyVersionName: `${KEY_NAME}/cryptoKeyVersions/7/extra`,
      })
    ).toThrow(GcpKmsFormatError);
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
      createGcpKmsEncrypter({
        keyName: 'projects/p/locations/l/keyRings/r/cryptoKeys/k!',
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

  test('calls the default global fetch without a receiver', async () => {
    const mock = createKmsMock();
    vi.stubGlobal(
      'fetch',
      function (this: unknown, input: string | URL | Request, init?: RequestInit) {
        if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
        return mock.fetch(input, init);
      }
    );
    try {
      const raw = await createGcpKmsEncrypter({
        keyName: KEY_NAME,
        getAccessToken: tokenSource(),
        baseRetryDelayMs: 0,
        maxAttempts: 1,
      }).encrypt('value', AAD);

      expect(mock.calls).toHaveLength(1);
      await expect(decrypter(mock).decrypt(raw, AAD)).resolves.toBe('value');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test('retries a response body that cannot be read', async () => {
    const mock = createKmsMock();
    const broken = {
      ok: true,
      status: 200,
      text: async () => {
        throw new Error('aborted');
      },
    } as unknown as Response;
    mock.setOverride(() => (mock.calls.length === 1 ? broken : undefined));

    const raw = await encrypter(mock).encrypt('value', AAD);
    expect(mock.calls).toHaveLength(2);
    await expect(decrypter(mock).decrypt(raw, AAD)).resolves.toBe('value');
  });

  test('does not retry a redirect', async () => {
    const mock = createKmsMock();
    mock.setOverride(() => new Response(null, { status: 302 }));

    const error = await captureRejection(encrypter(mock).encrypt('value', AAD));

    expect(error).toBeInstanceOf(GcpKmsRejectedError);
    expect(error).toMatchObject({ status: 302 });
    expect(mock.calls).toHaveLength(1);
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

  test('retries a transient token source failure', async () => {
    const mock = createKmsMock();
    let attempts = 0;
    const encrypt = createGcpKmsEncrypter({
      keyName: KEY_NAME,
      getAccessToken: async () => {
        attempts += 1;
        if (attempts === 1) throw new GcpKmsTransientError('token endpoint unavailable');
        return { accessToken: ACCESS_TOKEN, expiresAt: Date.now() + 3_600_000 };
      },
      fetch: mock.fetch,
      baseRetryDelayMs: 0,
    });

    const raw = await encrypt.encrypt('value', AAD);
    expect(attempts).toBe(2);
    await expect(decrypter(mock).decrypt(raw, AAD)).resolves.toBe('value');
  });

  test('keeps an exhausted transient token source retryable', async () => {
    const mock = createKmsMock();
    const error = await captureRejection(
      createGcpKmsEncrypter({
        keyName: KEY_NAME,
        getAccessToken: async () => {
          throw new GcpKmsTransientError('token endpoint unavailable');
        },
        fetch: mock.fetch,
        baseRetryDelayMs: 0,
      }).encrypt('value', AAD)
    );

    expect(error).toBeInstanceOf(GcpKmsTransientError);
    expect(error).toMatchObject({ retryable: true });
    expect(mock.calls).toHaveLength(0);
  });

  test('rejects an expired access token before the request', async () => {
    const mock = createKmsMock();
    const error = await captureRejection(
      createGcpKmsEncrypter({
        keyName: KEY_NAME,
        getAccessToken: async () => ({ accessToken: ACCESS_TOKEN, expiresAt: Date.now() - 1 }),
        fetch: mock.fetch,
      }).encrypt('value', AAD)
    );

    expect(error).toBeInstanceOf(GcpKmsAuthError);
    expect(error).toMatchObject({ retryable: false });
    expect(mock.calls).toHaveLength(0);
  });

  test('reports a malformed 200 response as a format error', async () => {
    const mock = createKmsMock();
    mock.setOverride(() => new Response('not json', { status: 200 }));

    await expect(encrypter(mock).encrypt('value', AAD)).rejects.toBeInstanceOf(GcpKmsFormatError);
  });

  test('rejects a response naming a different key version', async () => {
    const mock = createKmsMock();
    mock.setOverride(() =>
      json({
        name: OTHER_KEY_VERSION,
        ciphertext: encodeBase64(new Uint8Array(48)),
        ciphertextCrc32c: crcText(new Uint8Array(48)),
        verifiedPlaintextCrc32c: true,
        verifiedAdditionalAuthenticatedDataCrc32c: true,
      })
    );

    await expect(encrypter(mock).encrypt('value', AAD)).rejects.toBeInstanceOf(GcpKmsFormatError);
  });
});

describe('Cloudflare federated binding', () => {
  function federatedEncrypter(mock: KmsMock, maxAttempts?: number) {
    return createGcpKmsEncrypter({
      keyName: KEY_NAME,
      federatedBinding: federatedBinding(mock),
      baseRetryDelayMs: 0,
      maxAttempts,
    });
  }

  function throwFederated(mock: KmsMock, message: string) {
    mock.setOverride(() => {
      throw new Error(message);
    });
  }

  test('round-trips without an Authorization header and with manual redirects', async () => {
    const mock = createKmsMock();
    const binding = federatedBinding(mock);

    const raw = await createGcpKmsEncrypter({
      keyName: KEY_NAME,
      federatedBinding: binding,
    }).encrypt('secret-token', AAD);
    const decrypt = createGcpKmsDecrypter({ keyName: KEY_NAME, federatedBinding: binding });

    await expect(decrypt.decrypt(raw, AAD)).resolves.toBe('secret-token');
    expect(mock.calls.map(call => call.operation)).toEqual(['encrypt', 'decrypt']);
    for (const call of mock.calls) {
      expect(call.authorization).toBeNull();
      expect(call.redirect).toBe('manual');
    }
  });

  test('requires exactly one credential path and no separate fetch', () => {
    const mock = createKmsMock();
    const binding = federatedBinding(mock);
    const both = { keyName: KEY_NAME, getAccessToken: tokenSource(), federatedBinding: binding };
    const neither = { keyName: KEY_NAME };
    const bindingWithFetch = { keyName: KEY_NAME, federatedBinding: binding, fetch: mock.fetch };

    // @ts-expect-error getAccessToken and federatedBinding are mutually exclusive
    expect(() => createGcpKmsEncrypter(both)).toThrow(GcpKmsConfigurationError);
    // @ts-expect-error one credential path is required
    expect(() => createGcpKmsDecrypter(neither)).toThrow(GcpKmsConfigurationError);
    // @ts-expect-error the binding is the transport
    expect(() => createGcpKmsEncrypter(bindingWithFetch)).toThrow(GcpKmsConfigurationError);
  });

  test.each([
    'gcp_exchange_denied',
    'gcp_impersonation_denied',
    'gcp_delegation_denied',
    'gcp_identity_provider_invalid',
    'gcp_some_other_error',
  ])('does not retry %s and reports the auth kind', async code => {
    const mock = createKmsMock();
    throwFederated(mock, `${code}: Google refused the federated credential`);

    const error = await captureRejection(federatedEncrypter(mock).encrypt('value', AAD));

    expect(error).toBeInstanceOf(GcpKmsAuthError);
    expect(error).toMatchObject({ retryable: false, message: expect.stringContaining(code) });
    expect(mock.calls).toHaveLength(1);
  });

  test.each(['gcp_host_not_allowed', 'authorization_error'])(
    'does not retry %s and reports the configuration kind',
    async code => {
      const mock = createKmsMock();
      throwFederated(mock, `${code}: binding is not allowed to reach this host`);

      const error = await captureRejection(federatedEncrypter(mock).encrypt('value', AAD));

      expect(error).toBeInstanceOf(GcpKmsConfigurationError);
      expect(error).toMatchObject({ retryable: false });
      expect(mock.calls).toHaveLength(1);
    }
  );

  test('retries gcp_unavailable and succeeds once the exchange recovers', async () => {
    const mock = createKmsMock();
    mock.setOverride(() => {
      if (mock.calls.length === 1) throw new Error('gcp_unavailable: token exchange timed out');
      return undefined;
    });

    const raw = await federatedEncrypter(mock).encrypt('value', AAD);

    expect(mock.calls).toHaveLength(2);
    await expect(decrypter(mock).decrypt(raw, AAD)).resolves.toBe('value');
  });

  test.each(['gcp_unavailable: token exchange timed out', 'Internal error'])(
    'reports %s as transient after the bound',
    async message => {
      const mock = createKmsMock();
      throwFederated(mock, message);

      const error = await captureRejection(federatedEncrypter(mock, 2).encrypt('value', AAD));

      expect(error).toBeInstanceOf(GcpKmsTransientError);
      expect(error).toMatchObject({ retryable: true });
      expect(mock.calls).toHaveLength(2);
    }
  );

  test('classifies an HTTP 403 behind the binding like the token path', async () => {
    const mock = createKmsMock();
    mock.setOverride(() => new Response('{}', { status: 403 }));

    const error = await captureRejection(federatedEncrypter(mock).encrypt('value', AAD));

    expect(error).toBeInstanceOf(GcpKmsAuthError);
    expect(error).toMatchObject({ status: 403, retryable: false });
    expect(mock.calls).toHaveLength(1);
  });
});

describe('Retry-After parsing', () => {
  test('reads delay-seconds', () => {
    expect(parseRetryAfterMs('2')).toBe(2000);
    expect(parseRetryAfterMs('0')).toBe(0);
  });

  test('reads an HTTP-date in the future and the past', () => {
    const target = 1_700_000_000_000;
    const header = new Date(target).toUTCString();
    expect(parseRetryAfterMs(header, target - 5000)).toBe(5000);
    expect(parseRetryAfterMs(header, target + 5000)).toBe(0);
  });

  test('returns undefined for absent or unusable values', () => {
    expect(parseRetryAfterMs(null)).toBeUndefined();
    expect(parseRetryAfterMs('not-a-date')).toBeUndefined();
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

  test('a different AAD forces a fresh unwrap', async () => {
    const mock = createKmsMock();
    const { raw } = await sampleEnvelope(mock);
    const decrypt = decrypter(mock, { dekCache: { ttlMs: 60_000, maxEntries: 10 } });

    await decrypt.decrypt(raw, AAD);
    const error = await captureRejection(decrypt.decrypt(raw, `${AAD}:refresh`));

    expect(error).toBeInstanceOf(GcpKmsRejectedError);
    expect(mock.calls.filter(call => call.operation === 'decrypt')).toHaveLength(2);
  });

  test('a different key version forces a fresh unwrap', async () => {
    const mock = createKmsMock();
    const { raw, envelope } = await sampleEnvelope(mock);
    const decrypt = decrypter(mock, { dekCache: { ttlMs: 60_000, maxEntries: 10 } });

    await decrypt.decrypt(raw, AAD);
    await expect(
      decrypt.decrypt({ ...envelope, kmsKeyVersionName: `${KEY_NAME}/cryptoKeyVersions/8` }, AAD)
    ).resolves.toBe('secret-token');

    expect(mock.calls.filter(call => call.operation === 'decrypt')).toHaveLength(2);
  });

  test('re-unwraps after the TTL on the injected monotonic clock', async () => {
    let clock = 1_000;
    const mock = createKmsMock();
    const { raw } = await sampleEnvelope(mock);
    const decrypt = decrypter(mock, {
      dekCache: { ttlMs: 1_000, maxEntries: 10, now: () => clock },
    });

    await decrypt.decrypt(raw, AAD);
    clock += 1_001;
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

  test('shares an unwrapped DEK across decrypter instances through dekCacheStore', async () => {
    const mock = createKmsMock();
    const { raw } = await sampleEnvelope(mock);
    const shared = memoryDekCacheStore();

    await decrypter(mock, { dekCacheStore: shared.store }).decrypt(raw, AAD);
    await decrypter(mock, { dekCacheStore: shared.store }).decrypt(raw, AAD);

    expect(mock.calls.filter(call => call.operation === 'decrypt')).toHaveLength(1);
    expect(shared.setCalls()).toBe(1);
    expect(shared.entries.size).toBe(1);
  });

  test('rejects combining dekCache and dekCacheStore, and malformed stores', async () => {
    const mock = createKmsMock();
    const shared = memoryDekCacheStore();
    expect(() =>
      createGcpKmsDecrypter({
        keyName: KEY_NAME,
        getAccessToken: tokenSource(),
        fetch: mock.fetch,
        dekCache: { ttlMs: 1_000, maxEntries: 1 },
        dekCacheStore: shared.store,
      })
    ).toThrow(GcpKmsConfigurationError);
    expect(() =>
      createGcpKmsDecrypter({
        keyName: KEY_NAME,
        getAccessToken: tokenSource(),
        fetch: mock.fetch,
        dekCacheStore: { get: () => undefined } as unknown as GcpKmsDekCache,
      })
    ).toThrow(GcpKmsConfigurationError);
  });

  test('rejects a store that returns a DEK of the wrong length and zeroes it', async () => {
    const mock = createKmsMock();
    const { raw } = await sampleEnvelope(mock);
    const wrongLength = new Uint8Array(16).fill(5);
    const decrypt = decrypter(mock, {
      dekCacheStore: {
        get: () => wrongLength,
        set: () => undefined,
      },
    });
    mock.calls.length = 0;

    await expect(decrypt.decrypt(raw, AAD)).rejects.toBeInstanceOf(GcpKmsFormatError);
    expect(Array.from(wrongLength)).toEqual(Array.from({ length: 16 }, () => 0));
    expect(mock.calls).toEqual([]);
  });

  test('rejects a store that returns a non-Uint8Array DEK', async () => {
    const mock = createKmsMock();
    const { raw } = await sampleEnvelope(mock);
    const decrypt = decrypter(mock, {
      dekCacheStore: {
        get: () => 'not-a-dek' as unknown as Uint8Array<ArrayBuffer>,
        set: () => undefined,
      },
    });
    mock.calls.length = 0;

    await expect(decrypt.decrypt(raw, AAD)).rejects.toBeInstanceOf(GcpKmsFormatError);
    expect(mock.calls).toEqual([]);
  });

  test('does not fail a valid decrypt when the DEK cache write throws', async () => {
    const mock = createKmsMock();
    const { raw } = await sampleEnvelope(mock);
    const decrypt = decrypter(mock, {
      dekCacheStore: {
        get: () => undefined,
        set: () => {
          throw new Error('cache store unavailable');
        },
      },
    });

    await expect(decrypt.decrypt(raw, AAD)).resolves.toBe('secret-token');
    expect(mock.calls.filter(call => call.operation === 'decrypt')).toHaveLength(1);
  });

  test('does not cache a DEK when local AES-GCM authentication fails', async () => {
    const mock = createKmsMock();
    const { raw, envelope } = await sampleEnvelope(mock);
    const shared = memoryDekCacheStore();
    const decrypt = decrypter(mock, { dekCacheStore: shared.store });
    const tampered = JSON.stringify({ ...envelope, ciphertext: flipLastByte(envelope.ciphertext) });

    await expect(decrypt.decrypt(tampered, AAD)).rejects.toBeInstanceOf(GcpKmsIntegrityError);
    expect(shared.setCalls()).toBe(0);
    await expect(decrypt.decrypt(raw, AAD)).resolves.toBeTruthy();
    expect(mock.calls.filter(call => call.operation === 'decrypt')).toHaveLength(2);
  });

  test('refuses a DEK cache when the runtime timer cannot unref', () => {
    const mock = createKmsMock();
    vi.stubGlobal('setTimeout', () => 42 as unknown as ReturnType<typeof setTimeout>);
    try {
      expect(() =>
        createGcpKmsDecrypter({
          keyName: KEY_NAME,
          getAccessToken: tokenSource(),
          fetch: mock.fetch,
          dekCache: { ttlMs: 1_000, maxEntries: 1 },
        })
      ).toThrow(GcpKmsConfigurationError);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test('coalesces concurrent misses in the built-in DEK cache', async () => {
    const mock = createKmsMock();
    const { raw } = await sampleEnvelope(mock);
    const decrypt = decrypter(mock, { dekCache: { ttlMs: 60_000, maxEntries: 10 } });
    mock.calls.length = 0;
    const gate = Promise.withResolvers<void>();
    let decryptStarts = 0;
    mock.setOverride(async call => {
      if (call.operation !== 'decrypt') return undefined;
      decryptStarts += 1;
      if (decryptStarts === 1) await gate.promise;
      return undefined;
    });
    const allHashed = Promise.withResolvers<void>();
    let digests = 0;
    const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
    const digestSpy = vi.spyOn(crypto.subtle, 'digest').mockImplementation(((
      algorithm: string,
      data: Uint8Array<ArrayBuffer>
    ) => {
      const result = originalDigest(algorithm, data);
      return result.then(digest => {
        digests += 1;
        if (digests === 3) allHashed.resolve();
        return digest;
      });
    }) as typeof crypto.subtle.digest);

    try {
      const results = Promise.all([
        decrypt.decrypt(raw, AAD),
        decrypt.decrypt(raw, AAD),
        decrypt.decrypt(raw, AAD),
      ]);
      await allHashed.promise;
      gate.resolve();
      await expect(results).resolves.toEqual(['secret-token', 'secret-token', 'secret-token']);
      expect(mock.calls.filter(call => call.operation === 'decrypt')).toHaveLength(1);
    } finally {
      digestSpy.mockRestore();
    }
  });

  test('coalesces concurrent misses across decrypters sharing a plain store', async () => {
    const mock = createKmsMock();
    const { raw } = await sampleEnvelope(mock);
    const shared = memoryDekCacheStore();
    const gated = withLookupGate(shared.store, 2);
    mock.calls.length = 0;
    const gate = Promise.withResolvers<void>();
    let decryptStarts = 0;
    mock.setOverride(async call => {
      if (call.operation !== 'decrypt') return undefined;
      decryptStarts += 1;
      if (decryptStarts === 1) await gate.promise;
      return undefined;
    });

    const results = Promise.all([
      decrypter(mock, { dekCacheStore: gated.store }).decrypt(raw, AAD),
      decrypter(mock, { dekCacheStore: gated.store }).decrypt(raw, AAD),
    ]);
    await gated.allLookedUp;
    gate.resolve();
    await expect(results).resolves.toEqual(['secret-token', 'secret-token']);
    expect(mock.calls.filter(call => call.operation === 'decrypt')).toHaveLength(1);
    expect(shared.setCalls()).toBe(1);
  });

  test('warm hits skip runInFlight and invoke it with the cache as receiver', async () => {
    const mock = createKmsMock();
    const { raw } = await sampleEnvelope(mock);
    const entries = new Map<string, Uint8Array<ArrayBuffer>>();
    let runCalls = 0;
    let receiverOk = true;
    const store: GcpKmsDekCache = {
      get: key => entries.get(key)?.slice(),
      set: (key, dek) => {
        entries.set(key, dek.slice());
      },
      runInFlight(key, load) {
        runCalls += 1;
        if (this !== store) receiverOk = false;
        return {
          dek: load(),
          commit: dek => {
            entries.set(key, dek.slice());
          },
        };
      },
    };
    const decrypt = decrypter(mock, { dekCacheStore: store });

    await expect(decrypt.decrypt(raw, AAD)).resolves.toBe('secret-token');
    expect(runCalls).toBe(1);
    expect(receiverOk).toBe(true);
    mock.calls.length = 0;
    await expect(decrypt.decrypt(raw, AAD)).resolves.toBe('secret-token');
    expect(runCalls).toBe(1);
    expect(mock.calls).toEqual([]);
  });

  test('rejects a runInFlight DEK of the wrong length and zeroes it', async () => {
    const mock = createKmsMock();
    const { raw } = await sampleEnvelope(mock);
    const wrongLength = new Uint8Array(16).fill(5);
    const store: GcpKmsDekCache = {
      get: () => undefined,
      set: () => undefined,
      runInFlight: () => ({
        dek: Promise.resolve(wrongLength),
        commit: () => undefined,
      }),
    };
    mock.calls.length = 0;

    await expect(
      decrypter(mock, { dekCacheStore: store }).decrypt(raw, AAD)
    ).rejects.toBeInstanceOf(GcpKmsFormatError);
    expect(Array.from(wrongLength)).toEqual(Array.from({ length: 16 }, () => 0));
    expect(mock.calls).toEqual([]);
  });

  test('rejects a runInFlight non-Uint8Array DEK', async () => {
    const mock = createKmsMock();
    const { raw } = await sampleEnvelope(mock);
    const store: GcpKmsDekCache = {
      get: () => undefined,
      set: () => undefined,
      runInFlight: () => ({
        dek: Promise.resolve('not-a-dek' as unknown as Uint8Array<ArrayBuffer>),
        commit: () => undefined,
      }),
    };
    mock.calls.length = 0;

    await expect(
      decrypter(mock, { dekCacheStore: store }).decrypt(raw, AAD)
    ).rejects.toBeInstanceOf(GcpKmsFormatError);
    expect(mock.calls).toEqual([]);
  });

  test('does not fail a valid decrypt when a runInFlight commit throws', async () => {
    const mock = createKmsMock();
    const { raw } = await sampleEnvelope(mock);
    const store: GcpKmsDekCache = {
      get: () => undefined,
      set: () => undefined,
      runInFlight: (_key, load) => ({
        dek: load(),
        commit: () => {
          throw new Error('commit unavailable');
        },
      }),
    };

    await expect(decrypter(mock, { dekCacheStore: store }).decrypt(raw, AAD)).resolves.toBe(
      'secret-token'
    );
  });

  test('fails concurrent tampered and valid envelopes independently without poisoning the cache', async () => {
    const mock = createKmsMock();
    const { raw, envelope } = await sampleEnvelope(mock);
    const tampered = JSON.stringify({ ...envelope, ciphertext: flipLastByte(envelope.ciphertext) });
    const shared = memoryDekCacheStore();
    const gated = withLookupGate(shared.store, 2);
    const decrypt = decrypter(mock, { dekCacheStore: gated.store });
    mock.calls.length = 0;
    const gate = Promise.withResolvers<void>();
    let decryptStarts = 0;
    mock.setOverride(async call => {
      if (call.operation !== 'decrypt') return undefined;
      decryptStarts += 1;
      if (decryptStarts === 1) await gate.promise;
      return undefined;
    });

    const settled = Promise.allSettled([decrypt.decrypt(tampered, AAD), decrypt.decrypt(raw, AAD)]);
    await gated.allLookedUp;
    gate.resolve();
    const [tamperedResult, validResult] = await settled;
    expect(tamperedResult.status).toBe('rejected');
    if (tamperedResult.status === 'rejected') {
      expect(tamperedResult.reason).toBeInstanceOf(GcpKmsIntegrityError);
    }
    expect(validResult).toEqual({ status: 'fulfilled', value: 'secret-token' });
    expect(mock.calls.filter(call => call.operation === 'decrypt')).toHaveLength(1);
    expect(shared.setCalls()).toBe(1);

    mock.setOverride(undefined);
    mock.calls.length = 0;
    await expect(decrypt.decrypt(raw, AAD)).resolves.toBe('secret-token');
    expect(mock.calls).toEqual([]);
  });

  test('propagates a failed in-flight unwrap to every waiter and retries on the next miss', async () => {
    const mock = createKmsMock();
    const { raw } = await sampleEnvelope(mock);
    const shared = memoryDekCacheStore();
    const gated = withLookupGate(shared.store, 2);
    const decrypt = decrypter(mock, { dekCacheStore: gated.store });
    mock.calls.length = 0;
    const gate = Promise.withResolvers<void>();
    let decryptStarts = 0;
    mock.setOverride(async call => {
      if (call.operation !== 'decrypt') return undefined;
      decryptStarts += 1;
      if (decryptStarts === 1) {
        await gate.promise;
        return json({ error: { code: 400, message: 'Decryption failed' } }, 400);
      }
      return undefined;
    });

    const settled = Promise.allSettled([decrypt.decrypt(raw, AAD), decrypt.decrypt(raw, AAD)]);
    await gated.allLookedUp;
    gate.resolve();
    const results = await settled;
    expect(results.every(result => result.status === 'rejected')).toBe(true);
    expect(shared.setCalls()).toBe(0);

    mock.setOverride(undefined);
    await expect(decrypt.decrypt(raw, AAD)).resolves.toBe('secret-token');
    expect(mock.calls.filter(call => call.operation === 'decrypt')).toHaveLength(2);
    expect(shared.setCalls()).toBe(1);
  });
});

describe('GCP KMS DEK single-flight', () => {
  test('coalesces misses, isolates waiter copies, and zeroes the shared DEK', async () => {
    const setCalls: Array<{ key: string; scope: string }> = [];
    const gate = Promise.withResolvers<Uint8Array<ArrayBuffer>>();
    let loadCalls = 0;
    const flight = createGcpKmsDekSingleFlight({
      maxEntries: 10,
      set: (key, _dek, scope) => {
        setCalls.push({ key, scope: scope ?? '' });
      },
    });
    const load = () => {
      loadCalls += 1;
      return gate.promise;
    };
    const first = flight.runInFlight('key', 'scope-a', load);
    const second = flight.runInFlight('key', 'scope-a', load);
    const shared = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
    const expected = Array.from(shared);
    gate.resolve(shared);
    const [firstDek, secondDek] = await Promise.all([first.dek, second.dek]);

    expect(loadCalls).toBe(1);
    expect(firstDek).not.toBe(secondDek);
    expect(firstDek).not.toBe(shared);
    expect(Array.from(firstDek)).toEqual(expected);
    expect(Array.from(secondDek)).toEqual(expected);
    expect(Array.from(shared)).toEqual(Array.from({ length: 32 }, () => 0));

    first.commit(firstDek);
    second.commit(secondDek);
    expect(setCalls).toEqual([{ key: 'key', scope: 'scope-a' }]);
  });

  test('propagates synchronous throws and rejections without sticking or writing', async () => {
    const setCalls: string[] = [];
    const flight = createGcpKmsDekSingleFlight({
      maxEntries: 2,
      set: key => {
        setCalls.push(key);
      },
    });
    const syncError = new Error('synchronous failure');
    let syncLoads = 0;
    const failedSync = flight.runInFlight('sync', 'scope', () => {
      syncLoads += 1;
      throw syncError;
    });
    await expect(failedSync.dek).rejects.toBe(syncError);
    failedSync.commit(new Uint8Array(32));

    const retried = flight.runInFlight('sync', 'scope', async () => {
      syncLoads += 1;
      return Uint8Array.from({ length: 32 }, () => 7);
    });
    const retriedDek = await retried.dek;
    expect(syncLoads).toBe(2);
    retried.commit(retriedDek);

    const asyncError = new Error('async failure');
    const gate = Promise.withResolvers<Uint8Array<ArrayBuffer>>();
    let asyncLoads = 0;
    const load = () => {
      asyncLoads += 1;
      return gate.promise;
    };
    const first = flight.runInFlight('async', 'scope', load);
    const second = flight.runInFlight('async', 'scope', load);
    gate.reject(asyncError);
    const results = await Promise.allSettled([first.dek, second.dek]);
    expect(asyncLoads).toBe(1);
    expect(
      results.map(result => (result.status === 'rejected' ? result.reason : undefined))
    ).toEqual([asyncError, asyncError]);
    first.commit(new Uint8Array(32));
    second.commit(new Uint8Array(32));
    expect(setCalls).toEqual(['sync']);
  });

  test('invalidation and clear detach in-flight entries, block commits, and allow fresh flights', async () => {
    const setCalls: Array<{ key: string; scope: string; value: number }> = [];
    const flight = createGcpKmsDekSingleFlight({
      maxEntries: 4,
      set: (key, dek, scope) => {
        setCalls.push({ key, scope: scope ?? '', value: dek[0] });
      },
    });
    const oldGate = Promise.withResolvers<Uint8Array<ArrayBuffer>>();
    const newGate = Promise.withResolvers<Uint8Array<ArrayBuffer>>();
    let loads = 0;
    const oldFlight = flight.runInFlight('key', 'scope-a', () => {
      loads += 1;
      return oldGate.promise;
    });
    flight.invalidateScope('scope-a');
    const newFlight = flight.runInFlight('key', 'scope-a', () => {
      loads += 1;
      return newGate.promise;
    });
    expect(loads).toBe(2);

    oldGate.resolve(Uint8Array.from({ length: 32 }, () => 1));
    newGate.resolve(Uint8Array.from({ length: 32 }, () => 2));
    const [oldDek, newDek] = await Promise.all([oldFlight.dek, newFlight.dek]);
    oldFlight.commit(oldDek);
    expect(setCalls).toEqual([]);
    newFlight.commit(newDek);
    expect(setCalls).toEqual([{ key: 'key', scope: 'scope-a', value: 2 }]);

    const clearedGate = Promise.withResolvers<Uint8Array<ArrayBuffer>>();
    const clearedFlight = flight.runInFlight('key', 'scope-a', () => {
      loads += 1;
      return clearedGate.promise;
    });
    flight.clear();
    const freshFlight = flight.runInFlight('key', 'scope-a', async () => {
      loads += 1;
      return Uint8Array.from({ length: 32 }, () => 3);
    });
    clearedGate.resolve(Uint8Array.from({ length: 32 }, () => 4));
    const [clearedDek, freshDek] = await Promise.all([clearedFlight.dek, freshFlight.dek]);
    clearedFlight.commit(clearedDek);
    expect(setCalls).toHaveLength(1);
    freshFlight.commit(freshDek);
    expect(setCalls).toEqual([
      { key: 'key', scope: 'scope-a', value: 2 },
      { key: 'key', scope: 'scope-a', value: 3 },
    ]);
    expect(loads).toBe(4);
  });

  test('post-settlement invalidation and clear still block commits', async () => {
    const setCalls: Array<{ key: string; scope: string; value: number }> = [];
    const flight = createGcpKmsDekSingleFlight({
      maxEntries: 4,
      set: (key, dek, scope) => {
        setCalls.push({ key, scope: scope ?? '', value: dek[0] });
      },
    });

    const settledScope = flight.runInFlight('key', 'scope-a', async () =>
      Uint8Array.from({ length: 32 }, () => 1)
    );
    const settledScopeDek = await settledScope.dek;
    flight.invalidateScope('scope-a');
    settledScope.commit(settledScopeDek);
    expect(setCalls).toEqual([]);

    const settledClear = flight.runInFlight('key-2', 'scope-b', async () =>
      Uint8Array.from({ length: 32 }, () => 2)
    );
    const settledClearDek = await settledClear.dek;
    flight.clear();
    settledClear.commit(settledClearDek);
    expect(setCalls).toEqual([]);

    const fresh = flight.runInFlight('key', 'scope-a', async () =>
      Uint8Array.from({ length: 32 }, () => 3)
    );
    const freshDek = await fresh.dek;
    fresh.commit(freshDek);
    expect(setCalls).toEqual([{ key: 'key', scope: 'scope-a', value: 3 }]);
  });

  test('clamps non-finite maxEntries so tracking stays bounded', async () => {
    const setCalls: string[] = [];
    const flight = createGcpKmsDekSingleFlight({
      maxEntries: Number.NaN,
      set: key => {
        setCalls.push(key);
      },
    });
    const first = flight.runInFlight('key-1', 'scope', async () =>
      Uint8Array.from({ length: 32 }, () => 1)
    );
    const second = flight.runInFlight('key-2', 'scope', async () =>
      Uint8Array.from({ length: 32 }, () => 2)
    );
    const [firstDek, secondDek] = await Promise.all([first.dek, second.dek]);
    first.commit(firstDek);
    second.commit(secondDek);
    expect(setCalls).toEqual(['key-1']);
  });

  test('runs overflow and cross-scope contention untracked with a no-op commit', async () => {
    const setCalls: Array<{ key: string; scope: string }> = [];
    const flight = createGcpKmsDekSingleFlight({
      maxEntries: 1,
      set: (key, _dek, scope) => {
        setCalls.push({ key, scope: scope ?? '' });
      },
    });
    const trackedGate = Promise.withResolvers<Uint8Array<ArrayBuffer>>();
    const overflowGate = Promise.withResolvers<Uint8Array<ArrayBuffer>>();
    const crossGate = Promise.withResolvers<Uint8Array<ArrayBuffer>>();
    let loads = 0;
    const tracked = flight.runInFlight('key-1', 'scope-a', () => {
      loads += 1;
      return trackedGate.promise;
    });
    const overflow = flight.runInFlight('key-2', 'scope-a', () => {
      loads += 1;
      return overflowGate.promise;
    });
    const cross = flight.runInFlight('key-1', 'scope-b', () => {
      loads += 1;
      return crossGate.promise;
    });
    expect(loads).toBe(3);

    trackedGate.resolve(Uint8Array.from({ length: 32 }, () => 1));
    overflowGate.resolve(Uint8Array.from({ length: 32 }, () => 2));
    crossGate.resolve(Uint8Array.from({ length: 32 }, () => 3));
    const [trackedDek, overflowDek, crossDek] = await Promise.all([
      tracked.dek,
      overflow.dek,
      cross.dek,
    ]);
    tracked.commit(trackedDek);
    overflow.commit(overflowDek);
    cross.commit(crossDek);
    expect(setCalls).toEqual([{ key: 'key-1', scope: 'scope-a' }]);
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

describe('createEncryptedEnvelopeSchema', () => {
  test('applies optional min, max, and description options per field', () => {
    const schema = createEncryptedEnvelopeSchema({
      minLength: 1,
      maxEncryptedDataLength: 10,
      maxEncryptedDekLength: 4,
      encryptedDataDescription: 'data description',
      encryptedDekDescription: 'dek description',
    });
    const envelope = {
      encryptedData: 'x'.repeat(10),
      encryptedDEK: 'x'.repeat(4),
      algorithm: 'rsa-aes-256-gcm',
      version: 1,
    };
    expect(schema.safeParse(envelope).success).toBe(true);
    expect(schema.safeParse({ ...envelope, encryptedData: 'x'.repeat(11) }).success).toBe(false);
    expect(schema.safeParse({ ...envelope, encryptedDEK: 'x'.repeat(5) }).success).toBe(false);
    expect(schema.safeParse({ ...envelope, encryptedData: '' }).success).toBe(false);
    expect(schema.safeParse({ ...envelope, encryptedDEK: '' }).success).toBe(false);
    expect(schema.parse(envelope).algorithm).toBe('rsa-aes-256-gcm');
    expect(schema.parse(envelope).version).toBe(1);
    expect(schema.shape.encryptedData.description).toBe('data description');
    expect(schema.shape.encryptedDEK.description).toBe('dek description');
  });

  test('leaves fields unbounded by default', () => {
    const schema = createEncryptedEnvelopeSchema();
    expect(
      schema.safeParse({
        encryptedData: '',
        encryptedDEK: 'x'.repeat(10_000),
        algorithm: 'rsa-aes-256-gcm',
        version: 1,
      }).success
    ).toBe(true);
  });
});

describe('migrating-column envelope schemas', () => {
  test('accepts a legacy RSA envelope and a KMS envelope, and nothing else', async () => {
    const { publicKey } = createTestKeyPair();
    const legacy = encryptWithPublicKey('legacy', publicKey);
    const { envelope } = await sampleEnvelope(createKmsMock());

    expect(anyEncryptedEnvelopeSchema.parse(legacy)).toEqual(legacy);
    expect(anyEncryptedEnvelopeSchema.parse(envelope)).toEqual(envelope);
    expect(anyEncryptedEnvelopeSchema.safeParse({ ...envelope, iv: 'AAAA' }).success).toBe(false);
    expect(
      anyEncryptedEnvelopeSchema.safeParse({ ...legacy, algorithm: 'rsa-aes-128-gcm' }).success
    ).toBe(false);
    expect(anyEncryptedEnvelopeSchema.safeParse({ scheme: GCP_KMS_ENVELOPE_SCHEME }).success).toBe(
      false
    );
  });

  test('binds the row AAD to a KMS envelope only', async () => {
    const { publicKey } = createTestKeyPair();
    const legacy = encryptWithPublicKey('legacy', publicKey);
    const { envelope } = await sampleEnvelope(createKmsMock());
    const aad = vi.fn(() => AAD);

    expect(bindEnvelopeAad(legacy, aad)).toBe(legacy);
    expect(aad).not.toHaveBeenCalled();

    const bound = bindEnvelopeAad(envelope, aad);
    expect(bound).toEqual({ ...envelope, aad: AAD });
    expect(aadBoundEnvelopeSchema.parse(bound)).toEqual(bound);
    expect(aadBoundEnvelopeSchema.parse(legacy)).toEqual(legacy);
  });

  test('refuses a KMS envelope that travels without its AAD', async () => {
    const { envelope } = await sampleEnvelope(createKmsMock());
    expect(aadBoundEnvelopeSchema.safeParse(envelope).success).toBe(false);
    expect(aadBoundEnvelopeSchema.safeParse({ ...envelope, aad: '' }).success).toBe(false);
  });

  test('a bound envelope opens with its carried AAD and fails under another row AAD', async () => {
    const mock = createKmsMock();
    const aad = buildAgentEnvVarAad(
      { type: 'organization', id: '11111111-1111-4111-8111-111111111111' },
      'API_TOKEN'
    );
    const { envelope } = await sampleEnvelope(mock, 'env-secret', aad);
    const bound = aadBoundEnvelopeSchema.parse(bindEnvelopeAad(envelope, () => aad));
    if (!('aad' in bound)) throw new Error('Expected a bound KMS envelope');
    const { aad: carried, ...stored } = bound;

    await expect(decrypter(mock).decrypt(stored, carried)).resolves.toBe('env-secret');
    await expect(
      decrypter(mock).decrypt(
        stored,
        buildAgentEnvVarAad(
          { type: 'organization', id: '22222222-2222-4222-8222-222222222222' },
          'API_TOKEN'
        )
      )
    ).rejects.toBeInstanceOf(GcpKmsRejectedError);
  });
});

describe('Wave 2 AAD builders', () => {
  const environmentId = '11111111-1111-4111-8111-111111111111';
  const organization = { type: 'organization', id: environmentId } as const;
  const user = { type: 'user', id: 'oauth/google:123' } as const;
  const profileId = '22222222-2222-4222-8222-222222222222';
  const serverId = '33333333-3333-4333-8333-333333333333';
  const parameter =
    '/kilo/44444444-4444-4444-8444-444444444444/secrets/55555555-5555-4555-8555-555555555555';

  test('builds the canonical row-identity strings', () => {
    expect(buildAgentEnvVarAad(organization, 'API_TOKEN')).toBe(
      `agent-env-var:v1:organization:${environmentId}:API_TOKEN`
    );
    expect(buildAgentEnvVarAad(user, 'API_TOKEN')).toBe(
      'agent-env-var:v1:user:oauth/google:123:API_TOKEN'
    );
    expect(buildAgentNetworkSecretAad(organization, 'NPM_TOKEN')).toBe(
      `agent-network-secret:v1:organization:${environmentId}:NPM_TOKEN`
    );
    expect(buildAgentProfileVarAad(profileId, 'API_TOKEN')).toBe(
      `agent-profile-var:v1:${profileId}:API_TOKEN`
    );
    expect(buildAgentProfileNetworkSecretAad(profileId, 'NPM_TOKEN')).toBe(
      `agent-profile-network-secret:v1:${profileId}:NPM_TOKEN`
    );
    expect(buildAgentProfileMcpSecretAad(profileId, serverId, 'headers', 'Authorization')).toBe(
      `agent-profile-mcp:v1:${profileId}:${serverId}:headers:Authorization`
    );
    expect(buildAgentProfileMcpSecretAad(profileId, serverId, 'environment', 'API_KEY')).toBe(
      `agent-profile-mcp:v1:${profileId}:${serverId}:environment:API_KEY`
    );
    expect(buildAwsEc2PutSecretAad(environmentId, parameter)).toBe(
      `aws-ec2-put-secret:v1:${environmentId}:${parameter}`
    );
    expect(buildAwsEc2PutSecretAad('user:oauth/google:123', parameter)).toBe(
      `aws-ec2-put-secret:v1:user:oauth/google:123:${parameter}`
    );
  });

  test('binds uuid segments in lowercase, as PostgreSQL reads them back', () => {
    const upperOrganization = {
      type: 'organization',
      id: 'AbCdEf01-1111-4111-8111-11111111ABCD',
    } as const;
    const lowerOrganization = {
      type: 'organization',
      id: 'abcdef01-1111-4111-8111-11111111abcd',
    } as const;
    const upperProfile = 'ABCDEF02-2222-4222-8222-22222222ABCD';
    const upperServer = 'AbCdEf03-3333-4333-8333-33333333aBcD';

    expect(buildAgentEnvVarAad(upperOrganization, 'API_TOKEN')).toBe(
      buildAgentEnvVarAad(lowerOrganization, 'API_TOKEN')
    );
    expect(buildAgentNetworkSecretAad(upperOrganization, 'NPM_TOKEN')).toBe(
      buildAgentNetworkSecretAad(lowerOrganization, 'NPM_TOKEN')
    );
    expect(buildAgentProfileVarAad(upperProfile, 'API_TOKEN')).toBe(
      buildAgentProfileVarAad(upperProfile.toLowerCase(), 'API_TOKEN')
    );
    expect(buildAgentProfileNetworkSecretAad(upperProfile, 'NPM_TOKEN')).toBe(
      buildAgentProfileNetworkSecretAad(upperProfile.toLowerCase(), 'NPM_TOKEN')
    );
    expect(
      buildAgentProfileMcpSecretAad(upperProfile, upperServer, 'headers', 'Authorization')
    ).toBe(
      `agent-profile-mcp:v1:${upperProfile.toLowerCase()}:${upperServer.toLowerCase()}:headers:Authorization`
    );
    // Keys and leaves are names, not ids: their case is kept.
    expect(buildAgentProfileVarAad(upperProfile, 'api_token')).not.toBe(
      buildAgentProfileVarAad(upperProfile, 'API_TOKEN')
    );
  });

  test('keeps the case of a user id, which is case-sensitive text', () => {
    expect(buildAgentEnvVarAad({ type: 'user', id: 'oauth/google:AbC' }, 'API_TOKEN')).toBe(
      'agent-env-var:v1:user:oauth/google:AbC:API_TOKEN'
    );
    expect(buildAgentEnvVarAad({ type: 'user', id: 'User-ABC' }, 'API_TOKEN')).not.toBe(
      buildAgentEnvVarAad({ type: 'user', id: 'user-abc' }, 'API_TOKEN')
    );
  });

  test('distinct row identities never share an AAD', () => {
    expect(buildAgentEnvVarAad(organization, 'A')).not.toBe(
      buildAgentProfileVarAad(environmentId, 'A')
    );
    expect(buildAgentEnvVarAad(organization, 'A')).not.toBe(
      buildAgentNetworkSecretAad(organization, 'A')
    );
    expect(buildAgentEnvVarAad(organization, 'A')).not.toBe(
      buildAgentEnvVarAad({ type: 'user', id: environmentId }, 'A')
    );
    expect(buildAgentProfileMcpSecretAad(profileId, serverId, 'environment', 'A')).not.toBe(
      buildAgentProfileMcpSecretAad(profileId, serverId, 'headers', 'A')
    );
  });

  test.each([
    ['an empty owner id', () => buildAgentEnvVarAad({ type: 'user', id: '' }, 'KEY')],
    ['an empty key', () => buildAgentNetworkSecretAad(organization, '')],
    ['a colon in the key', () => buildAgentEnvVarAad(organization, 'A:B')],
    [
      'an unknown owner type',
      () =>
        buildAgentEnvVarAad(
          JSON.parse('{"type":"team","id":"x"}') as { type: 'user'; id: string },
          'KEY'
        ),
    ],
    ['a colon in the profile id', () => buildAgentProfileVarAad('a:b', 'KEY')],
    [
      'a colon in the server id',
      () => buildAgentProfileMcpSecretAad(profileId, 'a:b', 'headers', 'X'),
    ],
    ['an empty leaf', () => buildAgentProfileMcpSecretAad(profileId, serverId, 'headers', '')],
    ['an empty owner key', () => buildAwsEc2PutSecretAad('', parameter)],
    ['a colon in the parameter name', () => buildAwsEc2PutSecretAad(environmentId, 'a:b')],
  ])('rejects %s', (_label, build) => {
    expect(build).toThrow(GcpKmsFormatError);
  });
});

describe('Kilo Cloud KMS key catalog', () => {
  test('pins the canonical key ring and CryptoKey resource names', () => {
    expect(KILO_KMS_KEY_RING).toBe(
      'projects/kilocode/locations/europe-west3/keyRings/kilo-envelopes'
    );
    expect(KILO_KMS_KEY_NAMES).toEqual({
      'scm-oauth':
        'projects/kilocode/locations/europe-west3/keyRings/kilo-envelopes/cryptoKeys/scm-oauth',
      'slack-oauth':
        'projects/kilocode/locations/europe-west3/keyRings/kilo-envelopes/cryptoKeys/slack-oauth',
      'byoc-credentials':
        'projects/kilocode/locations/europe-west3/keyRings/kilo-envelopes/cryptoKeys/byoc-credentials',
      'cloud-agent-env':
        'projects/kilocode/locations/europe-west3/keyRings/kilo-envelopes/cryptoKeys/cloud-agent-env',
      'kiloclaw-env':
        'projects/kilocode/locations/europe-west3/keyRings/kilo-envelopes/cryptoKeys/kiloclaw-env',
    });
  });
});

test('derives legacy envelope algorithm and version from ./envelope-constants', async () => {
  vi.resetModules();
  vi.doMock('./envelope-constants', async importOriginal => {
    const actual = await importOriginal<typeof EnvelopeConstantsModule>();
    return {
      ...actual,
      ENCRYPTED_ENVELOPE_ALGORITHM: 'test-envelope-algorithm',
      ENCRYPTED_ENVELOPE_VERSION: 42,
    };
  });

  try {
    const kms = await import('./gcp-kms');
    expect(
      kms.isLegacyRsaEnvelope({ algorithm: 'test-envelope-algorithm', encryptedDEK: 'dek' })
    ).toBe(true);
    expect(kms.isLegacyRsaEnvelope({ algorithm: 'rsa-aes-256-gcm', encryptedDEK: 'dek' })).toBe(
      false
    );
    expect(
      kms.isLegacyRsaEnvelope({
        ciphertext: { algorithm: 'test-envelope-algorithm', encryptedDEK: 'dek' },
      })
    ).toBe(true);
    const schema = kms.createEncryptedEnvelopeSchema();
    expect(
      schema.safeParse({
        encryptedData: 'data',
        encryptedDEK: 'dek',
        algorithm: 'test-envelope-algorithm',
        version: 42,
      }).success
    ).toBe(true);
    expect(
      schema.safeParse({
        encryptedData: 'data',
        encryptedDEK: 'dek',
        algorithm: 'rsa-aes-256-gcm',
        version: 1,
      }).success
    ).toBe(false);
  } finally {
    vi.doUnmock('./envelope-constants');
    vi.resetModules();
  }
});
