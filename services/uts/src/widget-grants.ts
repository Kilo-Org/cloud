import { WidgetGrantRevocationsSchema } from '@kilocode/uts-contracts';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { z } from 'zod';
import { callerOf } from './callers';
import { withIdentityStore } from './db/client';
import { FEED_DEPLOYMENTS, readConfig, type Env } from './env';

const SidsSchema = z.array(z.uuid()).min(1).max(200);
const RowSchema = z.object({ id: z.string() });

/**
 * The feed Worker's read of widget-grant state (bound as `UTS_WIDGET_GRANTS`). A widget grant
 * lives for days, so its revocation cannot ride the shared short-lived feed: this reads the grant
 * rows themselves, the same authoritative store `refresh_first_party` checks.
 */
export class WidgetGrantReads extends WorkerEntrypoint<Env> {
  async status(sids: unknown): Promise<unknown> {
    const caller = callerOf(this.ctx.props);
    if (caller !== FEED_DEPLOYMENTS[readConfig(this.env).environment]) {
      console.warn(JSON.stringify({ event: 'uts.widget_grant_reads.refused' }));
      return { status: 'refused' };
    }
    const parsed = SidsSchema.safeParse(sids);
    if (!parsed.success) return { status: 'misconfigured' };
    const binding = this.env.IDENTITY_STORE;
    if (binding === undefined) return { status: 'unavailable' };
    try {
      const revoked = await withIdentityStore(binding.connectionString, this.ctx, store =>
        store.rows(
          {
            text: `SELECT id::text AS id FROM uts.refresh_grants
                   WHERE id = ANY($1::uuid[]) AND status <> 'active'`,
            values: [parsed.data],
          },
          RowSchema
        )
      );
      return WidgetGrantRevocationsSchema.parse({
        status: 'ok',
        revoked: revoked.map(row => row.id),
      });
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'uts.widget_grant_reads.failed',
          error: error instanceof Error ? error.name : 'unknown',
        })
      );
      return { status: 'unavailable' };
    }
  }
}
