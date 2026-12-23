import 'server-only';
import { APP_URL } from '@kilocode/web-shared/lib/constants';

const GITHUB_CALLBACK_PATH = '/api/integrations/github/callback';
// In production the redirect_uri must exactly match the URL registered with
// the GitHub OAuth app (app.kilocode.ai), regardless of which host the user
// hit. APP_URL points to app.kilo.ai in production, so we override it here.
// In development we keep using APP_URL so localhost works.
const GITHUB_CALLBACK_BASE_URL =
  process.env.NODE_ENV === 'production' ? 'https://app.kilocode.ai' : APP_URL;

/**
 * The redirect URI sent in the bot-link authorization request. RFC 6749
 * section 4.1.3 requires the token request to repeat the identical value.
 */
export function getGitHubBotLinkRedirectUri(): string {
  return new URL(GITHUB_CALLBACK_PATH, GITHUB_CALLBACK_BASE_URL).toString();
}
