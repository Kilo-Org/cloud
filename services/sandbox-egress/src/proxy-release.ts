// The privileged rollout job runs this module directly with Node, without installing packages.
import { createHash, createPublicKey, verify } from 'node:crypto';
import type { ProxyReleaseManifest, ReleaseKeySet } from './proxy-updater.js';

export const MAX_RELEASE_BYTES = 16 * 1024 * 1024;

type LegacyRelease = Extract<ProxyReleaseManifest, { format: 1 }>;
type ModernRelease = Extract<ProxyReleaseManifest, { format: 2 }>;
type UnsignedRelease =
  | Omit<LegacyRelease, 'signature'>
  | (Omit<ModernRelease, 'mlDsa87Signature' | 'ed25519'> & { ed25519?: { keyId: string } });

export function canonicalProxyReleasePayload(manifest: UnsignedRelease): Buffer {
  const { version, url, sha256, keyId } = manifest;
  if (manifest.format === 1) {
    return Buffer.from(`kilo-proxy-release-v1\n${version}\n${url}\n${sha256}\n${keyId}\n`);
  }
  // Both signatures cover the co-signer ID. Removing the Ed25519 block changes the ML-DSA payload.
  return Buffer.from(
    `kilo-proxy-release-v2\n${version}\n${url}\n${sha256}\n${manifest.sha512}\n${keyId}\n${manifest.ed25519?.keyId ?? ''}\n`
  );
}

export function decodeCanonicalBase64(signature: string): Buffer | undefined {
  const bytes = Buffer.from(signature, 'base64');
  // Reject non-canonical Base64 that Node permissively decodes to valid signature bytes.
  return bytes.toString('base64') === signature ? bytes : undefined;
}

export function verifyProxyReleaseSignature(
  manifest: ProxyReleaseManifest,
  keys: ReleaseKeySet
): boolean {
  const payload = canonicalProxyReleasePayload(manifest);
  function valid(keyId: string, algorithm: 'ed25519' | 'ml-dsa-87', signature: string) {
    if (!Object.hasOwn(keys, keyId)) return false;
    try {
      const bytes = decodeCanonicalBase64(signature);
      if (bytes === undefined) return false;
      const key = createPublicKey(keys[keyId]);
      return key.asymmetricKeyType === algorithm && verify(null, payload, key, bytes);
    } catch {
      return false;
    }
  }
  if (manifest.format === 1) return valid(manifest.keyId, 'ed25519', manifest.signature);
  return (
    valid(manifest.keyId, 'ml-dsa-87', manifest.mlDsa87Signature) &&
    (manifest.ed25519 === undefined ||
      valid(manifest.ed25519.keyId, 'ed25519', manifest.ed25519.signature))
  );
}

export function verifyProxyReleaseDigests(
  bytes: Uint8Array,
  manifest: { sha256: string; sha512?: string }
) {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_RELEASE_BYTES) {
    throw new Error(`Proxy release size out of bounds (${bytes.byteLength} bytes)`);
  }
  if (
    manifest.sha512 !== undefined &&
    createHash('sha512').update(bytes).digest('hex') !== manifest.sha512
  ) {
    throw new Error('Proxy release SHA-512 mismatch');
  }
  if (createHash('sha256').update(bytes).digest('hex') !== manifest.sha256) {
    throw new Error('Proxy release SHA-256 mismatch');
  }
}
