import {
  parseApprovedContinuityProviders,
  UTS_ACCOUNT_IMPORT_PROVIDERS_ENV,
  type ContinuityContext,
} from './account-import-provider-continuity';

/** The Apple and Anaconda issuers the legacy Web registrations are pinned to. */
const APPLE_ISSUER = 'https://appleid.apple.com';
const ANACONDA_ISSUER = 'https://auth.anaconda.com/api/auth';

function value(env: Readonly<Record<string, string | undefined>>, name: string): string | null {
  const raw = env[name]?.trim();
  return raw ? raw : null;
}

/**
 * Builds the admission context from the Web deployment's registration plus the
 * separately attested UTS binding. A provider is only present when both the Web
 * client id and `UTS_ACCOUNT_IMPORT_<PROVIDER>_CLIENT_ID` are configured; Apple
 * additionally needs both team ids. Approval is separate and defaults to none.
 *
 * A rotated or mismatched pair stays present so the mapper refuses it as an
 * explicit `registration_mismatch`, never as an accidental match.
 *
 * WorkOS is deliberately absent: the pinned Web app has no serialized
 * connection/organization authority to pass, so its mapper gate refuses.
 */
export type ContinuityIssuers = { openai: string; claude: string };

/**
 * Approval is meaningful only in the production import lane. A stale setting in
 * a preview or development deployment must not enable continuity against that
 * environment's different provider registrations.
 */
function productionLane(env: Readonly<Record<string, string | undefined>>): boolean {
  return (
    env.NODE_ENV === 'production' &&
    env.VERCEL === '1' &&
    env.VERCEL_ENV === 'production' &&
    env.VERCEL_TARGET_ENV === 'production'
  );
}

export function continuityContextFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  issuers: ContinuityIssuers
): ContinuityContext {
  const registrations: ContinuityContext['registrations'] = {};

  const openaiClientId = value(env, 'OPENAI_CLIENT_ID');
  const openaiUtsClientId = value(env, 'UTS_ACCOUNT_IMPORT_OPENAI_CLIENT_ID');
  if (openaiClientId && openaiUtsClientId) {
    registrations.openai = {
      issuer: issuers.openai,
      clientId: openaiClientId,
      utsClientId: openaiUtsClientId,
    };
  }
  const claudeClientId = value(env, 'CLAUDE_SIGN_IN_CLIENT_ID');
  const claudeUtsClientId = value(env, 'UTS_ACCOUNT_IMPORT_CLAUDE_CLIENT_ID');
  if (claudeClientId && claudeUtsClientId) {
    registrations.claude = {
      issuer: issuers.claude,
      clientId: claudeClientId,
      utsClientId: claudeUtsClientId,
    };
  }
  const anacondaClientId = value(env, 'ANACONDA_CLIENT_ID');
  const anacondaUtsClientId = value(env, 'UTS_ACCOUNT_IMPORT_ANACONDA_CLIENT_ID');
  if (anacondaClientId && anacondaUtsClientId) {
    registrations.anaconda = {
      issuer: ANACONDA_ISSUER,
      clientId: anacondaClientId,
      utsClientId: anacondaUtsClientId,
    };
  }
  const appleClientId = value(env, 'APPLE_CLIENT_ID');
  const appleTeamId = value(env, 'APPLE_TEAM_ID');
  const appleUtsClientId = value(env, 'UTS_ACCOUNT_IMPORT_APPLE_CLIENT_ID');
  const appleUtsTeamId = value(env, 'UTS_ACCOUNT_IMPORT_APPLE_TEAM_ID');
  if (appleClientId && appleTeamId && appleUtsClientId && appleUtsTeamId) {
    registrations.apple = {
      issuer: APPLE_ISSUER,
      clientId: appleClientId,
      utsClientId: appleUtsClientId,
      teamId: appleTeamId,
      utsTeamId: appleUtsTeamId,
    };
  }

  return {
    approvedProviders: productionLane(env)
      ? parseApprovedContinuityProviders(env[UTS_ACCOUNT_IMPORT_PROVIDERS_ENV])
      : new Set(),
    registrations,
  };
}
