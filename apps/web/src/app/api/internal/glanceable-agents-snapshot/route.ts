import { createHmac, timingSafeEqual } from 'crypto';
import { NextResponse, type NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import { eq } from 'drizzle-orm';

import { kilocode_users } from '@kilocode/db/schema';
import { glanceableScopeSchema } from '@kilocode/notifications/schemas';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { readInternalApiSecret } from '@kilocode/web-shared/lib/internal-api-secret';
import { isAnswerBudgetError } from '@kilocode/web-shared/lib/observability/answer-budget-error';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { callerLabel, observeInternalAuth } from '@kilocode/worker-utils/internal-auth-observation';
import { buildGlanceableDeliveryForUser } from '@/lib/glanceable-agents-snapshot-server';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { authorizeInternalServiceRequest } from '@/lib/internal-api-auth';
import {
  ActiveSessionsReadError,
  unwrapHostedCandidatesReadError,
  type ActiveSessionsReadFailure,
  type HostedCandidatesFailureReason,
} from '@/lib/active-sessions-read-error';

const SECRET_COMPARE_HMAC_KEY = Buffer.from('glanceable-agents-snapshot-secret-compare');

const BodySchema = glanceableScopeSchema.strict();

function secretMatches(provided: string | null, expected: string): boolean {
  if (!provided) return false;
  const left = createHmac('sha256', SECRET_COMPARE_HMAC_KEY).update(provided).digest();
  const right = createHmac('sha256', SECRET_COMPARE_HMAC_KEY).update(expected).digest();
  return timingSafeEqual(left, right);
}

/** The route's legacy credential: the internal API secret in `X-Internal-Secret` only. */
async function authorizeLegacy(req: NextRequest): Promise<NextResponse | null> {
  const secret = req.headers.get('X-Internal-Secret');
  const expected = secret ? await readInternalApiSecret() : '';
  if (!expected || !secretMatches(secret, expected)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  observeInternalAuth(
    'web',
    'glanceable_agents_snapshot',
    'legacy_shared_secret',
    callerLabel(req.headers.get('x-kilo-caller'))
  );
  return null;
}

type AccountBlockLookupFailure = 'account_block_lookup_failed';

type SnapshotOutcome = { status: number } & (
  | (ActiveSessionsReadFailure & {
      classification?: 'account_blocked';
      failureCode?: AccountBlockLookupFailure;
    })
  | {
      stage: 'authorization';
      reason: 'authorization_failed' | 'scope_denied' | 'scope_check_failed';
    }
  | { stage: 'request_body'; reason: 'invalid_request' }
  | {
      stage: 'snapshot';
      reason: 'complete' | 'unexpected_failure' | 'active_sessions_budget_exhausted';
    }
  | {
      stage: 'snapshot';
      reason: 'hosted_summaries_unavailable';
      upstreamReason: HostedCandidatesFailureReason;
      upstreamStatus?: number;
    }
);

/**
 * Failures the worker retries: the answer did not arrive in time and the next
 * attempt may succeed. They are warnings, not defect-level errors, so a burst
 * of slow reads does not page anyone.
 */
const RETRYABLE_REASONS: ReadonlySet<SnapshotOutcome['reason']> = new Set([
  'read_deadline',
  'credential_unavailable',
  'active_sessions_budget_exhausted',
  'hosted_summaries_unavailable',
]);

function logOutcome(outcome: SnapshotOutcome): void {
  const line = JSON.stringify({ event: 'glanceable_agents_snapshot_outcome', ...outcome });
  if (outcome.status >= 500 && !RETRYABLE_REASONS.has(outcome.reason)) console.error(line);
  else if (outcome.status >= 400) console.warn(line);
  else console.info(line);
}

async function readSnapshotAccountBlockStatus(
  userId: string
): Promise<'blocked' | 'not_blocked' | AccountBlockLookupFailure> {
  try {
    const user = await db.query.kilocode_users.findFirst({
      columns: { blocked_at: true, blocked_reason: true },
      where: eq(kilocode_users.id, userId),
    });
    return user !== undefined && isBlockedAccount(user) ? 'blocked' : 'not_blocked';
  } catch {
    return 'account_block_lookup_failed';
  }
}

/**
 * Internal server-to-server snapshot builder for background glanceable
 * delivery. The notifications worker is the only caller; mobile never calls
 * this route. Production requires the notifications workload's STS token.
 * When `organizationId` is a string, the route also re-checks that `userId`
 * is a member of that organization with the same helper the
 * active-sessions router uses, so a compromised worker cannot read another
 * user's org snapshot.
 */
export async function POST(req: NextRequest) {
  const auth = await authorizeInternalServiceRequest(
    req,
    'glanceable_snapshot',
    'glanceable_agents_snapshot',
    () => authorizeLegacy(req)
  ).catch((error: unknown) => {
    logOutcome({ reason: 'authorization_failed', stage: 'authorization', status: 500 });
    throw error;
  });
  if (auth instanceof Response) {
    logOutcome({ reason: 'authorization_failed', stage: 'authorization', status: auth.status });
    return auth;
  }

  const rawBody: unknown = await req.json().catch(() => null);
  const parsedBody = BodySchema.safeParse(rawBody);
  if (!parsedBody.success) {
    logOutcome({ reason: 'invalid_request', stage: 'request_body', status: 400 });
    return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
  }

  const { userId, organizationId } = parsedBody.data;

  const snapshotAbort = new AbortController();
  const snapshotPromise = buildGlanceableDeliveryForUser(
    { userId, organizationId },
    snapshotAbort.signal
  );

  if (typeof organizationId === 'string') {
    // The snapshot read does not depend on the membership result, so start both
    // and abort the snapshot if the membership check denies or fails. Attach
    // a rejection handler immediately so a denied request's in-flight snapshot
    // failure is still handled when the promise is discarded.
    void snapshotPromise.catch(() => undefined);
    try {
      await ensureMemberOrganizationAccess({ id: userId }, organizationId);
    } catch (error) {
      // Stop the in-flight snapshot's database and upstream work before
      // answering; the request is over either way.
      snapshotAbort.abort();
      // The worker reads 403 as a lost scope and ends every session card in
      // it, so only a real access denial may answer 403. A database failure is
      // a 500: the worker keeps the cards and retries.
      if (
        error instanceof TRPCError &&
        (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN')
      ) {
        logOutcome({ reason: 'scope_denied', stage: 'authorization', status: 403 });
        return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
      }
      logOutcome({ reason: 'scope_check_failed', stage: 'authorization', status: 500 });
      return NextResponse.json({ error: 'Organization access check failed' }, { status: 500 });
    }
  }

  try {
    const { response, liveActivitySnapshot, sessionCards } = await snapshotPromise;
    // The worker never copies the server-only fields into a data-only wake.
    const result = NextResponse.json({
      ...response.snapshot,
      homeWidgetDetails: response.details,
      liveActivitySnapshot,
      sessionCards,
    });
    logOutcome({ reason: 'complete', stage: 'snapshot', status: result.status });
    return result;
  } catch (error) {
    if (error instanceof ActiveSessionsReadError) {
      const { failure } = error;
      if (failure.reason === 'read_deadline' || failure.reason === 'credential_unavailable') {
        logOutcome({ ...failure, status: 503 });
        return NextResponse.json({ error: 'Snapshot temporarily unavailable' }, { status: 503 });
      }
      if (
        failure.reason === 'upstream_non_ok' &&
        failure.stage === 'fetch_headers' &&
        failure.upstreamStatus === 401 &&
        failure.refusalId
      ) {
        const blockStatus = await readSnapshotAccountBlockStatus(userId);
        if (blockStatus === 'blocked') {
          // The worker reads a 403 without a credential challenge as a terminal
          // lost scope and ends its session cards instead of retrying the read.
          logOutcome({ ...failure, classification: 'account_blocked', status: 403 });
          return new Response(null, { status: 403 });
        }
        if (blockStatus === 'account_block_lookup_failed') {
          logOutcome({ ...failure, failureCode: blockStatus, status: 500 });
          throw error;
        }
      }
      logOutcome({ ...failure, status: 500 });
    } else if (isAnswerBudgetError(error)) {
      // The active-sessions answer spent its budget before the cloud-agent
      // candidates answered, so the snapshot did not arrive. That is an
      // overload signal the worker retries, not a defect in this route.
      logOutcome({ reason: 'active_sessions_budget_exhausted', stage: 'snapshot', status: 503 });
      return NextResponse.json({ error: 'Snapshot temporarily unavailable' }, { status: 503 });
    } else {
      const hostedError = unwrapHostedCandidatesReadError(error);
      if (hostedError?.retryable) {
        // Session Sync's summary index had a transient failure even after retry. Return a clean
        // retryable 503 instead of a partial snapshot or an unhandled 500.
        logOutcome({
          reason: 'hosted_summaries_unavailable',
          upstreamReason: hostedError.reason,
          ...(hostedError.status !== null ? { upstreamStatus: hostedError.status } : {}),
          stage: 'snapshot',
          status: 503,
        });
        return NextResponse.json({ error: 'Snapshot temporarily unavailable' }, { status: 503 });
      }
      logOutcome({ reason: 'unexpected_failure', stage: 'snapshot', status: 500 });
    }
    throw error;
  }
}
