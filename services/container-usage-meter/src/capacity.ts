import {
  container_usage_interval,
  kilocode_users,
  organizations,
  type WorkerDb,
} from '@kilocode/db';
import { and, eq, gt, like, ne, notLike, or, sql, type SQL } from 'drizzle-orm';
import {
  DEFAULT_BILLING_HEARTBEAT_SECONDS,
  DEFAULT_STALE_INTERVAL_GRACE_SECONDS,
  type RecordStartInput,
} from '@kilocode/container-usage';
import {
  CLOUD_AGENT_SERVICE_PREFIX,
  CODE_REVIEW_ORIGIN,
  CODE_REVIEW_SANDBOX_ID_PREFIX,
} from '@kilocode/worker-utils/cloud-agent-compute';

export const USER_CONTAINER_LIMIT = 20;
export const LOW_BALANCE_CONTAINER_LIMIT = 3;
export const FUNDED_CONTAINER_MINIMUM_MICRODOLLARS = 3_000_000;
export const ORGANIZATION_CONTAINER_LIMIT = 50;

/**
 * A live container heartbeats every 300 s in production. Two missed heartbeats
 * plus margin excludes intervals the 15-minute stale sweep has not closed yet.
 */
const LIVE_INTERVAL_WINDOW_SECONDS = Math.min(
  2 * DEFAULT_BILLING_HEARTBEAT_SECONDS + 60,
  DEFAULT_STALE_INTERVAL_GRACE_SECONDS
);
const LIVE_INTERVAL_WINDOW = sql`now() - make_interval(secs => ${LIVE_INTERVAL_WINDOW_SECONDS})`;
const CLOUD_AGENT_SERVICE_PATTERN = `${CLOUD_AGENT_SERVICE_PREFIX}%`;
const CODE_REVIEW_SERVICE_PATTERN = `%${CODE_REVIEW_ORIGIN}%`;
const CODE_REVIEW_INSTANCE_PATTERN = `${CODE_REVIEW_SANDBOX_ID_PREFIX}%`;

type Transaction = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];
type CapacityRequest = Pick<RecordStartInput, 'subject' | 'actor' | 'instanceId' | 'metadata'>;
type CapacitySubject = RecordStartInput['subject'];
type CapacityStateRow = { balance?: bigint | number | string } & Record<string, unknown>;

type CapacityScope = {
  subject: CapacitySubject;
  filter: SQL | undefined;
  limit: (balance: number) => number;
};

export type ContainerLimitRejection = {
  kind: 'rejected';
  code: 'container_limit_reached';
  message: string;
};

function isExempt(request: CapacityRequest): boolean {
  return (
    request.metadata?.origin === CODE_REVIEW_ORIGIN ||
    request.instanceId.startsWith(CODE_REVIEW_SANDBOX_ID_PREFIX)
  );
}

/**
 * A human start counts against the user's cross-account cap and, for an
 * organization, the organization cap. A personal bot start counts against its
 * user's cap, while an organization bot keeps only the organization cap.
 * Human and personal bot intervals share one per-user cap.
 */
function capacityScopes(request: CapacityRequest): CapacityScope[] {
  const scopes: CapacityScope[] = [];
  const userId =
    request.actor.type === 'user'
      ? request.actor.id
      : request.subject.type === 'user'
        ? request.subject.id
        : undefined;
  if (userId) {
    scopes.push({
      subject: { type: 'user', id: userId },
      filter: or(
        and(
          eq(container_usage_interval.actor_type, 'user'),
          eq(container_usage_interval.actor_id, userId)
        ),
        and(
          eq(container_usage_interval.subject_type, 'user'),
          eq(container_usage_interval.subject_id, userId)
        )
      ),
      limit: balance =>
        balance < FUNDED_CONTAINER_MINIMUM_MICRODOLLARS
          ? LOW_BALANCE_CONTAINER_LIMIT
          : USER_CONTAINER_LIMIT,
    });
  }
  if (request.subject.type === 'org') {
    scopes.push({
      subject: request.subject,
      filter: and(
        eq(container_usage_interval.subject_type, 'org'),
        eq(container_usage_interval.subject_id, request.subject.id)
      ),
      limit: () => ORGANIZATION_CONTAINER_LIMIT,
    });
  }
  return scopes;
}

/**
 * Serializes admissions that share a cap. The lock is held until the
 * transaction ends, so the next admission counts the interval this one opens.
 * Sorted keys acquired in one ordered statement keep two admissions from
 * waiting on each other while avoiding a round trip per scope.
 */
