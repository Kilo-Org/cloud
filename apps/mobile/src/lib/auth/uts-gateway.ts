import { KILO_GATEWAY_AUDIENCE, resourceOriginOf } from '@kilocode/uts-contracts';
import { fetch } from 'expo/fetch';

import { currentAuthEpoch } from './auth-epoch';
import { GATEWAY_SCOPE, mobileUtsConfig } from './uts-config';
import { MobileUtsError } from './uts-protocol';
import { mobileAccessToken } from './uts-session';

export async function fetchPersonalGatewayModels() {
  const epoch = currentAuthEpoch();
  const origin = resourceOriginOf(mobileUtsConfig().environment, KILO_GATEWAY_AUDIENCE);
  if (origin === null) {
    throw new MobileUtsError('resource_not_available');
  }
  const token = await mobileAccessToken(GATEWAY_SCOPE, origin, epoch);
  return fetch(`${origin}/api/v1/models`, {
    credentials: 'omit',
    redirect: 'error',
    headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
  });
}
