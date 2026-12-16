import { and, eq, sql } from 'drizzle-orm';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { z } from 'zod';
import { getPgDb } from '../../db/pg.js';
import type { Env } from '../../types.js';
import { events } from './sqlite-schema.js';

type HistoryLineage = { parentID?: string };
const lineageSchema = z.object({
  parentID: z.string().min(1).optional(),
  ownership: z
    .object({
      type: z.literal('flow-run'),
      sourceSessionID: z.string().min(1),
    })
    .optional(),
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
    const parsed = lineageSchema.safeParse({
      ...(row.parentID == null ? {} : { parentID: row.parentID }),
      ...(row.ownershipType == null && row.ownershipSource == null
        ? {}
        : {
            ownership: {
              type: row.ownershipType,
              sourceSessionID: row.ownershipSource,
            },
          }),
    });
    if (!parsed.success) return { state: 'settled' };
    // A native parent is the direct ancestry; a Flow run has none and follows its
    // verified ownership link to the source chat root.
    const next = parsed.data.parentID ?? parsed.data.ownership?.sourceSessionID;
    if (next === undefined) return { state: 'settled' };
    parentID ??= parsed.data.parentID;
    linked = true;
    current = next;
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
    if (!parsed.success || parsed.data.parentID === undefined) return null;
    parentID ??= parsed.data.parentID;
    current = parsed.data.parentID;
  }
  return current === input.rootKiloSessionId && parentID !== undefined ? { parentID } : null;
}
