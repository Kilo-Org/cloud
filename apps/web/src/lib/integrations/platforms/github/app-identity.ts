/**
 * Verified GitHub App id to bot user id pairs for the thread resolver.
 *
 * An app-written review comment carries the app's bot user as `user.id`, and
 * GitHub's review-comment payload exposes no app id. The previous lookup read
 * `GET /app` with an App JWT to learn the app slug, then looked up the public
 * bot user; the App owner's IP allow list refuses `GET /app` from the web
 * deployment, so no GitHub opt-in could build a binding.
 *
 * These pairs are tracked instead of resolved at runtime. Each app id is a
 * value configured for `GITHUB_APP_ID` or `GITHUB_LITE_APP_ID`; each bot user
 * id is the same app's public, immutable bot account. Verified against
 * GitHub's public app and user metadata on 2026-12-07:
 *
 * - app 2193792 `kilo-code-bot` -> user 240665456 `kilo-code-bot[bot]`
 * - app 2245043 `kiloconnect-development` -> user 242397087 `kiloconnect-development[bot]`
 * - app 2745442 `kiloconnect-lite` -> user 257753004 `kiloconnect-lite[bot]`
 *
 * The production pairs are also tracked in
 * services/git-token-service/wrangler.jsonc; the development pair matches the
 * dev vars there and in services/cloud-agent-next. A login is never identity:
 * the old `kiloconnect[bot]` login now names a different bot user than the
 * production app's.
 *
 * A missing, malformed, or unlisted app id fails closed. The caller leaves the
 * thread unresolved and never falls back to a login.
 */
import { getGitHubAppId, type GitHubAppType } from './app-selector';

export type GitHubAppIdentityFailure = 'app_id_missing' | 'app_id_invalid' | 'app_id_unknown';

export class GitHubAppIdentityError extends Error {
  readonly reason: GitHubAppIdentityFailure;

  constructor(reason: GitHubAppIdentityFailure) {
    super(`GitHub App identity is not verified (${reason})`);
    this.name = 'GitHubAppIdentityError';
    this.reason = reason;
  }
}

const VERIFIED_GITHUB_APP_BOT_USER_IDS: Readonly<
  Record<GitHubAppType, Readonly<Record<string, string>>>
> = {
  standard: {
    '2193792': '240665456',
    '2245043': '242397087',
  },
  lite: {
    '2745442': '257753004',
  },
};

/**
 * The immutable bot user id this deployment's app writes review comments as.
 * Throws `GitHubAppIdentityError` when the configured app id is not a verified
 * pair for this app type.
 */
export function getGitHubAppBotUserId(appType: GitHubAppType = 'standard'): string {
  const appId = getGitHubAppId(appType).trim();
  if (appId === '') throw new GitHubAppIdentityError('app_id_missing');
  if (!/^\d+$/.test(appId)) throw new GitHubAppIdentityError('app_id_invalid');
  const botUserId = VERIFIED_GITHUB_APP_BOT_USER_IDS[appType][appId];
  if (!botUserId) throw new GitHubAppIdentityError('app_id_unknown');
  return botUserId;
}
