import 'server-only';
import {
  STS_WEB_PAGES_AUTH_EXCHANGE,
  STS_WEB_PAGES_AUTH_ORGANIZATION_MEMBERS_READ,
} from '@kilocode/sts-contracts';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import {
  INTERNAL_CALLER_HEADER,
  callerLabel,
  observeInternalAuth,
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

/** One Pages route's credential check: the legacy shared secret, or an STS token. */
export type PagesAuthCaller =
  | { kind: 'legacy' }
  | { kind: 'sts' }
  | { refusal: Response };

/**
 * Admits `request` for `audience` by the mode's credentials. Under `legacy-and-sts` the exact
 * legacy match decides the family and every other bearer must be a valid STS token; under
 * `sts-only` the secret is never read; an unknown mode refuses with 503.
 */
export async function pagesAuthCaller(
  request: Request,
  audience: string,
  grant: ServiceGrant,
  route: 'pages_auth_exchange' | 'pages_auth_organization_members'
): Promise<PagesAuthCaller> {
  const acceptance = pagesAuthAcceptance();
  if (acceptance === null) {
    return {
      refusal: Response.json(
        { error: 'temporarily_unavailable' },
        { status: 503, headers: { 'cache-control': 'no-store' } }
      ),
    };
  }
  const bearer = extractBearerToken(request.headers.get('authorization'));

  if (acceptance.legacy && (await isPagesAuthClient(audience, bearer))) {
    observeInternalAuth(
      'web',
      route,
      'legacy_shared_secret',
      callerLabel(request.headers.get(INTERNAL_CALLER_HEADER))
    );
    return { kind: 'legacy' };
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
  if (deployment === null) {
    return {
      refusal: Response.json(
        { error: 'temporarily_unavailable' },
        { status: 503, headers: { 'cache-control': 'no-store' } }
      ),
    };
  }
  const checked = await verifyServiceToken(
    request,
    deployment,
    [grant],
    internalMetadataUrl(deployment.origin)
  );
  if (!checked.ok) return { refusal: checked.response };
  observeInternalAuth('web', route, 'sts', checked.grant.caller);
  return { kind: 'sts' };
}
