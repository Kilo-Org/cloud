import { EVENT_SERVICE_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  createUtsUserGate,
  stsFeedAuthFromEnv,
  utsSocketHeaderState,
  type StsFeedEnv,
  type UserBearerEnv,
  type UtsFeedBinding,
  type UtsSocketRecord,
  type UtsSocketRevocationOutcome,
} from '@kilocode/worker-uts-auth';

export {
  UTS_SOCKET_AUTHORIZATION_DEADLINE_MS,
  UTS_SOCKET_EXPIRES_AT_HEADER,
  UTS_SOCKET_ISSUED_AT_HEADER,
  UTS_SOCKET_KID_HEADER,
  UTS_SOCKET_MAX_UNCHECKED_MS,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
  UTS_SOCKET_RETRY_CLOSE_CODE,
  UTS_SOCKET_SID_HEADER,
  UTS_SOCKET_SUB_HEADER,
  gateUtsSocketFrame,
  nextUtsLivenessAlarm,
  nextUtsSocketAlarm,
  parseUtsSocketHeaders,
  parseUtsSocketLiveness,
  readUtsSocketLiveness,
  revalidateUtsSocket,
  setUtsSocketHeaders,
  utsSessionSchema,
  utsSocketAuthorizationExpired,
  utsSocketHeaderState,
  utsSocketLiveness,
  utsSocketLivenessSchema,
  utsSocketRecheckDue,
  utsSocketUncheckedGap,
  type RevalidateUtsSocketOptions,
  type UtsSession,
  type UtsSocketGateResult,
  type UtsSocketHeaderState,
  type UtsSocketLivenessState,
  type UtsSocketRecord,
  type UtsSocketRevocationChecker,
  type UtsSocketRevocationOutcome,
} from '@kilocode/worker-uts-auth';

/**
 * The UTS contract of `POST /connect-ticket` and the revocation rechecks of its sockets: the
 * ticket opens the caller's own event stream, so a token bound to an organization or acting for
 * someone else is refused.
 */
export const eventServiceUserGate = createUtsUserGate({
  audience: EVENT_SERVICE_AUDIENCE,
  routes: {
    connectTicket: {
      scope: 'event-service:events.subscribe',
      requiresSession: true,
      org: 'forbidden',
    },
  },
});

export type EventServiceFeedEnv = StsFeedEnv & {
  WORKER_ENV?: string;
  UTS_FEED?: UtsFeedBinding;
};

export function eventServiceFeedEnv(env: EventServiceFeedEnv): UserBearerEnv {
  return {
    environment: env.WORKER_ENV,
    feed: env.UTS_FEED,
    feedAuth: stsFeedAuthFromEnv(env, env.WORKER_ENV, 'event-service'),
  };
}

/** The UTS socket record a forwarded upgrade carries, or null for legacy or malformed headers. */
export function utsSocketRecordFromHeaders(headers: Headers): UtsSocketRecord | null {
  const state = utsSocketHeaderState(headers);
  return state.kind === 'valid' ? state.record : null;
}

/**
 * Rechecks one record against the UTS revocation feed. The default refresh read is deliberate:
 * a socket's periodic recheck must observe revocations issued since the last feed copy.
 */
export async function checkUtsSocketRevocation(
  env: EventServiceFeedEnv,
  waitUntil: (promise: Promise<unknown>) => void,
  record: UtsSocketRecord,
  feed: 'refresh' | 'held-only' = 'refresh'
): Promise<UtsSocketRevocationOutcome> {
  const { sub, sid, issuedAt, kid } = record;
  const config = eventServiceFeedEnv(env);
  const result =
    kid === undefined
      ? await eventServiceUserGate.checkSession({ sub, sid, issuedAt }, config, { waitUntil, feed })
      : await eventServiceUserGate.checkTokenRecord(
          { sub, sid, issuedAt, kid },
          config,
          waitUntil,
          feed
        );
  if (result.ok) return 'live';
  return result.status === 401 ? 'revoked' : 'unavailable';
}

export function checkUtsSessionRevocation(
  env: EventServiceFeedEnv,
  record: UtsSocketRecord,
  waitUntil: (promise: Promise<unknown>) => void,
  feed: 'refresh' | 'held-only' = 'refresh'
): Promise<UtsSocketRevocationOutcome> {
  return checkUtsSocketRevocation(env, waitUntil, record, feed);
}
