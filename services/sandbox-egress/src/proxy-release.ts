// The privileged rollout job runs this module directly with Node, without installing packages.
import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';

export const MAX_RELEASE_BYTES = 16 * 1024 * 1024;
const DEFAULT_KEY_CACHE_MAX_ENTRIES = 64;
const DEFAULT_KEY_CACHE_TTL_MS = 15 * 60_000;

const KEY_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const SHA512_PATTERN = /^[a-f0-9]{128}$/;
const ED25519_SIGNATURE_MAX_LENGTH = 1024;
const ML_DSA_87_SIGNATURE_LENGTH = 6172; // 4627 bytes encoded as base64

export type ProxyReleaseManifest =
  | {
      format: 1;
      version: string;
      url: string;
      sha256: string;
      keyId: string;
      signature: string;
    }
  | {
      format: 2;
      version: string;
      url: string;
      sha256: string;
      sha512: string;
      keyId: string;
      mlDsa87Signature: string;
      ed25519?: { keyId: string; signature: string };
    };

export type ReleaseKeySet = Record<string, string>;

export interface ProxyReleaseVerifierOptions {
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
  parseKey?: (pem: string) => KeyObject;
}

export interface ProxyReleaseVerifier {
  verify(manifest: ProxyReleaseManifest, keys: ReleaseKeySet): boolean;
  invalidate(): void;
}

type LegacyRelease = Extract<ProxyReleaseManifest, { format: 1 }>;
type ModernRelease = Extract<ProxyReleaseManifest, { format: 2 }>;
type UnsignedRelease =
  | Omit<LegacyRelease, 'signature'>
  | (Omit<ModernRelease, 'mlDsa87Signature' | 'ed25519'> & { ed25519?: { keyId: string } });

export function isValidProxyReleaseUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, required: readonly string[]) {
  const keys = Object.keys(value);
  return keys.length === required.length && required.every(key => Object.hasOwn(value, key));
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[]
) {
  const keys = Object.keys(value);
  return (
    required.every(key => Object.hasOwn(value, key)) &&
    keys.every(key => required.includes(key) || optional.includes(key))
  );
}

function isReleaseVersion(value: unknown): value is string {
  return typeof value === 'string' && value !== 'baked' && KEY_ID_PATTERN.test(value);
}

function isKeyId(value: unknown): value is string {
  return typeof value === 'string' && KEY_ID_PATTERN.test(value);
}

function isEd25519Signature(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length >= 1 && value.length <= ED25519_SIGNATURE_MAX_LENGTH
  );
}

function invalid(reason: string): never {
  throw new Error(`Invalid proxy release manifest: ${reason}`);
}

export function parseProxyReleaseManifest(value: unknown): ProxyReleaseManifest {
  if (!isRecord(value)) invalid('expected an object');
  const { format, version, url, sha256, keyId } = value;
  if (!isReleaseVersion(version)) invalid('version');
  if (!isValidProxyReleaseUrl(url)) {
    invalid('URL must be an HTTPS URL without embedded credentials');
  }
  if (typeof sha256 !== 'string' || !SHA256_PATTERN.test(sha256)) invalid('sha256');
  if (!isKeyId(keyId)) invalid('keyId');

  if (format === 1) {
    if (!hasExactKeys(value, ['format', 'version', 'url', 'sha256', 'keyId', 'signature'])) {
      invalid('format 1 fields');
    }
    const { signature } = value;
    if (!isEd25519Signature(signature)) invalid('signature');
    return { format: 1, version, url, sha256, keyId, signature };
  }

  if (format === 2) {
    if (
      !hasOnlyKeys(
        value,
        ['format', 'version', 'url', 'sha256', 'sha512', 'keyId', 'mlDsa87Signature'],
        ['ed25519']
      )
    ) {
      invalid('format 2 fields');
    }
    const { sha512, mlDsa87Signature } = value;
    if (typeof sha512 !== 'string' || !SHA512_PATTERN.test(sha512)) invalid('sha512');
    if (
      typeof mlDsa87Signature !== 'string' ||
      mlDsa87Signature.length !== ML_DSA_87_SIGNATURE_LENGTH
    ) {
      invalid('mlDsa87Signature');
    }
    let ed25519: { keyId: string; signature: string } | undefined;
    const ed25519Value = value.ed25519;
    if (ed25519Value !== undefined) {
      if (!isRecord(ed25519Value) || !hasExactKeys(ed25519Value, ['keyId', 'signature'])) {
        invalid('ed25519');
      }
      const edKeyId = ed25519Value.keyId;
      const edSignature = ed25519Value.signature;
      if (!isKeyId(edKeyId) || !isEd25519Signature(edSignature)) invalid('ed25519');
      ed25519 = { keyId: edKeyId, signature: edSignature };
    }
    return {
      format: 2,
      version,
      url,
      sha256,
      sha512,
      keyId,
      mlDsa87Signature,
      ...(ed25519 === undefined ? {} : { ed25519 }),
    };
  }

  invalid('unsupported format');
}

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

function verifyProxyReleaseSignatureWithKeys(
  manifest: ProxyReleaseManifest,
  keys: ReleaseKeySet,
  resolveKey: (keyId: string, pem: string) => KeyObject
): boolean {
  const payload = canonicalProxyReleasePayload(manifest);
  function valid(keyId: string, algorithm: 'ed25519' | 'ml-dsa-87', signature: string) {
    if (!Object.hasOwn(keys, keyId)) return false;
    try {
      const bytes = decodeCanonicalBase64(signature);
      if (bytes === undefined) return false;
      const key = resolveKey(keyId, keys[keyId]);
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

export function verifyProxyReleaseSignature(
  manifest: ProxyReleaseManifest,
  keys: ReleaseKeySet
): boolean {
  return verifyProxyReleaseSignatureWithKeys(manifest, keys, (_keyId, pem) => createPublicKey(pem));
}

export function createProxyReleaseVerifier(
  options: ProxyReleaseVerifierOptions = {}
): ProxyReleaseVerifier {
  const maxEntries = Math.max(0, Math.floor(options.maxEntries ?? DEFAULT_KEY_CACHE_MAX_ENTRIES));
  const ttlMs = options.ttlMs ?? DEFAULT_KEY_CACHE_TTL_MS;
  const now = options.now ?? Date.now;
  const parseKey = options.parseKey ?? (pem => createPublicKey(pem));
  const keys = new Map<string, { pem: string; key: KeyObject; expiresAt: number }>();

  function resolveKey(keyId: string, pem: string): KeyObject {
    const current = now();
    const cached = keys.get(keyId);
    if (cached && cached.pem === pem && cached.expiresAt > current) return cached.key;
    if (cached) keys.delete(keyId);
    const key = parseKey(pem);
    if (maxEntries > 0) {
      while (keys.size >= maxEntries) {
        const oldest = keys.keys().next().value;
        if (oldest === undefined) break;
        keys.delete(oldest);
      }
      keys.set(keyId, { pem, key, expiresAt: current + ttlMs });
    }
    return key;
  }

  return {
    verify(manifest, keySet) {
      return verifyProxyReleaseSignatureWithKeys(manifest, keySet, resolveKey);
    },
    invalidate() {
      keys.clear();
    },
  };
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
