import { describe, expect, jest, test } from '@jest/globals';
import { decodeProtectedHeader, jwtVerify } from 'jose';
import {
  generateKiloWebEs384TestKey,
  generateKiloWebTestKey,
} from '@kilocode/web-shared/tests/helpers/uts-kilo-web.helper';
import {
  KILO_WEB_CLIENT_KEY_SECRET,
  importKiloWebSigningKey,
  kiloWebSigningKeyProvider,
  signClientAssertion,
} from './kilo-web-key';

class ClientError extends Error {
  constructor(readonly reason: string) {
    super('secret unavailable');
  }
}

describe('importKiloWebSigningKey', () => {
  test('imports the agreed JWK as a non-extractable signing key that signs assertions', async () => {
    const key = await generateKiloWebTestKey();
    const imported = await importKiloWebSigningKey(key.privateJwk);
    if (imported.status !== 'ready') throw new Error('expected ready');
    expect(imported.key.kid).toBe(key.kid);
    expect(imported.key.privateKey.extractable).toBe(false);

    const issuer = 'http://localhost:8800';
    const assertion = await signClientAssertion(imported.key, issuer);
    const { payload } = await jwtVerify(assertion, key.publicKey, {
      issuer: 'kilo-web',
      subject: 'kilo-web',
      audience: issuer,
    });
    expect(decodeProtectedHeader(assertion)).toEqual({
      alg: 'EdDSA',
      kid: key.kid,
      typ: 'client-authentication+jwt',
    });
    expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBe(60);
    expect(payload.jti).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  test('imports a P-384 JWK and signs ES384 assertions UTS verifies', async () => {
    const key = await generateKiloWebEs384TestKey();
    const imported = await importKiloWebSigningKey(key.privateJwk);
    if (imported.status !== 'ready') throw new Error('expected ready');
    expect(imported.key.kid).toBe(key.kid);
    expect(imported.key.alg).toBe('ES384');
    expect(imported.key.privateKey.extractable).toBe(false);

    const issuer = 'http://localhost:8800';
    const assertion = await signClientAssertion(imported.key, issuer);
    await jwtVerify(assertion, key.publicKey, {
      issuer: 'kilo-web',
      subject: 'kilo-web',
      audience: issuer,
      algorithms: ['ES384'],
    });
    expect(decodeProtectedHeader(assertion)).toEqual({
      alg: 'ES384',
      kid: key.kid,
      typ: 'client-authentication+jwt',
    });
  });

  test('refuses P-384 keys with a wrong thumbprint kid, wrong curve, short coordinate or mismatched pair', async () => {
    const key = await generateKiloWebEs384TestKey();
    const other = await generateKiloWebEs384TestKey();
    const jwk = JSON.parse(key.privateJwk) as Record<string, string>;
    const otherJwk = JSON.parse(other.privateJwk) as Record<string, string>;
    for (const value of [
      JSON.stringify({ ...jwk, kid: other.kid }),
      JSON.stringify({ ...jwk, crv: 'P-256' }),
      JSON.stringify({ ...jwk, x: jwk.x.slice(0, 63) }),
      JSON.stringify({ ...jwk, y: `${jwk.y}=` }),
      JSON.stringify({ ...jwk, d: otherJwk.d }),
      JSON.stringify({ ...jwk, y: otherJwk.y }),
    ]) {
      expect(await importKiloWebSigningKey(value)).toEqual({ status: 'invalid' });
    }
  });

  test('refuses a wrong kid, extra members, a mismatched pair and non-JSON', async () => {
    const key = await generateKiloWebTestKey();
    const other = await generateKiloWebTestKey();
    const jwk = JSON.parse(key.privateJwk) as Record<string, string>;
    const otherJwk = JSON.parse(other.privateJwk) as Record<string, string>;
    for (const value of [
      JSON.stringify({ ...jwk, kid: other.kid }),
      JSON.stringify({ ...jwk, extra: 'x' }),
      JSON.stringify({ ...jwk, d: otherJwk.d }),
      'not json',
    ]) {
      expect(await importKiloWebSigningKey(value)).toEqual({ status: 'invalid' });
    }
  });
});

describe('kiloWebSigningKeyProvider', () => {
  test('local development reads its environment', async () => {
    const key = await generateKiloWebTestKey();
    const neverRead = () => Promise.reject(new Error('the bundle must not be read'));
    const local = kiloWebSigningKeyProvider(
      'development',
      { [KILO_WEB_CLIENT_KEY_SECRET]: key.privateJwk },
      neverRead
    );
    expect((await local()).status).toBe('ready');
    expect(await kiloWebSigningKeyProvider('development', {}, neverRead)()).toEqual({
      status: 'invalid',
    });

    // A Vercel runtime never reads the key from its environment, whatever it calls itself.
    const onVercel = kiloWebSigningKeyProvider(
      'development',
      { VERCEL: '1', [KILO_WEB_CLIENT_KEY_SECRET]: key.privateJwk },
      () => Promise.reject(new ClientError('missing'))
    );
    expect(await onVercel()).toEqual({ status: 'invalid' });
  });

  test('production reads only the bundle, never its environment', async () => {
    const key = await generateKiloWebTestKey();
    const runtime = { [KILO_WEB_CLIENT_KEY_SECRET]: key.privateJwk };
    const missing = kiloWebSigningKeyProvider('production', runtime, () =>
      Promise.reject(new ClientError('missing'))
    );
    expect(await missing()).toEqual({ status: 'invalid' });
    for (const [reason, status] of [
      ['not_granted', 'invalid'],
      ['denied', 'invalid'],
      ['unavailable', 'unavailable'],
    ] as const) {
      const provider = kiloWebSigningKeyProvider('production', {}, () =>
        Promise.reject(new ClientError(reason))
      );
      expect(await provider()).toEqual({ status });
    }
    const ready = kiloWebSigningKeyProvider('production', {}, () =>
      Promise.resolve(key.privateJwk)
    );
    expect((await ready()).status).toBe('ready');
  });

  test('reuses one import for an unchanged secret and re-imports a rotated one', async () => {
    const first = await generateKiloWebTestKey();
    const rotated = await generateKiloWebTestKey();
    let current = first.privateJwk;
    let reads = 0;
    const provider = kiloWebSigningKeyProvider('production', {}, () => {
      reads += 1;
      return Promise.resolve(current);
    });
    const importKey = jest.spyOn(crypto.subtle, 'importKey');
    try {
      const one = await provider();
      const two = await provider();
      if (one.status !== 'ready' || two.status !== 'ready') throw new Error('expected ready');
      expect(reads).toBe(2);
      // One import is exactly two `importKey` calls (private + public); the second call reuses it.
      expect(importKey).toHaveBeenCalledTimes(2);
      expect(two.key.kid).toBe(first.kid);

      current = rotated.privateJwk;
      const three = await provider();
      if (three.status !== 'ready') throw new Error('expected ready');
      expect(reads).toBe(3);
      expect(importKey).toHaveBeenCalledTimes(4);
      expect(three.key.kid).toBe(rotated.kid);
    } finally {
      importKey.mockRestore();
    }
  });

  test('a failed read is never cached, so the next call can succeed', async () => {
    const key = await generateKiloWebTestKey();
    let fail = true;
    const provider = kiloWebSigningKeyProvider('production', {}, () =>
      fail ? Promise.reject(new ClientError('unavailable')) : Promise.resolve(key.privateJwk)
    );
    expect(await provider()).toEqual({ status: 'unavailable' });
    fail = false;
    expect((await provider()).status).toBe('ready');
  });

  test('a non-ready import of a valid secret is retried instead of staying cached', async () => {
    const key = await generateKiloWebTestKey();
    const original = crypto.subtle.importKey;
    const importKey = jest
      .spyOn(crypto.subtle, 'importKey')
      .mockImplementationOnce(async () => {
        throw new Error('transient import failure');
      })
      .mockImplementation((...args: Parameters<typeof original>) =>
        Reflect.apply(original, crypto.subtle, args)
      );
    try {
      const provider = kiloWebSigningKeyProvider('production', {}, () =>
        Promise.resolve(key.privateJwk)
      );
      expect(await provider()).toEqual({ status: 'invalid' });
      const retried = await provider();
      expect(retried.status).toBe('ready');
      // The failed attempt, then the retry's own private and public imports.
      expect(importKey).toHaveBeenCalledTimes(3);
    } finally {
      importKey.mockRestore();
    }
  });

  test('an older import settling after a rotation leaves the rotated key cached', async () => {
    const first = await generateKiloWebTestKey();
    const rotated = await generateKiloWebTestKey();
    const original = crypto.subtle.importKey;
    const retired = Promise.withResolvers<void>();
    const retiredImportStarted = Promise.withResolvers<void>();
    let stallNextImport = true;
    let current = first.privateJwk;
    const importKey = jest
      .spyOn(crypto.subtle, 'importKey')
      .mockImplementation((...args: Parameters<typeof original>) => {
        // The first import this test triggers belongs to the key it retires before settling.
        if (stallNextImport) {
          stallNextImport = false;
          retiredImportStarted.resolve();
          return retired.promise.then(() => {
            throw new Error('the retired key failed to import');
          });
        }
        return Reflect.apply(original, crypto.subtle, args);
      });
    try {
      const provider = kiloWebSigningKeyProvider('production', {}, () => Promise.resolve(current));
      const olderMint = provider();
      await retiredImportStarted.promise;

      current = rotated.privateJwk;
      const minted = await provider();
      if (minted.status !== 'ready') throw new Error('expected ready');
      expect(minted.key.kid).toBe(rotated.kid);
      const importsBefore = importKey.mock.calls.length;

      // The retired key's import settles now; it must not evict the entry it no longer owns.
      retired.resolve();
      await expect(olderMint).resolves.toEqual({ status: 'invalid' });
      const reused = await provider();
      if (reused.status !== 'ready') throw new Error('expected ready');
      expect(reused.key.kid).toBe(rotated.kid);
      expect(importKey.mock.calls.length).toBe(importsBefore);
    } finally {
      retired.resolve();
      importKey.mockRestore();
    }
  });
});
