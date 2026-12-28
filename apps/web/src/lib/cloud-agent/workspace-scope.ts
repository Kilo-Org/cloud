export type WorkspaceScope = { userId: string; organizationId: string | null };

/** PostgreSQL rejects NUL and lone UTF-16 surrogates in text parameters. */
export function isBindableSessionValue(value: string): boolean {
  return value.isWellFormed() && !value.includes('\0');
}
