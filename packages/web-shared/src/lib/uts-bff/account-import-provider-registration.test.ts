import { continuityContextFromEnv } from './account-import-provider-registration';

const issuers = {
  openai: 'https://auth.openai.com',
  claude: 'https://identity.anthropic.com/users',
};

const production = {
  NODE_ENV: 'production',
  VERCEL: '1',
  VERCEL_ENV: 'production',
  VERCEL_TARGET_ENV: 'production',
};

it('defaults to no approved providers and no registrations', () => {
  const context = continuityContextFromEnv({}, issuers);
  expect([...context.approvedProviders]).toEqual([]);
  expect(context.registrations).toEqual({});
  expect(context.workosAuthority).toBeUndefined();
});

it('keeps each provider off until its own client registration and approval are present', () => {
  const context = continuityContextFromEnv(
    {
      ...production,
      OPENAI_CLIENT_ID: 'oaiapp_fixture',
      UTS_ACCOUNT_IMPORT_OPENAI_CLIENT_ID: 'oaiapp_fixture',
      CLAUDE_SIGN_IN_CLIENT_ID: 'claude-fixture',
      UTS_ACCOUNT_IMPORT_CLAUDE_CLIENT_ID: 'claude-fixture',
      ANACONDA_CLIENT_ID: 'anaconda-fixture',
      UTS_ACCOUNT_IMPORT_ANACONDA_CLIENT_ID: 'anaconda-fixture',
      UTS_ACCOUNT_IMPORT_PROVIDERS: 'openai, claude, anaconda',
    },
    issuers
  );
  expect([...context.approvedProviders]).toEqual(['openai', 'claude', 'anaconda']);
  expect(context.registrations.openai).toEqual({
    issuer: 'https://auth.openai.com',
    clientId: 'oaiapp_fixture',
    utsClientId: 'oaiapp_fixture',
  });
  expect(context.registrations.anaconda).toEqual({
    issuer: 'https://auth.anaconda.com/api/auth',
    clientId: 'anaconda-fixture',
    utsClientId: 'anaconda-fixture',
  });
  expect(context.registrations.claude?.clientId).toBe('claude-fixture');
});

it('keeps a registration absent until the attested UTS binding is configured', () => {
  const context = continuityContextFromEnv(
    {
      ...production,
      OPENAI_CLIENT_ID: 'oaiapp_fixture',
      UTS_ACCOUNT_IMPORT_PROVIDERS: 'openai',
    },
    issuers
  );
  expect(context.registrations.openai).toBeUndefined();
});

it('keeps both sides so a rotated registration is an explicit mismatch', () => {
  const context = continuityContextFromEnv(
    {
      ...production,
      OPENAI_CLIENT_ID: 'oaiapp_fixture',
      UTS_ACCOUNT_IMPORT_OPENAI_CLIENT_ID: 'oaiapp_uts_other',
    },
    issuers
  );
  expect(context.registrations.openai).toEqual({
    issuer: 'https://auth.openai.com',
    clientId: 'oaiapp_fixture',
    utsClientId: 'oaiapp_uts_other',
  });
});

it('requires both the Apple Services ID and developer team on each side', () => {
  expect(
    continuityContextFromEnv({ APPLE_CLIENT_ID: 'services-fixture' }, issuers).registrations.apple
  ).toBeUndefined();
  expect(
    continuityContextFromEnv({ APPLE_TEAM_ID: 'TEAMFIXTURE' }, issuers).registrations.apple
  ).toBeUndefined();
  expect(
    continuityContextFromEnv(
      {
        APPLE_CLIENT_ID: 'services-fixture',
        APPLE_TEAM_ID: 'TEAMFIXTURE',
      },
      issuers
    ).registrations.apple
  ).toBeUndefined();
  expect(
    continuityContextFromEnv(
      {
        APPLE_CLIENT_ID: ' services-fixture ',
        APPLE_TEAM_ID: ' TEAMFIXTURE ',
        UTS_ACCOUNT_IMPORT_APPLE_CLIENT_ID: 'services-fixture',
        UTS_ACCOUNT_IMPORT_APPLE_TEAM_ID: 'TEAMFIXTURE',
      },
      issuers
    ).registrations.apple
  ).toEqual({
    issuer: 'https://appleid.apple.com',
    clientId: 'services-fixture',
    utsClientId: 'services-fixture',
    teamId: 'TEAMFIXTURE',
    utsTeamId: 'TEAMFIXTURE',
  });
});

it('treats an empty client id as absent', () => {
  const context = continuityContextFromEnv(
    {
      ...production,
      OPENAI_CLIENT_ID: '   ',
      CLAUDE_SIGN_IN_CLIENT_ID: '',
      UTS_ACCOUNT_IMPORT_PROVIDERS: 'openai',
    },
    issuers
  );
  expect(context.registrations.openai).toBeUndefined();
  expect(context.registrations.claude).toBeUndefined();
  expect([...context.approvedProviders]).toEqual(['openai']);
});

it('ignores approval outside the production import lane', () => {
  const context = continuityContextFromEnv(
    { ...production, VERCEL_ENV: 'preview', UTS_ACCOUNT_IMPORT_PROVIDERS: 'openai' },
    issuers
  );
  expect([...context.approvedProviders]).toEqual([]);
});

it('rejects an unknown approval name instead of silently ignoring it', () => {
  expect(() =>
    continuityContextFromEnv(
      { ...production, UTS_ACCOUNT_IMPORT_PROVIDERS: 'openai,anthropic' },
      issuers
    )
  ).toThrow('unknown UTS account import provider: anthropic');
});
