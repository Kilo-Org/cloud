import 'server-only';
import type { InteractiveOrganizationSsoContext } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type { GetAuthResponse } from '@kilocode/web-shared/lib/user/server';

type AuthorizedAuth = Extract<GetAuthResponse, { authFailedResponse: null }>;

/**
 * The verified SSO provenance of the browser session. Claude billing linking
 * is browser-only, so this never speaks for a bearer credential; empty
 * provenance is still passed explicitly so an SSO-enforced organization
 * refuses it.
 */
export function claudeBillingSsoContext(auth: AuthorizedAuth): InteractiveOrganizationSsoContext {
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
