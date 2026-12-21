import { sql, type SQL } from 'drizzle-orm';

import { user_push_tokens } from './schema';

/**
 * The registration version returned to push clients and later compared during
 * unregistration and stale-token cleanup: `updated_at` as epoch text at
 * PostgreSQL's full (microsecond) precision.
 */
export const pushRegistrationVersionSql = sql<string>`extract(epoch from ${user_push_tokens.updated_at})::text`;

/**
 * Matches a push registration whose version still equals the observed one, so
 * a cleanup never deletes a newer registration of the same token.
 */
export function pushRegistrationVersionMatchesSql(version: string): SQL {
  return sql`${pushRegistrationVersionSql} = ${version}`;
}
