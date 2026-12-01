const SAFE_ERROR_CLASSES = [
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'AbortError',
  'TimeoutError',
  'DrizzleQueryError',
  'DatabaseError',
] as const;

export type ErrorClass = (typeof SAFE_ERROR_CLASSES)[number] | 'Error' | 'non_error';

/**
 * A fixed label for a caught value that is safe to log or rethrow. The message,
 * stack and cause are left out: a database or RPC error can quote stored session
 * and user identifiers or other request data.
 */
export function errorClass(error: unknown): ErrorClass {
  if (!(error instanceof Error)) return 'non_error';
  const name = error.name;
  const safeClass = SAFE_ERROR_CLASSES.find(safeName => safeName === name);
  if (safeClass !== undefined) return safeClass;

  const constructorName = error.constructor?.name;
  return SAFE_ERROR_CLASSES.find(safeName => safeName === constructorName) ?? 'Error';
}
