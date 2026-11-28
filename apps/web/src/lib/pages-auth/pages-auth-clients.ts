import 'server-only';
import crypto from 'node:crypto';
import { readOptionalServerSecret } from '@kilocode/web-shared/lib/server-secret';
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
  /** The secret the deployment presents at the exchange. */
  secretName: 'PAGES_AUTH_SECRET' | 'PAGES_DEV_AUTH_SECRET';
};

type PagesAuthClient = Omit<PagesAuthDeployment, 'secretName'> & {
  /** What the deployment presents at the exchange, read for this request. */
  secret: string;
};

/**
 * The Pages deployments that may sign people in with their Kilo session. A
 * deployment is live only while its secret is configured: without one, its
 * audience is refused at both the sign-in page and the exchange.
 */
const PAGES_AUTH_DEPLOYMENTS: readonly PagesAuthDeployment[] = [
  {
    audience: PAGES_AUDIENCE,
    baseUrl: 'https://pages.kiloapps.io',
    secretName: 'PAGES_AUTH_SECRET',
  },
  {
    audience: PAGES_DEV_AUDIENCE,
    baseUrl: 'https://pages-dev.kiloapps.io',
    secretName: 'PAGES_DEV_AUTH_SECRET',
  },
];

/** Reads only the named deployment's secret; an unknown audience reads nothing. */
async function findPagesAuthClient(audience: string): Promise<PagesAuthClient | null> {
  const deployment = PAGES_AUTH_DEPLOYMENTS.find(candidate => candidate.audience === audience);
  if (!deployment) return null;
  // An unset secret means the deployment is not live.
  const secret = await readOptionalServerSecret(deployment.secretName);
  if (secret.length < MIN_SECRET_LENGTH) return null;
  return { audience: deployment.audience, baseUrl: deployment.baseUrl, secret };
}

/** Whether `audience` names a Pages deployment that people may sign in to. */
export async function isPagesAuthAudience(audience: string): Promise<boolean> {
  return (await findPagesAuthClient(audience)) !== null;
}

/**
 * Whether `secret` is the one configured for the Pages deployment `audience`
 * names. Both sides are hashed first, so the comparison is over equal lengths
 * and in constant time.
 */
export async function isPagesAuthClient(audience: string, secret: string | null): Promise<boolean> {
  const client = await findPagesAuthClient(audience);
  if (!client || !secret) return false;
  const digest = (value: string) => crypto.createHash('sha256').update(value).digest();
  return crypto.timingSafeEqual(digest(secret), digest(client.secret));
}

/**
 * The address on the Pages deployment `audience` names that finishes a sign-in,
 * or null when `audience` is not a live deployment.
 */
export async function pagesAuthCallbackUrl(
  audience: string,
  params: { code: string; state: string }
): Promise<string | null> {
  const client = await findPagesAuthClient(audience);
  if (!client) return null;
  const url = new URL(PAGES_AUTH_CALLBACK_PATH, client.baseUrl);
  url.search = new URLSearchParams(params).toString();
  return url.toString();
}
