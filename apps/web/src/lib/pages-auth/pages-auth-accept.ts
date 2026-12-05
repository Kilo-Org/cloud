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
 * What `PAGES_AUTH_ACCEPT` admits. Unset is `legacy-and-sts`, so deploying the receiver never
 * changes what it answers. Any other value refuses every request (a configuration fault, never a
 * silent default), exactly as `INTERNAL_CREDENTIAL_ACCEPT` does.
 */
export function pagesAuthAcceptance(): Acceptance | null {
  const raw = getEnvVariable('PAGES_AUTH_ACCEPT');
  if (raw === '') return ACCEPTANCE['legacy-and-sts'];
  return Object.hasOwn(ACCEPTANCE, raw) ? ACCEPTANCE[raw as PagesAuthAcceptMode] : null;
}
