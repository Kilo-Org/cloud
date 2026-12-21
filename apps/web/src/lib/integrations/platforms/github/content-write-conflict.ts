/**
 * Raised when GitHub refuses a root file write because the blob SHA sent with
 * the request did not match the branch's current file. Callers treat this as a
 * concurrent-edit conflict and never retry with a freshly read SHA.
 */
export class GitHubContentWriteConflictError extends Error {
  constructor(cause?: unknown) {
    super('GitHub rejected the file update because the blob SHA did not match.', { cause });
    this.name = 'GitHubContentWriteConflictError';
  }
}
