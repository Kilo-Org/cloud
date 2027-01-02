import { causeChain, errorClassName, sqlStateFromError } from '../shared/error-shape.js';

export function errorDetails(error: unknown): { errorName: string; sqlState?: string } {
  let errorName: string | undefined;
  let sqlState: string | undefined;
  for (const current of causeChain(error)) {
    if (errorName === undefined) {
      errorName = errorClassName(current);
    }
    if (sqlState === undefined) {
      sqlState = sqlStateFromError(current);
    }
  }
  const resolvedName = errorName ?? 'Error';
  return sqlState ? { errorName: resolvedName, sqlState } : { errorName: resolvedName };
}
