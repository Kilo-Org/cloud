import 'server-only';

import { UTS_APPS_PAGE_PATH, UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { utsBrowserSessionEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';

/**
 * The UTS page where a signed-in user reviews third-party apps holding a
 * consent and withdraws one, on the issuer origin of the deployment this
 * process serves. `accountId`, when given, binds the page to that web account
 * so a UTS session for another account cannot open it. `null` when UTS browser
 * sessions are off or no UTS environment serves (such as a non-staging Vercel
 * preview), so the caller renders no link instead of a dead one.
 */
export function utsConnectedAppsUrl(
  accountId?: string,
  runtime: Readonly<Record<string, string | undefined>> = process.env
): string | null {
  const environment = utsBrowserSessionEnvironment(runtime);
  if (!environment) return null;
  const url = `${UTS_ENDPOINTS[environment].issuer}${UTS_APPS_PAGE_PATH}`;
  if (accountId === undefined || accountId.trim() === '') return url;
  return `${url}?${new URLSearchParams({ account: accountId }).toString()}`;
}
