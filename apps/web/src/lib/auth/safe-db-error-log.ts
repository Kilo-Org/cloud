import { getPostgresErrorCode } from '@/lib/db-errors';

/** Never retain a query, bound values, or text supplied by an error. */
export function safeDbErrorLog(error: unknown): { errorName: string; code: string | null } {
  const name = error instanceof Error ? error.name : undefined;
  return {
    errorName:
      name === 'DrizzleQueryError' || name === 'DatabaseError' || name === 'PostgresError'
        ? name
        : error instanceof Error
          ? 'Error'
          : 'UnknownError',
    code: getPostgresErrorCode(error),
  };
}
