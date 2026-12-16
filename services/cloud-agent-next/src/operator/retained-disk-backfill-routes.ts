import type { Hono } from 'hono';
import type { HonoContext } from '../hono-context.js';
import { requireInternalApi } from '../internal-route-auth.js';
import {
  countRetainedDiskBackfillResults,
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
    for (const [index, candidate] of parsed.data.candidates.entries()) {
      try {
        const result = await getSandboxControlStub(
          c.env,
          candidate.sandboxId
        ).backfillRetainedWorkspace({ mode: lane.mode, candidate });
        results.push({ index, ...result });
      } catch {
        results.push({
          index,
          decision: lane.mode === 'apply' ? 'retryable' : 'skipped',
          blocker: 'sandbox_call_failed',
        });
      }
    }
    const response: RetainedDiskBackfillResponse = {
      mode: lane.mode,
      results,
      counts: countRetainedDiskBackfillResults(results),
    };
    return c.json(response, 200);
  });
}

export function registerRetainedDiskBackfillRoutes(app: Hono<HonoContext>): void {
  for (const lane of LANES) registerLane(app, lane);
}
