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

export async function GET(): Promise<NextResponse> {
  const verifier = (
    await import('@kilocode/web-shared/lib/user/kilo-api-uts-transport')
  ).kiloApiUserVerifier();
  if (verifier.status !== 'ready') {
    return NextResponse.json(
      { error: 'not_found' },
      { status: 404, headers: { 'cache-control': 'no-store' } }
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
    { headers: { 'cache-control': 'public, max-age=300' } }
  );
}
