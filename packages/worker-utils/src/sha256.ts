async function digestHex(hash: 'SHA-256' | 'SHA-384' | 'SHA-512', value: string): Promise<string> {
  const digest = await crypto.subtle.digest(hash, new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Lowercase SHA-256 hex digest of the given string. */
export function sha256Hex(value: string): Promise<string> {
  return digestHex('SHA-256', value);
}

/** Lowercase SHA-384 hex digest of the given string. */
export function sha384Hex(value: string): Promise<string> {
  return digestHex('SHA-384', value);
}

/** Lowercase SHA-512 hex digest of the given string. */
export function sha512Hex(value: string): Promise<string> {
  return digestHex('SHA-512', value);
}
