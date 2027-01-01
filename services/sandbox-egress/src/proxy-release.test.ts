import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_RELEASE_BYTES,
  canonicalProxyReleasePayload,
  createProxyReleaseVerifier,
  parseProxyReleaseManifest,
  verifyProxyReleaseDigests,
  verifyProxyReleaseSignature,
} from './proxy-release.js';
import type { ProxyReleaseManifest } from './proxy-updater.js';

const ed25519 = generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const mlDsa87 = generateKeyPairSync('ml-dsa-87');
const trustedKeys = {
  'prod-2026-01': ed25519.publicKey,
  pq: mlDsa87.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
};

function signBase64(privateKey: string | KeyObject, payload: string) {
  return sign(null, Buffer.from(payload), privateKey).toString('base64');
}

function digestFields(bytes: Uint8Array): { sha256: string; sha512: string };
function digestFields(bytes: Uint8Array, includeSha512: false): { sha256: string };
function digestFields(
  bytes: Uint8Array,
  includeSha512 = true
): { sha256: string; sha512?: string } {
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    ...(includeSha512 ? { sha512: createHash('sha512').update(bytes).digest('hex') } : {}),
  };
}

const validLegacyManifest = {
  format: 1 as const,
  version: '2026.12.08-1',
  url: 'https://example.com/proxy/stack-proxy.mjs',
  sha256: 'a'.repeat(64),
  keyId: 'prod-2026-01',
  signature: 'A'.repeat(88),
};

const validModernManifest = {
  format: 2 as const,
  version: '2026.12.20-1',
  url: 'https://example.com/stack-proxy.mjs',
  sha256: 'a'.repeat(64),
  sha512: 'b'.repeat(128),
  keyId: 'pq',
  mlDsa87Signature: 'A'.repeat(6172),
};

describe('parseProxyReleaseManifest shared contract', () => {
  it('accepts valid format 1 and format 2 manifests', () => {
    expect(parseProxyReleaseManifest(validLegacyManifest)).toEqual(validLegacyManifest);
    expect(parseProxyReleaseManifest(validModernManifest)).toEqual(validModernManifest);
    const dual = {
      ...validModernManifest,
      ed25519: { keyId: 'prod-2026-01', signature: 'A'.repeat(88) },
    };
    expect(parseProxyReleaseManifest(dual)).toEqual(dual);
  });

  it.each([
    ['non-object', null],
    ['array', []],
    ['unsupported format', { ...validLegacyManifest, format: 3 }],
    ['missing field', { ...validLegacyManifest, signature: undefined }],
    ['extra field', { ...validLegacyManifest, extra: true }],
    ['non-HTTPS URL', { ...validLegacyManifest, url: 'http://example.com/proxy.mjs' }],
    ['credentialed URL', { ...validLegacyManifest, url: 'https://user@example.com/proxy.mjs' }],
    ['reserved version', { ...validLegacyManifest, version: 'baked' }],
    ['invalid version', { ...validLegacyManifest, version: 'bad version' }],
    ['invalid keyId', { ...validLegacyManifest, keyId: 'bad key' }],
    ['short sha256', { ...validLegacyManifest, sha256: 'a'.repeat(63) }],
    ['uppercase sha256', { ...validLegacyManifest, sha256: 'A'.repeat(64) }],
    ['empty signature', { ...validLegacyManifest, signature: '' }],
    ['oversized signature', { ...validLegacyManifest, signature: 'A'.repeat(1025) }],
    ['short sha512', { ...validModernManifest, sha512: 'b'.repeat(127) }],
    ['short ML-DSA-87 signature', { ...validModernManifest, mlDsa87Signature: 'A'.repeat(6171) }],
    [
      'format 2 extra field',
      { ...validModernManifest, ed25519: { keyId: 'k', signature: 'A' }, extra: true },
    ],
    [
      'invalid ed25519 block',
      { ...validModernManifest, ed25519: { keyId: 'bad key', signature: 'A' } },
    ],
    [
      'extra ed25519 field',
      {
        ...validModernManifest,
        ed25519: { keyId: 'k', signature: 'A', extra: true },
      },
    ],
  ])('rejects %s', (_name, manifest) => {
    expect(() => parseProxyReleaseManifest(manifest)).toThrow('Invalid proxy release manifest');
  });
});

