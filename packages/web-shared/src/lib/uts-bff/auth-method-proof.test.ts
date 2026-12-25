import { UTS_OAUTH_PROVIDERS, type UtsOAuthProvider } from '@kilocode/uts-contracts';
import { WEB_OAUTH_AND_WORKOS_PROVIDERS, WEB_OAUTH_PROVIDERS } from '../auth/constants';
import { utsAuthMethodProofSchema } from './auth-method-proof';

function proof(provider: string) {
  return {
    provider,
    providerAccountId: 'provider-account-fixture',
    subject: 'subject-fixture',
    issuer: 'https://issuer.example.test',
    clientId: 'client-fixture',
    verifiedEmail: provider === 'workos' ? null : 'fixture@example.test',
    ...(provider === 'google' ? { googleHostedDomain: 'example.test' } : {}),
    ...(provider === 'apple' ? { appleTeamId: 'team-fixture' } : {}),
    ...(provider === 'workos'
      ? {
          workosConnectionId: 'connection-fixture',
          workosOrganizationId: 'organization-fixture',
        }
      : {}),
    observedAt: '2026-01-01T00:00:00.000Z',
  };
}

test('Web provider lists derive from UTS_OAUTH_PROVIDERS', () => {
  expect(WEB_OAUTH_PROVIDERS).toEqual(
    UTS_OAUTH_PROVIDERS.map(provider => (provider === 'anthropic' ? 'claude' : provider))
  );
  expect(WEB_OAUTH_AND_WORKOS_PROVIDERS).toEqual([...WEB_OAUTH_PROVIDERS, 'workos']);
  expect(utsAuthMethodProofSchema.shape.provider.options).toEqual([
    ...WEB_OAUTH_AND_WORKOS_PROVIDERS,
  ]);
});

test('stored Web provider ids parse and the UTS-only anthropic id is rejected', () => {
  expect(utsAuthMethodProofSchema.safeParse(proof('claude')).success).toBe(true);
  expect(utsAuthMethodProofSchema.safeParse(proof('anthropic')).success).toBe(false);
  for (const provider of WEB_OAUTH_AND_WORKOS_PROVIDERS) {
    expect(utsAuthMethodProofSchema.safeParse(proof(provider)).success).toBe(true);
  }
});

test('adding a provider to UTS_OAUTH_PROVIDERS propagates to the proof schema', async () => {
  jest.resetModules();
  jest.doMock('@kilocode/uts-contracts', () => {
    const actual = jest.requireActual('@kilocode/uts-contracts') as {
      UTS_OAUTH_PROVIDERS: readonly UtsOAuthProvider[];
    };
    return { ...actual, UTS_OAUTH_PROVIDERS: [...actual.UTS_OAUTH_PROVIDERS, 'synthetic'] };
  });
  try {
    const constants = await import('../auth/constants');
    const schemaModule = await import('./auth-method-proof');
    expect(constants.WEB_OAUTH_AND_WORKOS_PROVIDERS).toContain('synthetic');
    expect(schemaModule.utsAuthMethodProofSchema.shape.provider.options).toContain('synthetic');
  } finally {
    jest.dontMock('@kilocode/uts-contracts');
    jest.resetModules();
  }
});
