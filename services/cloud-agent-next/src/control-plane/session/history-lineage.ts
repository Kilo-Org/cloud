import { and, eq, sql } from 'drizzle-orm';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { z } from 'zod';
import { getPgDb } from '../../db/pg.js';
import type { Env } from '../../types.js';
import { events } from './sqlite-schema.js';

export type HistoryLineage = { parentID: string };
const lineageSchema = z.object({ parentID: z.string().min(1) });

/**
 * One stored-ancestry walk. `owned` proves the chain reaches the root; `settled` is an immutable
 * negative: a cycle or a chain deeper than the walk cap, which no later delivery can change;
 * `missing` names a session whose row is not stored yet or whose stored row still lacks a usable
 * parent link, which a later live creation can fill.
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
      .where(
        and(
          eq(events.entity_id, `session/${current}`),
          sql`${events.stream_event_type} = 'kilocode'`,
          sql`json_extract(${events.payload}, '$.event') IN ('session.created', 'session.updated')`,
          sql`json_extract(${events.payload}, '$.properties.info.id') = ${current}`
        )
      )
      .get();
    if (row === undefined) return { state: 'missing', kiloSessionId: current };
    // A stored row without a usable parent link is not final: a live `session.created` keeps its
    // incoming parentID when the stored row has none, so wait for that session's next delivery.
    const parsed = lineageSchema.safeParse(row);
    if (!parsed.success) return { state: 'missing', kiloSessionId: current };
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

export type OwnedHistoryLineageCheck =
  | { status: 'owned'; parentID: string }
  | { status: 'foreign' }
  | { status: 'unregistered' };

function parseFlag(value: unknown): boolean {
  return value === true || value === 't' || value === 'true' || value === 1 || value === '1';
}

function checkRowFromResult(result: unknown): {
  parentID: string | undefined;
  registered: boolean;
  owned: boolean;
} {
  const rows: unknown[] = Array.isArray(result)
    ? (result as unknown[])
    : ((result as { rows?: unknown[] } | null)?.rows ?? []);
  const first = rows[0];
  if (Array.isArray(first)) {
    return {
      parentID: typeof first[0] === 'string' ? first[0] : undefined,
      registered: parseFlag(first[1]),
      owned: parseFlag(first[2]),
    };
  }
  if (first !== null && typeof first === 'object') {
    const record = first as Record<string, unknown>;
    const value = record.parent_session_id ?? record.parentID;
    return {
      parentID: typeof value === 'string' ? value : undefined,
      registered: parseFlag(record.registered),
      owned: parseFlag(record.owned),
    };
  }
  return { parentID: undefined, registered: false, owned: false };
}

/**
 * Checks whether a session ID is an owned descendant of the registered root within the same
 * user, organization, and Cloud Agent session scope, or whether a non-owned row exists for it.
 * A single scoped recursive query keeps the check bounded and authoritative: a foreign or
 * out-of-scope row is never treated as an unregistered session. Legacy intermediate rows may
 * carry no session scope while their descendants inherit the member root scope, so only the
 * queried row must match the scope exactly.
 */
export async function checkOwnedHistoryLineage(input: {
  env: Pick<Env, 'HYPERDRIVE'>;
  userId: string;
  organizationId?: string | null;
  sessionId: string;
  rootKiloSessionId: string;
  kiloSessionId: string;
}): Promise<OwnedHistoryLineageCheck> {
  const db = getPgDb(input.env);
  const organizationId = input.organizationId ?? null;
  const result = await db.execute(sql`
    WITH RECURSIVE lineage AS (
      SELECT
        session_id,
        parent_session_id,
        (
          kilo_user_id = ${input.userId}
          AND organization_id IS NOT DISTINCT FROM ${organizationId}
          AND "cloud_agent_session_scope_id" = ${input.sessionId}
          AND parent_session_id IS NOT NULL
          AND parent_session_id <> ''
        ) AS scoped,
        1 AS depth,
        ARRAY[session_id] AS path
      FROM ${cli_sessions_v2}
      WHERE session_id = ${input.kiloSessionId}
      UNION ALL
      SELECT
        parent.session_id,
        parent.parent_session_id,
        lineage.scoped
          AND (parent."cloud_agent_session_scope_id" IS NULL
            OR parent."cloud_agent_session_scope_id" = ${input.sessionId}),
        lineage.depth + 1,
        lineage.path || parent.session_id
      FROM ${cli_sessions_v2} AS parent
      JOIN lineage
        ON parent.session_id = lineage.parent_session_id
        AND parent.kilo_user_id = ${input.userId}
        AND parent.organization_id IS NOT DISTINCT FROM ${organizationId}
      WHERE lineage.scoped
        AND lineage.depth < 64
        AND lineage.parent_session_id <> ${input.rootKiloSessionId}
        AND parent.parent_session_id IS NOT NULL
        AND parent.parent_session_id <> ''
        AND NOT (parent.session_id = ANY(lineage.path))
    )
    SELECT
      (
        SELECT parent_session_id
        FROM lineage
        WHERE depth = 1 AND scoped
        LIMIT 1
      ) AS parent_session_id,
      EXISTS (SELECT 1 FROM lineage WHERE depth = 1) AS registered,
      EXISTS (
        SELECT 1
        FROM lineage
        WHERE scoped
          AND parent_session_id = ${input.rootKiloSessionId}
      ) AS owned
  `);
  const row = checkRowFromResult(result);
  if (!row.registered) return { status: 'unregistered' };
  if (!row.owned) return { status: 'foreign' };
  const parsed = lineageSchema.safeParse({ parentID: row.parentID });
  return parsed.success
    ? { status: 'owned', parentID: parsed.data.parentID }
    : { status: 'foreign' };
}
