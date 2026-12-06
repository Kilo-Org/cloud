import { AccountCheckRequestSchema } from '@kilocode/uts-contracts';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import { utsBrowserSessionEnvironment } from './browser-session-config';

export type UtsImportScope = { mode: 'all' } | { mode: 'canary'; userId: string };

export function webAccountCopyEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  return env.UTS_WEB_ACCOUNT_COPY === 'on' || utsBrowserSessionEnvironment(env) !== null;
}

export function getWebCopyRpId(): string {
  return new URL(NEXTAUTH_URL).hostname;
}

export function isUtsAccountImportScrubEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  return webAccountCopyEnabled(env) || env.UTS_ACCOUNT_IMPORT_SCRUB === 'on';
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

  // A legacy backfill flag still set in deployment keeps its send fences: dry-run dispatches
  // nothing, and a canary staging run never widens an `all` sender past the pinned account.
  const backfill = env.UTS_ACCOUNT_IMPORT_BACKFILL ?? 'off';
  if (backfill !== 'off' && backfill !== 'dry-run' && backfill !== 'canary' && backfill !== 'all')
    return null;
  if (backfill === 'dry-run') return null;
  const sender = env.UTS_ACCOUNT_IMPORT_DRAIN ?? 'off';
  if (sender !== 'canary' && sender !== 'all') return null;
  if (!isUtsAccountImportScrubEnabled(env)) return null;
  if (sender === 'all') return backfill === 'canary' ? null : { mode: 'all' };

  const cohort = AccountCheckRequestSchema.safeParse({
    app_user_id: env.UTS_ACCOUNT_IMPORT_CANARY_ID,
  });
  return cohort.success && !cohort.data.app_user_id.startsWith('uts_')
    ? { mode: 'canary', userId: cohort.data.app_user_id }
    : null;
}
