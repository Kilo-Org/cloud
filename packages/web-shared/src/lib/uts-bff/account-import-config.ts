import { AccountCheckRequestSchema } from '@kilocode/uts-contracts';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import { utsBrowserSessionEnvironment } from './browser-session-config';

export type UtsImportScope = { mode: 'all' } | { mode: 'canary'; userId: string };
export type UtsImportScan = (UtsImportScope | { mode: 'dry-run' }) & { scan: string };
export type UtsImportConfig = { scan: UtsImportScan | null; drain: UtsImportScope | null };

const off: UtsImportConfig = { scan: null, drain: null };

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

export function utsAccountImportConfig(
  env: Readonly<Record<string, string | undefined>>
): UtsImportConfig {
  const production =
    env.NODE_ENV === 'production' &&
    env.VERCEL === '1' &&
    env.VERCEL_ENV === 'production' &&
    env.VERCEL_TARGET_ENV === 'production';
  if (!production && !(env.NODE_ENV === 'development' && webAccountCopyEnabled(env)))
    return off;

  const backfill = env.UTS_ACCOUNT_IMPORT_BACKFILL ?? 'off';
  const sender = env.UTS_ACCOUNT_IMPORT_DRAIN ?? 'off';
  if (backfill !== 'off' && backfill !== 'dry-run' && backfill !== 'canary' && backfill !== 'all')
    return off;
  if (sender !== 'off' && sender !== 'canary' && sender !== 'all') return off;

  const scanName = env.UTS_ACCOUNT_IMPORT_SCAN ?? 'initial';
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(scanName)) return off;

  if (!isUtsAccountImportScrubEnabled(env)) {
    return backfill === 'dry-run'
      ? { scan: { mode: 'dry-run', scan: scanName }, drain: null }
      : off;
  }

  const cohort = AccountCheckRequestSchema.safeParse({
    app_user_id: env.UTS_ACCOUNT_IMPORT_CANARY_ID,
  });
  const canary =
    cohort.success && !cohort.data.app_user_id.startsWith('uts_')
      ? { mode: 'canary' as const, userId: cohort.data.app_user_id }
      : null;
  if (canary === null && (backfill === 'canary' || sender === 'canary')) return off;

  const scan: UtsImportScan | null =
    backfill === 'off'
      ? null
      : backfill === 'canary'
        ? canary && { ...canary, scan: scanName }
        : { mode: backfill, scan: scanName };
  // Dry-run never sends. A canary scan must not accidentally drain the wider shared queue.
  const drain =
    backfill === 'dry-run' || sender === 'off'
      ? null
      : sender === 'canary'
        ? canary
        : backfill === 'canary'
          ? null
          : { mode: 'all' as const };
  return { scan, drain };
}
