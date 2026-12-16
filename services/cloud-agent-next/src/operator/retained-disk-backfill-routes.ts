import type { Hono } from 'hono';
import { getPgDb } from '../db/pg.js';
import type { HonoContext } from '../hono-context.js';
import { requireInternalApi } from '../internal-route-auth.js';
import { logger } from '../logger.js';
import {
  countRetainedDiskBackfillResults,
  preflightRetainedDiskBackfillCandidate,
  privacySafeErrorFields,
  RETAINED_DISK_BACKFILL_MAX_BODY_BYTES,
  retainedDiskBackfillRequestSchema,
  type RetainedDiskBackfillCandidateResult,
  type RetainedDiskBackfillMode,
  type RetainedDiskBackfillResponse,
} from '../control-plane/sandbox/retained-disk-backfill.js';
import { getSandboxControlStub } from '../sandbox-control/stub.js';
import { readBoundedBody } from '../utils/read-bounded-body.js';

type Lane = {
  mode: RetainedDiskBackfillMode;
  route: 'retainedDiskBackfillDryRun' | 'retainedDiskBackfillApply';
};

const LANES: readonly Lane[] = [
  { mode: 'dry-run', route: 'retainedDiskBackfillDryRun' },
  { mode: 'apply', route: 'retainedDiskBackfillApply' },
];

function logRouteFailure(
  event: string,
  errorCode: string,
  fields: Record<string, string | number | boolean | undefined>,
  error: unknown
): void {
  logger
    .withFields({ event, errorCode, ...fields, ...privacySafeErrorFields(error) })
    .error('Retained disk backfill request failed');
}

function registerLane(app: Hono<HonoContext>, lane: Lane): void {
  app.post(`/internal/operator/retained-disk-backfill/${lane.mode}`, async c => {
    const unauthorized = await requireInternalApi(c, lane.route);
    if (unauthorized) return unauthorized;
    c.header('Cache-Control', 'no-store');
    const body = await readBoundedBody(c.req.raw, RETAINED_DISK_BACKFILL_MAX_BODY_BYTES);
    if (body === null) return c.json({ error: 'invalid_request' }, 400);
    let decoded: unknown;
    try {
      decoded = JSON.parse(body);
    } catch {
      return c.json({ error: 'invalid_request' }, 400);
    }
    const parsed = retainedDiskBackfillRequestSchema.safeParse(decoded);
    if (!parsed.success) return c.json({ error: 'invalid_request' }, 400);

    const results: RetainedDiskBackfillCandidateResult[] = [];
    const failedCandidate = (index: number, blocker: 'evidence_unavailable') => ({
      index,
      decision: lane.mode === 'apply' ? ('retryable' as const) : ('skipped' as const),
      blocker,
    });
    const unattemptedResults = (from: number) =>
      parsed.data.candidates.slice(from).map((_, offset): RetainedDiskBackfillCandidateResult => ({
        index: from + offset,
        decision: 'skipped',
        blocker: 'not_attempted',
      }));
    const responseFor = (): RetainedDiskBackfillResponse => ({
      mode: lane.mode,
      results,
      counts: countRetainedDiskBackfillResults(results),
    });

    let db: ReturnType<typeof getPgDb>;
    try {
      db = getPgDb(c.env);
    } catch (error) {
      logRouteFailure(
        'retained_disk_backfill_candidate_lookup_failed',
        'evidence_unavailable',
        { mode: lane.mode },
        error
      );
      results.push(failedCandidate(0, 'evidence_unavailable'));
      results.push(...unattemptedResults(1));
      return c.json(responseFor(), 503);
    }

    let doCallFailed = false;
    for (const [index, candidate] of parsed.data.candidates.entries()) {
      let presence: Awaited<ReturnType<typeof preflightRetainedDiskBackfillCandidate>>;
      try {
        presence = await preflightRetainedDiskBackfillCandidate(db, candidate);
      } catch (error) {
        logRouteFailure(
          'retained_disk_backfill_candidate_lookup_failed',
          'evidence_unavailable',
          { mode: lane.mode },
          error
        );
        results.push(failedCandidate(index, 'evidence_unavailable'));
        results.push(...unattemptedResults(index + 1));
        return c.json(responseFor(), 503);
      }
      if (presence.kind === 'blocked') {
        results.push({ index, decision: 'skipped', blocker: presence.blocker });
        continue;
      }
      try {
        const result = await getSandboxControlStub(
          c.env,
          candidate.sandboxId
        ).backfillRetainedWorkspace({ mode: lane.mode, candidate });
        results.push({ index, ...result });
      } catch (error) {
        doCallFailed = true;
        logRouteFailure(
          'retained_disk_backfill_do_call_failed',
          'sandbox_call_failed',
          { mode: lane.mode },
          error
        );
        results.push({
          index,
          decision: lane.mode === 'apply' ? 'retryable' : 'skipped',
          blocker: 'sandbox_call_failed',
        });
      }
    }
    return c.json(responseFor(), doCallFailed ? 502 : 200);
  });
}

export function registerRetainedDiskBackfillRoutes(app: Hono<HonoContext>): void {
  for (const lane of LANES) registerLane(app, lane);
}
