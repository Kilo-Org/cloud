import { sql } from 'drizzle-orm';
import { z } from 'zod';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { createOperatorRouteHandler } from '@/lib/operator/operator-route';

export const maxDuration = 60;
export const preferredRegion = 'fra1';

/**
 * Built-in dry-run-only pilot route for the unified production operator loop.
 * Verifies STS auth (`web:operator.read`) and primary database connectivity without mutating state.
 */
export const POST = createOperatorRouteHandler({
  op: 'health-check',
  allowApply: false,
  argsSchema: z.strictObject({}),
  async run() {
    await db.execute(sql`SELECT 1`);
    return {
      nextCursor: null,
      counts: { ok: 1 },
    };
  },
});
