/**
 * Single source of truth for the signed proxy release wire contract.
 *
 * Kept free of external dependencies (Node built-ins only) so both deploy scripts run directly
 * under `node` in a sparse checkout and the on-instance updater can be bundled with `bun build`.
 */
import { verify } from 'node:crypto';

export const MAX_PROXY_RELEASE_BYTES = 16 * 1024 * 1024;
export const PROXY_RELEASE_VERSION_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
export const PROXY_RELEASE_SHA256_PATTERN = /^[a-f0-9]{64}$/;
export const PROXY_RELEASE_KEY_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
export const PROXY_RELEASE_SIGNATURE_PATTERN = /^[A-Za-z0-9+/]{86}==$/;

const MANIFEST_KEYS = 'format,keyId,sha256,signature,url,version';

/** Deterministic canonical bytes signed by Ed25519 for proxy release manifests. */
export function canonicalProxyReleasePayload(manifest) {
  return Buffer.from(
    `kilo-proxy-release-v1\n${manifest.version}\n${manifest.url}\n${manifest.sha256}\n${manifest.keyId}\n`,
    'utf8'
  );
}

/** Accepts only HTTPS URLs without embedded credentials. */
export function isValidProxyReleaseUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

/** Strict manifest shape/field validation; returns false instead of throwing. */
export function isProxyReleaseManifestShape(manifest) {
  return (
    !!manifest &&
    typeof manifest === 'object' &&
    !Array.isArray(manifest) &&
    Object.keys(manifest).sort().join() === MANIFEST_KEYS &&
    manifest.format === 1 &&
    typeof manifest.version === 'string' &&
    PROXY_RELEASE_VERSION_PATTERN.test(manifest.version) &&
    typeof manifest.sha256 === 'string' &&
    PROXY_RELEASE_SHA256_PATTERN.test(manifest.sha256) &&
    typeof manifest.url === 'string' &&
    isValidProxyReleaseUrl(manifest.url) &&
    typeof manifest.keyId === 'string' &&
    PROXY_RELEASE_KEY_ID_PATTERN.test(manifest.keyId) &&
    typeof manifest.signature === 'string' &&
    PROXY_RELEASE_SIGNATURE_PATTERN.test(manifest.signature)
  );
}

/** Verifies an Ed25519 manifest signature against the baked public key set. */
export function verifyProxyReleaseSignature(manifest, keys) {
  if (!keys || !Object.hasOwn(keys, manifest.keyId)) return false;
  try {
    const signature = Buffer.from(manifest.signature, 'base64');
    if (signature.byteLength === 0) return false;
    return verify(null, canonicalProxyReleasePayload(manifest), keys[manifest.keyId], signature);
  } catch {
    return false;
  }
}
