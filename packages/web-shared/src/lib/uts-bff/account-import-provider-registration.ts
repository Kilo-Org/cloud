import type { AccountImportContinuityRead } from '@kilocode/uts-contracts';
import {
  parseApprovedContinuityProviders,
  UTS_ACCOUNT_IMPORT_PROVIDERS_ENV,
  type ContinuityContext,
  type ContinuityRegistration,
} from './account-import-provider-continuity';
import { utsAccountOperator } from './account-operator';
import { utsBrowserSessionServingEnvironment } from './browser-session-config';

export type ContinuityIssuers = { openai: string; claude: string };

export function continuityContextFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  issuers: ContinuityIssuers
): ContinuityContext {
  const sourceEnvironment = utsBrowserSessionServingEnvironment(env);
  const production =
    env.NODE_ENV === 'production' && env.VERCEL === '1' && sourceEnvironment === 'production';
  const approvedProviders = parseApprovedContinuityProviders(
    production ? env[UTS_ACCOUNT_IMPORT_PROVIDERS_ENV] : undefined
  );
  const registrations: ContinuityContext['registrations'] = {};
  const add = (
    provider: keyof typeof registrations,
    issuer: string,
    clientId: string | undefined,
    teamId: string | null = null
  ) => {
    if (clientId)
      registrations[provider] = { issuer, clientId, teamId } satisfies ContinuityRegistration;
  };
  if (approvedProviders.has('openai')) add('openai', issuers.openai, env.OPENAI_CLIENT_ID);
  if (approvedProviders.has('claude')) add('claude', issuers.claude, env.CLAUDE_SIGN_IN_CLIENT_ID);
  if (approvedProviders.has('anaconda'))
    add('anaconda', 'https://auth.anaconda.com/api/auth', env.ANACONDA_CLIENT_ID);
  if (approvedProviders.has('linkedin'))
    add('linkedin', 'https://www.linkedin.com/oauth', env.LINKEDIN_CLIENT_ID);
  if (approvedProviders.has('gitlab')) add('gitlab', 'https://gitlab.com', env.GITLAB_CLIENT_ID);
  if (approvedProviders.has('apple') && env.APPLE_TEAM_ID) {
    add('apple', 'https://appleid.apple.com', env.APPLE_CLIENT_ID, env.APPLE_TEAM_ID);
  }
  return { approvedProviders, registrations, sourceEnvironment };
}

export type UtsImportContinuityReader = () => Promise<AccountImportContinuityRead>;

export function createUtsImportContinuityReader(
  deadline?: AbortSignal,
  read = utsAccountOperator.readImportContinuity
): UtsImportContinuityReader {
  let result: Promise<AccountImportContinuityRead> | undefined;
  return () => (result ??= read(deadline));
}
