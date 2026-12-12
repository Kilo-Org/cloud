import {
  continuityContextFromEnv,
  createUtsImportContinuityReader,
} from './account-import-provider-registration';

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

it('does not approve a provider outside production or without approval', () => {
  for (const env of [
    production,
    { ...production, VERCEL_ENV: 'preview', UTS_ACCOUNT_IMPORT_PROVIDERS: 'openai' },
    { ...production, VERCEL: undefined, UTS_ACCOUNT_IMPORT_PROVIDERS: 'openai' },
  ]) {
    const context = continuityContextFromEnv({ ...env, OPENAI_CLIENT_ID: 'legacy' }, issuers);
    expect(context.approvedProviders.size).toBe(0);
  }
});

it('reads the legacy registration but ignores all old Web copies of UTS registration settings', () => {
  const context = continuityContextFromEnv(
    {
      ...production,
      UTS_ACCOUNT_IMPORT_PROVIDERS: 'openai,apple,claude,anaconda,gitlab,linkedin',
      OPENAI_CLIENT_ID: 'openai-web',
      UTS_ACCOUNT_IMPORT_OPENAI_CLIENT_ID: 'ignored-copy',
      APPLE_CLIENT_ID: 'apple-web',
      APPLE_TEAM_ID: 'legacy-team',
      UTS_ACCOUNT_IMPORT_APPLE_TEAM_ID: 'ignored-team',
      CLAUDE_SIGN_IN_CLIENT_ID: 'claude-web',
      ANACONDA_CLIENT_ID: 'anaconda-web',
      GITLAB_CLIENT_ID: 'gitlab-web',
      LINKEDIN_CLIENT_ID: 'linkedin-web',
    },
    issuers
  );
  expect(context.registrations).toEqual({
    openai: { issuer: issuers.openai, clientId: 'openai-web', teamId: null },
    apple: { issuer: 'https://appleid.apple.com', clientId: 'apple-web', teamId: 'legacy-team' },
    claude: { issuer: issuers.claude, clientId: 'claude-web', teamId: null },
    anaconda: {
      issuer: 'https://auth.anaconda.com/api/auth',
      clientId: 'anaconda-web',
      teamId: null,
    },
    gitlab: { issuer: 'https://gitlab.com', clientId: 'gitlab-web', teamId: null },
    linkedin: { issuer: 'https://www.linkedin.com/oauth', clientId: 'linkedin-web', teamId: null },
  });
});

it('lazily shares exactly one readback per invocation and forwards its deadline', async () => {
  const temporary = { status: 'unavailable', retryAfterMs: 2000 } as const;
  const healthy = { status: 'read', registrations: {} } as const;
  const read = jest.fn().mockResolvedValueOnce(temporary).mockResolvedValueOnce(healthy);
  const deadline = new AbortController().signal;
  const once = createUtsImportContinuityReader(deadline, read);
  expect(read).not.toHaveBeenCalled();
  expect(await Promise.all([once(), once()])).toEqual([temporary, temporary]);
  expect(read).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledWith(deadline);
  expect(await createUtsImportContinuityReader(undefined, read)()).toEqual(healthy);
});
