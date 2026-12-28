import { describe, expect, it } from 'vitest';
import {
  UTS_AUTHORIZATION_DETAILS_TYPES,
  UTS_MAX_AUTHORIZATION_DETAILS_LENGTH,
  parseAuthorizationDetails,
} from './authorization-details';
import { AuthorizationServerMetadataSchema } from './metadata';
import { OAUTH_ERROR_CODES, TokenResponseSchema } from './oauth';
import { UtsAccessTokenClaimsSchema } from './token';

const detail = {
  type: 'kilo_mcp_tool',
  server: 'github',
  actions: ['read_file', 'search_code'],
  locations: ['https://api.github.com/repos/Kilo-Org/cloud'],
  repo: 'Kilo-Org/cloud',
  max_usd: 12.5,
};

describe('RFC 9396 authorization_details', () => {
  it('parses every member of a kilo_mcp_tool detail, and a bare type', () => {
    const details = [detail, { type: 'kilo_mcp_tool' }];
    expect(parseAuthorizationDetails(JSON.stringify(details))).toEqual(details);
    expect(UTS_AUTHORIZATION_DETAILS_TYPES).toEqual(['kilo_mcp_tool']);
  });

  it.each([
    ['malformed JSON', '[{"type":'],
    ['an object instead of an array', JSON.stringify(detail)],
    ['an empty array', '[]'],
    ['a missing type', JSON.stringify([{ server: 'github' }])],
    ['an unsupported type', JSON.stringify([{ type: 'payment_initiation' }])],
    ['an unknown member', JSON.stringify([{ ...detail, privileges: ['admin'] }])],
    ['an empty action list', JSON.stringify([{ ...detail, actions: [] }])],
    ['too many actions', JSON.stringify([{ ...detail, actions: Array(17).fill('read') }])],
    ['an action with spaces', JSON.stringify([{ ...detail, actions: ['read file'] }])],
    ['a non-HTTPS location', JSON.stringify([{ ...detail, locations: ['http://example.com/'] }])],
    ['a repo without an owner', JSON.stringify([{ ...detail, repo: 'cloud' }])],
    ['a negative cap', JSON.stringify([{ ...detail, max_usd: -1 }])],
    ['a sub-cent cap', JSON.stringify([{ ...detail, max_usd: 0.005 }])],
    ['a cap above the ceiling', JSON.stringify([{ ...detail, max_usd: 10_000.01 }])],
    ['five details', JSON.stringify(Array(5).fill({ type: 'kilo_mcp_tool' }))],
  ])('refuses %s', (_case, value) => {
    expect(parseAuthorizationDetails(value)).toBeNull();
  });

  it('refuses a value longer than the bound before parsing it', () => {
    const fits = JSON.stringify([{ type: 'kilo_mcp_tool' }]).padEnd(
      UTS_MAX_AUTHORIZATION_DETAILS_LENGTH,
      ' '
    );
    expect(parseAuthorizationDetails(fits)).toEqual([{ type: 'kilo_mcp_tool' }]);
    expect(parseAuthorizationDetails(`${fits} `)).toBeNull();
  });

  it('is an optional token claim, token response member and metadata member', () => {
    const claims = {
      iss: 'https://uts.kiloapps.io',
      exp: 1_800_000_600,
      aud: 'kilo-mcp',
      sub: 'oauth/user-1',
      client_id: 'https://client.example.com/oauth/client.json',
      iat: 1_800_000_000,
      jti: '6f1c1b8e-4b55-4c1a-9a43-0d3b1f7d2c10',
      scope: 'kilo-mcp:catalog.read',
      env: 'production',
    };
    expect(UtsAccessTokenClaimsSchema.safeParse(claims).success).toBe(true);
    expect(
      UtsAccessTokenClaimsSchema.safeParse({ ...claims, authorization_details: [detail] }).success
    ).toBe(true);
    expect(
      UtsAccessTokenClaimsSchema.safeParse({
        ...claims,
        authorization_details: [{ type: 'payment_initiation' }],
      }).success
    ).toBe(false);

    const issued = {
      access_token: 'a.b.c',
      token_type: 'Bearer',
      expires_in: 600,
      audience: 'kilo-mcp',
      scope: 'kilo-mcp:catalog.read',
    };
    const response = {
      access_token: 'a.b.c',
      token_type: 'Bearer',
      expires_in: 600,
      scope: 'kilo-mcp:catalog.read',
      issued_tokens: [issued],
    };
    expect(
      TokenResponseSchema.parse({ ...response, authorization_details: [detail] })
        .authorization_details
    ).toEqual([detail]);
    expect(TokenResponseSchema.safeParse({ ...response, authorization_details: [] }).success).toBe(
      false
    );

    expect(OAUTH_ERROR_CODES).toContain('invalid_authorization_details');
    const metadata = {
      issuer: 'https://uts.kiloapps.io',
      jwks_uri: 'https://uts.kiloapps.io/.well-known/jwks.json',
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
    };
    expect(
      AuthorizationServerMetadataSchema.parse({
        ...metadata,
        authorization_details_types_supported: ['kilo_mcp_tool'],
      }).authorization_details_types_supported
    ).toEqual(['kilo_mcp_tool']);
    expect(
      AuthorizationServerMetadataSchema.safeParse({
        ...metadata,
        authorization_details_types_supported: [],
      }).success
    ).toBe(false);
  });
});
