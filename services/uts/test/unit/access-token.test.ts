import {
  TokenResponseSchema,
  UTS_ACR_AAL1,
  UTS_ACR_AAL2,
  UTS_ENDPOINTS,
  UtsAccessTokenClaimsSchema,
} from '@kilocode/uts-contracts';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { UtsConfig } from '../../src/env';
import type { Minted } from '../../src/grants/store';
import { SignableClaimsSchema } from '../../src/keys/claims';
import {
  accessTokenClaims,
  accessTokenLifetimeSeconds,
  logLegacyAlgUsed,
  tokenResponseBody,
} from '../../src/token/mint';

const config: UtsConfig = {
  environment: 'production',
  endpoints: UTS_ENDPOINTS.production,
  jurisdiction: 'eu',
  relyingParty: { rpId: 'app.kilo.ai', origins: ['https://uts.kiloapps.io'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};
const NOW = 1_800_000_000;
const grantId = '6f1c1b8e-4b55-4c1a-9a43-0d3b1f7d2c10';

function minted(overrides: Partial<Minted> = {}): Minted {
  return {
    subjectId: 'oauth/user-1',
    orgId: null,
    orgRole: null,
    authTime: new Date((NOW - 3600) * 1000),
    amr: ['passkey'],
    tokenIds: [crypto.randomUUID(), crypto.randomUUID()],
    scopes: ['gateway:models.read', 'kilo-chat:messages.read'],
    ...overrides,
  };
}

describe('access-token claims', () => {
  it('carry exactly the design 5.3 claims, one audience and one scope per token', () => {
    const input = minted();
    const claims = accessTokenClaims(config, 'kilo-cli', grantId, input, NOW);
    expect(claims).toEqual([
      {
        iss: 'https://uts.kiloapps.io',
        exp: NOW + 600,
        aud: 'gateway',
        sub: 'oauth/user-1',
        client_id: 'kilo-cli',
        iat: NOW,
        jti: input.tokenIds[0],
        scope: 'gateway:models.read',
        sid: grantId,
        auth_time: NOW - 3600,
        amr: ['passkey'],
        acr: 'urn:kilocode:acr:aal2',
        env: 'production',
      },
      expect.objectContaining({
        aud: 'kilo-chat',
        scope: 'kilo-chat:messages.read',
        jti: input.tokenIds[1],
      }),
    ]);
    for (const claimSet of claims) {
      expect(SignableClaimsSchema.safeParse(claimSet).success).toBe(true);
    }
  });

  it('name the bound organization in org and leave act and req out', () => {
    const orgId = '9b2f6c1e-1d2a-4c5b-8e7f-0a1b2c3d4e5f';
    const [claimSet] = accessTokenClaims(config, 'kilo-cli', grantId, minted({ orgId }), NOW);
    expect(claimSet.org).toBe(orgId);
    expect(claimSet).not.toHaveProperty('act');
    expect(claimSet).not.toHaveProperty('req');
  });

  it('carry the issuer grant deadline and revision only on the widget scope', () => {
    const grantRevision = 7;
    const grantExpiresAt = new Date('2026-12-05T00:00:00.000Z');
    const [widget] = accessTokenClaims(
      config,
      'kilo-mobile',
      grantId,
      minted({
        scopes: ['kilo-api:home-widget.use'],
        tokenIds: [crypto.randomUUID()],
        grantRevision,
        grantExpiresAt,
      }),
      NOW
    );
    expect(widget).toMatchObject({
      sid: grantId,
      grant_exp: Math.floor(grantExpiresAt.getTime() / 1000),
      grant_rev: grantRevision,
    });
    expect(SignableClaimsSchema.safeParse(widget).success).toBe(true);

    const [other] = accessTokenClaims(
      config,
      'kilo-cli',
      grantId,
      minted({ grantRevision, grantExpiresAt }),
      NOW
    );
    expect(other).not.toHaveProperty('grant_exp');
    expect(other).not.toHaveProperty('grant_rev');
  });

  it("live each scope's registered maximum: 5 minutes for a one-shot capability, else 10", () => {
    const scopes = [
      'user-data-export:exports.dispatch',
      'git-token-service:github-user-authorizations.disconnect',
      'git-token-service:bitbucket.repositories.read',
      'gateway:models.read',
    ];
    const claims = accessTokenClaims(
      config,
      'kilo-web',
      grantId,
      minted({ scopes, tokenIds: scopes.map(() => crypto.randomUUID()) }),
      NOW
    );
    expect(claims.map(claimSet => claimSet.exp - claimSet.iat)).toEqual([300, 300, 600, 600]);
    expect(scopes.map(accessTokenLifetimeSeconds)).toEqual([300, 300, 600, 600]);
    const body = TokenResponseSchema.parse(
      tokenResponseBody(
        claims,
        scopes.map((_, index) => `token-${index}`),
        null,
        NOW * 1000
      )
    );
    expect(body.expires_in).toBe(300);
    expect(body.issued_tokens.map(token => token.expires_in)).toEqual([300, 300, 600, 600]);
  });
});

describe('the sso_org claim', () => {
  const organization = 'org_01JA3F8W2X9YV6T5S4R3Q2P1N0';

  it('carries the organization of an SSO sign-in', () => {
    const [claimSet] = accessTokenClaims(
      config,
      'kilo-cli',
      grantId,
      minted({ ssoOrganizationId: organization }),
      NOW
    );
    expect(claimSet.sso_org).toBe(organization);
    expect(SignableClaimsSchema.safeParse(claimSet).success).toBe(true);
  });

  it('stays absent when the grant has no SSO sign-in', () => {
    const [claimSet] = accessTokenClaims(
      config,
      'kilo-cli',
      grantId,
      minted({ ssoOrganizationId: null }),
      NOW
    );
    expect(claimSet).not.toHaveProperty('sso_org');
  });
});

describe('the acr claim', () => {
  it('states aal2 for a passkey proof and aal1 for any other sign-in', () => {
    const [passkey] = accessTokenClaims(config, 'kilo-cli', grantId, minted(), NOW);
    const [stepUp] = accessTokenClaims(
      config,
      'kilo-cli',
      grantId,
      minted({ amr: ['oauth', 'passkey', 'device_grant'] }),
      NOW
    );
    const [oauth] = accessTokenClaims(config, 'kilo-cli', grantId, minted({ amr: ['oauth'] }), NOW);
    const [sso] = accessTokenClaims(config, 'kilo-cli', grantId, minted({ amr: ['sso'] }), NOW);
    expect([passkey.acr, stepUp.acr, oauth.acr, sso.acr]).toEqual([
      UTS_ACR_AAL2,
      UTS_ACR_AAL2,
      UTS_ACR_AAL1,
      UTS_ACR_AAL1,
    ]);
    for (const claimSet of [passkey, stepUp, oauth, sso]) {
      expect(SignableClaimsSchema.safeParse(claimSet).success).toBe(true);
    }
  });

  it('accepts a level a later issuer adds, so a new level never breaks a verifier', () => {
    const [claimSet] = accessTokenClaims(config, 'kilo-cli', grantId, minted(), NOW);
    expect(
      UtsAccessTokenClaimsSchema.safeParse({ ...claimSet, acr: 'urn:kilocode:acr:aal3' }).success
    ).toBe(true);
    expect(UtsAccessTokenClaimsSchema.safeParse({ ...claimSet, acr: '' }).success).toBe(false);
  });
});

describe('token response', () => {
  it('describes the first token in the RFC 6749 members and lists every token', () => {
    const claims = accessTokenClaims(config, 'kilo-cli', grantId, minted(), NOW);
    const body = tokenResponseBody(claims, ['token-a', 'token-b'], null, NOW * 1000);
    expect(TokenResponseSchema.parse(body)).toEqual({
      access_token: 'token-a',
      token_type: 'Bearer',
      expires_in: 600,
      scope: 'gateway:models.read',
      issued_tokens: [
        {
          access_token: 'token-a',
          token_type: 'Bearer',
          expires_in: 600,
          audience: 'gateway',
          scope: 'gateway:models.read',
        },
        {
          access_token: 'token-b',
          token_type: 'Bearer',
          expires_in: 600,
          audience: 'kilo-chat',
          scope: 'kilo-chat:messages.read',
        },
      ],
    });
  });

  it('adds a new refresh token with its remaining idle seconds', () => {
    const claims = accessTokenClaims(
      config,
      'kilo-cli',
      grantId,
      minted({ tokenIds: [crypto.randomUUID()], scopes: ['gateway:models.read'] }),
      NOW
    );
    const body = tokenResponseBody(
      claims,
      ['token-a'],
      { token: 'refresh', expiresAt: new Date((NOW + 30 * 86_400) * 1000) },
      NOW * 1000
    );
    expect(TokenResponseSchema.parse(body)).toMatchObject({
      refresh_token: 'refresh',
      refresh_token_expires_in: 30 * 86_400,
    });
  });

  it('returns the grant authorization details once and puts them on every token (RFC 9396)', () => {
    const authorizationDetails = [
      { type: 'kilo_mcp_tool' as const, server: 'github', actions: ['read_file'], max_usd: 5 },
    ];
    const claims = accessTokenClaims(
      config,
      'https://client.example.com/oauth/client.json',
      grantId,
      minted({ authorizationDetails }),
      NOW
    );
    expect(claims.map(claimSet => claimSet.authorization_details)).toEqual([
      authorizationDetails,
      authorizationDetails,
    ]);
    expect(claims.every(claimSet => SignableClaimsSchema.safeParse(claimSet).success)).toBe(true);
    const body = TokenResponseSchema.parse(
      tokenResponseBody(claims, ['token-a', 'token-b'], null, NOW * 1000)
    );
    expect(body.authorization_details).toEqual(authorizationDetails);
    expect(body.issued_tokens[0]).not.toHaveProperty('authorization_details');
  });

  it('keeps a scope-only grant byte-identical: no claim, no response member', () => {
    const claims = accessTokenClaims(config, 'kilo-cli', grantId, minted(), NOW);
    expect(claims.some(claimSet => 'authorization_details' in claimSet)).toBe(false);
    expect(tokenResponseBody(claims, ['token-a', 'token-b'], null, NOW * 1000)).not.toHaveProperty(
      'authorization_details'
    );
  });
});

describe('legacy algorithm telemetry', () => {
  function clientRef(clientId: string): string {
    return `sha256:${createHash('sha256').update(clientId).digest('base64url')}`;
  }

  function legacyLog(tokenKind: 'id_token' | 'logout_token', clientId: string) {
    const logs = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      logLegacyAlgUsed(tokenKind, clientId);
      expect(logs).toHaveBeenCalledTimes(1);
      const line = String(logs.mock.calls[0]?.[0]);
      return { line, event: JSON.parse(line) as Record<string, unknown> };
    } finally {
      logs.mockRestore();
    }
  }

  it.each(['id_token', 'logout_token'] as const)(
    'logs only the bounded host and hashed reference for a CIMD URL (%s)',
    tokenKind => {
      const clientId =
        'https://client.example.com/oauth/client.json?tenant=secret&redirect_uri=https%3A%2F%2Fx.example';
      const { line, event } = legacyLog(tokenKind, clientId);

      expect(event).toEqual({
        event: 'uts.oidc.legacy_alg_used',
        tokenKind,
        alg: 'ES384',
        clientHost: 'client.example.com',
        clientRef: clientRef(clientId),
      });
      expect(event).not.toHaveProperty('clientId');
      expect(event.clientRef).toHaveLength(50);
      expect(line).not.toContain('/oauth/client.json');
      expect(line).not.toContain('tenant=secret');
      expect(line).not.toContain(clientId);
    }
  );

  it('bounds logs for unbounded HTTPS client URLs and dynamic client UUID paths', () => {
    const longUrl = `https://client.example.com/${'a'.repeat(4000)}`;
    const dcrUrl = 'https://client.example.com/oauth/dcr/00000000-0000-4000-8000-000000000001';
    for (const clientId of [longUrl, dcrUrl]) {
      const { line, event } = legacyLog('id_token', clientId);
      expect(event).toEqual({
        event: 'uts.oidc.legacy_alg_used',
        tokenKind: 'id_token',
        alg: 'ES384',
        clientHost: 'client.example.com',
        clientRef: clientRef(clientId),
      });
      expect(event.clientRef).toHaveLength(50);
      expect(line.length).toBeLessThan(256);
      expect(line).not.toContain(clientId);
      expect(line).not.toContain('00000000-0000-4000-8000-000000000001');
      expect(line).not.toContain('a'.repeat(100));
    }
  });

  it('omits clientHost for hostnames over 253 characters, non-HTTPS URLs, and non-URL ids', () => {
    const label = 'a'.repeat(60);
    const oversizedHostname = `https://${label}.${label}.${label}.${label}.${'e'.repeat(20)}.com/client.json`;
    expect(new URL(oversizedHostname).hostname.length).toBeGreaterThan(253);
    const clientIds = [
      oversizedHostname,
      'http://rp.example.com/client.json',
      'kilo-cli',
      'not a url',
    ];
    for (const clientId of clientIds) {
      const { line, event } = legacyLog('logout_token', clientId);
      expect(event).toEqual({
        event: 'uts.oidc.legacy_alg_used',
        tokenKind: 'logout_token',
        alg: 'ES384',
        clientRef: clientRef(clientId),
      });
      expect(event).not.toHaveProperty('clientHost');
      expect(event).not.toHaveProperty('clientId');
      expect(line).not.toContain(clientId);
    }
  });
});
