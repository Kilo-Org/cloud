import 'server-only';
import crypto from 'node:crypto';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { PAGES_DEV_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { pagesAuthAcceptance } from './pages-auth-accept';

/**
 * Where a Pages deployment receives the browser back, on its own site. The
 * path is fixed here, so a sign-in can never be sent anywhere else on a Pages
 * deployment, and Pages keeps the page a person was going to on its own side.
 */
export const PAGES_AUTH_CALLBACK_PATH = '/api/auth/kilo/callback';

/** Shortest secret a deployment may be configured with. */
const MIN_SECRET_LENGTH = 32;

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
 * live while either credential family is admitted: the shared secret
 * (`PAGES_DEV_AUTH_SECRET`) or an STS token the deployment mints for itself.
 */
const PAGES_DEV_DEPLOYMENT: PagesAuthDeployment = {
  audience: PAGES_DEV_AUDIENCE,
  baseUrl: 'https://pages-dev.kiloapps.io',
};

/** The deployment `audience` names, or null. Available with either credential. */
export function pagesAuthDeployment(audience: string): PagesAuthDeployment | null {
  return audience === PAGES_DEV_DEPLOYMENT.audience ? PAGES_DEV_DEPLOYMENT : null;
}

/**
 * The configured shared secret, or '' when the acceptance mode has no legacy
 * arm or the reader cannot serve it. Never read in `sts-only`.
 *
 * An enrolled but missing secret (`SecretUnavailableError`, matched by name so
 * the secrets client stays out of the environment-only import graph) is an
 * unavailable legacy arm, not a request failure: the caller then falls through
 * to STS, or refuses as it would for a wrong secret.
 */
export async function pagesAuthLegacySecret(): Promise<string> {
  if (pagesAuthAcceptance()?.legacy !== true) return '';
  try {
    const secret = await readServerSecret('PAGES_DEV_AUTH_SECRET');
    return secret.length >= MIN_SECRET_LENGTH ? secret : '';
  } catch (error) {
    if (error instanceof Error && error.name === 'SecretUnavailableError') return '';
    throw error;
  }
}

/**
 * Whether one credential family is usable: STS while the mode admits it, otherwise the configured
 * shared secret.
 */
async function credentialsLive(): Promise<boolean> {
  const acceptance = pagesAuthAcceptance();
  if (acceptance === null) return false;
  return acceptance.sts || (await pagesAuthLegacySecret()) !== '';
}

/** Whether `audience` names a Pages deployment people may sign in to. */
export async function isPagesAuthAudience(audience: string): Promise<boolean> {
  return pagesAuthDeployment(audience) !== null && (await credentialsLive());
}

/**
 * Whether `secret` is the one configured for the Pages deployment `audience`
 * names. Both sides are hashed first, so the comparison is over equal lengths
 * and in constant time. '' when the acceptance mode reads no shared secret.
 */
export async function isPagesAuthClient(audience: string, secret: string | null): Promise<boolean> {
  const deployment = pagesAuthDeployment(audience);
  if (!deployment || !secret) return false;
  const configured = await pagesAuthLegacySecret();
  if (!configured) return false;
  return crypto.timingSafeEqual(
    crypto.createHash('sha256').update(secret).digest(),
    crypto.createHash('sha256').update(configured).digest()
  );
}

/**
 * The address on the Pages deployment `audience` names that finishes a sign-in,
 * or null when `audience` is not a live deployment.
 */
export async function pagesAuthCallbackUrl(
  audience: string,
  params: { code: string; state: string }
): Promise<string | null> {
  const deployment = pagesAuthDeployment(audience);
  if (!deployment || !(await credentialsLive())) return null;
  const url = new URL(PAGES_AUTH_CALLBACK_PATH, deployment.baseUrl);
  url.search = new URLSearchParams(params).toString();
  return url.toString();
}
