import {
  UTS_WEB_HEARTBEAT_ACCEPTANCE_CEILING_MS,
  type UtsEnvironment,
  type WebAuthorityHeartbeatRequest,
} from '@kilocode/uts-contracts';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { IdentityStore, UtsDb } from '../db/client';
import { webAuthorityReadiness } from '../db/schema';

export function freshReadinessPredicate(environment: string): SQL {
  return sql`${webAuthorityReadiness.environment} = ${environment} AND ${webAuthorityReadiness.freshUntil} > clock_timestamp()`;
}

export function freshReadiness(db: UtsDb, environment: string, generation?: number) {
  return db
    .select({ environment: webAuthorityReadiness.environment })
    .from(webAuthorityReadiness)
    .where(
      and(
        freshReadinessPredicate(environment),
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
  const generation = String(heartbeat.generation);
  const cutoff = sql`to_timestamp(${heartbeat.accept_by}::numeric / 1000.0)`;
  const target = eq(webAuthorityReadiness.environment, environment);
  const live = sql`${cutoff} > clock_timestamp() AND ${cutoff} <= clock_timestamp() + interval '${sql.raw(String(UTS_WEB_HEARTBEAT_ACCEPTANCE_CEILING_MS))} milliseconds'`;

  // Steady state: advance an existing row in one conditional autocommit UPDATE. Its
  // generation predicate enforces monotonic progress under concurrent renewals.
  const advanced = await store.drizzle(db =>
    db
      .update(webAuthorityReadiness)
      .set({ freshUntil: cutoff, generation })
      .where(and(target, sql`${webAuthorityReadiness.generation} < ${generation}`, live))
      .returning({ generation: webAuthorityReadiness.generation })
  );
  if (advanced.length !== 0) return true;

  const [prior] = await store.drizzle(db =>
    db
      .select({
        generation: webAuthorityReadiness.generation,
        replay: sql<boolean>`${live} AND ${cutoff} = ${webAuthorityReadiness.freshUntil}`,
      })
      .from(webAuthorityReadiness)
      .where(target)
  );
  if (prior !== undefined) {
    if (BigInt(generation) < BigInt(prior.generation)) return false;
    if (generation === prior.generation) return prior.replay;
    return false;
  }

  // Cold start: bootstrap the environment row once, then apply the same monotonic rules
  // under a row lock so concurrent first heartbeats cannot race the insert.
  return await store.transaction(async tx => {
    await tx.execute(sql`
      INSERT INTO ${webAuthorityReadiness} (environment, fresh_until)
      VALUES (${environment}, '-infinity') ON CONFLICT (environment) DO NOTHING
    `);
    const [locked] = await tx
      .select({ generation: webAuthorityReadiness.generation })
      .from(webAuthorityReadiness)
      .where(target)
      .for('update');
    if (BigInt(generation) < BigInt(locked.generation)) return false;
    if (generation === locked.generation) {
      const [replay] = await tx
        .select({
          matches: sql<boolean>`${live} AND ${cutoff} = ${webAuthorityReadiness.freshUntil}`,
        })
        .from(webAuthorityReadiness)
        .where(target);
      return replay.matches;
    }
    const updated = await tx
      .update(webAuthorityReadiness)
      .set({ freshUntil: cutoff, generation })
      .where(and(target, live))
      .returning({ generation: webAuthorityReadiness.generation });
    return updated.length !== 0;
  });
}
