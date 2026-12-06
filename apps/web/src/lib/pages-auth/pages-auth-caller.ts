import 'server-only';
import {
  STS_WEB_PAGES_AUTH_EXCHANGE,
  STS_WEB_PAGES_AUTH_ORGANIZATION_MEMBERS_READ,
} from '@kilocode/sts-contracts';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import {
  INTERNAL_CALLER_HEADER,
  callerLabel,
} from '@kilocode/worker-utils/internal-auth-observation';
import {
  internalMetadataUrl,
  verifyServiceToken,
  webStsDeployment,
  type ServiceGrant,
} from '@/lib/internal-api-auth';
import { pagesAuthAcceptance } from './pages-auth-accept';
import { isPagesAuthClient } from './pages-auth-clients';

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
export type PagesAuthCaller =
  | { auth: 'legacy_shared_secret'; caller: string }
  | { auth: 'sts'; caller: string }
  | { refusal: Response };

function unavailable(): PagesAuthCaller {
  return {
    refusal: Response.json(
      { error: 'temporarily_unavailable' },
      { status: 503, headers: { 'cache-control': 'no-store' } }
    ),
  };
}

/**
 * Admits `request` for `audience` by the mode's credentials. Under `legacy-and-sts` the exact
 * legacy match decides the family and every other bearer must be a valid STS token; under
 * `sts-only` the secret is never read; an unknown mode refuses with 503.
 */
export async function pagesAuthCaller(
  request: Request,
  audience: string,
  grant: ServiceGrant
): Promise<PagesAuthCaller> {
  const acceptance = pagesAuthAcceptance();
  if (acceptance === null) return unavailable();
  const bearer = extractBearerToken(request.headers.get('authorization'));

  if (acceptance.legacy) {
    let legacy = false;
    try {
      legacy = await isPagesAuthClient(audience, bearer);
    } catch (error) {
      // An enrolled but missing secret is an unavailable legacy arm, never a 500. Without STS the
      // request has no other credential to try, so it fails closed.
      if (!(error instanceof Error) || error.name !== 'SecretUnavailableError') throw error;
      if (!acceptance.sts) return unavailable();
    }
    if (legacy) {
      return {
        auth: 'legacy_shared_secret',
        caller: callerLabel(request.headers.get(INTERNAL_CALLER_HEADER)),
      };
    }
  }
  if (!acceptance.sts || !bearer) {
    return {
      refusal: Response.json(
        { error: 'invalid_client' },
        { status: 401, headers: { 'cache-control': 'no-store' } }
      ),
    };
  }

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
