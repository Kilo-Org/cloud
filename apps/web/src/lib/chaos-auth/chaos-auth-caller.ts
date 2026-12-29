import 'server-only';
import { STS_WEB_CHAOS_AUTH_EXCHANGE } from '@kilocode/sts-contracts';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { verifyServiceToken, webStsDeployment, type ServiceGrant } from '@/lib/internal-api-auth';
import { chaosAuthClient, type ChaosAuthClient } from './chaos-auth-clients';

/** The STS-protected resource covering the chaos-auth exchange route and its metadata path. */
export const CHAOS_AUTH_RESOURCE_PATH = '/api/chaos-auth';
const CHAOS_AUTH_RESOURCE_METADATA_PATH = `/.well-known/oauth-protected-resource${CHAOS_AUTH_RESOURCE_PATH}`;
const NO_STORE = { 'cache-control': 'no-store' };

export const CHAOS_AUTH_EXCHANGE_SCOPE = STS_WEB_CHAOS_AUTH_EXCHANGE.scope;

export function chaosAuthMetadataUrl(origin: string): string {
  return `${origin}${CHAOS_AUTH_RESOURCE_METADATA_PATH}`;
}

/**
 * RFC 9728 metadata of `<origin>/api/chaos-auth`, the document the exchange route's challenge
 * names. It reads deployment configuration only: no request value, secret or key set. A
 * deployment without STS answers 404 without storing.
 */
export async function chaosAuthServiceResourceMetadata(): Promise<Response> {
  const deployment = await webStsDeployment();
  if (deployment === null) {
    return new Response(null, { status: 404, headers: NO_STORE });
  }
  return Response.json(
    {
      resource: `${deployment.origin}${CHAOS_AUTH_RESOURCE_PATH}`,
      authorization_servers: [deployment.issuer],
      scopes_supported: [CHAOS_AUTH_EXCHANGE_SCOPE],
      bearer_methods_supported: ['header'],
    },
    { headers: NO_STORE }
  );
}

function chaosAuthGrant(client: ChaosAuthClient): ServiceGrant {
  return {
    scope: CHAOS_AUTH_EXCHANGE_SCOPE,
    workload: client.workload,
    caller: 'kilo-chaos',
  };
}

/** One exchange route's admitted credential: the family that authenticated and its observation label. */
export type ChaosAuthCaller = { auth: 'sts'; caller: string } | { refusal: Response };

function unavailable(): ChaosAuthCaller {
  return {
    refusal: Response.json(
      { error: 'temporarily_unavailable' },
      { status: 503, headers: { 'cache-control': 'no-store' } }
    ),
  };
}

function invalidClient(): ChaosAuthCaller {
  return {
    refusal: Response.json(
      { error: 'invalid_client' },
      { status: 401, headers: { 'cache-control': 'no-store' } }
    ),
  };
}

/**
 * Admits `request` for `audience` with a scoped STS token for that registered client's workload.
 * An audience that is not a registered Chaos client is refused before the token is checked.
 */
export async function chaosAuthCaller(
  request: Request,
  audience: string
): Promise<ChaosAuthCaller> {
  const client = chaosAuthClient(audience);
  const bearer = extractBearerToken(request.headers.get('authorization'));
  if (client === null || !bearer) return invalidClient();

  const deployment = await webStsDeployment();
  if (!deployment) return unavailable();
  const checked = await verifyServiceToken(
    request,
    deployment,
    [chaosAuthGrant(client)],
    chaosAuthMetadataUrl(deployment.origin)
  );
  if (!checked.ok) return { refusal: checked.response };
  return { auth: 'sts', caller: checked.grant.caller };
}
