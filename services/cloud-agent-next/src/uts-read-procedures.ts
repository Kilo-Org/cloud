/**
 * The session read procedures the middleware admits under `sessions.read` for a forwarded UTS
 * grant. Both the HTTP middleware path guard and the tRPC router guard derive from this list.
 */
export const KILO_API_READ_PROCEDURE_NAMES = [
  'getSession',
  'getPreparationAttempts',
  'getSandboxStatus',
  'getWorktreeChanges',
  'getWorktreeFile',
  'listPreviewServices',
  'getWorkspaceSnapshotRecovery',
  'listWorkspaceArtifacts',
  'getWorkspaceArtifactDownloadUrl',
] as const;

export type KiloApiReadProcedure = (typeof KILO_API_READ_PROCEDURE_NAMES)[number];

export const KILO_API_READ_PROCEDURES: ReadonlySet<string> = new Set(KILO_API_READ_PROCEDURE_NAMES);

export const KILO_API_READ_PATHS: ReadonlySet<string> = new Set(
  KILO_API_READ_PROCEDURE_NAMES.map(procedure => `/trpc/${procedure}`)
);