describe('verifyProxyReleaseDigests size bounds', () => {
  it('rejects an empty payload even with matching digests', () => {
    const bytes = new Uint8Array();
    expect(() => verifyProxyReleaseDigests(bytes, digestFields(bytes))).toThrow(
      'Proxy release size out of bounds (0 bytes)'
    );
    expect(() => verifyProxyReleaseDigests(bytes, digestFields(bytes, false))).toThrow(
      'Proxy release size out of bounds (0 bytes)'
    );
  });

  it('accepts a payload of exact maximum size with matching digests', () => {
    const bytes = Buffer.alloc(MAX_RELEASE_BYTES, 0x5a);
    expect(() => verifyProxyReleaseDigests(bytes, digestFields(bytes))).not.toThrow();
    expect(() => verifyProxyReleaseDigests(bytes, digestFields(bytes, false))).not.toThrow();
  });

  it('rejects an oversized payload even with matching digests', () => {
    const bytes = Buffer.alloc(MAX_RELEASE_BYTES + 1, 0x5a);
    expect(() => verifyProxyReleaseDigests(bytes, digestFields(bytes))).toThrow(
      `Proxy release size out of bounds (${MAX_RELEASE_BYTES + 1} bytes)`
    );
    expect(() => verifyProxyReleaseDigests(bytes, digestFields(bytes, false))).toThrow(
      `Proxy release size out of bounds (${MAX_RELEASE_BYTES + 1} bytes)`
    );
  });
});

describe('format 2 canonical release payload', () => {
  const unsigned = {
    format: 2 as const,
    version: '2026.12.20-1',
    url: 'https://example.com/stack-proxy.mjs',
    sha256: 'a'.repeat(64),
    sha512: 'b'.repeat(128),
    keyId: 'pq',
  };

  it('serializes the exact wire format for an ML-DSA-87-only manifest', () => {
    const expected =
      `kilo-proxy-release-v2\n${unsigned.version}\n${unsigned.url}\n${unsigned.sha256}\n` +
      `${unsigned.sha512}\n${unsigned.keyId}\n\n`;
    expect(canonicalProxyReleasePayload(unsigned).toString('utf8')).toBe(expected);
  });

  it('serializes the exact wire format for a dual-signed manifest', () => {
    const expected =
      `kilo-proxy-release-v2\n${unsigned.version}\n${unsigned.url}\n${unsigned.sha256}\n` +
      `${unsigned.sha512}\n${unsigned.keyId}\nprod-2026-01\n`;
    expect(
      canonicalProxyReleasePayload({
        ...unsigned,
        ed25519: { keyId: 'prod-2026-01' },
      }).toString('utf8')
    ).toBe(expected);
  });
});

function makeSignedFormat1Manifest(keyId: string, privateKey: string | KeyObject) {
  const bytes = Buffer.from('console.log("proxy");\n');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const unsigned = {
    format: 1 as const,
    version: '2026.12.08-1',
    url: 'https://example.com/proxy/stack-proxy.mjs',
    sha256,
    keyId,
  };
  return {
    ...unsigned,
    signature: signBase64(privateKey, canonicalProxyReleasePayload(unsigned).toString('utf8')),
  } satisfies ProxyReleaseManifest;
}

