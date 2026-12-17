import 'server-only';
import type { InteractiveOrganizationSsoContext } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type { GetAuthResponse } from '@kilocode/web-shared/lib/user/server';

type AuthorizedAuth = Extract<GetAuthResponse, { authFailedResponse: null }>;

/**
 * The SSO provenance of the signed-in credential. An interactive UTS bearer
 * carries its own claims; every other credential (browser session or legacy
 * bearer) speaks through browser SSO provenance, with empty provenance when it
 * has none so an SSO-enforced organization refuses it.
 */
export function claudeBillingSsoContext(auth: AuthorizedAuth): InteractiveOrganizationSsoContext {
  if (auth.userBearerFamily === 'uts' && auth.utsInteractiveSso !== undefined) {
    return {
      userBearerFamily: auth.userBearerFamily,
      utsInteractiveSso: auth.utsInteractiveSso,
      ...(auth.signedOrganizationId !== undefined && {
        signedOrganizationId: auth.signedOrganizationId,
      }),
    };
  }
  return {
    browserSso: {
      ...(auth.ssoSourceOrganizationId !== undefined && {
        ssoOrganizationId: auth.ssoSourceOrganizationId,
      }),
      ...(auth.browserSessionSsoOrganization !== undefined && {
        workosOrganizationId: auth.browserSessionSsoOrganization,
      }),
    },
  };
}
