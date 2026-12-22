import { SignJWT, generateKeyPair } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { devStsCallers } from '../../src/dev-clients';
import type { Env } from '../../src/env';
import { clearProviderJwksCache } from '../../src/provider-jwks-cache';

const DEV_STS_JWKS_URL = 'https://sts.example.test/jwks.json';

function envWithJwks(jwksUrl: string): Env {
  return { DEV_STS_JWKS_URL: jwksUrl } as unknown as Env;
}

afterEach(() => {
  clearProviderJwksCache();
  vi.restoreAllMocks();
});

describe('dev STS caller verification', () => {
  it('refuses redirects when fetching the development key set', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: 'https://elsewhere.example.test/jwks.json' },
      })
    );
    const verifier = devStsCallers(envWithJwks(`${DEV_STS_JWKS_URL}?redirect`));
    expect(verifier).not.toBeNull();

    await expect(verifier!('not-a-jwt')).resolves.toEqual({ status: 'invalid' });
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(fetchSpy.mock.calls[0]?.[1]).toMatchObject({ redirect: 'manual' });
  });

  it('does not force-refresh again after a fresh development key-set load', async () => {
    const pair = await generateKeyPair('EdDSA', { extractable: true });
    const token = await new SignJWT({ sub: 'service:workload' })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: 'missing-kid' })
      .setIssuer('https://issuer.example.test')
      .setAudience('uts')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(pair.privateKey);
    let fetches = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = input instanceof Request ? input.url : String(input);
      if (url !== `${DEV_STS_JWKS_URL}?cold`) throw new TypeError(`unexpected fetch: ${url}`);
      fetches++;
      return Response.json({ keys: [] });
    });
    const verifier = devStsCallers(envWithJwks(`${DEV_STS_JWKS_URL}?cold`));
    expect(verifier).not.toBeNull();

    await expect(verifier!(token)).resolves.toEqual({ status: 'invalid' });
    expect(fetches).toBe(1);
  });
});