describe('createProxyReleaseVerifier', () => {
  it('reuses a cached KeyObject and reparses on PEM rotation or explicit invalidate', () => {
    const first = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const second = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const parseKey = vi.fn((pem: string) => createPublicKey(pem));
    const verifier = createProxyReleaseVerifier({ parseKey });
    const firstManifest = makeSignedFormat1Manifest('prod-2026-01', first.privateKey);
    const secondManifest = makeSignedFormat1Manifest('prod-2026-01', second.privateKey);
    const firstKeys = { 'prod-2026-01': first.publicKey };
    const secondKeys = { 'prod-2026-01': second.publicKey };

    expect(verifier.verify(firstManifest, firstKeys)).toBe(true);
    expect(verifier.verify(firstManifest, firstKeys)).toBe(true);
    expect(parseKey).toHaveBeenCalledTimes(1);

    expect(verifier.verify(secondManifest, secondKeys)).toBe(true);
    expect(parseKey).toHaveBeenCalledTimes(2);
    expect(verifier.verify(firstManifest, secondKeys)).toBe(false);
    expect(parseKey).toHaveBeenCalledTimes(2);

    expect(verifier.verify(firstManifest, firstKeys)).toBe(true);
    expect(parseKey).toHaveBeenCalledTimes(3);
    verifier.invalidate();
    expect(verifier.verify(firstManifest, firstKeys)).toBe(true);
    expect(parseKey).toHaveBeenCalledTimes(4);
  });

  it('expires cached KeyObjects after the configured TTL', () => {
    const pair = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const parseKey = vi.fn((pem: string) => createPublicKey(pem));
    let now = 0;
    const verifier = createProxyReleaseVerifier({ parseKey, now: () => now, ttlMs: 1_000 });
    const manifest = makeSignedFormat1Manifest('prod-2026-01', pair.privateKey);
    const keys = { 'prod-2026-01': pair.publicKey };

    expect(verifier.verify(manifest, keys)).toBe(true);
    now = 999;
    expect(verifier.verify(manifest, keys)).toBe(true);
    expect(parseKey).toHaveBeenCalledTimes(1);
    now = 1_000;
    expect(verifier.verify(manifest, keys)).toBe(true);
    expect(parseKey).toHaveBeenCalledTimes(2);
  });

  it('evicts the oldest cached key at maxEntries capacity', () => {
    const pairs = ['a', 'b', 'c'].map(() =>
      generateKeyPairSync('ed25519', {
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      })
    );
    const keys = {
      a: pairs[0].publicKey,
      b: pairs[1].publicKey,
      c: pairs[2].publicKey,
    };
    const manifests = {
      a: makeSignedFormat1Manifest('a', pairs[0].privateKey),
      b: makeSignedFormat1Manifest('b', pairs[1].privateKey),
      c: makeSignedFormat1Manifest('c', pairs[2].privateKey),
    };
    const parseKey = vi.fn((pem: string) => createPublicKey(pem));
    const verifier = createProxyReleaseVerifier({ parseKey, maxEntries: 2 });

    expect(verifier.verify(manifests.a, keys)).toBe(true);
    expect(verifier.verify(manifests.b, keys)).toBe(true);
    expect(verifier.verify(manifests.a, keys)).toBe(true);
    expect(parseKey).toHaveBeenCalledTimes(2);
    expect(verifier.verify(manifests.c, keys)).toBe(true);
    expect(parseKey).toHaveBeenCalledTimes(3);
    expect(verifier.verify(manifests.b, keys)).toBe(true);
    expect(parseKey).toHaveBeenCalledTimes(3);
    expect(verifier.verify(manifests.a, keys)).toBe(true);
    expect(parseKey).toHaveBeenCalledTimes(4);
  });
});

describe('verifyProxyReleaseSignature format 2 wire payload', () => {
  const bytes = Buffer.from('console.log("proxy");\n');
  const unsigned = {
    format: 2 as const,
    version: '2026.12.20-1',
    url: 'https://example.com/stack-proxy.mjs',
    ...digestFields(bytes),
    keyId: 'pq',
  };
  const mlDsaOnlyPayload =
    `kilo-proxy-release-v2\n${unsigned.version}\n${unsigned.url}\n${unsigned.sha256}\n` +
    `${unsigned.sha512}\n${unsigned.keyId}\n\n`;
  const dualPayload =
    `kilo-proxy-release-v2\n${unsigned.version}\n${unsigned.url}\n${unsigned.sha256}\n` +
    `${unsigned.sha512}\n${unsigned.keyId}\nprod-2026-01\n`;

  it('accepts an ML-DSA-87-only signature over independently constructed v2 bytes', () => {
    const manifest: ProxyReleaseManifest = {
      ...unsigned,
      mlDsa87Signature: signBase64(mlDsa87.privateKey, mlDsaOnlyPayload),
    };
    expect(verifyProxyReleaseSignature(manifest, trustedKeys)).toBe(true);
  });

  it('accepts a dual signature over independently constructed v2 bytes', () => {
    const manifest: ProxyReleaseManifest = {
      ...unsigned,
      mlDsa87Signature: signBase64(mlDsa87.privateKey, dualPayload),
      ed25519: {
        keyId: 'prod-2026-01',
        signature: signBase64(ed25519.privateKey, dualPayload),
      },
    };
    expect(verifyProxyReleaseSignature(manifest, trustedKeys)).toBe(true);
  });

  it('rejects signatures produced over mismatched wire payloads', () => {
    const mlDsaWrong: ProxyReleaseManifest = {
      ...unsigned,
      mlDsa87Signature: signBase64(mlDsa87.privateKey, dualPayload),
    };
    expect(verifyProxyReleaseSignature(mlDsaWrong, trustedKeys)).toBe(false);

    const dualWrong: ProxyReleaseManifest = {
      ...unsigned,
      mlDsa87Signature: signBase64(mlDsa87.privateKey, mlDsaOnlyPayload),
      ed25519: {
        keyId: 'prod-2026-01',
        signature: signBase64(ed25519.privateKey, mlDsaOnlyPayload),
      },
    };
    expect(verifyProxyReleaseSignature(dualWrong, trustedKeys)).toBe(false);
  });
});
