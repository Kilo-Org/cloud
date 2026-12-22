import type { UtsSocketRecord, UtsSocketRevocationOutcome } from '@kilocode/uts-contracts';
import type { BrowserSessionCheckContext, RecordCheckResult, WaitUntil } from '@kilocode/verify';
import type { UserBearerEnv } from './shared';

export {
  gateUtsSocketFrame,
  nextUtsLivenessAlarm,
  setUtsSocketHeaders,
  utsSocketAuthorizationExpired,
  utsSocketHeaderState,
  utsSocketLiveness,
  utsSocketLivenessSchema,
  utsSocketRecheckDue,
  utsSocketRecordFromHeaders,
  utsSocketRecordFromLiveness,
  utsSocketRecordSchema,
  utsSocketUncheckedGap,
  UTS_SOCKET_AUTHORIZATION_DEADLINE_MS,
  UTS_SOCKET_EXPIRES_AT_HEADER,
  UTS_SOCKET_ISSUED_AT_HEADER,
  UTS_SOCKET_KID_HEADER,
  UTS_SOCKET_MAX_UNCHECKED_MS,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
  UTS_SOCKET_RETRY_CLOSE_CODE,
  UTS_SOCKET_SID_HEADER,
  UTS_SOCKET_SUB_HEADER,
  type UtsSocketGateResult,
  type UtsSocketHeaderState,
  type UtsSocketLivenessState,
  type UtsSocketRecord,
  type UtsSocketRevocationChecker,
  type UtsSocketRevocationOutcome,
  type UtsSocketSessionRecord,
} from '@kilocode/uts-contracts';

export type UtsSocketRevocationFeed = NonNullable<BrowserSessionCheckContext['feed']>;

/** The structural slice of a user gate that checks one already-authenticated socket record. */
export type UtsSocketRevocationGate = {
  checkTokenRecord(
    record: { sub: string; sid: string; issuedAt: number; kid: string },
    env: UserBearerEnv,
    waitUntil: WaitUntil,
    feed?: UtsSocketRevocationFeed
  ): Promise<RecordCheckResult>;
  checkSession(
    record: { sub: string; sid: string; issuedAt: number },
    env: UserBearerEnv,
    ctx: { waitUntil: WaitUntil; feed?: UtsSocketRevocationFeed }
  ): Promise<RecordCheckResult>;
};

/**
 * Rechecks one socket record against the UTS revocation feed through the service's own gate
 * configuration. Only a 401 is a revocation; every other failed check leaves the socket
 * unavailable for a retry instead of treating it as live.
 */
export async function checkUtsSocketRecordRevocation(
  gate: UtsSocketRevocationGate,
  env: UserBearerEnv,
  waitUntil: WaitUntil,
  record: UtsSocketRecord,
  feed?: UtsSocketRevocationFeed
): Promise<UtsSocketRevocationOutcome> {
  const { sub, sid, issuedAt, kid } = record;
  const result =
    kid === undefined
      ? await gate.checkSession(
          { sub, sid, issuedAt },
          env,
          feed === undefined ? { waitUntil } : { waitUntil, feed }
        )
      : await gate.checkTokenRecord({ sub, sid, issuedAt, kid }, env, waitUntil, feed);
  if (result.ok) return 'live';
  return result.status === 401 ? 'revoked' : 'unavailable';
}
