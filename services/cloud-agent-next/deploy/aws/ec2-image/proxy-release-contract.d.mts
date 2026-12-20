export const MAX_PROXY_RELEASE_BYTES: number;
export const PROXY_RELEASE_VERSION_PATTERN: RegExp;
export const PROXY_RELEASE_SHA256_PATTERN: RegExp;
export const PROXY_RELEASE_KEY_ID_PATTERN: RegExp;
export const PROXY_RELEASE_SIGNATURE_PATTERN: RegExp;

export interface ProxyReleasePayloadFields {
  version: string;
  url: string;
  sha256: string;
  keyId: string;
}

export interface ProxyReleaseSignedFields extends ProxyReleasePayloadFields {
  signature: string;
}

export function canonicalProxyReleasePayload(manifest: ProxyReleasePayloadFields): Buffer;

export function isValidProxyReleaseUrl(url: string): boolean;

export function isProxyReleaseManifestShape(
  manifest: unknown
): manifest is ProxyReleaseSignedFields & { format: 1 };

export function verifyProxyReleaseSignature(
  manifest: ProxyReleaseSignedFields,
  keys: Record<string, string> | undefined
): boolean;