async function lockScopes(tx: Transaction, scopes: CapacityScope[]): Promise<void> {
  const keys = [
    ...new Set(scopes.map(scope => `container-capacity:${scope.subject.type}:${scope.subject.id}`)),
  ].sort();
  await tx.execute(sql`
    WITH ordered_keys AS MATERIALIZED (
      SELECT lock_key, ord
      FROM unnest(${sql.param(keys)}::text[]) WITH ORDINALITY AS t(lock_key, ord)
      ORDER BY ord
    )
    SELECT pg_advisory_xact_lock(hashtextextended(lock_key, 0))
    FROM ordered_keys
  `);
}

function liveContainersPredicate(instanceId: string, filter: SQL | undefined): SQL {
  const predicates: SQL[] = [
    eq(container_usage_interval.status, 'open'),
    gt(container_usage_interval.last_seen_at, LIVE_INTERVAL_WINDOW),
    like(container_usage_interval.service, CLOUD_AGENT_SERVICE_PATTERN),
    notLike(container_usage_interval.service, CODE_REVIEW_SERVICE_PATTERN),
    notLike(container_usage_interval.instance_id, CODE_REVIEW_INSTANCE_PATTERN),
    sql`coalesce(${container_usage_interval.metadata}->>'origin', '') <> ${CODE_REVIEW_ORIGIN}`,
    // A restarted sandbox can still have an open interval from its previous container.
    ne(container_usage_interval.instance_id, instanceId),
  ];
  if (filter) predicates.unshift(filter);
  return sql.join(predicates, sql` AND `);
}

/**
 * Reads the account balance (for humans and personal bots) and every scoped live-container count
 * in one statement after the locks are held. Scalar subqueries keep the same
 * partial-index scans as separate count queries without extra round trips.
 */
async function readCapacityState(
  tx: Transaction,
  request: CapacityRequest,
  scopes: CapacityScope[]
): Promise<{ balance: number; live: number[] }> {
  const fields: SQL[] = [];
  const needsBalance =
    request.actor.type === 'user' ||
    (request.actor.type === 'bot' && request.subject.type === 'user');
  if (needsBalance) {
    const account = request.subject.type === 'org' ? organizations : kilocode_users;
    fields.push(sql`
      coalesce((
        SELECT ${account.total_microdollars_acquired} - ${account.microdollars_used}
        FROM ${account}
        WHERE ${eq(account.id, request.subject.id)}
      ), 0)::bigint AS balance
    `);
  }
  scopes.forEach((scope, index) => {
    fields.push(sql`
      (SELECT count(*)
       FROM ${container_usage_interval}
       WHERE ${liveContainersPredicate(request.instanceId, scope.filter)})::int AS live_${sql.raw(String(index))}
    `);
  });
  const result = await tx.execute<CapacityStateRow>(sql`SELECT ${sql.join(fields, sql`, `)}`);
  const row = result.rows[0];
  return {
    balance: Number(row?.balance ?? 0),
    live: scopes.map((_, index) => Number(row?.[`live_${index}`] ?? 0)),
  };
}

/**
 * Caps concurrent Cloud Agent containers per user and per organization. The
 * caller must run this in a read-committed transaction that then opens the
 * interval, so each count after the lock sees every interval admitted before.
 */
export async function checkContainerCapacity(
  tx: Transaction,
  request: CapacityRequest
): Promise<ContainerLimitRejection | undefined> {
  if (isExempt(request)) return undefined;
  const scopes = capacityScopes(request);
  await lockScopes(tx, scopes);
  const state = await readCapacityState(tx, request, scopes);
  for (const [index, scope] of scopes.entries()) {
    const limit = scope.limit(state.balance);
    const live = state.live[index] ?? 0;
    if (live < limit) continue;
    console.warn(
      JSON.stringify({
        message: 'Container concurrency limit reached',
        event: 'container_limit_reached',
        subjectType: scope.subject.type,
        subjectId: scope.subject.id,
        instanceId: request.instanceId,
        live,
        limit,
      })
    );
    const account = scope.subject.type === 'org' ? 'organization' : 'user';
    return {
      kind: 'rejected',
      code: 'container_limit_reached',
      message: `container_limit_reached: The ${account} has reached its limit of ${limit} concurrent containers. Stop an existing container before starting another.`,
    };
  }
  return undefined;
}
