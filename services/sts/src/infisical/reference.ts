/**
 * The Infisical secret-reference delimiter. Any value containing it anywhere is treated as a
 * reference candidate across STS, never a literal.
 */
export const SECRET_REFERENCE_PREFIX = '${';

/** Whether `value` contains Infisical reference syntax. */
export function hasSecretReferenceSyntax(value: string): boolean {
  return value.includes(SECRET_REFERENCE_PREFIX);
}
