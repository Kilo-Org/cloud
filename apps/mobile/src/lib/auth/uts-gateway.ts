import { fetch } from 'expo/fetch';

import { currentAuthEpoch } from './auth-epoch';
import { gatewayAccessToken, gatewayOrigin } from './uts-api';

export async function fetchPersonalGatewayModels() {
  const epoch = currentAuthEpoch();
  const origin = gatewayOrigin();
  const token = await gatewayAccessToken(epoch);
  return fetch(`${origin}/api/v1/models`, {
    credentials: 'omit',
    redirect: 'error',
    headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
  });
}
