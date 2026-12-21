import {
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_ACCOUNT_AUDIENCE,
  UTS_OPENID_EMAIL_SCOPE,
} from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import { selectTokenScopes } from '../../src/grants/refresh-queries';

describe('selectTokenScopes', () => {
  it('accepts OIDC-only scopes when the issuer audience resource is named', () => {
    expect(
      selectTokenScopes([UTS_OPENID_EMAIL_SCOPE], {
        scopes: [UTS_OPENID_EMAIL_SCOPE],
        resources: [UTS_ACCOUNT_AUDIENCE],
      })
    ).toEqual({
      outcome: 'ok',
      scopes: [UTS_OPENID_EMAIL_SCOPE],
      audiences: [UTS_ACCOUNT_AUDIENCE],
    });
    expect(
      selectTokenScopes([UTS_OPENID_EMAIL_SCOPE], {
        scopes: null,
        resources: [UTS_ACCOUNT_AUDIENCE],
      })
    ).toEqual({
      outcome: 'ok',
      scopes: [UTS_OPENID_EMAIL_SCOPE],
      audiences: [UTS_ACCOUNT_AUDIENCE],
    });
  });

  it('keeps an OIDC scope beside another resource when the issuer audience is not named', () => {
    expect(
      selectTokenScopes([UTS_OPENID_EMAIL_SCOPE, KILO_GATEWAY_INFERENCE_SCOPE], {
        scopes: [UTS_OPENID_EMAIL_SCOPE, KILO_GATEWAY_INFERENCE_SCOPE],
        resources: [KILO_GATEWAY_AUDIENCE],
      })
    ).toEqual({
      outcome: 'ok',
      scopes: [UTS_OPENID_EMAIL_SCOPE, KILO_GATEWAY_INFERENCE_SCOPE],
      audiences: [UTS_ACCOUNT_AUDIENCE, KILO_GATEWAY_AUDIENCE],
    });
    expect(
      selectTokenScopes([UTS_OPENID_EMAIL_SCOPE], {
        scopes: [UTS_OPENID_EMAIL_SCOPE],
        resources: [KILO_GATEWAY_AUDIENCE],
      })
    ).toEqual({ outcome: 'invalid_target' });
  });

  it('pairs OIDC scopes with the issuer audience alongside other named resources', () => {
    expect(
      selectTokenScopes([UTS_OPENID_EMAIL_SCOPE, KILO_GATEWAY_INFERENCE_SCOPE], {
        scopes: [UTS_OPENID_EMAIL_SCOPE, KILO_GATEWAY_INFERENCE_SCOPE],
        resources: [UTS_ACCOUNT_AUDIENCE, KILO_GATEWAY_AUDIENCE],
      })
    ).toMatchObject({ outcome: 'ok' });
    expect(
      selectTokenScopes([UTS_OPENID_EMAIL_SCOPE, KILO_GATEWAY_INFERENCE_SCOPE], {
        scopes: [UTS_OPENID_EMAIL_SCOPE, KILO_GATEWAY_INFERENCE_SCOPE],
        resources: [UTS_ACCOUNT_AUDIENCE],
      })
    ).toEqual({ outcome: 'invalid_target' });
  });
});
