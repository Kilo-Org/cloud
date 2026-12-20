import { sql, type AnyColumn, type SQL } from 'drizzle-orm';

/** Masks an active account during a prepared hold; a hold on a blocked account stays terminal. */
export function accountPreparedHoldSql(input: { id: SQL | AnyColumn; status: SQL | AnyColumn }) {
  return sql<boolean>`(${input.status} = 'blocked' AND EXISTS (
  SELECT 1 FROM uts.authority_holds AS h
  WHERE h.subject = ${input.id}
    AND h.state = 'prepared'
    AND h.saved_status = 'active'
))`;
}
