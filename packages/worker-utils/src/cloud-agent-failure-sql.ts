import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import {
  CLOUD_AGENT_FAILURE_RESPONSIBILITIES,
  type CloudAgentFailureResponsibility,
} from '@kilocode/app-shared/cloud-agent';

export const KNOWN_CLOUD_AGENT_FAILURE_RESPONSIBILITIES =
  CLOUD_AGENT_FAILURE_RESPONSIBILITIES.filter(responsibility => responsibility !== 'unknown');

export function sqlStringList(values: readonly string[]): SQL {
  return sql.raw(values.map(value => `'${value.replaceAll("'", "''")}'`).join(', '));
}

const KNOWN_FAILURE_RESPONSIBILITIES_SQL = sqlStringList(
  KNOWN_CLOUD_AGENT_FAILURE_RESPONSIBILITIES
);

export function coalesceNullDefaultSql<TReturn extends string>(
  column: SQLWrapper,
  nullDefault: string
): SQL<TReturn> {
  return sql<TReturn>`coalesce(${column}, ${sql.raw(`'${nullDefault.replaceAll("'", "''")}'`)})`;
}

export function eqOrNullDefaultSql(column: SQLWrapper, value: string, nullDefault: string): SQL {
  return value === nullDefault
    ? sql`(${column} = ${value} or ${column} is null)`
    : sql`${column} = ${value}`;
}

export function unknownFailureResponsibilitySql(column: SQLWrapper): SQL {
  return sql`(${column} is null or ${column} not in (${KNOWN_FAILURE_RESPONSIBILITIES_SQL}))`;
}

export function normalizedFailureResponsibilitySql(
  column: SQLWrapper
): SQL<CloudAgentFailureResponsibility> {
  return sql<CloudAgentFailureResponsibility>`case when ${unknownFailureResponsibilitySql(column)} then 'unknown' else ${column} end`;
}

export function eqNormalizedFailureResponsibilitySql(
  column: SQLWrapper,
  value: CloudAgentFailureResponsibility
): SQL {
  return value === 'unknown' ? unknownFailureResponsibilitySql(column) : sql`${column} = ${value}`;
}
