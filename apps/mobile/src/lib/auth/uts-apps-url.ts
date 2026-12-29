import { UTS_APPS_PAGE_PATH } from '@kilocode/uts-contracts';

import { mobileUtsConfig } from './uts-config';

/**
 * The UTS page where a signed-in user reviews third-party apps holding a
 * consent and withdraws one, on the issuer origin of the environment this build
 * serves. `accountId`, when given, binds the page to that account so a UTS
 * session for another account cannot open it. `null` when the environment has
 * no UTS issuer (`mobileUtsConfig` throws), so the caller renders no link
 * instead of a dead one.
 */
export function utsConnectedAppsUrl(accountId?: string): string | null {
  try {
    const { issuer } = mobileUtsConfig();
    const url = `${issuer}${UTS_APPS_PAGE_PATH}`;
    if (accountId === undefined || accountId.trim() === '') {
      return url;
    }
    return `${url}?${new URLSearchParams({ account: accountId }).toString()}`;
  } catch {
    return null;
  }
}
