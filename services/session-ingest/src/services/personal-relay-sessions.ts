import type { WorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { inArray, sql } from 'drizzle-orm';

export type PersonalLineage = { id: string; parent: string | null; root: string };

const emptyLineage: ReadonlyMap<string, PersonalLineage> = new Map();

export async function readPersonalRelayLineage(
  db: Pick<WorkerDb, 'execute'>,
  kiloUserId: string,
  sessionIds: string[]
): Promise<ReadonlyMap<string, PersonalLineage>> {
  if (sessionIds.length === 0) return emptyLineage;
  const { rows } = await db.execute<PersonalLineage>(sql`
    WITH RECURSIVE lineage(id, parent, ancestor, ancestor_parent) AS (
      SELECT session_id, parent_session_id, session_id, parent_session_id
      FROM ${cli_sessions_v2}
      WHERE ${inArray(cli_sessions_v2.session_id, sessionIds)}
        AND kilo_user_id = ${kiloUserId} AND organization_id IS NULL
      UNION
      SELECT lineage.id, lineage.parent, p.session_id, p.parent_session_id
      FROM lineage JOIN ${cli_sessions_v2} AS p ON p.session_id = lineage.ancestor_parent
      WHERE p.kilo_user_id = ${kiloUserId} AND p.organization_id IS NULL
    )
    SELECT id, parent, ancestor AS root FROM lineage WHERE ancestor_parent IS NULL
  `);
  return new Map(rows.map(row => [row.id, row]));
}
