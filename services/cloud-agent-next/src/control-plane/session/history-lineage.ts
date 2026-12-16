import { and, eq, sql } from 'drizzle-orm';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { z } from 'zod';
import { getPgDb } from '../../db/pg.js';
import type { Env } from '../../types.js';
import { events } from './sqlite-schema.js';

type HistoryLineage = { parentID?: string };
const lineageSchema = z.object({ parentID: z.string().min(1) });
const ownershipSchema = z.object({
  type: z.literal('flow-run'),
  sourceSessionID: z.string().min(1),
});

/**
 * One stored-ancestry walk. `owned` proves the chain reaches the root; `settled` is a complete
 * chain that ends elsewhere, a corrupt link, or a cycle, and no later delivery changes it;
 * `missing` names the session whose row is not stored yet, which is the only outcome a later
 * delivery can change.
 */
export type StoredHistoryLineageState =
  | { state: 'owned'; parentID?: string }
  | { state: 'settled' }
  | { state: 'missing'; kiloSessionId: string };

export function readStoredHistoryLineageState(
  db: DrizzleSqliteDODatabase,
  rootKiloSessionId: string,
  kiloSessionId: string
): StoredHistoryLineageState {
  let current = kiloSessionId;
  let parentID: string | undefined;
  let linked = false;
  const visited = new Set<string>();
  for (let depth = 0; depth < 64 && current !== rootKiloSessionId; depth += 1) {
    if (visited.has(current)) return { state: 'settled' };
    visited.add(current);
    const row = db
      .select({
        parentID: sql<unknown>`json_extract(${events.payload}, '$.properties.info.parentID')`,
        ownershipType: sql<unknown>`json_extract(${events.payload}, '$.properties.info.ownership.type')`,
        ownershipSource: sql<unknown>`json_extract(${events.payload}, '$.properties.info.ownership.sourceSessionID')`,
      })
      .from(events)
      .where(eq(events.entity_id, `session/${current}`))
      .get();
    if (row === undefined) return { state: 'missing', kiloSessionId: current };
    // A native parent is authoritative and is parsed alone, so malformed ownership
    // metadata on the same row cannot discard a valid native ancestry.
    if (row.parentID != null) {
      const parent = lineageSchema.safeParse({ parentID: row.parentID });
      if (!parent.success) return { state: 'settled' };
      parentID ??= parent.data.parentID;
      linked = true;
      current = parent.data.parentID;
      continue;
    }
    const ownership = ownershipSchema.safeParse({
      type: row.ownershipType,
      sourceSessionID: row.ownershipSource,
    });
    if (!ownership.success) return { state: 'settled' };
    linked = true;
    current = ownership.data.sourceSessionID;
  }
  return current === rootKiloSessionId && linked
    ? { state: 'owned', ...(parentID === undefined ? {} : { parentID }) }
    : { state: 'settled' };
}

export function readStoredHistoryLineage(
  db: DrizzleSqliteDODatabase,
  rootKiloSessionId: string,
  kiloSessionId: string
): HistoryLineage | null | undefined {
  const stored = readStoredHistoryLineageState(db, rootKiloSessionId, kiloSessionId);
  if (stored.state === 'owned')
    return stored.parentID === undefined ? {} : { parentID: stored.parentID };
  return stored.state === 'settled' ? null : undefined;
}

export async function readOwnedHistoryLineage(input: {
  env: Pick<Env, 'HYPERDRIVE'>;
  userId: string;
  sessionId: string;
  rootKiloSessionId: string;
  kiloSessionId: string;
}): Promise<HistoryLineage | null> {
  const db = getPgDb(input.env);
  let current = input.kiloSessionId;
  let parentID: string | undefined;
  const visited = new Set<string>();
  for (let depth = 0; depth < 64 && current !== input.rootKiloSessionId; depth += 1) {
    if (visited.has(current)) return null;
    visited.add(current);
    const [row] = await db
      .select({ parentID: cli_sessions_v2.parent_session_id })
      .from(cli_sessions_v2)
      .where(
        and(
          eq(cli_sessions_v2.kilo_user_id, input.userId),
          eq(cli_sessions_v2.session_id, current),
          eq(cli_sessions_v2.cloud_agent_session_scope_id, input.sessionId)
        )
      )
      .limit(1);
    const parsed = lineageSchema.safeParse(row);
    if (!parsed.success) return null;
    parentID ??= parsed.data.parentID;
    current = parsed.data.parentID;
  }
  return current === input.rootKiloSessionId && parentID !== undefined ? { parentID } : null;
}
