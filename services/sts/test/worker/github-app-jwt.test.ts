import {
  GITHUB_APP_JWT_BACKDATE_SECONDS,
  GITHUB_APP_JWT_LIFETIME_SECONDS,
} from '@kilocode/sts-contracts';
import { exportPKCS8, generateKeyPair, jwtVerify } from 'jose';
import { describe, expect, it } from 'vitest';
import { importAppPrivateKey, signAppJwt } from '../../src/github/app-jwt';

const CLIENT_ID = 'Iv23liaoCOSZgYYc58tR';

/** Reads one DER element at `offset`: its tag, content start and end. */
function element(bytes: Uint8Array, offset: number): { tag: number; start: number; end: number } {
  const tag = bytes[offset];
  const first = bytes[offset + 1];
  if (first < 0x80) return { tag, start: offset + 2, end: offset + 2 + first };
  const lengthBytes = first & 0x7f;
  let length = 0;
  for (let index = 0; index < lengthBytes; index += 1) {
    length = length * 256 + bytes[offset + 2 + index];
  }
  const start = offset + 2 + lengthBytes;
  return { tag, start, end: start + length };
}

/** The PKCS#1 `RSA PRIVATE KEY` PEM of a PKCS#8 key: the octet string inside its PrivateKeyInfo. */
function pkcs1Pem(pkcs8: string): string {
  const der = Uint8Array.from(atob(pkcs8.replace(/-----(BEGIN|END) [A-Z ]+-----/g, '')), char =>
    char.charCodeAt(0)
  );
  const outer = element(der, 0);
  const version = element(der, outer.start);
  const algorithm = element(der, version.end);
  const key = element(der, algorithm.end);
  const body = btoa(String.fromCharCode(...der.slice(key.start, key.end)));
  const lines = body.match(/.{1,64}/g)?.join('\n') ?? body;
  const begin = `${'-'.repeat(5)}BEGIN ${'RSA PRIVATE KEY'}${'-'.repeat(5)}`;
  const end = `${'-'.repeat(5)}END ${'RSA PRIVATE KEY'}${'-'.repeat(5)}`;
  return `${begin}\n${lines}\n${end}\n`;
}

describe('App private keys', () => {
  it('imports a PKCS#8 key and signs a verifiable App JWT', async () => {
    const pair = await generateKeyPair('RS256', { extractable: true });
    const key = await importAppPrivateKey(await exportPKCS8(pair.privateKey));
    expect(key).not.toBeNull();
    const jwt = await signAppJwt(key!, CLIENT_ID, Date.now());
    await expect(
      jwtVerify(jwt, pair.publicKey, { issuer: CLIENT_ID, algorithms: ['RS256'] })
    ).resolves.toMatchObject({ payload: { iss: CLIENT_ID } });
  });

  it('imports a PKCS#1 RSA PRIVATE KEY, as GitHub hands App keys out', async () => {
    const pair = await generateKeyPair('RS256', { extractable: true });
    const key = await importAppPrivateKey(pkcs1Pem(await exportPKCS8(pair.privateKey)));
    expect(key).not.toBeNull();
    const jwt = await signAppJwt(key!, CLIENT_ID, Date.now());
    await expect(
      jwtVerify(jwt, pair.publicKey, { issuer: CLIENT_ID, algorithms: ['RS256'] })
    ).resolves.toMatchObject({ payload: { iss: CLIENT_ID } });
  });

  it('backdates iat and caps exp using the shared contract timing constants', async () => {
    const now = 1_700_000_000_500;
    const nowSeconds = Math.floor(now / 1000);
    const pair = await generateKeyPair('RS256', { extractable: true });
    const key = await importAppPrivateKey(await exportPKCS8(pair.privateKey));
    const jwt = await signAppJwt(key!, CLIENT_ID, now);
    const verified = await jwtVerify(jwt, pair.publicKey, {
      issuer: CLIENT_ID,
      algorithms: ['RS256'],
      currentDate: new Date(now),
    });
    expect(verified.payload.iat).toBe(nowSeconds - GITHUB_APP_JWT_BACKDATE_SECONDS);
    expect(verified.payload.iat).toBe(nowSeconds - 60);
    expect(verified.payload.exp).toBe(nowSeconds + GITHUB_APP_JWT_LIFETIME_SECONDS);
    expect(verified.payload.exp).toBe(nowSeconds + 540);
    expect(verified.payload.exp! - verified.payload.iat!).toBe(
      GITHUB_APP_JWT_BACKDATE_SECONDS + GITHUB_APP_JWT_LIFETIME_SECONDS
    );
  });
});
