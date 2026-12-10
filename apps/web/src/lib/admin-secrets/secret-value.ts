/**
 * Leading/trailing whitespace handling for secret values typed or pasted on
 * `/admin/secrets`. Copy/paste routinely adds a trailing newline; the default
 * is to trim edge whitespace on submit, with an explicit opt-out for values
 * where the exact whitespace matters. Internal whitespace (for example the
 * newlines inside a PEM block) is never touched.
 */

/** True when the value has leading or trailing whitespace (spaces, tabs, newlines). */
export function hasEdgeWhitespace(value: string): boolean {
  return value !== value.trim();
}

/** The value to submit: trimmed unless the user opted in to keeping edge whitespace. */
export function resolveSecretValueForSubmit(value: string, keepExactWhitespace: boolean): string {
  return keepExactWhitespace ? value : value.trim();
}

/** True when the value is empty or only whitespace, so it can never be a real secret. */
export function isWhitespaceOnlySecret(value: string): boolean {
  return value.trim().length === 0;
}
