import { Buffer } from 'node:buffer';
import type * as StsContracts from '@kilocode/sts-contracts';
import {
  UTS_ACCOUNT_AUDIENCE,
  UTS_CLIENT_ASSERTION_TYPE,
  UTS_ENDPOINTS,
  UtsPublicJwkSchema,
  oidcKid,
  tokenKid,
  type UtsPublicJwk,
} from '@kilocode/uts-contracts';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair, importJWK } from 'jose';
import type * as Jose from 'jose';
import { describe, expect, it, vi } from 'vitest';
import {
  checkAccountBearer,
  isUnsupportedAkpImportError,
  verifyUtsAccessToken,
  type AccessTokenKeys,
} from '../../src/account/bearer';
import type { UtsConfig } from '../../src/env';
import { generateEs384OidcKey, importSigningKey } from '../../src/keys/ed25519';
import { paramsOf } from '../../src/oauth/params';

vi.mock('jose', async importOriginal => {
  const actual = await importOriginal<typeof Jose>();
  return { ...actual, importJWK: vi.fn(actual.importJWK) };
});

const config: UtsConfig = {
  environment: 'production',
  endpoints: UTS_ENDPOINTS.production,
  jurisdiction: 'eu',
  relyingParty: { rpId: 'app.kilo.ai', origins: ['https://uts.kiloapps.io'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};

const NOW = 1_800_000_000;

function akpKey(kid: string): UtsPublicJwk {
  return { kty: 'AKP', alg: 'ML-DSA-87', pub: 'A'.repeat(3456), kid, use: 'sig' };
}

function unsignedToken(kid: string, alg: 'EdDSA' | 'ML-DSA-87'): string {
  const header = Buffer.from(JSON.stringify({ alg, typ: 'at+jwt', kid })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({})).toString('base64url');
  return `${header}.${payload}.sig`;
}

function keysFor(kid: string, key: UtsPublicJwk): AccessTokenKeys {
  return async wanted => (wanted === kid ? { status: 'found', key } : { status: 'unknown' });
}

describe('verifyUtsAccessToken and ES384 OIDC keys', () => {
  it('refuses a well-signed access token under an ES384 OIDC key, before any key read', async () => {
    const material = await generateEs384OidcKey(0);
    const sign = async (kid: string) =>
      await new SignJWT({
        sub: 'oauth/user-1',
        client_id: 'kilo-cli',
        jti: crypto.randomUUID(),
        scope: 'uts:pats.manage',
        sid: crypto.randomUUID(),
        env: 'production',
      })
        .setProtectedHeader({ alg: 'ES384', typ: 'at+jwt', kid })
        .setIssuer(config.endpoints.issuer)
        .setAudience(UTS_ACCOUNT_AUDIENCE)
        .setIssuedAt(NOW)
        .setExpirationTime(NOW + 600)
        .sign(await importSigningKey(material.privateJwk));
    const keys = vi.fn<AccessTokenKeys>(async () => ({
      status: 'found',
      key: material.publicJwk,
    }));
    const thumbprint = material.kid.slice(-43);
    expect(material.kid).toBe(oidcKid(0, thumbprint));
    // Its own kid, and a token kid claimed for the same key.
    for (const kid of [material.kid, tokenKid(0, thumbprint)]) {
      expect(
        await verifyUtsAccessToken(await sign(kid), config, keys, UTS_ACCOUNT_AUDIENCE, NOW)
      ).toEqual({ status: 'invalid' });
    }
    expect(keys).not.toHaveBeenCalled();
  });
});

describe('verifyUtsAccessToken key import errors', () => {
  it('classifies only an AKP NotSupportedError DOMException as unsupported import', () => {
    const notSupported = new DOMException('unsupported algorithm', 'NotSupportedError');
    expect(isUnsupportedAkpImportError('AKP', notSupported)).toBe(true);
    expect(isUnsupportedAkpImportError('AKP', new DOMException('bad data', 'DataError'))).toBe(
      false
    );
    expect(isUnsupportedAkpImportError('OKP', notSupported)).toBe(false);
    const plainNotSupported = new Error('unsupported algorithm');
    plainNotSupported.name = 'NotSupportedError';
    expect(isUnsupportedAkpImportError('AKP', plainNotSupported)).toBe(false);
  });

  it('returns unavailable when an AKP public key import rejects with NotSupportedError', async () => {
    const kid = tokenKid(0, 'A'.repeat(43));
    const key = akpKey(kid);
    vi.mocked(importJWK).mockRejectedValueOnce(
      new DOMException('unsupported algorithm', 'NotSupportedError')
    );

    await expect(
      verifyUtsAccessToken(
        unsignedToken(kid, 'ML-DSA-87'),
        config,
        keysFor(kid, key),
        UTS_ACCOUNT_AUDIENCE,
        NOW
      )
    ).resolves.toEqual({ status: 'unavailable' });
  });

  it('propagates unavailable through checkAccountBearer for AKP NotSupportedError', async () => {
    const kid = tokenKid(0, 'B'.repeat(43));
    const key = akpKey(kid);
    vi.mocked(importJWK).mockRejectedValueOnce(
      new DOMException('unsupported algorithm', 'NotSupportedError')
    );

    await expect(
      checkAccountBearer(
        `Bearer ${unsignedToken(kid, 'ML-DSA-87')}`,
        'uts:pats.manage',
        config,
        keysFor(kid, key),
        NOW
      )
    ).resolves.toEqual({ status: 'unavailable' });
  });

  it('returns invalid for AKP import errors other than NotSupportedError DOMException', async () => {
    const kid = tokenKid(0, 'C'.repeat(43));
    const key = akpKey(kid);
    const token = unsignedToken(kid, 'ML-DSA-87');
    const keys = keysFor(kid, key);

    vi.mocked(importJWK).mockRejectedValueOnce(new DOMException('bad data', 'DataError'));
    await expect(
      verifyUtsAccessToken(token, config, keys, UTS_ACCOUNT_AUDIENCE, NOW)
    ).resolves.toEqual({ status: 'invalid' });

    const plainNotSupported = new Error('unsupported algorithm');
    plainNotSupported.name = 'NotSupportedError';
    vi.mocked(importJWK).mockRejectedValueOnce(plainNotSupported);
    await expect(
      verifyUtsAccessToken(token, config, keys, UTS_ACCOUNT_AUDIENCE, NOW)
    ).resolves.toEqual({ status: 'invalid' });

    vi.mocked(importJWK).mockRejectedValueOnce(new Error('import failed'));
    await expect(
      verifyUtsAccessToken(token, config, keys, UTS_ACCOUNT_AUDIENCE, NOW)
    ).resolves.toEqual({ status: 'invalid' });
  });

  it('returns invalid for OKP NotSupportedError and other import errors', async () => {
    const kid = tokenKid(0, 'D'.repeat(43));
    const key: UtsPublicJwk = {
      kty: 'OKP',
      crv: 'Ed25519',
      x: 'E'.repeat(43),
      kid,
      alg: 'EdDSA',
      use: 'sig',
    };
    const token = unsignedToken(kid, 'EdDSA');
    const keys = keysFor(kid, key);

    vi.mocked(importJWK).mockRejectedValueOnce(
      new DOMException('unsupported algorithm', 'NotSupportedError')
    );
    await expect(
      verifyUtsAccessToken(token, config, keys, UTS_ACCOUNT_AUDIENCE, NOW)
    ).resolves.toEqual({ status: 'invalid' });

    vi.mocked(importJWK).mockRejectedValueOnce(new DOMException('bad data', 'DataError'));
    await expect(
      verifyUtsAccessToken(token, config, keys, UTS_ACCOUNT_AUDIENCE, NOW)
    ).resolves.toEqual({ status: 'invalid' });
  });

  it('does not cache failed imports, so a later successful import verifies the token', async () => {
    const { publicKey, privateKey } = await generateKeyPair('EdDSA', { extractable: true });
    const kid = tokenKid(0, 'F'.repeat(43));
    const key = UtsPublicJwkSchema.parse({
      ...(await exportJWK(publicKey)),
      kid,
      alg: 'EdDSA',
      use: 'sig',
    });
    const token = await new SignJWT({
      sub: 'oauth/user-1',
      client_id: 'kilo-cli',
      jti: crypto.randomUUID(),
      scope: 'uts:pats.manage',
      sid: crypto.randomUUID(),
      env: 'production',
    })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid })
      .setIssuer(config.endpoints.issuer)
      .setAudience(UTS_ACCOUNT_AUDIENCE)
      .setIssuedAt(NOW)
      .setExpirationTime(NOW + 600)
      .sign(privateKey);
    const keys = keysFor(kid, key);

    vi.mocked(importJWK).mockRejectedValueOnce(new DOMException('bad data', 'DataError'));
    await expect(
      verifyUtsAccessToken(token, config, keys, UTS_ACCOUNT_AUDIENCE, NOW)
    ).resolves.toEqual({ status: 'invalid' });

    const verified = await verifyUtsAccessToken(token, config, keys, UTS_ACCOUNT_AUDIENCE, NOW);
    expect(verified).toMatchObject({
      status: 'ok',
      kid,
      claims: { sub: 'oauth/user-1', aud: UTS_ACCOUNT_AUDIENCE, scope: 'uts:pats.manage' },
    });
  });
});

