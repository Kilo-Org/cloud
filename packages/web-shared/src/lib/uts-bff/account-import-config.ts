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
