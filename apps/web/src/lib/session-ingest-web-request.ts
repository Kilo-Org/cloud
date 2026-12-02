import 'server-only';

import {
  SESSION_INGEST_PRODUCTION_ORIGIN,
  type STS_SESSION_INGEST_ACTIVE_SESSIONS_READ,
  type STS_SESSION_INGEST_SESSION_RENAME_NOTIFY,
} from '@kilocode/sts-contracts';
import {
  SESSION_INGEST_WEB_ROUTES_SENDER_AUTH,
  SESSION_INGEST_WORKER_URL,
} from '@kilocode/web-shared/lib/config.server';
import {
  resolveServiceSenderAuth,
  serviceSenderHeaders,
} from '@kilocode/web-shared/lib/service-sender-auth';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import { SESSION_INGEST_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { generateBoundedInternalServiceToken } from '@/lib/auth/kilo-token-signing';

type RouteScope =
  | typeof STS_SESSION_INGEST_ACTIVE_SESSIONS_READ
  | typeof STS_SESSION_INGEST_SESSION_RENAME_NOTIFY;

const stsOrigin =
  SESSION_INGEST_WORKER_URL === SESSION_INGEST_PRODUCTION_ORIGIN ||
  SESSION_INGEST_WORKER_URL === `${SESSION_INGEST_PRODUCTION_ORIGIN}/`
    ? SESSION_INGEST_PRODUCTION_ORIGIN
    : '';
const sender = resolveServiceSenderAuth({
  auth: SESSION_INGEST_WEB_ROUTES_SENDER_AUTH,
  url: stsOrigin,
  runtime: process.env,
});

export async function sessionIngestWebRequest(
  path: `/api/${string}`,
  userId: string,
  request: RouteScope
): Promise<{ url: string; init: { headers: Record<string, string>; redirect?: 'error' } }> {
  const userHeaders = async () => ({
    Authorization: `Bearer ${await generateBoundedInternalServiceToken(userId, {
      audience: SESSION_INGEST_AUDIENCE,
      expiresIn: 60 * 60,
    })}`,
  });
  const headers = await serviceSenderHeaders({
    sender,
    variable: 'SESSION_INGEST_WEB_ROUTES_SENDER_AUTH',
    label: 'session ingest web routes',
    request,
    authorizationHeader: INTERNAL_SERVICE_AUTHORIZATION_HEADER,
    legacyHeaders: userHeaders,
  });
  if (sender.kind === 'sts') {
    // The service credential authenticates Web, not the user who owns the session.
    return {
      url: `${stsOrigin}${path}`,
      init: { headers: { ...(await userHeaders()), ...headers }, redirect: 'error' },
    };
  }
  return { url: `${SESSION_INGEST_WORKER_URL}${path}`, init: { headers } };
}
