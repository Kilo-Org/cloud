import { eq, sql } from 'drizzle-orm';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { z } from 'zod';
import { getPgDb } from '../../db/pg.js';
import type { Env } from '../../types.js';
import { events } from './sqlite-schema.js';

type HistoryLineage = { parentID: string };
const lineageSchema = z.object({ parentID: z.string().min(1) });

/**
 * One stored-ancestry walk. `owned` proves the chain reaches the root; `settled` is a complete
 * chain that ends elsewhere, a corrupt link, or a cycle, and no later delivery changes it;
 * `missing` names the session whose row is not stored yet, which is the only outcome a later
 * delivery can change.
 */
export type StoredHistoryLineageState =
  | { state: 'owned'; parentID: string }
  | { state: 'settled' }
  | { state: 'missing'; kiloSessionId: string };

export function readStoredHistoryLineageState(
  db: DrizzleSqliteDODatabase,
  rootKiloSessionId: string,
  kiloSessionId: string
): StoredHistoryLineageState {
  let current = kiloSessionId;
  let parentID: string | undefined;
  const visited = new Set<string>();
  for (let depth = 0; depth < 64 && current !== rootKiloSessionId; depth += 1) {
    if (visited.has(current)) return { state: 'settled' };
    visited.add(current);
    const row = db
      .select({
        parentID: sql<unknown>`json_extract(${events.payload}, '$.properties.info.parentID')`,
      })
      .from(events)
      .where(eq(events.entity_id, `session/${current}`))
      .get();
    if (row === undefined) return { state: 'missing', kiloSessionId: current };
    const parsed = lineageSchema.safeParse(row);
    if (!parsed.success) return { state: 'settled' };
    parentID ??= parsed.data.parentID;
    current = parsed.data.parentID;
  }
  return current === rootKiloSessionId && parentID !== undefined
    ? { state: 'owned', parentID }
    : { state: 'settled' };
}

export function readStoredHistoryLineage(
  db: DrizzleSqliteDODatabase,
  rootKiloSessionId: string,
  kiloSessionId: string
): HistoryLineage | null | undefined {
  const stored = readStoredHistoryLineageState(db, rootKiloSessionId, kiloSessionId);
  if (stored.state === 'owned') return { parentID: stored.parentID };
  return stored.state === 'settled' ? null : undefined;
}

function lineageParentFromRows(result: unknown): string | undefined {
  const rows: unknown[] = Array.isArray(result)
    ? (result as unknown[])
    : ((result as { rows?: unknown[] } | null)?.rows ?? []);
  const first = rows[0];
  if (Array.isArray(first)) return typeof first[0] === 'string' ? first[0] : undefined;
  if (first !== null && typeof first === 'object') {
    const record = first as Record<string, unknown>;
    const value = record.parent_session_id ?? record.parentID;
    return typeof value === 'string' ? value : undefined;
  }
  return undefined;
}

export async function readOwnedHistoryLineage(input: {
  env: Pick<Env, 'HYPERDRIVE'>;
  userId: string;
  sessionId: string;
  rootKiloSessionId: string;
  kiloSessionId: string;
}): Promise<HistoryLineage | null> {
  if (input.kiloSessionId === input.rootKiloSessionId) return null;
  const db = getPgDb(input.env);
  const result = await db.execute(sql`
    WITH RECURSIVE lineage AS (
      SELECT
        session_id,
        parent_session_id,
        1 AS depth,
        ARRAY[session_id] AS path
      FROM ${cli_sessions_v2}
      WHERE session_id = ${input.kiloSessionId}
        AND kilo_user_id = ${input.userId}
        AND "cloud_agent_session_scope_id" = ${input.sessionId}
        AND parent_session_id IS NOT NULL
        AND parent_session_id <> ''
      UNION ALL
      SELECT
        parent.session_id,
        parent.parent_session_id,
        lineage.depth + 1,
        lineage.path || parent.session_id
      FROM ${cli_sessions_v2} AS parent
      JOIN lineage ON parent.session_id = lineage.parent_session_id
      WHERE parent.kilo_user_id = ${input.userId}
        AND parent."cloud_agent_session_scope_id" = ${input.sessionId}
        AND parent.parent_session_id IS NOT NULL
        AND parent.parent_session_id <> ''
        AND lineage.depth < 64
        AND lineage.parent_session_id <> ${input.rootKiloSessionId}
        AND NOT (parent.session_id = ANY(lineage.path))
    )
    SELECT parent_session_id
    FROM lineage
    WHERE depth = 1
      AND EXISTS (
        SELECT 1
        FROM lineage AS reached
        WHERE reached.parent_session_id = ${input.rootKiloSessionId}
      )
    LIMIT 1
  `);
  const parsed = lineageSchema.safeParse({ parentID: lineageParentFromRows(result) });
  return parsed.success ? { parentID: parsed.data.parentID } : null;
}
