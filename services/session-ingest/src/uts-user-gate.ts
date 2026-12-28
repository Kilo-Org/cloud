import {
  createUtsUserGate,
  stsFeedAuthFromEnv,
  type UtsUserGateConfig,
} from '@kilocode/worker-uts-auth';
import {
  developmentScopeEntry,
  SESSION_INGEST_ACTIVE_SESSIONS_READ_SCOPE,
  SESSION_INGEST_DELETE_SCOPE,
  SESSION_INGEST_DEV_CONNECTIONS_MANAGE_SCOPE,
  SESSION_INGEST_DIFF_SCOPE,
  SESSION_INGEST_INSTANCES_READ_SCOPE,
  SESSION_INGEST_LIVE_COMMAND_SCOPE,
  SESSION_INGEST_LIVE_CONNECT_SCOPE,
  SESSION_INGEST_LIVE_REGISTER_SCOPE,
  SESSION_INGEST_RENAME_NOTIFY_SCOPE,
  SESSION_INGEST_RUNTIME_ACTOR,
  SESSION_INGEST_RUNTIME_WRITE_SCOPE,
  SESSION_INGEST_SESSIONS_READ_SCOPE,
  SESSION_INGEST_SESSIONS_SHARE_SCOPE,
  SESSION_INGEST_SESSIONS_WRITE_SCOPE,
} from '@kilocode/uts-contracts';
import type {
  BrowserSessionCheckContext,
  BrowserSessionRecord,
  RecordCheckResult,
} from '@kilocode/verify';

import type { Env } from './env';

/**
 * The one user-route gate of this Worker, at module scope so its verifier, key set and held feed
 * copy serve every later request of the isolate (the middleware and the connection DO share it).
 *
 * `connect` is the account-wide live relay ticket mint. It is personal by construction: the
 * account-wide roster is explicit and revocable through the same `sid`, and no organization token
 * can act for it.
 *
 * `runtime` is a runtime writer's one root session (`src/runtime-ingest.ts`): a token the Cloud
 * Agent workload holds for the session's owner, minted from a live runtime lease.
 */
export type SessionIngestUserRoute =
  | 'read'
  | 'write'
  | 'share'
  | 'diff'
  | 'delete'
  | 'connect'
  | 'instances'
  | 'ingest'
  | 'renameNotify'
  | 'title'
  | 'runtime'
  | 'active-sessions'
  | 'live-register'
  | 'live-command';
export type SessionIngestUtsRoute = SessionIngestUserRoute | 'dev-cli';

const userGateConfig: UtsUserGateConfig<SessionIngestUserRoute> = {
  audience: 'session-ingest',
  routes: {
    read: { scope: SESSION_INGEST_SESSIONS_READ_SCOPE, requiresSession: true, org: 'forbidden' },
    write: { scope: SESSION_INGEST_SESSIONS_WRITE_SCOPE, requiresSession: true, org: 'forbidden' },
    ingest: { scope: SESSION_INGEST_SESSIONS_WRITE_SCOPE, requiresSession: true, org: 'optional' },
    // The reported title of the caller's own personal session: the same row a `sessions.write`
    // ingest already titles. The handler restricts a UTS bearer to personal rows.
    title: { scope: SESSION_INGEST_SESSIONS_WRITE_SCOPE, requiresSession: true, org: 'forbidden' },
    share: { scope: SESSION_INGEST_SESSIONS_SHARE_SCOPE, requiresSession: true, org: 'forbidden' },
    diff: { scope: SESSION_INGEST_DIFF_SCOPE, requiresSession: true, org: 'forbidden' },
    'active-sessions': {
      scope: SESSION_INGEST_ACTIVE_SESSIONS_READ_SCOPE,
      requiresSession: true,
      org: 'optional',
    },
    'live-register': {
      scope: SESSION_INGEST_LIVE_REGISTER_SCOPE,
      requiresSession: true,
      org: 'optional',
    },
    'live-command': {
      scope: SESSION_INGEST_LIVE_COMMAND_SCOPE,
      requiresSession: true,
      org: 'optional',
    },
    delete: { scope: SESSION_INGEST_DELETE_SCOPE, requiresSession: true, org: 'forbidden' },
    connect: {
      scope: SESSION_INGEST_LIVE_CONNECT_SCOPE,
      requiresSession: true,
      org: 'forbidden',
    },
    instances: {
      scope: SESSION_INGEST_INSTANCES_READ_SCOPE,
      requiresSession: true,
      org: 'forbidden',
    },
    renameNotify: {
      scope: SESSION_INGEST_RENAME_NOTIFY_SCOPE,
      requiresSession: true,
      org: 'forbidden',
    },
    runtime: {
      scope: SESSION_INGEST_RUNTIME_WRITE_SCOPE,
      requiresSession: true,
      org: 'optional',
      runtimeActor: SESSION_INGEST_RUNTIME_ACTOR,
    },
  },
};

export const userGate = createUtsUserGate(userGateConfig);

// The account-wide fixture socket has a separate scope issued only by local UTS.
export const developmentUserGate = createUtsUserGate({
  ...userGateConfig,
  routes: {
    ...userGateConfig.routes,
    'dev-cli': {
      scope: SESSION_INGEST_DEV_CONNECTIONS_MANAGE_SCOPE,
      requiresSession: true,
      org: 'forbidden',
    },
  },
  scopeRegistry: developmentScopeEntry,
});

export function userBearerEnv(env: Env) {
  return {
    environment: env.WORKER_ENV,
    feed: env.UTS_FEED,
    feedAuth: stsFeedAuthFromEnv(env, env.WORKER_ENV, 'session-ingest'),
  };
}

/**
 * Re-check a record this Worker authenticated earlier against the live revocation feed. Only a
 * record that already names a verified subject and grant reaches here; a check that cannot run is
 * unavailable, never allowed.
 */
export function checkUtsSession(
  env: Env,
  record: BrowserSessionRecord & { kid?: string; organizationId?: string | null },
  waitUntil: (promise: Promise<unknown>) => void,
  feed?: BrowserSessionCheckContext['feed']
): Promise<RecordCheckResult> {
  const org = record.org ?? record.organizationId;
  const orgField = org !== undefined && org !== null ? { org } : {};
  if (record.kid !== undefined) {
    return userGate.checkTokenRecord(
      { sub: record.sub, sid: record.sid, issuedAt: record.issuedAt, kid: record.kid, ...orgField },
      userBearerEnv(env),
      waitUntil,
      feed
    );
  }
  return userGate.checkSession(
    { sub: record.sub, sid: record.sid, issuedAt: record.issuedAt, ...orgField },
    userBearerEnv(env),
    { waitUntil, feed }
  );
}
