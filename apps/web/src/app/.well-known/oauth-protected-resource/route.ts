import { NextResponse } from 'next/server';
import {
  KILO_API_UTS_SCOPES,
  kiloApiBearerAcceptance,
  permissionPolicyUtsAuthEnabled,
} from '@kilocode/web-shared/lib/user/kilo-api-bearer';

/**
 * RFC 9728 protected-resource metadata of the `kilo-api` routes, served at
 * `/.well-known/oauth-protected-resource`. Every UTS invalid-token challenge
 * names it. The resource is the origin UTS maps to `kilo-api` in this environment, which the
 * verifier has checked against the configured app origin, and the authorization server is this
 * environment's UTS issuer; neither comes from the request. It claims no PAT support. While this
 * instance accepts no UTS token, it answers 404.
 */
export const dynamic = 'force-dynamic';

export async function GET(): Promise<NextResponse> {
  const acceptance = kiloApiBearerAcceptance();
  const verifier =
    acceptance?.uts === true
      ? (await import('@kilocode/web-shared/lib/user/kilo-api-uts-transport')).kiloApiUserVerifier()
      : null;
  if (verifier === null || verifier.status !== 'ready') {
    return NextResponse.json(
      { error: 'not_found' },
      { status: 404, headers: { 'cache-control': 'no-store' } }
    );
  }
  const permissionPolicyEnabled = permissionPolicyUtsAuthEnabled();
  return NextResponse.json(
    {
      resource: verifier.resource,
      authorization_servers: [verifier.issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: Object.values(KILO_API_UTS_SCOPES).filter(
        scope => permissionPolicyEnabled || scope !== KILO_API_UTS_SCOPES.permissionPolicyRead
      ),
      resource_name: 'Kilo API',
    },
    { headers: { 'cache-control': 'public, max-age=300' } }
  );
}
