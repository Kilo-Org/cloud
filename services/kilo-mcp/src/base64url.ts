/** Canonical unpadded base64url encoding using Web APIs available in Worker and DO runtimes. */
export function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
}

/** Decodes canonical unpadded base64url, rejecting invalid input and trailing bits. */
export function decodeBase64Url(text: string): Uint8Array<ArrayBuffer> | null {
  if (text.length === 0 || !/^[A-Za-z0-9_-]+$/u.test(text) || text.length % 4 === 1) return null;
  const padding = '='.repeat((4 - (text.length % 4)) % 4);
  const padded = `${text.replace(/-/g, '+').replace(/_/g, '/')}${padding}`;
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    return encodeBase64Url(bytes) === text ? bytes : null;
  } catch {
    return null;
  }
}
