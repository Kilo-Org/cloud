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
  serviceSenderRefusalMessage,
} from '@kilocode/web-shared/lib/service-sender-auth';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import { SESSION_INGEST_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { generateBoundedInternalServiceToken } from '@/lib/auth/kilo-token-signing';

type RouteScope =
  | typeof STS_SESSION_INGEST_ACTIVE_SESSIONS_READ
  | typeof STS_SESSION_INGEST_SESSION_RENAME_NOTIFY;

const SENDER_VARIABLE = 'SESSION_INGEST_WEB_ROUTES_SENDER_AUTH';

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

/**
 * Refuses a deployment that switched the sender away from `legacy` while no
 * receiver URL is configured. Callers answer the legacy "no source" state with
 * an empty read; a switched deployment must report the configuration instead,
 * because its callers expect a service credential and none can be minted.
 */
export function assertSessionIngestWebDestination(): void {
  if (sender.kind === 'legacy') return;
  throw new Error(
    sender.kind === 'refused'
      ? serviceSenderRefusalMessage(SENDER_VARIABLE, sender.reason)
      : `${SENDER_VARIABLE}=${sender.kind} needs a session ingest receiver URL`
  );
}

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
    variable: SENDER_VARIABLE,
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
