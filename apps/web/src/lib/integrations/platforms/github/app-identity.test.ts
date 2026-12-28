import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getGitHubAppBotUserId,
  getStandardGitHubAppBotUserIdForEnv,
  GitHubAppIdentityError,
  loadVerifiedGitHubAppIdentities,
  type GitHubAppIdentityFailure,
} from './app-identity';

const originalStandardAppId = process.env.GITHUB_APP_ID;
const originalLiteAppId = process.env.GITHUB_LITE_APP_ID;
const originalStandardBotUserId = process.env.GITHUB_APP_BOT_USER_ID;
const originalLiteBotUserId = process.env.GITHUB_LITE_APP_BOT_USER_ID;
const originalNodeEnv = process.env.NODE_ENV;

type EnvKey =
  | 'GITHUB_APP_ID'
  | 'GITHUB_LITE_APP_ID'
  | 'GITHUB_APP_BOT_USER_ID'
  | 'GITHUB_LITE_APP_BOT_USER_ID';

function restore(name: EnvKey, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function setNodeEnv(value: string | undefined): void {
  const env = process.env as Record<string, string | undefined>;
  if (value === undefined) delete env.NODE_ENV;
  else env.NODE_ENV = value;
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
  restore('GITHUB_APP_BOT_USER_ID', originalStandardBotUserId);
  restore('GITHUB_LITE_APP_BOT_USER_ID', originalLiteBotUserId);
  setNodeEnv(originalNodeEnv);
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

  it('allows numeric GITHUB_APP_BOT_USER_ID for a personal dev app in development only', () => {
    process.env.GITHUB_APP_ID = '9999999';
    process.env.GITHUB_APP_BOT_USER_ID = '123456789';

    setNodeEnv('production');
    expect(failureReason(() => getGitHubAppBotUserId('standard'))).toBe('app_id_unknown');

    setNodeEnv('test');
    expect(failureReason(() => getGitHubAppBotUserId('standard'))).toBe('app_id_unknown');

    setNodeEnv('development');
    expect(getGitHubAppBotUserId('standard')).toBe('123456789');
  });

  it('allows numeric GITHUB_LITE_APP_BOT_USER_ID for a personal lite dev app in development', () => {
    setNodeEnv('development');
    process.env.GITHUB_LITE_APP_ID = '8888888';
    process.env.GITHUB_LITE_APP_BOT_USER_ID = '987654321';

    expect(getGitHubAppBotUserId('lite')).toBe('987654321');
  });

  it('rejects non-numeric bot user ids and cross-type app ids even in development', () => {
    setNodeEnv('development');
    process.env.GITHUB_APP_ID = '9999999';
    process.env.GITHUB_APP_BOT_USER_ID = 'my-dev-app[bot]';
    expect(failureReason(() => getGitHubAppBotUserId('standard'))).toBe('app_id_unknown');

    process.env.GITHUB_APP_ID = '2745442';
    process.env.GITHUB_APP_BOT_USER_ID = '123456789';
    expect(failureReason(() => getGitHubAppBotUserId('standard'))).toBe('app_id_unknown');
  });
});

describe('getStandardGitHubAppBotUserIdForEnv', () => {
  it('returns the canonical standard production bot user id outside development', () => {
    for (const env of ['production', 'test']) {
      setNodeEnv(env);
      process.env.GITHUB_APP_BOT_USER_ID = '123456789';
      expect(getStandardGitHubAppBotUserIdForEnv()).toBe('240665456');
    }
  });

  it('returns the canonical standard development bot user id in development', () => {
    setNodeEnv('development');
    delete process.env.GITHUB_APP_BOT_USER_ID;
    expect(getStandardGitHubAppBotUserIdForEnv()).toBe('367816113');
  });

  it('honors a valid numeric GITHUB_APP_BOT_USER_ID override in development only', () => {
    setNodeEnv('development');
    process.env.GITHUB_APP_BOT_USER_ID = '123456789';
    expect(getStandardGitHubAppBotUserIdForEnv()).toBe('123456789');

    process.env.GITHUB_APP_BOT_USER_ID = 'dev-app[bot]';
    expect(getStandardGitHubAppBotUserIdForEnv()).toBe('367816113');
  });
});

