/** Maximum accepted size of a signed proxy release artifact (16 MiB). */
export declare const MAX_PROXY_RELEASE_BYTES: number;

export declare const PROXY_RELEASE_VERSION_RE: RegExp;
export declare const PROXY_RELEASE_KEY_ID_RE: RegExp;
export declare const PROXY_RELEASE_SHA256_RE: RegExp;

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

/** True when the value is an HTTPS URL without embedded credentials. */
export declare function isProxyReleaseUrl(value: unknown): value is string;

/**
 * Validates the shared manifest shape: strict key set, format 1, version/keyId/sha256 shapes,
 * and an HTTPS release URL without embedded credentials.
 */
export declare function parseProxyReleaseManifest(value: unknown): ProxyReleaseManifest;

/** Deterministic canonical bytes signed by Ed25519 for proxy release manifests. */
export declare function canonicalProxyReleasePayload(
  manifest: UnsignedProxyReleaseManifest
): Buffer;

/** Verifies an Ed25519 manifest signature against the baked public key set. */
export declare function verifyProxyReleaseSignature(
  manifest: ProxyReleaseManifest,
  keys: ReleaseKeySet
): boolean;
