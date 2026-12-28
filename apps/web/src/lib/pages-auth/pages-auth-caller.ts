import 'server-only';
import {
  STS_WEB_PAGES_AUTH_EXCHANGE,
  STS_WEB_PAGES_AUTH_ORGANIZATION_MEMBERS_READ,
} from '@kilocode/sts-contracts';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { verifyServiceToken, webStsDeployment, type ServiceGrant } from '@/lib/internal-api-auth';

import { pagesAuthDeployment, type PagesAuthDeployment } from './pages-auth-clients';

/** The STS-protected resource covering both pages-auth routes and its RFC 9728 metadata path. */
export const PAGES_AUTH_RESOURCE_PATH = '/api/pages-auth';
const PAGES_AUTH_RESOURCE_METADATA_PATH = `/.well-known/oauth-protected-resource${PAGES_AUTH_RESOURCE_PATH}`;
const NO_STORE = { 'cache-control': 'no-store' };

export function pagesAuthMetadataUrl(origin: string): string {
  return `${origin}${PAGES_AUTH_RESOURCE_METADATA_PATH}`;
}

/**
 * RFC 9728 metadata of `<origin>/api/pages-auth`, the document both pages-auth routes' challenges
 * name. It reads deployment configuration only: no request value, secret or key set. A deployment
 * without STS answers 404 without storing.
 */
export async function pagesAuthServiceResourceMetadata(): Promise<Response> {
  const deployment = await webStsDeployment();
  if (deployment === null) {
    return new Response(null, { status: 404, headers: NO_STORE });
  }
  return Response.json(
    {
      resource: `${deployment.origin}${PAGES_AUTH_RESOURCE_PATH}`,
      authorization_servers: [deployment.issuer],
      scopes_supported: [
        STS_WEB_PAGES_AUTH_EXCHANGE.scope,
        STS_WEB_PAGES_AUTH_ORGANIZATION_MEMBERS_READ.scope,
      ],
      bearer_methods_supported: ['header'],
    },
    { headers: NO_STORE }
  );
}

export const PAGES_AUTH_EXCHANGE_SCOPE = STS_WEB_PAGES_AUTH_EXCHANGE.scope;
export const PAGES_AUTH_MEMBERS_SCOPE = STS_WEB_PAGES_AUTH_ORGANIZATION_MEMBERS_READ.scope;

function pagesAuthGrant(deployment: PagesAuthDeployment, scope: string): ServiceGrant {
  return {
    scope,
    workload: deployment.workload,
    caller: 'pages',
  };
}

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
 * Admits `request` for `audience` with a scoped STS token for that deployment's workload and
 * `scope`. An audience that is not a configured deployment is refused before the token is checked.
 */
export async function pagesAuthCaller(
  request: Request,
  audience: string,
  scope: string
): Promise<PagesAuthCaller> {
  const pagesDeployment = pagesAuthDeployment(audience);
  const bearer = extractBearerToken(request.headers.get('authorization'));
  if (pagesDeployment === null || !bearer) return invalidClient();

  const deployment = await webStsDeployment();
  if (!deployment) return unavailable();
  const checked = await verifyServiceToken(
    request,
    deployment,
    [pagesAuthGrant(pagesDeployment, scope)],
    pagesAuthMetadataUrl(deployment.origin)
  );
  if (!checked.ok) return { refusal: checked.response };
  return { auth: 'sts', caller: checked.grant.caller };
}
