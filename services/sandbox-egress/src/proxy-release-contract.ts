import { verify } from 'node:crypto';

/** Maximum accepted size of a signed proxy release artifact (16 MiB). */
export const MAX_PROXY_RELEASE_BYTES = 16 * 1024 * 1024;

export const PROXY_RELEASE_VERSION_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const PROXY_RELEASE_KEY_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const PROXY_RELEASE_SHA256_RE = /^[a-f0-9]{64}$/;

export interface UnsignedProxyReleaseManifest {
  format: 1;
  version: string;
  url: string;
  sha256: string;
  keyId: string;
}

export interface ProxyReleaseManifest extends UnsignedProxyReleaseManifest {
  signature: string;
}

export type ReleaseKeySet = Record<string, string>;

const MANIFEST_KEYS = 'format,keyId,sha256,signature,url,version';

/** True when the value is an HTTPS URL without embedded credentials. */
export function isProxyReleaseUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

/**
 * Validates the shared manifest shape: strict key set, format 1, version/keyId/sha256 shapes,
 * and an HTTPS release URL without embedded credentials.
 */
export function parseProxyReleaseManifest(value: unknown): ProxyReleaseManifest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Proxy release manifest must be an object');
  }
  const manifest = value as Record<string, unknown>;
  if (Object.keys(manifest).sort().join() !== MANIFEST_KEYS) {
    throw new Error('Proxy release manifest has unexpected fields');
  }
  if (
    manifest.format !== 1 ||
    typeof manifest.version !== 'string' ||
    !PROXY_RELEASE_VERSION_RE.test(manifest.version) ||
    typeof manifest.sha256 !== 'string' ||
    !PROXY_RELEASE_SHA256_RE.test(manifest.sha256) ||
    !isProxyReleaseUrl(manifest.url) ||
    typeof manifest.keyId !== 'string' ||
    !PROXY_RELEASE_KEY_ID_RE.test(manifest.keyId) ||
    typeof manifest.signature !== 'string' ||
    manifest.signature.length === 0 ||
    manifest.signature.length > 1024
  ) {
    throw new Error('Invalid proxy release manifest');
  }
  return manifest as unknown as ProxyReleaseManifest;
}

/** Deterministic canonical bytes signed by Ed25519 for proxy release manifests. */
export function canonicalProxyReleasePayload(manifest: UnsignedProxyReleaseManifest): Buffer {
  return Buffer.from(
    `kilo-proxy-release-v1\n${manifest.version}\n${manifest.url}\n${manifest.sha256}\n${manifest.keyId}\n`,
    'utf8'
  );
}

/** Verifies an Ed25519 manifest signature against the baked public key set. */
export function verifyProxyReleaseSignature(
  manifest: ProxyReleaseManifest,
  keys: ReleaseKeySet
): boolean {
  const publicKey = keys[manifest.keyId];
  if (!publicKey) return false;
  try {
    const signature = Buffer.from(manifest.signature, 'base64');
    if (signature.byteLength === 0) return false;
    return verify(null, canonicalProxyReleasePayload(manifest), publicKey, signature);
  } catch {
    return false;
  }
}
