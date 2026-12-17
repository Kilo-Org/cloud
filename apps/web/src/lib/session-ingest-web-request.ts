import 'server-only';

import {
  SESSION_INGEST_PRODUCTION_ORIGIN,
  STS_SESSION_INGEST_SESSION_RENAME_NOTIFY,
  type STS_SESSION_INGEST_WORKSPACE_UPDATES_NOTIFY,
  type STS_SESSION_INGEST_ACTIVE_SESSIONS_READ,
} from '@kilocode/sts-contracts';
import { SESSION_INGEST_WORKER_URL } from '@kilocode/web-shared/lib/config.server';
import {
  resolveServiceSenderAuth,
  serviceSenderHeaders,
  serviceSenderRefusalMessage,
  type ServiceSenderAuth,
} from '@kilocode/web-shared/lib/service-sender-auth';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import { SESSION_INGEST_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  generateBoundedInternalServiceToken,
  generatePurposeLabelledInternalServiceToken,
} from '@/lib/auth/kilo-token-signing';

type RouteScope =
  | typeof STS_SESSION_INGEST_ACTIVE_SESSIONS_READ
  | typeof STS_SESSION_INGEST_SESSION_RENAME_NOTIFY
  | typeof STS_SESSION_INGEST_WORKSPACE_UPDATES_NOTIFY;

const senderConfig = {
  url: SESSION_INGEST_WORKER_URL,
  productionOrigin: SESSION_INGEST_PRODUCTION_ORIGIN,
  runtime: process.env,
};
const sender = resolveServiceSenderAuth(senderConfig);
const scopedRenameSender = resolveServiceSenderAuth({ ...senderConfig, localSts: true });

/** The origin of one send: the validated production origin, or the configured Worker URL. */
function sendOrigin(sender: ServiceSenderAuth): string {
  return sender.kind === 'sts' && sender.environment === 'production'
    ? SESSION_INGEST_PRODUCTION_ORIGIN
    : SESSION_INGEST_WORKER_URL.replace(/\/+$/, '');
}

/** Rejects missing production configuration instead of returning an empty read. */
export function assertSessionIngestWebDestination(): void {
  if (sender.kind === 'legacy') return;
  throw new Error(
    sender.kind === 'refused'
      ? serviceSenderRefusalMessage('SESSION_INGEST_WORKER_URL', sender.reason)
      : 'Session Ingest STS needs a receiver URL'
  );
}

async function buildSessionIngestWebRequest(
  path: `/api/${string}`,
  userHeaders: () => Promise<Record<string, string>>,
  request: RouteScope,
  label: string,
  sender: ServiceSenderAuth
): Promise<{ url: string; init: { headers: Record<string, string>; redirect?: 'error' } }> {
  const headers = await serviceSenderHeaders({
    sender,
    variable: 'SESSION_INGEST_WORKER_URL',
    label,
    request,
    authorizationHeader: INTERNAL_SERVICE_AUTHORIZATION_HEADER,
    legacyHeaders: userHeaders,
  });
  if (sender.kind === 'sts') {
    // The service credential authenticates Web, not the user who owns the session.
    return {
      url: `${sendOrigin(sender)}${path}`,
      init: { headers: { ...(await userHeaders()), ...headers }, redirect: 'error' },
    };
  }
  return { url: `${SESSION_INGEST_WORKER_URL}${path}`, init: { headers } };
}

export async function sessionIngestWebRequest(
  path: `/api/${string}`,
  userId: string,
  request: RouteScope
): Promise<{ url: string; init: { headers: Record<string, string>; redirect?: 'error' } }> {
  return buildSessionIngestWebRequest(
    path,
    async () => ({
      // The rename relay must name internal-service provenance even while bounded issuance is
      // off, so a grandfathered personal rename survives the receiver-first step.
      Authorization: `Bearer ${
        request.scope === STS_SESSION_INGEST_SESSION_RENAME_NOTIFY.scope
          ? await generatePurposeLabelledInternalServiceToken(userId, {
              audience: SESSION_INGEST_AUDIENCE,
              expiresIn: 60 * 60,
            })
          : await generateBoundedInternalServiceToken(userId, {
              audience: SESSION_INGEST_AUDIENCE,
              expiresIn: 60 * 60,
            })
      }`,
    }),
    request,
    'session ingest web routes',
    sender
  );
}

/**
 * A scoped browser bearer in `Authorization` plus the route's required STS service credential.
 * The two proofs are independent: the UTS token names the user and their browser session, and the
 * STS token names the Web workload. A deployment whose sender is not `sts` cannot satisfy the
 * selected receiver arm, so the request is refused instead of falling back to the shared secret.
 */
export async function sessionIngestWebRequestWithUserBearer(
  path: `/api/${string}`,
  userBearer: string,
  request: RouteScope
): Promise<{ url: string; init: { headers: Record<string, string>; redirect?: 'error' } }> {
  if (scopedRenameSender.kind !== 'sts') {
    throw new Error(
      scopedRenameSender.kind === 'refused'
        ? serviceSenderRefusalMessage('SESSION_INGEST_WORKER_URL', scopedRenameSender.reason)
        : 'Scoped Session Ingest rename requires STS'
    );
  }
  return buildSessionIngestWebRequest(
    path,
    async () => ({ Authorization: `Bearer ${userBearer}` }),
    request,
    'session ingest rename notify',
    scopedRenameSender
  );
}
