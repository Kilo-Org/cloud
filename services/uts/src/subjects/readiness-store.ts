import {
  UTS_WEB_HEARTBEAT_CLOCK_SKEW_MS,
  UTS_WEB_HEARTBEAT_MAX_WINDOW_MS,
  type UtsEnvironment,
  type WebAuthorityHeartbeatRequest,
} from '@kilocode/uts-contracts';
import { and, eq, gt, sql } from 'drizzle-orm';
import type { IdentityStore, UtsDb } from '../db/client';
import { webAuthorityReadiness } from '../db/schema';

/** The receiver accepts one clock-skew margin beyond the window a sender may claim. */
const leaseSeconds =
  (UTS_WEB_HEARTBEAT_MAX_WINDOW_MS + UTS_WEB_HEARTBEAT_CLOCK_SKEW_MS) / 1000;

export function freshReadiness(db: UtsDb, environment: string, generation?: number) {
  return db
    .select({ environment: webAuthorityReadiness.environment })
    .from(webAuthorityReadiness)
    .where(
      and(
        eq(webAuthorityReadiness.environment, environment),
        gt(webAuthorityReadiness.freshUntil, sql`clock_timestamp()`),
        generation === undefined
          ? undefined
          : eq(webAuthorityReadiness.generation, String(generation))
      )
    );
}

export async function renewReadiness(
  store: IdentityStore,
  environment: UtsEnvironment,
  heartbeat: WebAuthorityHeartbeatRequest
): Promise<boolean> {
  return await store.transaction(async tx => {
    const generation = String(heartbeat.generation);
    const cutoff = sql`to_timestamp(${heartbeat.accept_by}::numeric / 1000.0)`;
    const target = eq(webAuthorityReadiness.environment, environment);
    await tx.execute(sql`
      INSERT INTO ${webAuthorityReadiness} (environment, fresh_until)
      VALUES (${environment}, '-infinity') ON CONFLICT (environment) DO NOTHING
    `);
    const [prior] = await tx
      .select({ generation: webAuthorityReadiness.generation })
      .from(webAuthorityReadiness)
      .where(target)
      .for('update');
    if (BigInt(generation) < BigInt(prior.generation)) return false;
    const live = sql`${cutoff} > clock_timestamp() AND ${cutoff} <= clock_timestamp() + make_interval(secs => ${leaseSeconds})`;
    if (generation === prior.generation) {
      const [replay] = await tx
        .select({
          matches: sql<boolean>`${live} AND ${cutoff} = ${webAuthorityReadiness.freshUntil}`,
        })
        .from(webAuthorityReadiness)
        .where(target);
      return replay.matches;
    }
    const advanced = await tx
      .update(webAuthorityReadiness)
      .set({ freshUntil: cutoff, generation })
      .where(and(target, live))
      .returning({ generation: webAuthorityReadiness.generation });
    return advanced.length !== 0;
  });
}
