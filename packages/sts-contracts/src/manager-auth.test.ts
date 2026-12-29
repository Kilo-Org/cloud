import { describe, expect, it } from 'vitest';
import {
  MANAGER_AUTH_PATH,
  MANAGER_JWKS_PATH,
  MANAGER_LOGIN_ALGORITHM,
  MANAGER_LOGIN_JWT_LIFETIME_SECONDS,
  MANAGER_LOGIN_PATH,
  MANAGER_PRODUCTION_BASE_URL,
  MANAGER_PRODUCTION_PROJECT_ID,
  ManagerJwkSchema,
  ManagerJwksSchema,
  ManagerLoginResponseSchema,
  ManagerPrivateJwkSchema,
  ManagerPublicJwkSchema,
  buildManagerLoginClaims,
  managerLoginAudience,
  toManagerJwk,
} from './manager-auth';

const PUBLIC_JWK = {
  kty: 'EC',
  crv: 'P-256',
  x: 'f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU',
  y: 'x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0',
} as const;

describe('manager auth contracts', () => {
  it('pins the shared production coordinates and endpoints', () => {
    expect(MANAGER_PRODUCTION_BASE_URL).toBe('https://eu.infisical.com');
    expect(MANAGER_PRODUCTION_PROJECT_ID).toBe('8cf601df-1c5a-4c8f-9e21-7e9af6728b06');
    expect(MANAGER_AUTH_PATH).toBe('/manager-auth');
    expect(MANAGER_JWKS_PATH).toBe('/manager-auth/.well-known/jwks.json');
    expect(MANAGER_LOGIN_PATH).toBe('/api/v1/auth/jwt-auth/login');
    expect(MANAGER_LOGIN_ALGORITHM).toBe('ES256');
    expect(MANAGER_LOGIN_JWT_LIFETIME_SECONDS).toBe(120);
    expect(ManagerLoginResponseSchema.parse({ accessToken: 'token', expiresIn: 60 })).toEqual({
      accessToken: 'token',
      expiresIn: 60,
    });
  });

  it('derives login claims and audience from the issuer origin and manager base URL', () => {
    expect(managerLoginAudience('https://eu.infisical.com', 'identity-1')).toBe(
      'https://eu.infisical.com/identities/identity-1'
    );
    expect(
      buildManagerLoginClaims({
        issuerOrigin: 'https://sts.test',
        subject: 'sts:production:refresher',
        managerBaseUrl: 'https://manager.test',
        identityId: 'identity-1',
      })
    ).toEqual({
      issuer: 'https://sts.test/manager-auth',
      subject: 'sts:production:refresher',
      audience: 'https://manager.test/identities/identity-1',
    });
  });

  it('strips extra metadata when parsing stored or exported public and private JWKs', () => {
    expect(
      ManagerPublicJwkSchema.parse({ ...PUBLIC_JWK, kid: 'thumbprint', use: 'sig', alg: 'ES256' })
    ).toEqual(PUBLIC_JWK);
    const privateJwk = { ...PUBLIC_JWK, d: 'private-material' };
    expect(ManagerPrivateJwkSchema.parse({ ...privateJwk, kid: 'thumbprint', ext: true })).toEqual(
      privateJwk
    );
  });

  it('publishes a strict JWK and JWKS shape that refuses private key material', () => {
    const jwk = toManagerJwk(PUBLIC_JWK, 'thumbprint');
    expect(jwk).toEqual({ ...PUBLIC_JWK, kid: 'thumbprint', alg: 'ES256', use: 'sig' });
    expect(ManagerJwkSchema.parse(jwk)).toEqual(jwk);
    expect(ManagerJwksSchema.parse({ keys: [jwk] })).toEqual({ keys: [jwk] });

    expect(ManagerJwkSchema.safeParse({ ...jwk, d: 'private-material' }).success).toBe(false);
    expect(ManagerJwksSchema.safeParse({ keys: [{ ...jwk, d: 'private-material' }] }).success).toBe(
      false
    );
    expect(ManagerJwksSchema.safeParse({ keys: [PUBLIC_JWK] }).success).toBe(false);
  });

  it('rejects ES256 P-256 JWKs with malformed coordinates', () => {
    const jwk = toManagerJwk(PUBLIC_JWK, 'thumbprint');
    const malformedCoordinates = [
      PUBLIC_JWK.x.slice(0, 42),
      `${PUBLIC_JWK.x}A`,
      `${PUBLIC_JWK.x.slice(0, 42)}=`,
      `${PUBLIC_JWK.x.slice(0, 42)}+`,
      `${PUBLIC_JWK.x.slice(0, 42)}/`,
      `${PUBLIC_JWK.x.slice(0, 42)} `,
    ];

    for (const coordinate of malformedCoordinates) {
      for (const field of ['x', 'y'] as const) {
        const malformedJwk = { ...jwk, [field]: coordinate };
        expect(ManagerJwkSchema.safeParse(malformedJwk).success).toBe(false);
        expect(ManagerJwksSchema.safeParse({ keys: [malformedJwk] }).success).toBe(false);
        expect(
          ManagerPublicJwkSchema.safeParse({ ...PUBLIC_JWK, [field]: coordinate }).success
        ).toBe(false);
        expect(
          ManagerPrivateJwkSchema.safeParse({
            ...PUBLIC_JWK,
            d: 'private-material',
            [field]: coordinate,
          }).success
        ).toBe(false);
      }
    }
  });
});
