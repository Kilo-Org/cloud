const BUILT_IN_ERROR_CLASSES = [
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'AbortError',
  'TimeoutError',
] as const;

export type ErrorClass = (typeof BUILT_IN_ERROR_CLASSES)[number] | 'Error' | 'non_error';

/**
 * A fixed label for a caught value that is safe to log or rethrow. The message,
 * stack and cause are left out: a database or RPC error can quote stored session
 * and user identifiers or other request data.
 */
export function errorClass(error: unknown): ErrorClass {
  if (!(error instanceof Error)) return 'non_error';
  return BUILT_IN_ERROR_CLASSES.find(name => name === error.name) ?? 'Error';
}
