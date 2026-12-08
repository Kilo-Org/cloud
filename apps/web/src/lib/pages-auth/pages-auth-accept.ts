import 'server-only';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';

/**
 * The modes a deployment may name. The shared-secret arm is retired, so both admit the same
 * credential: a scoped STS token. `legacy-and-sts` stays a known name because a deployed receiver
 * still carries it from the dual-accept rollout.
 */
export const PAGES_AUTH_ACCEPT_MODES = ['legacy-and-sts', 'sts-only'] as const;
export type PagesAuthAcceptMode = (typeof PAGES_AUTH_ACCEPT_MODES)[number];

/**
 * The configured mode, or null when `PAGES_AUTH_ACCEPT` holds a value this receiver does not know
 * (a configuration fault, never a silent default), exactly as `INTERNAL_CREDENTIAL_ACCEPT` does.
 * Unset is `sts-only`, the only credential this receiver has.
 */
export function pagesAuthAcceptMode(): PagesAuthAcceptMode | null {
  const raw = getEnvVariable('PAGES_AUTH_ACCEPT');
  if (raw === '') return 'sts-only';
  return (PAGES_AUTH_ACCEPT_MODES as readonly string[]).includes(raw)
    ? (raw as PagesAuthAcceptMode)
    : null;
}
