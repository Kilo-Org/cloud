import 'server-only';
import {
  STS_WEB_PAGES_AUTH_EXCHANGE,
  STS_WEB_PAGES_AUTH_ORGANIZATION_MEMBERS_READ,
} from '@kilocode/sts-contracts';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import {
  internalMetadataUrl,
  verifyServiceToken,
  webStsDeployment,
  type ServiceGrant,
} from '@/lib/internal-api-auth';
import { pagesAuthAcceptMode } from './pages-auth-accept';
import { pagesAuthDeployment } from './pages-auth-clients';

export const PAGES_AUTH_EXCHANGE_GRANT = {
  scope: STS_WEB_PAGES_AUTH_EXCHANGE.scope,
  workload: 'pages-dev',
  caller: 'pages',
} as const satisfies ServiceGrant;

export const PAGES_AUTH_MEMBERS_GRANT = {
  scope: STS_WEB_PAGES_AUTH_ORGANIZATION_MEMBERS_READ.scope,
  workload: 'pages-dev',
  caller: 'pages',
} as const satisfies ServiceGrant;

/**
 * One Pages route's admitted credential: the family that authenticated, and the fixed observation
 * label it reports. The route emits the observation only after it validates the code, token or
 * proof, so a refused request never counts as an accepted caller.
 */
export type PagesAuthCaller = { auth: 'sts'; caller: string } | { refusal: Response };

function unavailable(): PagesAuthCaller {
  return {
    refusal: Response.json(
      { error: 'temporarily_unavailable' },
      { status: 503, headers: { 'cache-control': 'no-store' } }
    ),
  };
}

function invalidClient(): PagesAuthCaller {
  return {
    refusal: Response.json(
      { error: 'invalid_client' },
      { status: 401, headers: { 'cache-control': 'no-store' } }
    ),
  };
}

/**
 * Admits `request` for `audience` with a scoped STS token for `grant`. An unknown acceptance mode
 * or an audience that is not a configured deployment is refused before the token is checked.
 */
export async function pagesAuthCaller(
  request: Request,
  audience: string,
  grant: ServiceGrant
): Promise<PagesAuthCaller> {
  if (pagesAuthAcceptMode() === null) return unavailable();
  const bearer = extractBearerToken(request.headers.get('authorization'));
  if (pagesAuthDeployment(audience) === null || !bearer) return invalidClient();

  const deployment = await webStsDeployment();
  if (!deployment) return unavailable();
  const checked = await verifyServiceToken(
    request,
    deployment,
    [grant],
    internalMetadataUrl(deployment.origin)
  );
  if (!checked.ok) return { refusal: checked.response };
  return { auth: 'sts', caller: checked.grant.caller };
}
