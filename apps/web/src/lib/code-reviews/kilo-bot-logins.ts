/**
 * Canonical identities for Kilo's GitHub review bot.
 *
 * A GitHub App's bot account is always named `<app-slug>[bot]` and carries
 * `type: 'Bot'` in REST payloads. `normalizeGitHubLogin` folds the suffix away
 * so callers that only have a login (webhook payloads) and callers that also
 * have the account type (REST comment authors) agree on identity.
 *
 * Slugs come from the GitHub App configuration (`GITHUB_APP_SLUG` and
 * `GITHUB_LITE_APP_SLUG` in services/git-token-service and
 * services/cloud-agent-next). The numeric ids are the same apps' bot user ids
 * (`GITHUB_APP_BOT_USER_ID`, `GITHUB_LITE_APP_BOT_USER_ID`); they survive an
 * app rename, which changes the slug.
 */
export const KILO_GITHUB_BOT_SLUGS: Record<string, true> = {
  kiloconnect: true,
  'kiloconnect-lite': true,
  'kilo-code': true,
  'kilo-code-bot': true,
  'kilo-code-review-bot': true,
  kilocode: true,
};

export const KILO_GITHUB_BOT_USER_IDS: Record<string, true> = {
  '240665456': true, // kilo-code-bot[bot]
  '257753004': true, // kiloconnect-lite[bot]
};

const DEV_GITHUB_BOT_SLUG = 'kilo-code-local-dev';
const DEV_GITHUB_BOT_USER_ID = '367816113';

export function normalizeGitHubLogin(login: string): string {
  return login
    .trim()
    .toLowerCase()
    .replace(/\[bot\]$/, '');
}

export function isKiloGitHubBotLogin(login: string | undefined): boolean {
  if (login === undefined) return false;
  const normalized = normalizeGitHubLogin(login);
  if (KILO_GITHUB_BOT_SLUGS[normalized] === true) return true;
  return process.env.NODE_ENV === 'development' && normalized === DEV_GITHUB_BOT_SLUG;
}

/** Exact identity: a GitHub App bot account belonging to Kilo. */
export function isKiloReviewBotAuthor(author: {
  login: string;
  type: string;
  id?: number | null;
}): boolean {
  if (author.type !== 'Bot') return false;
  if (isKiloGitHubBotLogin(author.login)) return true;
  if (author.id == null) return false;
  const id = String(author.id);
  if (KILO_GITHUB_BOT_USER_IDS[id] === true) return true;
  return process.env.NODE_ENV === 'development' && id === DEV_GITHUB_BOT_USER_ID;
}