describe('checkAccountBearer client allowance', () => {
  async function bearerToken(clientId: string, scope = 'uts:pats.manage', org?: string) {
    const { publicKey, privateKey } = await generateKeyPair('EdDSA', { extractable: true });
    const kid = tokenKid(0, 'G'.repeat(43));
    const key = UtsPublicJwkSchema.parse({
      ...(await exportJWK(publicKey)),
      kid,
      alg: 'EdDSA',
      use: 'sig',
    });
    const token = await new SignJWT({
      sub: 'oauth/user-1',
      client_id: clientId,
      jti: crypto.randomUUID(),
      scope,
      sid: crypto.randomUUID(),
      ...(org === undefined ? {} : { org }),
      env: 'production',
    })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid })
      .setIssuer(config.endpoints.issuer)
      .setAudience(UTS_ACCOUNT_AUDIENCE)
      .setIssuedAt(NOW)
      .setExpirationTime(NOW + 600)
      .sign(privateKey);
    return { token, keys: keysFor(kid, key) };
  }

  it('allows the web and enrolled first-party clients on an account scope', async () => {
    for (const clientId of ['kilo-web', 'kilo-cli']) {
      const { token, keys } = await bearerToken(clientId);
      await expect(
        checkAccountBearer(`Bearer ${token}`, 'uts:pats.manage', config, keys, NOW)
      ).resolves.toMatchObject({ status: 'ok' });
    }
  });

  it('refuses an unknown client and the literal third-party marker', async () => {
    for (const clientId of ['not-a-registered-client', 'third_party']) {
      const { token, keys } = await bearerToken(clientId);
      await expect(
        checkAccountBearer(`Bearer ${token}`, 'uts:pats.manage', config, keys, NOW)
      ).resolves.toEqual({ status: 'client_not_allowed' });
    }
  });

  it('maps a disallowed client on an organization scope to insufficient_scope', async () => {
    const org = '00000000-0000-4000-8000-000000000001';
    const { token, keys } = await bearerToken('kilo-cli', 'uts:bot-keys.manage', org);
    await expect(
      checkAccountBearer(`Bearer ${token}`, 'uts:bot-keys.manage', config, keys, NOW)
    ).resolves.toEqual({ status: 'insufficient_scope' });
  });
});

