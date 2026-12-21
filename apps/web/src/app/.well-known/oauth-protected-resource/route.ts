import { NextResponse } from 'next/server';
import { utsScopeEntry } from '@kilocode/uts-contracts';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';

/**
 * RFC 9728 protected-resource metadata of the `kilo-api` routes, served at
 * `/.well-known/oauth-protected-resource`. Every UTS invalid-token challenge
 * names it. The resource is the origin UTS maps to `kilo-api` in this environment, which the
 * verifier has checked against the configured app origin, and the authorization server is this
 * environment's UTS issuer; neither comes from the request. It claims no PAT support. An instance
 * whose verifier is not configured answers 404.
 */
export const dynamic = 'force-dynamic';

// Browser-based OAuth 2.1 and MCP clients fetch this document cross-origin without credentials.
const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, OPTIONS',
  'cross-origin-resource-policy': 'cross-origin',
};

const PREFLIGHT_HEADERS = {
  ...CORS_HEADERS,
  'access-control-allow-headers': 'Accept',
  'access-control-max-age': '86400',
  'cache-control': 'no-store',
};

export async function GET(): Promise<NextResponse> {
  const verifier = (
    await import('@kilocode/web-shared/lib/user/kilo-api-uts-transport')
  ).kiloApiUserVerifier();
  if (verifier.status !== 'ready') {
    return NextResponse.json(
      { error: 'not_found' },
      { status: 404, headers: { ...CORS_HEADERS, 'cache-control': 'no-store' } }
    );
  }
  return NextResponse.json(
    {
      resource: verifier.resource,
      authorization_servers: [verifier.issuer],
      bearer_methods_supported: ['header'],
      // RFC 9728 metadata names the scopes a client can ask for at `/authorize`. Bot-mint-only,
      // exchange-only and runtime-lease scopes are refused there, so they are not advertised.
      scopes_supported: Object.values(KILO_API_UTS_SCOPES).filter(
        scope => utsScopeEntry(scope)?.issuance === 'grant'
      ),
      resource_name: 'Kilo API',
    },
    { headers: { ...CORS_HEADERS, 'cache-control': 'public, max-age=300' } }
  );
}

export function OPTIONS(): NextResponse {
  return new NextResponse(null, { status: 204, headers: PREFLIGHT_HEADERS });
}
