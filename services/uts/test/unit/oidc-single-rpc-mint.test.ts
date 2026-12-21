import {
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_ENDPOINTS,
  UTS_OPENID_EMAIL_SCOPE,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import type { UtsConfig } from '../../src/env';
import type { Minted } from '../../src/grants/store';
import { completeMint } from '../../src/oauth/token-endpoint';
import {
  type IdTokenSignerAccess,
  type SignerAccess,
  type SignerWithIdTokenAccess,
} from '../../src/token/mint';

const config: UtsConfig = {
  environment: 'development',
  endpoints: UTS_ENDPOINTS.development,
  jurisdiction: 'none',
  relyingParty: { rpId: 'app.example.com', origins: ['https://app.example.com'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};

const CLIENT_ID = 'https://client.example.com/oauth/metadata.json';

function minted(overrides: Partial<Minted> = {}): Minted {
  return {
    subjectId: 'user-single-rpc',
    orgId: null,
    orgRole: null,
    authTime: new Date(Date.now() - 60_000),
    amr: ['passkey'],
    tokenIds: [crypto.randomUUID(), crypto.randomUUID()],
    scopes: [KILO_GATEWAY_INFERENCE_SCOPE, UTS_OPENID_EMAIL_SCOPE],
    oidc: { nonce: 'n-1', email: { address: 'user@example.com', verified: true } },
    ...overrides,
  };
}

function unpurposefulSign(): SignerAccess {
  return async () => {
    throw new Error('unexpected two-call sign');
  };
}

function unpurposefulIdTokenSign(): IdTokenSignerAccess {
  return async () => {
    throw new Error('unexpected two-call signIdToken');
  };
}

function responseBody(response: Response): Promise<Record<string, unknown>> {
  return response.json() as Promise<Record<string, unknown>>;
}

describe('OIDC authorization_code single-RPC mint', () => {
  it('signs the access tokens and ID token in one signWithIdToken call', async () => {
    const sign = vi.fn(unpurposefulSign());
    const signIdToken = vi.fn(unpurposefulIdTokenSign());
    const signWithIdToken = vi.fn<SignerWithIdTokenAccess>(async (_grantId, claims) => ({
      status: 'signed',
      tokens: claims.map((_claim, index) => `access-${index}`),
      idToken: 'id-token',
    }));
    const grantId = '60223b50-29a9-491c-aa4e-22e9921874bf';
    const mintedGrant = minted();
    const response = await completeMint(
      {
        config,
        scopes: utsScopeEntry,
        sign,
        signIdToken,
        signWithIdToken,
      },
      { kind: 'third_party', clientId: CLIENT_ID },
      grantId,
      mintedGrant,
      null,
      'authorization_code'
    );

    expect(response.status).toBe(200);
    expect(sign).not.toHaveBeenCalled();
    expect(signIdToken).not.toHaveBeenCalled();
    expect(signWithIdToken).toHaveBeenCalledTimes(1);
    const [calledGrantId, claims, idTokenBase] = signWithIdToken.mock.calls[0] ?? [];
    expect(calledGrantId).toBe(grantId);
    expect(claims?.map(claim => claim.scope)).toEqual([
      UTS_OPENID_EMAIL_SCOPE,
      KILO_GATEWAY_INFERENCE_SCOPE,
    ]);
    expect(idTokenBase).toMatchObject({
      iss: config.endpoints.issuer,
      sub: 'user-single-rpc',
      aud: CLIENT_ID,
      auth_time: Math.floor(mintedGrant.authTime.getTime() / 1000),
      amr: ['mfa', 'pop', 'user'],
      nonce: 'n-1',
      email: 'user@example.com',
      email_verified: true,
    });
    expect(idTokenBase).not.toHaveProperty('at_hash');
    expect(await responseBody(response)).toMatchObject({
      id_token: 'id-token',
      access_token: 'access-0',
      issued_tokens: expect.arrayContaining([
        expect.objectContaining({ access_token: 'access-0' }),
        expect.objectContaining({ access_token: 'access-1' }),
      ]),
    });
  });

  it('falls back to signMinted and signIdToken when signWithIdToken is omitted', async () => {
    const sign = vi.fn<SignerAccess>(async (_grantId, claims) => ({
      status: 'signed',
      tokens: claims.map((_claim, index) => `access-${index}`),
    }));
    const signIdToken = vi.fn<IdTokenSignerAccess>(async () => ({
      status: 'signed',
      token: 'id-token',
    }));
    const response = await completeMint(
      {
        config,
        scopes: utsScopeEntry,
        sign,
        signIdToken,
      },
      { kind: 'third_party', clientId: CLIENT_ID },
      '60223b50-29a9-491c-aa4e-22e9921874bf',
      minted(),
      null,
      'authorization_code'
    );

    expect(response.status).toBe(200);
    expect(sign).toHaveBeenCalledTimes(1);
    expect(signIdToken).toHaveBeenCalledTimes(1);
    expect((await responseBody(response)).id_token).toBe('id-token');
  });

  it('fails closed with 500 when both signWithIdToken and signIdToken are absent', async () => {
    const sign = vi.fn<SignerAccess>(async (_grantId, claims) => ({
      status: 'signed',
      tokens: claims.map(() => 'access-0'),
    }));
    const response = await completeMint(
      {
        config,
        scopes: utsScopeEntry,
        sign,
      },
      { kind: 'third_party', clientId: CLIENT_ID },
      '60223b50-29a9-491c-aa4e-22e9921874bf',
      minted(),
      null,
      'authorization_code'
    );

    expect(response.status).toBe(500);
    expect(await responseBody(response)).toMatchObject({ error: 'server_error' });
    expect(sign).toHaveBeenCalledTimes(1);
  });

  it('maps a refused single-RPC signer to the same token errors', async () => {
    const unavailable = vi.fn<SignerWithIdTokenAccess>(async () => ({
      status: 'unavailable',
    }));
    const unavailableResponse = await completeMint(
      {
        config,
        scopes: utsScopeEntry,
        sign: unpurposefulSign(),
        signWithIdToken: unavailable,
      },
      { kind: 'third_party', clientId: CLIENT_ID },
      '60223b50-29a9-491c-aa4e-22e9921874bf',
      minted(),
      null,
      'authorization_code'
    );
    expect(unavailableResponse.status).toBe(503);

    const misconfigured = vi.fn<SignerWithIdTokenAccess>(async () => ({
      status: 'misconfigured',
      reason: 'invalid_claims',
    }));
    const misconfiguredResponse = await completeMint(
      {
        config,
        scopes: utsScopeEntry,
        sign: unpurposefulSign(),
        signWithIdToken: misconfigured,
      },
      { kind: 'third_party', clientId: CLIENT_ID },
      '60223b50-29a9-491c-aa4e-22e9921874bf',
      minted(),
      null,
      'authorization_code'
    );
    expect(misconfiguredResponse.status).toBe(500);
  });
});