describe('clock-skew checks follow TOKEN_CLOCK_SKEW_SECONDS from @kilocode/sts-contracts', () => {
  it('uses the contract constant for access-token iat and exp tolerance', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/sts-contracts', async importOriginal => {
      const actual = await importOriginal<typeof StsContracts>();
      return { ...actual, TOKEN_CLOCK_SKEW_SECONDS: 42 };
    });
    try {
      const { verifyUtsAccessToken: verifyWithContracts } =
        await import('../../src/account/bearer');
      const { publicKey, privateKey } = await generateKeyPair('EdDSA', { extractable: true });
      const kid = tokenKid(0, 'G'.repeat(43));
      const key = UtsPublicJwkSchema.parse({
        ...(await exportJWK(publicKey)),
        kid,
        alg: 'EdDSA',
        use: 'sig',
      });
      const keys = keysFor(kid, key);
      const sign = async (iat: number, exp: number) =>
        await new SignJWT({
          sub: 'oauth/user-1',
          client_id: 'kilo-cli',
          jti: crypto.randomUUID(),
          scope: 'uts:pats.manage',
          sid: crypto.randomUUID(),
          env: 'production',
        })
          .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid })
          .setIssuer(config.endpoints.issuer)
          .setAudience(UTS_ACCOUNT_AUDIENCE)
          .setIssuedAt(iat)
          .setExpirationTime(exp)
          .sign(privateKey);

      const verifyToken = async (iat: number, exp: number) =>
        await verifyWithContracts(await sign(iat, exp), config, keys, UTS_ACCOUNT_AUDIENCE, NOW);

      expect(await verifyToken(NOW + 42, NOW + 600)).toMatchObject({ status: 'ok' });
      expect(await verifyToken(NOW + 43, NOW + 600)).toEqual({ status: 'invalid' });
      expect(await verifyToken(NOW - 400, NOW - 40)).toMatchObject({ status: 'ok' });
      expect(await verifyToken(NOW - 400, NOW - 50)).toEqual({ status: 'invalid' });
    } finally {
      vi.doUnmock('@kilocode/sts-contracts');
      vi.resetModules();
    }
  });

  it('uses the contract constant for kilo-web client assertion skew', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/sts-contracts', async importOriginal => {
      const actual = await importOriginal<typeof StsContracts>();
      return { ...actual, TOKEN_CLOCK_SKEW_SECONDS: 42 };
    });
    try {
      const { authenticateWebClient, webClientKeys, CLIENT_ASSERTION_SKEW_SECONDS } =
        await import('../../src/bff/client-auth');
      expect(CLIENT_ASSERTION_SKEW_SECONDS).toBe(42);

      const { publicKey, privateKey } = await generateKeyPair('EdDSA', { extractable: true });
      const exported = await exportJWK(publicKey);
      const kid = `kilo-web-${await calculateJwkThumbprint(exported)}`;
      const keys = await webClientKeys({
        KILO_WEB_CLIENT_JWKS: JSON.stringify({
          keys: [{ ...exported, alg: 'EdDSA', use: 'sig', kid }],
        }),
      });
      const issuer = 'https://uts.kiloapps.io';
      const assertion = async (iat: number, exp: number) =>
        await new SignJWT({
          iss: 'kilo-web',
          sub: 'kilo-web',
          aud: issuer,
          iat,
          exp,
          jti: 'client-assertion-0001',
        })
          .setProtectedHeader({ alg: 'EdDSA', typ: 'client-authentication+jwt', kid })
          .sign(privateKey);
      const authenticate = async (iat: number, exp: number) =>
        await authenticateWebClient(
          paramsOf(
            new URLSearchParams({
              client_assertion_type: UTS_CLIENT_ASSERTION_TYPE,
              client_assertion: await assertion(iat, exp),
            })
          ),
          keys,
          issuer,
          NOW
        );

      expect((await authenticate(NOW + 42, NOW + 100)).status).toBe('authenticated');
      expect((await authenticate(NOW + 43, NOW + 101)).status).toBe('refused');
      expect((await authenticate(NOW - 100, NOW - 40)).status).toBe('authenticated');
      expect((await authenticate(NOW - 100, NOW - 50)).status).toBe('refused');
    } finally {
      vi.doUnmock('@kilocode/sts-contracts');
      vi.resetModules();
    }
  });
});
