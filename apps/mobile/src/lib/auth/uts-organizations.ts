import { KILO_API_AUDIENCE, resourceOriginOf } from '@kilocode/uts-contracts';
import { fetch } from 'expo/fetch';

import { currentAuthEpoch, isCurrentAuthEpoch } from './auth-epoch';
import { isSignOutTeardownActive } from './auth-transition-state';
import { ORGANIZATIONS_SCOPE, mobileUtsConfig } from './uts-config';
import { MobileUtsError } from './uts-error';
import { mobileAccessToken } from './uts-session';

/**
 * The organization's effective default model. The web app's organization gate
 * admits the `kilo-api:organizations.read` grant only for a member of the
 * organization in the path, then answers the policy-filtered default.
 */
export async function fetchOrganizationDefaults(organizationId: string): Promise<Response> {
  const epoch = currentAuthEpoch();
  const origin = resourceOriginOf(mobileUtsConfig().environment, KILO_API_AUDIENCE);
  if (origin === null) {
    throw new MobileUtsError('resource_not_available');
  }
  const token = await mobileAccessToken(ORGANIZATIONS_SCOPE, origin, epoch);
  if (!isCurrentAuthEpoch(epoch) || isSignOutTeardownActive()) {
    throw new MobileUtsError('superseded');
  }
  return fetch(`${origin}/api/organizations/${encodeURIComponent(organizationId)}/defaults`, {
    credentials: 'omit',
    redirect: 'error',
    headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
  });
}
