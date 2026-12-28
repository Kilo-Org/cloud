/**
 * The restored grant predates `session-ingest:sessions.diff`. Retrying cannot fix it: the user
 * must authorize again so the issuer mints a grant that includes the scope.
 */
export class SessionDiffReauthorizationRequiredError extends Error {
  constructor() {
    super('Session diff read requires a new authorization');
    this.name = 'SessionDiffReauthorizationRequiredError';
  }
}
