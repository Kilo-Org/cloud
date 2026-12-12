import 'server-only';

import {
  SESSION_INGEST_PRODUCTION_ORIGIN,
  STS_SESSION_INGEST_SESSION_RENAME_NOTIFY,
  type STS_SESSION_INGEST_WORKSPACE_UPDATES_NOTIFY,
  type STS_SESSION_INGEST_ACTIVE_SESSIONS_READ,
} from '@kilocode/sts-contracts';
import {
  SESSION_INGEST_WEB_ROUTES_SENDER_AUTH,
  SESSION_INGEST_WORKER_URL,
} from '@kilocode/web-shared/lib/config.server';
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

const SENDER_VARIABLE = 'SESSION_INGEST_WEB_ROUTES_SENDER_AUTH';
const RENAME_SENDER_VARIABLE = 'SESSION_INGEST_RENAME_SENDER_AUTH';

// Confirmed Vercel production always resolves `sts` inside `resolveServiceSenderAuth`, whatever
// either switch says, and a production token goes to the Worker's production origin only. Local
// development keeps its loopback Worker.
const sender = resolveServiceSenderAuth({
  auth: SESSION_INGEST_WEB_ROUTES_SENDER_AUTH,
  url: SESSION_INGEST_WORKER_URL,
  productionOrigin: SESSION_INGEST_PRODUCTION_ORIGIN,
  runtime: process.env,
});
// The scoped rename arm's own switch: activation does not flip the shared Web-route sender
// (and therefore does not depend on the separate active-sessions grant).
const renameSender = resolveServiceSenderAuth({
  // Read directly rather than through config.server: the rename switch is only meaningful to
  // this module, and unrelated config mocks must not need to grow for it.
  auth: process.env.SESSION_INGEST_RENAME_SENDER_AUTH,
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

async function buildSessionIngestWebRequest(
  path: `/api/${string}`,
  userHeaders: () => Promise<Record<string, string>>,
  request: RouteScope,
  config: { sender: ServiceSenderAuth; variable: string; label: string }
): Promise<{ url: string; init: { headers: Record<string, string>; redirect?: 'error' } }> {
  const headers = await serviceSenderHeaders({
    sender: config.sender,
    variable: config.variable,
    label: config.label,
    request,
    authorizationHeader: INTERNAL_SERVICE_AUTHORIZATION_HEADER,
    legacyHeaders: userHeaders,
  });
  if (config.sender.kind === 'sts') {
    // The service credential authenticates Web, not the user who owns the session.
    return {
      url: `${sendOrigin(config.sender)}${path}`,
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
    { sender, variable: SENDER_VARIABLE, label: 'session ingest web routes' }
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
  if (renameSender.kind !== 'sts') {
    throw new Error(
      renameSender.kind === 'refused'
        ? serviceSenderRefusalMessage(RENAME_SENDER_VARIABLE, renameSender.reason)
        : `${RENAME_SENDER_VARIABLE} must be sts for the scoped Session Ingest arm`
    );
  }
  return buildSessionIngestWebRequest(
    path,
    async () => ({ Authorization: `Bearer ${userBearer}` }),
    request,
    {
      sender: renameSender,
      variable: RENAME_SENDER_VARIABLE,
      label: 'session ingest rename notify',
    }
  );
}
