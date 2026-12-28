import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

import { user_push_tokens } from './schema';

/** Registration version as PostgreSQL full-precision epoch text. */
export function registrationVersionSql(column: SQLWrapper): SQL<string> {
  return sql`extract(epoch from ${column})::text`;
}

/** Matches a registration whose version still equals the observed one. */
export function registrationVersionMatchesSql(column: SQLWrapper, version: string): SQL {
  return sql`${registrationVersionSql(column)} = ${version}`;
}

export const pushRegistrationVersionSql = registrationVersionSql(user_push_tokens.updated_at);

export function pushRegistrationVersionMatchesSql(version: string): SQL {
  return registrationVersionMatchesSql(user_push_tokens.updated_at, version);
}
