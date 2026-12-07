import { createHash } from 'node:crypto';

/**
 * Opaque, stable reference for one repository in Worker logs. Worker logs persist for 95 days in
 * Axiom, so a customer's private `owner/repo` name must never appear there. The hash prefix keeps
 * every line for one repository correlated; repository and installation IDs stay available on the
 * lines that already carry them.
 */
export function redactedRepoRef(repoFullName: string): string {
  const digest = createHash('sha256').update(repoFullName.trim().toLowerCase()).digest('hex');
  return `sha256:${digest.slice(0, 12)}`;
}

/**
 * Allowlisted error identity for logs. Driver messages can embed bound parameters (repository
 * names, arrays), so emit only the class name and a SQLSTATE-shaped code.
 */
export function errorClass(error: unknown): { error_class: string; sql_state?: string } {
  if (!(error instanceof Error)) return { error_class: 'UnknownError' };
  const error_class = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(error.name) ? error.name : 'Error';
  // Drizzle wraps the driver error: its outer error has no SQLSTATE and a message that can
  // contain bound parameters. Only a validated code from the error or its cause is emitted.
  const cause = (error as { cause?: unknown }).cause;
  const causeCode =
    typeof cause === 'object' && cause !== null ? (cause as { code?: unknown }).code : undefined;
  const code = (error as { code?: unknown }).code ?? causeCode;
  const sql_state = typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
  return sql_state === undefined ? { error_class } : { error_class, sql_state };
}
