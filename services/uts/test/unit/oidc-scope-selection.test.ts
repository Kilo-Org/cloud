import {
  KILO_GATEWAY_INFERENCE_SCOPE,
  TokenResponseSchema,
  UTS_OPENID_EMAIL_SCOPE,
  UTS_OPENID_SCOPE,
  type UtsAccessTokenClaims,
} from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import { selectTokenScopes } from '../../src/grants/refresh-queries';
import { parseRequestedScopes } from '../../src/oauth/params';
import { tokenResponseBody } from '../../src/token/mint';

const NOW = 1_800_000_000;

function claimsOf(aud: string, scope: string): UtsAccessTokenClaims {
  return {
    iss: 'https://uts.kiloapps.io',
    sub: 'oauth/user-1',
    aud,
    client_id: 'https://client.example.com/client.json',
    iat: NOW,
    exp: NOW + 600,
    jti: '96e54677-4ce1-448f-9bdd-d6fed6443364',
    scope,
    env: 'production',
  };
}

describe('the scopes of an OIDC token response', () => {
  it('are the wire words, in a value the client can send back on refresh', () => {
    const body = TokenResponseSchema.parse(
      tokenResponseBody(
        [
          claimsOf('uts', UTS_OPENID_EMAIL_SCOPE),
          claimsOf('kilo-gateway', KILO_GATEWAY_INFERENCE_SCOPE),
        ],
        ['first', 'second'],
        null,
        NOW * 1000
      )
    );
    expect(body.scope).toBe('openid email');
    expect(body.issued_tokens.map(token => token.scope)).toEqual([
      'openid email',
      KILO_GATEWAY_INFERENCE_SCOPE,
    ]);
    expect(parseRequestedScopes(body.scope, 8)).toEqual([UTS_OPENID_EMAIL_SCOPE]);
    const plain = tokenResponseBody(
      [claimsOf('uts', UTS_OPENID_SCOPE)],
      ['only'],
      null,
      NOW * 1000
    );
    expect(plain.scope).toBe('openid');
  });
});

describe('narrowing a grant', () => {
  const select = (allowed: string[], scopes: string[]) =>
    selectTokenScopes(allowed, { scopes, resources: null });

  it('gives openid from an openid email grant, and never email from an openid grant', () => {
    expect(select([UTS_OPENID_EMAIL_SCOPE], [UTS_OPENID_SCOPE])).toEqual({
      outcome: 'ok',
      scopes: [UTS_OPENID_SCOPE],
      audiences: ['uts'],
    });
    expect(select([UTS_OPENID_SCOPE], [UTS_OPENID_EMAIL_SCOPE])).toEqual({
      outcome: 'invalid_scope',
    });
    expect(select([KILO_GATEWAY_INFERENCE_SCOPE], [UTS_OPENID_SCOPE])).toEqual({
      outcome: 'invalid_scope',
    });
  });
});

describe('selecting OIDC scopes with a resource audience', () => {
  it('accepts the issuer audience for OIDC-only grants and explicit scope requests', () => {
    expect(
      selectTokenScopes([UTS_OPENID_EMAIL_SCOPE], { scopes: null, resources: ['uts'] })
    ).toEqual({
      outcome: 'ok',
      scopes: [UTS_OPENID_EMAIL_SCOPE],
      audiences: ['uts'],
    });
    expect(
      selectTokenScopes([UTS_OPENID_SCOPE], { scopes: [UTS_OPENID_SCOPE], resources: ['uts'] })
    ).toEqual({
      outcome: 'ok',
      scopes: [UTS_OPENID_SCOPE],
      audiences: ['uts'],
    });
  });

  it('keeps exact audience matching for gateway resources and gateway scopes', () => {
    expect(
      selectTokenScopes([UTS_OPENID_SCOPE], { scopes: null, resources: ['kilo-gateway'] })
    ).toEqual({ outcome: 'invalid_target' });
    expect(
      selectTokenScopes([UTS_OPENID_SCOPE], {
        scopes: [UTS_OPENID_SCOPE],
        resources: ['kilo-gateway'],
      })
    ).toEqual({ outcome: 'invalid_target' });
    expect(
      selectTokenScopes([KILO_GATEWAY_INFERENCE_SCOPE], {
        scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
        resources: ['uts'],
      })
    ).toEqual({ outcome: 'invalid_target' });
    expect(
      selectTokenScopes([UTS_OPENID_SCOPE, KILO_GATEWAY_INFERENCE_SCOPE], {
        scopes: [UTS_OPENID_SCOPE, KILO_GATEWAY_INFERENCE_SCOPE],
        resources: ['kilo-gateway'],
      })
    ).toEqual({
      outcome: 'ok',
      scopes: [UTS_OPENID_SCOPE, KILO_GATEWAY_INFERENCE_SCOPE],
      audiences: ['uts', 'kilo-gateway'],
    });
  });
});

describe('unserved OIDC scope words', () => {
  it('do not count towards the scope limit beside openid', () => {
    expect(parseRequestedScopes('openid profile offline_access address phone', 1)).toEqual([
      UTS_OPENID_SCOPE,
    ]);
    expect(parseRequestedScopes('profile', 8)).toBeNull();
  });
});
