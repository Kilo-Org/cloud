import 'server-only';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';

/** `legacy-and-sts` while the sender rolls out; `sts-only` once it is pinned. */
export const PAGES_AUTH_ACCEPT_MODES = ['legacy-only', 'legacy-and-sts', 'sts-only'] as const;
export type PagesAuthAcceptMode = (typeof PAGES_AUTH_ACCEPT_MODES)[number];

type Acceptance = { legacy: boolean; sts: boolean };

const ACCEPTANCE: Readonly<Record<PagesAuthAcceptMode, Acceptance>> = {
  'legacy-only': { legacy: true, sts: false },
  'legacy-and-sts': { legacy: true, sts: true },
  'sts-only': { legacy: false, sts: true },
};

/**
 * The configured mode, or null when `PAGES_AUTH_ACCEPT` holds a value this receiver does not know
 * (a configuration fault, never a silent default), exactly as `INTERNAL_CREDENTIAL_ACCEPT` does.
 * Unset is `legacy-and-sts`, so deploying the receiver never changes what it answers.
 */
export function pagesAuthAcceptMode(): PagesAuthAcceptMode | null {
  const raw = getEnvVariable('PAGES_AUTH_ACCEPT');
  if (raw === '') return 'legacy-and-sts';
  return Object.hasOwn(ACCEPTANCE, raw) ? (raw as PagesAuthAcceptMode) : null;
}

/** What the configured mode admits; null for an unknown mode. */
export function pagesAuthAcceptance(): Acceptance | null {
  const mode = pagesAuthAcceptMode();
  return mode === null ? null : ACCEPTANCE[mode];
}
