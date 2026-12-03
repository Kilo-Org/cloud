import { type OrganizationModelAudience } from '@kilocode/app-shared/organizations';
import { KILO_GATEWAY_AUDIENCE, resourceOriginOf } from '@kilocode/uts-contracts';
import { fetch } from 'expo/fetch';

import { currentAuthEpoch, isCurrentAuthEpoch } from './auth-epoch';
import { isSignOutTeardownActive } from './auth-transition-state';
import { GATEWAY_SCOPE, mobileUtsConfig } from './uts-config';
import { MobileUtsError } from './uts-error';
import { mobileAccessToken } from './uts-session';

/**
 * The gateway model catalogue. Naming an organization asks the gateway for that
 * organization's catalogue, after it checks the organization against the
 * caller's membership; without one the read is the personal list. `audience`
 * selects whose run the list is for: the member's own (`member`) or an
 * organization service's (`shared_services`).
 */
export async function fetchGatewayModels(
  organizationId?: string,
  audience: OrganizationModelAudience = 'member'
) {
  const epoch = currentAuthEpoch();
  const origin = resourceOriginOf(mobileUtsConfig().environment, KILO_GATEWAY_AUDIENCE);
  if (origin === null) {
    throw new MobileUtsError('resource_not_available');
  }
  const token = await mobileAccessToken(GATEWAY_SCOPE, origin, epoch);
  if (!isCurrentAuthEpoch(epoch) || isSignOutTeardownActive()) {
    throw new MobileUtsError('superseded');
  }
  const query =
    organizationId !== undefined && audience === 'shared_services'
      ? '?audience=shared_services'
      : '';
  return fetch(`${origin}/api/v1/models${query}`, {
    credentials: 'omit',
    redirect: 'error',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
      // The gateway reads the organization from this header only; omitting it
      // would silently answer the personal catalogue instead.
      ...(organizationId === undefined ? {} : { 'x-kilocode-organizationid': organizationId }),
    },
  });
}
