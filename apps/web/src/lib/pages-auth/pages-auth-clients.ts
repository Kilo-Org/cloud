import 'server-only';
import { PAGES_DEPLOYMENTS } from '@kilocode/sts-contracts';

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
const PAGES_AUTH_DEPLOYMENTS: ReadonlyMap<string, PagesAuthDeployment> = new Map(
  Object.values(PAGES_DEPLOYMENTS).map(deployment => {
    const entry: PagesAuthDeployment = {
      audience: deployment.audience,
      baseUrl: deployment.origin,
      workload: deployment.workload,
      utsScope: deployment.utsScope,
    };
    return [deployment.audience, entry] as const;
  })
);

/** The deployment `audience` names, or null. */
export function pagesAuthDeployment(audience: string): PagesAuthDeployment | null {
  return PAGES_AUTH_DEPLOYMENTS.get(audience) ?? null;
}

/** Whether `audience` names a Pages deployment people may sign in to. */
export function isPagesAuthAudience(audience: string): boolean {
  return pagesAuthDeployment(audience) !== null;
}

/**
 * The parameter-free callback address on the Pages deployment `audience` names
 * that receives the `form_post` handoff (`code` and `state` in the POST body),
 * or null when `audience` is not a live deployment.
 */
export function pagesAuthCallbackAction(audience: string): string | null {
  const deployment = pagesAuthDeployment(audience);
  if (!deployment) return null;
  return new URL(PAGES_AUTH_CALLBACK_PATH, deployment.baseUrl).toString();
}
