/**
 * Error names known to come from the runtime, the platform and this Worker's secret readers.
 * Any other name is replaced: a caught error can carry request data in an invented name.
 */
const SAFE_ERROR_CLASSES = [
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'AbortError',
  'TimeoutError',
  'SecretNotConfiguredError',
  'SecretUnavailableError',
] as const;

/** A fixed label for a caught value; a message, stack or name can quote request data. */
export function safeErrorClass(error: unknown, nonErrorLabel = 'Error'): string {
  if (!(error instanceof Error || error instanceof DOMException)) return nonErrorLabel;
  return SAFE_ERROR_CLASSES.find(className => className === error.name) ?? 'Error';
}
