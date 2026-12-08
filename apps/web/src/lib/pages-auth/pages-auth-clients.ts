import 'server-only';
import { PAGES_DEV_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { pagesAuthAcceptMode } from './pages-auth-accept';

/**
 * Where a Pages deployment receives the browser back, on its own site. The
 * path is fixed here, so a sign-in can never be sent anywhere else on a Pages
 * deployment, and Pages keeps the page a person was going to on its own side.
 */
export const PAGES_AUTH_CALLBACK_PATH = '/api/auth/kilo/callback';

type PagesAuthDeployment = {
  /**
   * Names the deployment on the wire: in the sign-in link, the exchange body, and
   * the `aud` of tokens minted for it.
   */
  audience: string;
  /** Where the deployment is served; never accepted from a caller. */
  baseUrl: string;
};

/**
 * The Pages deployment that may sign people in with their Kilo session. It is
 * live while this receiver admits a credential: the scoped STS token the
 * deployment mints for itself.
 */
const PAGES_DEV_DEPLOYMENT: PagesAuthDeployment = {
  audience: PAGES_DEV_AUDIENCE,
  baseUrl: 'https://pages-dev.kiloapps.io',
};

/** The deployment `audience` names, or null. */
export function pagesAuthDeployment(audience: string): PagesAuthDeployment | null {
  return audience === PAGES_DEV_DEPLOYMENT.audience ? PAGES_DEV_DEPLOYMENT : null;
}

/** Whether `audience` names a Pages deployment people may sign in to. */
export function isPagesAuthAudience(audience: string): boolean {
  return pagesAuthDeployment(audience) !== null && pagesAuthAcceptMode() !== null;
}

/**
 * The address on the Pages deployment `audience` names that finishes a sign-in,
 * or null when `audience` is not a live deployment.
 */
export function pagesAuthCallbackUrl(
  audience: string,
  params: { code: string; state: string }
): string | null {
  const deployment = pagesAuthDeployment(audience);
  if (!deployment || pagesAuthAcceptMode() === null) return null;
  const url = new URL(PAGES_AUTH_CALLBACK_PATH, deployment.baseUrl);
  url.search = new URLSearchParams(params).toString();
  return url.toString();
}
