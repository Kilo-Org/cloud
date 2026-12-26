import {
  checkUtsSocketRevocation as checkSharedUtsSocketRevocation,
  createUtsUserGate,
} from '@kilocode/worker-uts-auth';
import {
  CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE,
  type UtsSocketRecord,
  type UtsSocketRevocationOutcome,
} from '@kilocode/uts-contracts';
import { cloudAgentFeedEnv, type CloudAgentFeedEnv } from './uts/feed-auth.js';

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
  invalidateUtsSocketLiveness,
  nextUtsLivenessAlarm,
  nextUtsSocketAlarm,
  readUtsSocketLiveness,
  recheckUtsSockets,
  revalidateUtsSocket,
  setUtsSocketHeaders,
  utsSessionSchema,
  utsSocketAuthorizationExpired,
  utsSocketHeaderState,
  utsSocketLiveness,
  utsSocketLivenessSchema,
  utsSocketRecordFromHeaders,
  utsSocketRecordSchema,
  utsSocketRecheckDue,
  utsSocketUncheckedGap,
  type RevalidateUtsSocketOptions,
  type UtsSession,
  type UtsSocketGateResult,
  type UtsSocketHeaderState,
  type UtsSocketLivenessState,
  type UtsSocketRevocationChecker,
} from '@kilocode/worker-uts-auth';
export type { UtsSocketRecord, UtsSocketRevocationOutcome };

// `checkSession` reads only the feed configuration; the route table exists
// for the gate's shape and is never decided on here.
const gate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: {
    read: { scope: CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE, requiresSession: true, org: 'forbidden' },
  },
});

/**
 * Rechecks one record against the UTS revocation feed. The default refresh read is deliberate:
 * a socket's periodic recheck must observe revocations issued since the last feed copy.
 */
export function checkUtsSocketRevocation(
  env: CloudAgentFeedEnv,
  waitUntil: (promise: Promise<unknown>) => void,
  record: UtsSocketRecord,
  feed: 'refresh' | 'held-only' = 'refresh'
): Promise<UtsSocketRevocationOutcome> {
  return checkSharedUtsSocketRevocation(gate, cloudAgentFeedEnv(env), waitUntil, record, feed);
}
