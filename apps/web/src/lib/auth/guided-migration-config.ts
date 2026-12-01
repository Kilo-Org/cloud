import 'server-only';
import { UTS_GUIDED_WEB_PATH } from '@kilocode/uts-contracts';
import { utsBrowserSessionServingEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';

export const MOVE_ACCOUNT_PATH = UTS_GUIDED_WEB_PATH;
export const PREVIOUS_SIGN_IN_PATH = `/users/sign_in?callbackPath=${encodeURIComponent(MOVE_ACCOUNT_PATH)}`;

export function guidedMigrationEnvironment() {
  return process.env.UTS_GUIDED_ACCOUNT_MIGRATION === 'on'
    ? utsBrowserSessionServingEnvironment()
    : null;
}

export function isGuidedLegacyReturn(path: string | null | undefined): boolean {
  if (!path || guidedMigrationEnvironment() === null) return false;
  const parsed = URL.parse(path, 'http://localhost');
  if (parsed?.origin !== 'http://localhost') return false;
  return (
    parsed.pathname === MOVE_ACCOUNT_PATH ||
    (parsed?.pathname === '/users/after-sign-in' &&
      parsed.searchParams.get('callbackPath') === MOVE_ACCOUNT_PATH)
  );
}
