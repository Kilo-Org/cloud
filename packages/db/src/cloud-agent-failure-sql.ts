import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

import {
  KNOWN_CLOUD_AGENT_FAILURE_RESPONSIBILITIES,
  type CloudAgentFailureResponsibility,
} from '@kilocode/app-shared/cloud-agent';

export type CloudAgentFailureNullDefault = 'unknown' | 'unclassified';

const KNOWN_FAILURE_RESPONSIBILITIES_SQL = sql.join(
  KNOWN_CLOUD_AGENT_FAILURE_RESPONSIBILITIES.map(responsibility => sql.raw(`'${responsibility}'`)),
  sql`, `
);

/** Coalesces a nullable failure column to its canonical null fallback. */
export function coalesceCloudAgentFailureDefaultSql<TReturn extends string = string>(
  column: SQLWrapper,
  nullDefault: CloudAgentFailureNullDefault
): SQL<TReturn> {
  return sql<TReturn>`coalesce(${column}, ${sql.raw(`'${nullDefault}'`)})`;
}

/** Matches either an explicit failure value or its null-column fallback. */
export function eqOrCloudAgentFailureDefaultSql(
  column: SQLWrapper,
  value: string,
  nullDefault: string
): SQL {
  return value === nullDefault
    ? sql`(${column} = ${value} or ${column} is null)`
    : sql`${column} = ${value}`;
}

/** Matches rows whose responsibility is null or outside the known taxonomy. */
export function unknownCloudAgentFailureResponsibilitySql(column: SQLWrapper): SQL {
  return sql`(${column} is null or ${column} not in (${KNOWN_FAILURE_RESPONSIBILITIES_SQL}))`;
}

/** Normalizes any unexpected responsibility value into the `unknown` bucket. */
export function normalizedCloudAgentFailureResponsibilitySql(
  column: SQLWrapper
): SQL<CloudAgentFailureResponsibility> {
  return sql<CloudAgentFailureResponsibility>`case when ${unknownCloudAgentFailureResponsibilitySql(column)} then 'unknown' else ${column} end`;
}

/** Matches a responsibility after normalizing unexpected values to `unknown`. */
export function eqNormalizedCloudAgentFailureResponsibilitySql(
  column: SQLWrapper,
  value: CloudAgentFailureResponsibility
): SQL {
  return value === 'unknown'
    ? unknownCloudAgentFailureResponsibilitySql(column)
    : sql`${column} = ${value}`;
}
