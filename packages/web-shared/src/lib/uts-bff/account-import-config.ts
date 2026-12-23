import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import {
  utsBrowserSessionEnvironment,
  utsBrowserSessionServingEnvironment,
} from './browser-session-config';

/**
 * Drain scope for the UTS account-import outbox. Production configuration (`utsAccountImportDrain`)
 * selects only `{ mode: 'all' }`; `{ mode: 'canary'; userId: string }` is kept strictly for
 * single-user scoping in shared-Postgres tests.
 */
export type UtsImportScope = { mode: 'all' } | { mode: 'canary'; userId: string };

export function webAccountCopyEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  return (
    utsBrowserSessionServingEnvironment(env) === 'production' ||
    utsBrowserSessionEnvironment(env) !== null
  );
}

export function getWebCopyRpId(): string {
  return new URL(NEXTAUTH_URL).hostname;
}

export function isUtsAccountImportScrubEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  return webAccountCopyEnabled(env);
}

/** The live outbox drain scope, or null when the scheduled drain is off or misconfigured. */
export function utsAccountImportDrain(
  env: Readonly<Record<string, string | undefined>>
): UtsImportScope | null {
  const production =
    env.NODE_ENV === 'production' &&
    env.VERCEL === '1' &&
    env.VERCEL_ENV === 'production' &&
    env.VERCEL_TARGET_ENV === 'production';
  if (!production && !(env.NODE_ENV === 'development' && webAccountCopyEnabled(env))) return null;

  const sender = env.UTS_ACCOUNT_IMPORT_DRAIN ?? 'off';
  if (sender !== 'all') return null;
  if (!isUtsAccountImportScrubEnabled(env)) return null;
  return { mode: 'all' };
}
