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

export async function gitTokenServiceAuth(
  path: GitTokenRoute,
  kiloUserId: string,
  organizationId?: string,
  body?: string,
  utsBearer?: string,
  options: { unenrolledFallback?: boolean } = {}
): Promise<{ headers: Record<string, string>; redirect?: 'error' }> {
  // Confirmed Vercel production always resolves `sts`, whatever the switch says, and a production
  // token goes to the service's own origin only.
  const sender = resolveServiceSenderAuth({
    auth: process.env[SENDER_AUTH],
    url: GIT_TOKEN_SERVICE_API_URL,
    productionOrigin: PRODUCTION_ORIGIN,
    runtime: process.env,
  });
  if (utsBearer !== undefined && sender.kind !== 'sts') {
    throw new Error('Git token service browser issuer requires STS workload authentication');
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
      {
        route: path,
        environment: sender.environment === 'development' ? 'staging' : 'production',
        ...(options.unenrolledFallback ? { fallback: 'unenrolled' as const } : {}),
      },
      new TextEncoder().encode(body ?? '')
    );
  } catch {
    throw new Error('Git token service user assertion unavailable');
  }
  return { headers, redirect: 'error' };
}
