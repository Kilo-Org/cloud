import { importPKCS8, SignJWT } from 'jose';

/** GitHub rejects an App JWT whose `iat` is in the future; back-date it one minute anyway. */
const BACKDATE_SECONDS = 60;
/** GitHub's maximum App JWT lifetime is 10 minutes. */
const LIFETIME_SECONDS = 9 * 60;

/**
 * Imports the App's PKCS#8 private key. A value stored with escaped newlines is accepted, so a
 * secret pasted as one line still works. Returns null when the value is not an RSA private key.
 */
export async function importAppPrivateKey(pem: string): Promise<CryptoKey | null> {
  try {
    return await importPKCS8(pem.includes('\\n') ? pem.replace(/\\n/g, '\n') : pem, 'RS256');
  } catch {
    return null;
  }
}

/** Signs the RS256 App JWT GitHub's installation endpoints take; `iss` is the App's client id. */
export async function signAppJwt(
  key: CryptoKey,
  clientId: string,
  now: number
): Promise<string> {
  const issuedAt = Math.floor(now / 1000) - BACKDATE_SECONDS;
  return await new SignJWT({})
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
    .setIssuer(clientId)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + BACKDATE_SECONDS + LIFETIME_SECONDS)
    .sign(key);
}
