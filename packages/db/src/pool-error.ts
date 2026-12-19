/**
 * Safe description of a `pg` pool error for logs. A connection error's `message` can
 * carry the connection string or bound values, so only the sanitized error name and,
 * when present, the PostgreSQL SQLSTATE `code` are logged.
 */
export type PoolErrorFields = {
  error_name: string;
  sqlstate?: string;
};

const SAFE_NAME = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
const SAFE_CODE = /^[A-Z0-9_]{1,32}$/;

export function poolErrorFields(error: unknown): PoolErrorFields {
  const rawName: unknown = error instanceof Error ? error.name : undefined;
  const name =
    typeof rawName === 'string' && SAFE_NAME.test(rawName)
      ? rawName
      : error instanceof Error
        ? 'Error'
        : 'NonErrorThrow';
  const rawCode =
    typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  const sqlstate = typeof rawCode === 'string' && SAFE_CODE.test(rawCode) ? rawCode : undefined;
  return { error_name: name, ...(sqlstate === undefined ? {} : { sqlstate }) };
}

/** Logs a safe structured warning for an idle-client error on the pool `kind`. */
export function logPoolError(kind: string, error: unknown): void {
  console.warn(`Unexpected error on idle database client (${kind})`, poolErrorFields(error));
}
