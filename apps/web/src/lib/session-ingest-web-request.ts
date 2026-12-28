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

const sender = resolveServiceSenderAuth({
  auth: 'sts',
  url: SESSION_INGEST_WORKER_URL,
  productionOrigin: SESSION_INGEST_PRODUCTION_ORIGIN,
  runtime: process.env,
});

/** The origin of one send: the validated production origin, or the configured Worker URL. */
function sendOrigin(sender: ServiceSenderAuth): string {
  return sender.kind === 'sts' && sender.environment === 'production'
    ? SESSION_INGEST_PRODUCTION_ORIGIN
    : SESSION_INGEST_WORKER_URL.replace(/\/+$/, '');
}

/** Rejects missing production configuration instead of returning an empty read. */
export function assertSessionIngestWebDestination(): void {
  const production =
    process.env.VERCEL_ENV === 'production' || process.env.VERCEL_TARGET_ENV === 'production';
  if (!production && !SESSION_INGEST_WORKER_URL) return;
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
  label: string
): Promise<{ url: string; init: { headers: Record<string, string>; redirect: 'error' } }> {
  const serviceHeaders = serviceSenderHeaders({
    sender,
    variable: 'SESSION_INGEST_WORKER_URL',
    label,
    request,
    authorizationHeader: INTERNAL_SERVICE_AUTHORIZATION_HEADER,
  });
  // A refused sender is known before any credential mint; stop before
  // preparing the user assertion as well.
  if (sender.kind === 'refused') await serviceHeaders;
  // The service credential authenticates Web, not the user who owns the session.
  // Both credentials are independent, so they are minted concurrently.
  const [headers, userAuthHeaders] = await Promise.all([serviceHeaders, userHeaders()]);
  return {
    url: `${sendOrigin(sender)}${path}`,
    init: { headers: { ...userAuthHeaders, ...headers }, redirect: 'error' },
  };
}

export async function sessionIngestWebRequest(
  path: `/api/${string}`,
  userId: string,
  request: RouteScope
): Promise<{ url: string; init: { headers: Record<string, string>; redirect: 'error' } }> {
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
    'session ingest web routes'
  );
}

/**
 * A scoped browser bearer in `Authorization` plus the route's required STS service credential.
 * The two proofs are independent: the UTS token names the user and their browser session, and the
 * STS token names the Web workload.
 */
export async function sessionIngestWebRequestWithUserBearer(
  path: `/api/${string}`,
  userBearer: string,
  request: RouteScope
): Promise<{ url: string; init: { headers: Record<string, string>; redirect: 'error' } }> {
  return buildSessionIngestWebRequest(
    path,
    async () => ({ Authorization: `Bearer ${userBearer}` }),
    request,
    'session ingest rename notify'
  );
}
