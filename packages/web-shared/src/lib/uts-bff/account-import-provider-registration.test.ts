import {
  continuityContextFromEnv,
  loadImportContinuity,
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

it('does not ask UTS for readback when approval is absent or the deployment is not production', async () => {
  const read = jest.fn();
  for (const env of [
    production,
    { ...production, VERCEL_ENV: 'preview', UTS_ACCOUNT_IMPORT_PROVIDERS: 'openai' },
    { ...production, VERCEL: undefined, UTS_ACCOUNT_IMPORT_PROVIDERS: 'openai' },
  ]) {
    const context = continuityContextFromEnv({ ...env, OPENAI_CLIENT_ID: 'legacy' }, issuers);
    expect(context.approvedProviders.size).toBe(0);
    expect(await loadImportContinuity(context, read)).toBe(context);
  }
  expect(read).not.toHaveBeenCalled();
});

it('reads the legacy registration but ignores all old Web copies of UTS registration settings', async () => {
  const context = continuityContextFromEnv(
    {
      ...production,
      UTS_ACCOUNT_IMPORT_PROVIDERS: 'openai,apple,claude,anaconda,gitlab',
      OPENAI_CLIENT_ID: 'openai-web',
      UTS_ACCOUNT_IMPORT_OPENAI_CLIENT_ID: 'ignored-copy',
      APPLE_CLIENT_ID: 'apple-web',
      APPLE_TEAM_ID: 'legacy-team',
      UTS_ACCOUNT_IMPORT_APPLE_TEAM_ID: 'ignored-team',
      CLAUDE_SIGN_IN_CLIENT_ID: 'claude-web',
      ANACONDA_CLIENT_ID: 'anaconda-web',
      GITLAB_CLIENT_ID: 'gitlab-web',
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
  });
  const reply = { openai: { status: 'mismatch' as const } };
  const read = jest.fn().mockResolvedValueOnce(reply).mockResolvedValueOnce(null);
  expect((await loadImportContinuity(context, read)).uts).toBe(reply);
  expect((await loadImportContinuity(context, read)).uts).toBeNull();
});
