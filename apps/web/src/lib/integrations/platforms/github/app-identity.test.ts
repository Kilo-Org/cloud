import {
  getGitHubAppBotUserId,
  GitHubAppIdentityError,
  type GitHubAppIdentityFailure,
} from './app-identity';

const originalStandardAppId = process.env.GITHUB_APP_ID;
const originalLiteAppId = process.env.GITHUB_LITE_APP_ID;

function restore(name: 'GITHUB_APP_ID' | 'GITHUB_LITE_APP_ID', value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function failureReason(run: () => unknown): GitHubAppIdentityFailure | null {
  try {
    run();
    return null;
  } catch (error) {
    if (error instanceof GitHubAppIdentityError) return error.reason;
    throw error;
  }
}

afterEach(() => {
  restore('GITHUB_APP_ID', originalStandardAppId);
  restore('GITHUB_LITE_APP_ID', originalLiteAppId);
});

describe('getGitHubAppBotUserId', () => {
  it.each([
    ['standard production app', '2193792', '240665456'],
    ['standard development app', '6166630', '367816113'],
  ])('returns the verified bot user id for the %s', (_label, appId, botUserId) => {
    process.env.GITHUB_APP_ID = appId;
    expect(getGitHubAppBotUserId('standard')).toBe(botUserId);
  });

  it('returns the verified bot user id for the lite production app', () => {
    process.env.GITHUB_LITE_APP_ID = '2745442';
    expect(getGitHubAppBotUserId('lite')).toBe('257753004');
  });

  it('fails closed for an app id that is not a verified pair', () => {
    process.env.GITHUB_APP_ID = '9999999';
    expect(failureReason(() => getGitHubAppBotUserId('standard'))).toBe('app_id_unknown');
  });

  it('fails closed for the retired kiloconnect-development app id', () => {
    process.env.GITHUB_APP_ID = '2245043';
    expect(failureReason(() => getGitHubAppBotUserId('standard'))).toBe('app_id_unknown');
  });

  it('fails closed when an app id belongs to the other app type', () => {
    process.env.GITHUB_APP_ID = '2745442';
    expect(failureReason(() => getGitHubAppBotUserId('standard'))).toBe('app_id_unknown');

    process.env.GITHUB_LITE_APP_ID = '2193792';
    expect(failureReason(() => getGitHubAppBotUserId('lite'))).toBe('app_id_unknown');
  });

  it('fails closed when the configured app id is missing or malformed', () => {
    delete process.env.GITHUB_APP_ID;
    expect(failureReason(() => getGitHubAppBotUserId('standard'))).toBe('app_id_missing');

    process.env.GITHUB_APP_ID = 'not-a-number';
    expect(failureReason(() => getGitHubAppBotUserId('standard'))).toBe('app_id_invalid');
  });

  it('never accepts a login as identity', () => {
    // The production app was renamed: `kiloconnect[bot]` now names a different
    // bot user (280893899), so only the numeric app id pair may select a bot.
    process.env.GITHUB_APP_ID = '2193792';
    expect(getGitHubAppBotUserId('standard')).toBe('240665456');
    expect(getGitHubAppBotUserId('standard')).not.toBe('280893899');
  });
});
