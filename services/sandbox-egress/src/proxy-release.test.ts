import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MAX_RELEASE_BYTES,
  canonicalProxyReleasePayload,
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
