import 'server-only';
import {
  GuidedClaimRequestSchema,
  UTS_ENDPOINTS,
  UTS_GUIDED_RESUME_PATH,
  UTS_GUIDED_WEB_PATH,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { utsBrowserSessionServingEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';

export const MOVE_ACCOUNT_PATH = UTS_GUIDED_WEB_PATH;
export const GUIDED_FINISH_PATH = `${MOVE_ACCOUNT_PATH}/finish`;
export const PREVIOUS_SIGN_IN_PATH = `/users/sign_in?callbackPath=${encodeURIComponent(MOVE_ACCOUNT_PATH)}`;

export function guidedMigrationEnvironment() {
  return process.env.UTS_GUIDED_ACCOUNT_MIGRATION === 'on'
    ? utsBrowserSessionServingEnvironment()
    : null;
}

export function guidedResumeUrl(environment: UtsEnvironment): string {
  return new URL(UTS_GUIDED_RESUME_PATH, UTS_ENDPOINTS[environment].issuer).href;
}

export function guidedCompletionToken(value: string | null | undefined): string | null {
  return GuidedClaimRequestSchema.shape.completion_token.safeParse(value).data ?? null;
}

export function guidedCompletionCookie(environment: UtsEnvironment) {
  const secure = environment !== 'development';
  return {
    name: secure ? '__Host-kilo-guided-completion' : 'kilo-guided-completion',
    options: { secure, httpOnly: true, sameSite: 'lax', path: '/' } as const,
  };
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
