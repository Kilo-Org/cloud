import 'server-only';

import { GIT_TOKEN_SERVICE_API_URL } from '@kilocode/web-shared/lib/config.server';
import { createVercelStsSecretReader } from '@kilocode/web-shared/lib/sts-secret-transport';
import {
  resolveServiceSenderAuth,
  serviceSenderHeaders,
} from '@kilocode/web-shared/lib/service-sender-auth';
import { STS_GIT_TOKEN_SERVICE_ROUTES } from '@kilocode/sts-contracts';
import {
  GIT_TOKEN_LEGACY_AUDIENCES,
  readGitAssertionSigningKey,
  signGitUserAssertion,
  type GitTokenRoute,
} from '@kilocode/worker-utils/git-token-assertion';
import {
  GIT_TOKEN_USER_ASSERTION_HEADER,
  INTERNAL_SERVICE_AUTHORIZATION_HEADER,
} from '@kilocode/worker-utils/internal-auth-observation';
import {
  generateBoundedInternalServiceToken,
  generateInternalServiceToken,
  TOKEN_EXPIRY,
} from '@/lib/auth/kilo-token-signing';

const SENDER_AUTH = 'GIT_TOKEN_SERVICE_SENDER_AUTH';
const SIGNING_KEY_NAME = 'GIT_TOKEN_SERVICE_WEB_ASSERTION_KEY';
const PRODUCTION_ORIGIN = 'https://git-token-service.kilosessions.ai';

const readBundleSecret = createVercelStsSecretReader(new Set([SIGNING_KEY_NAME]));

function confirmedProduction(): boolean {
  return process.env.VERCEL_ENV === 'production' && process.env.VERCEL_TARGET_ENV === 'production';
}

export async function gitTokenServiceAuth(
  path: GitTokenRoute,
  kiloUserId: string,
  organizationId?: string,
  body?: string,
  utsBearer?: string
): Promise<{ headers: Record<string, string>; redirect?: 'error' }> {
  // Confirmed Vercel production always sends only an STS token, whatever the switch says.
  const sender = resolveServiceSenderAuth({
    auth: confirmedProduction() ? 'sts' : process.env[SENDER_AUTH],
    url: GIT_TOKEN_SERVICE_API_URL,
    runtime: process.env,
  });
  if (utsBearer !== undefined && sender.kind !== 'sts') {
    throw new Error('Git token service browser issuer requires STS workload authentication');
  }
  if (sender.kind === 'sts') {
    const url = new URL(GIT_TOKEN_SERVICE_API_URL);
    if (
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash ||
      (sender.environment === 'production' && url.origin !== PRODUCTION_ORIGIN)
    )
      throw new Error('Invalid Git token service STS destination');
  }
  const headers = await serviceSenderHeaders({
    sender,
    variable: SENDER_AUTH,
    label: 'Git token service',
    request: STS_GIT_TOKEN_SERVICE_ROUTES[path],
    authorizationHeader: INTERNAL_SERVICE_AUTHORIZATION_HEADER,
    legacyHeaders: async () => {
      const options = {
        expiresIn: TOKEN_EXPIRY.fiveMinutes,
        organizationId,
      };
      const legacy =
        path === '/internal/bitbucket/workspace-access-token'
          ? await generateInternalServiceToken(kiloUserId, {
              ...options,
              audience: GIT_TOKEN_LEGACY_AUDIENCES[path],
            })
          : await generateBoundedInternalServiceToken(kiloUserId, {
              ...options,
              audience: GIT_TOKEN_LEGACY_AUDIENCES[path],
            });
      return { Authorization: `Bearer ${legacy}` };
    },
  });
  if (sender.kind !== 'sts') return { headers };
  if (utsBearer !== undefined) {
    headers[GIT_TOKEN_USER_ASSERTION_HEADER] = utsBearer;
    return { headers, redirect: 'error' };
  }
  try {
    const key = await readGitAssertionSigningKey(await readBundleSecret(SIGNING_KEY_NAME));
    headers[GIT_TOKEN_USER_ASSERTION_HEADER] = await signGitUserAssertion(
      key,
      { kiloUserId, organizationId },
      { route: path, environment: sender.environment === 'development' ? 'staging' : 'production' },
      new TextEncoder().encode(body ?? '')
    );
  } catch {
    throw new Error('Git token service user assertion unavailable');
  }
  return { headers, redirect: 'error' };
}
