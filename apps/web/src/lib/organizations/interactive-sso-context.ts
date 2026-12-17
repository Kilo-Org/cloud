import type { GetAuthResponse } from '@kilocode/web-shared/lib/user/server';
import type { InteractiveOrganizationSsoContext } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';

type AuthenticatedAuth = Extract<GetAuthResponse, { authFailedResponse: null }>;

/**
 * Builds the SSO context `assertOrganizationSso` expects from a route auth read.
 *
 * A UTS bearer carries its own `amr` and signed organization. Every other
 * credential is treated as an interactive browser session: even a session with
 * no SSO provenance gets an explicit (empty) `browserSso`, so a mandatory-SSO
 * organization rejects it instead of skipping the check.
 */
export function buildInteractiveOrganizationSsoContext(
  auth: AuthenticatedAuth
): InteractiveOrganizationSsoContext {
  if (auth.userBearerFamily === 'uts') {
    return {
      userBearerFamily: 'uts',
      ...(auth.utsInteractiveSso !== undefined && { utsInteractiveSso: auth.utsInteractiveSso }),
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
