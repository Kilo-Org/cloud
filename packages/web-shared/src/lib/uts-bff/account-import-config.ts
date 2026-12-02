import { AccountCheckRequestSchema } from '@kilocode/uts-contracts';
import { webAuthorityAdmissionEnabled } from './web-authority-admission';

export type UtsImportScope = { mode: 'all' } | { mode: 'canary'; userId: string };
export type UtsImportScan = (UtsImportScope | { mode: 'dry-run' }) & { scan: string };
export type UtsBulkImportRun = { mode: 'dry-run' | 'all'; scan: string };
export type UtsImportConfig = {
  scan: UtsImportScan | null;
  drain: UtsImportScope | null;
  bulk?: UtsBulkImportRun;
};

const off: UtsImportConfig = { scan: null, drain: null };

export function isUtsAccountImportScrubEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  return env.UTS_ACCOUNT_IMPORT_SCRUB === 'on';
}

export function utsAccountImportConfig(
  env: Readonly<Record<string, string | undefined>>
): UtsImportConfig {
  if (
    env.NODE_ENV !== 'production' ||
    env.VERCEL !== '1' ||
    env.VERCEL_ENV !== 'production' ||
    env.VERCEL_TARGET_ENV !== 'production'
  )
    return off;

  if (!webAuthorityAdmissionEnabled(env)) return off;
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

  if (env.UTS_ACCOUNT_IMPORT_BATCH_WEB === 'on' && backfill !== 'canary' && sender !== 'canary') {
    if (backfill === 'dry-run') return { ...off, bulk: { mode: 'dry-run', scan: scanName } };
    if (backfill === 'all' && sender === 'all')
      return { ...off, bulk: { mode: 'all', scan: scanName } };
    // A paused or incompletely configured batch job never falls back to broad single receipt.
    return off;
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
