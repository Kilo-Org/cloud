const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Encodes UTF-8 text as unpadded RFC 4648 base64url. */
export function encodeBase64Url(value: string): string {
  let binary = '';
  for (const byte of encoder.encode(value)) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/**
 * Decodes unpadded RFC 4648 base64url into UTF-8 text, or returns `null` for
 * invalid input. `maxLength`, when provided, bounds the encoded string length.
 */
export function decodeBase64Url(value: string, maxLength?: number): string | null {
  if (value.length === 0) return null;
  if (maxLength !== undefined && value.length > maxLength) return null;
  if (!BASE64URL_PATTERN.test(value)) return null;
  try {
    const binary = atob(
      value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (value.length % 4)) % 4)
    );
    return decoder.decode(Uint8Array.from(binary, char => char.charCodeAt(0)));
  } catch {
    return null;
  }
}
