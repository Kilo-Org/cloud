import { createHmac, timingSafeEqual } from 'crypto';
import { NextResponse, type NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { readInternalApiSecret } from '@kilocode/web-shared/lib/internal-api-secret';
import { callerLabel, observeInternalAuth } from '@kilocode/worker-utils/internal-auth-observation';
import { buildGlanceableDeliveryForUser } from '@/lib/glanceable-agents-snapshot-server';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { authorizeInternalServiceRequest } from '@/lib/internal-api-auth';
import {
  ActiveSessionsReadError,
  type ActiveSessionsReadFailure,
} from '@/lib/active-sessions-read-error';

const SECRET_COMPARE_HMAC_KEY = Buffer.from('glanceable-agents-snapshot-secret-compare');

const BodySchema = z
  .object({
    userId: z.string().min(1),
    organizationId: z.string().min(1).nullable(),
  })
  .strict();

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

type SnapshotOutcome = { status: number } & (
  | ActiveSessionsReadFailure
  | {
      stage: 'authorization';
      reason: 'authorization_failed' | 'scope_denied' | 'scope_check_failed';
    }
  | { stage: 'request_body'; reason: 'invalid_request' }
  | { stage: 'snapshot'; reason: 'complete' | 'unexpected_failure' }
);

function logOutcome(outcome: SnapshotOutcome): void {
  const line = JSON.stringify({ event: 'glanceable_agents_snapshot_outcome', ...outcome });
  if (outcome.status >= 500 && outcome.reason !== 'read_deadline') console.error(line);
  else if (outcome.status >= 400) console.warn(line);
  else console.info(line);
}

/**
 * Internal server-to-server snapshot builder for background glanceable
 * delivery. The notifications worker is the only caller; mobile never calls
 * this route. Requires the internal secret or, under
 * `GLANCEABLE_SNAPSHOT_RECEIVER_AUTH`, the notifications workload's STS token,
 * and — whichever authenticated — when `organizationId` is a string re-checks
 * that `userId` is a member of that organization with the same helper the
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

  if (typeof organizationId === 'string') {
    try {
      await ensureMemberOrganizationAccess({ id: userId }, organizationId);
    } catch (error) {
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
    const { response, liveActivitySnapshot, sessionCards } = await buildGlanceableDeliveryForUser({
      userId,
      organizationId,
    });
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
      if (error.failure.reason === 'read_deadline') {
        logOutcome({ ...error.failure, status: 503 });
        return NextResponse.json({ error: 'Snapshot temporarily unavailable' }, { status: 503 });
      }
      logOutcome({ ...error.failure, status: 500 });
    } else {
      logOutcome({ reason: 'unexpected_failure', stage: 'snapshot', status: 500 });
    }
    throw error;
  }
}
