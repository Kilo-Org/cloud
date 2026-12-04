import { SignJWT } from 'jose';

/** GitHub rejects an App JWT whose `iat` is in the future; back-date it one minute anyway. */
const BACKDATE_SECONDS = 60;
/** GitHub's maximum App JWT lifetime is 10 minutes. */
const LIFETIME_SECONDS = 9 * 60;

function derLength(length: number): number[] {
  if (length < 0x80) return [length];
  const bytes: number[] = [];
  for (let rest = length; rest > 0; rest >>= 8) bytes.unshift(rest & 0xff);
  return [0x80 | bytes.length, ...bytes];
}

function der(tag: number, content: Uint8Array): Uint8Array {
  const header = [tag, ...derLength(content.byteLength)];
  const out = new Uint8Array(header.length + content.byteLength);
  out.set(header);
  out.set(content, header.length);
  return out;
}

/** `AlgorithmIdentifier { rsaEncryption, NULL }`. */
const RSA_ENCRYPTION = [
  0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
];

/**
 * The PKCS#8 DER of a PEM key; a PKCS#1 `RSA PRIVATE KEY` is wrapped in a `PrivateKeyInfo`, as
 * `services/migration-proxy/src/github.ts` does. GitHub hands App keys out in PKCS#1, while
 * WebCrypto imports only PKCS#8.
 */
export function pkcs8Der(pem: string): Uint8Array {
  const pkcs1 = pem.includes('BEGIN RSA PRIVATE KEY');
  const body = pem.replace(/-----(BEGIN|END) [A-Z ]+-----/g, '').replace(/\s+/g, '');
  const bytes = Uint8Array.from(atob(body), char => char.charCodeAt(0));
  if (!pkcs1) return bytes;
  const version = [0x02, 0x01, 0x00];
  const key = der(0x04, bytes);
  const content = new Uint8Array(version.length + RSA_ENCRYPTION.length + key.byteLength);
  content.set(version);
  content.set(RSA_ENCRYPTION, version.length);
  content.set(key, version.length + RSA_ENCRYPTION.length);
  return der(0x30, content);
}

/**
 * Imports the App's private key, PKCS#8 or PKCS#1, from a value stored with real newlines or
 * escaped ones. Returns null when the value is not an RSA private key.
 */
export async function importAppPrivateKey(pem: string): Promise<CryptoKey | null> {
  try {
    const normalized = pem.includes('\\n') ? pem.replace(/\\n/g, '\n') : pem;
    return await crypto.subtle.importKey(
      'pkcs8',
      pkcs8Der(normalized),
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['sign']
    );
  } catch {
    return null;
  }
}

/** Signs the RS256 App JWT GitHub's installation endpoints take; `iss` is the App's client id. */
export async function signAppJwt(key: CryptoKey, clientId: string, now: number): Promise<string> {
  const issuedAt = Math.floor(now / 1000) - BACKDATE_SECONDS;
  return await new SignJWT({})
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
    .setIssuer(clientId)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + BACKDATE_SECONDS + LIFETIME_SECONDS)
    .sign(key);
}