describe('loadVerifiedGitHubAppIdentities', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function copyManifest(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'github-app-identity-'));
    tempDirs.push(root);
    const manifestDir = path.join(root, 'env');
    fs.cpSync(path.join(process.cwd(), '..', '..', 'config', 'env'), manifestDir, {
      recursive: true,
    });
    return manifestDir;
  }

  function replaceInManifest(
    manifestDir: string,
    file: string,
    search: string,
    replacement: string
  ): void {
    const filePath = path.join(manifestDir, file);
    const text = fs.readFileSync(filePath, 'utf8');
    expect(text).toContain(search);
    fs.writeFileSync(filePath, text.replace(search, replacement));
  }

  it('derives all verified pairs synchronously from config/env', () => {
    const identities = loadVerifiedGitHubAppIdentities();
    expect(identities.standard.production).toEqual({
      appId: '2193792',
      botUserId: '240665456',
    });
    expect(identities.standard.development).toEqual({
      appId: '6166630',
      botUserId: '367816113',
    });
    expect(identities.lite.production).toEqual({
      appId: '2745442',
      botUserId: '257753004',
    });
    expect(identities.verifiedBotUserIds.standard['2193792']).toBe('240665456');
    expect(identities.verifiedBotUserIds.standard['6166630']).toBe('367816113');
    expect(identities.verifiedBotUserIds.lite['2745442']).toBe('257753004');
  });

  it('fails closed when a required target binding is missing', () => {
    const manifestDir = copyManifest();
    replaceInManifest(
      manifestDir,
      'vercel.yaml',
      `      - target: worker:cloud-agent-next-dev
        only: [dev]
  GITHUB_CLIENT_ID:`,
      `  GITHUB_CLIENT_ID:`
    );

    expect(() => loadVerifiedGitHubAppIdentities(manifestDir)).toThrow(
      /standard development GitHub App ID on worker:cloud-agent-next-dev/
    );
  });

  it('fails closed for non-numeric and colliding app IDs', () => {
    const nonNumericDir = copyManifest();
    replaceInManifest(
      nonNumericDir,
      'vercel.yaml',
      `    dev: '6166630'
    production: '2193792'`,
      `    dev: '6166630'
    production: 'not-a-number'`
    );
    expect(() => loadVerifiedGitHubAppIdentities(nonNumericDir)).toThrow(/must be a numeric/);

    const collisionDir = copyManifest();
    replaceInManifest(
      collisionDir,
      'vercel.yaml',
      `  GITHUB_LITE_APP_ID:
    description: Lite GitHub App ID shared by the web app and git-token-service.
    production: '2745442'`,
      `  GITHUB_LITE_APP_ID:
    description: Lite GitHub App ID shared by the web app and git-token-service.
    production: '2193792'`
    );
    expect(() => loadVerifiedGitHubAppIdentities(collisionDir)).toThrow(
      /collides between standard and lite/
    );
  });

  it('fails closed when an identity diverges across Vercel and Worker targets', () => {
    const manifestDir = copyManifest();
    replaceInManifest(
      manifestDir,
      'workers.yaml',
      `  GITHUB_APP_BOT_USER_ID:
    description: Standard GitHub App bot user ID shared by the web app and production Workers.
    production: '240665456'
    targets:
      - vercel:kilocode-app
      - worker:cloud-agent-next
      - worker:git-token-service`,
      `  GITHUB_APP_BOT_USER_ID:
    description: Standard GitHub App bot user ID shared by the web app and production Workers.
    production: '240665456'
    targets:
      - vercel:kilocode-app
      - worker:git-token-service
  GITHUB_APP_BOT_USER_ID_DIVERGENT:
    description: Divergent Worker bot user ID.
    production: '240665457'
    targets:
      - target: worker:cloud-agent-next
        as: GITHUB_APP_BOT_USER_ID`
    );

    expect(() => loadVerifiedGitHubAppIdentities(manifestDir)).toThrow(/diverges across/);
  });
});
