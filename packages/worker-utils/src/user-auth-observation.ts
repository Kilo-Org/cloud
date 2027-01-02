import { isInternalAuthObservationEnabled } from './internal-auth-observation';
import { createMinuteBucketAggregator } from './minute-bucket-aggregator';

export const USER_AUTH_OBSERVATION_EVENT = 'kilo_user_auth';

export const USER_AUTH_KINDS = ['legacy', 'uts'] as const;
export type UserAuthKind = (typeof USER_AUTH_KINDS)[number];

export type UserAuthLine = {
  event: typeof USER_AUTH_OBSERVATION_EVENT;
  v: 1;
  receiver: string;
  route: string;
  kind: UserAuthKind;
  minute: number;
  count: number;
};

/** Receives each line this module would log; see `observeUserAuth`. */
export type UserAuthSink = (line: UserAuthLine) => void;

type UserAuthBucketFields = {
  receiver: string;
  route: string;
  kind: UserAuthKind;
};

/** Writes one line; the aggregator catches serialization and logging failures. */
function writeUserAuthLine(line: UserAuthLine): void {
  console.info(JSON.stringify(line));
}

/**
 * One bucket per (receiver, route, kind) of the current minute. A Worker isolate keeps it across
 * requests.
 */
const aggregator = createMinuteBucketAggregator<UserAuthBucketFields, UserAuthLine>({
  buildLine: (fields, minute, count) => ({
    event: USER_AUTH_OBSERVATION_EVENT,
    v: 1,
    receiver: fields.receiver,
    route: fields.route,
    kind: fields.kind,
    minute,
    count,
  }),
  writeLine: writeUserAuthLine,
});

/**
 * Reports one cryptographically verified user bearer. `kind` names which bearer verified it;
 * never a credential, header, user id, or path.
 *
 * Positional arguments keep the enabled path to one string key and one map update. Never throws.
 */
export function observeUserAuth(
  receiver: string,
  route: string,
  kind: UserAuthKind,
  sink?: UserAuthSink
): void {
  try {
    if (!isInternalAuthObservationEnabled()) return;
    const minute = Math.floor(Date.now() / 60_000) * 60;
    const key = `${receiver}|${route}|${kind}`;
    aggregator.observe(key, minute, { receiver, route, kind }, sink);
  } catch {
    // Dropped; the verdict stands.
  }
}

/** Test hook: forget every bucket without writing. */
export function resetUserAuthObservation(): void {
  aggregator.reset();
}
