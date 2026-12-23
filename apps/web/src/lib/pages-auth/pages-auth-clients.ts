import 'server-only';
import { PAGES_DEV_TOOLS_USE_SCOPE, PAGES_TOOLS_USE_SCOPE } from '@kilocode/uts-contracts';
import {
  PAGES_AUDIENCE,
  PAGES_DEV_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';

/**
 * Where a Pages deployment receives the browser back, on its own site. The
 * path is fixed here, so a sign-in can never be sent anywhere else on a Pages
 * deployment, and Pages keeps the page a person was going to on its own side.
 */
export const PAGES_AUTH_CALLBACK_PATH = '/api/auth/kilo/callback';

export type PagesAuthDeployment = {
  /**
   * Names the deployment on the wire: in the sign-in link, the exchange body, and
   * the `aud` of tokens minted for it.
   */
  audience: string;
  /** Where the deployment is served; never accepted from a caller. */
  baseUrl: string;
  /** The STS workload identity that authenticates this deployment's server calls. */
  workload: string;
  /** The UTS scope accepted by this deployment's token exchange. */
  utsScope: string;
};

/**
 * The Pages deployments that may sign people in with their Kilo session. Each
 * deployment is bound to its own STS workload identity and UTS scope.
 */
const PAGES_DEPLOYMENTS: ReadonlyMap<string, PagesAuthDeployment> = new Map([
  [
    PAGES_AUDIENCE,
    {
      audience: PAGES_AUDIENCE,
      baseUrl: 'https://pages.kiloapps.io',
      workload: 'pages',
      utsScope: PAGES_TOOLS_USE_SCOPE,
    },
  ],
  [
    PAGES_DEV_AUDIENCE,
    {
      audience: PAGES_DEV_AUDIENCE,
      baseUrl: 'https://pages-dev.kiloapps.io',
      workload: 'pages-dev',
      utsScope: PAGES_DEV_TOOLS_USE_SCOPE,
    },
  ],
]);

/** The deployment `audience` names, or null. */
export function pagesAuthDeployment(audience: string): PagesAuthDeployment | null {
  return PAGES_DEPLOYMENTS.get(audience) ?? null;
}

/** Whether `audience` names a Pages deployment people may sign in to. */
export function isPagesAuthAudience(audience: string): boolean {
  return pagesAuthDeployment(audience) !== null;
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
  if (!deployment) return null;
  const url = new URL(PAGES_AUTH_CALLBACK_PATH, deployment.baseUrl);
  url.search = new URLSearchParams(params).toString();
  return url.toString();
}
