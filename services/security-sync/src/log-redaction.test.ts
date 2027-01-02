import { describe, expect, it } from 'vitest';
import { errorClass, GitHubApiError, redactedRepoRef } from './log-redaction.js';

describe('security sync log redaction', () => {
  it('derives a stable opaque reference that never contains the repository name', () => {
    const ref = redactedRepoRef('Acme/Private-Widgets');

    expect(ref).toBe(redactedRepoRef('acme/private-widgets'));
    expect(ref).toMatch(/^sha256:[0-9a-f]{12}$/);
    expect(ref).not.toContain('acme');
    expect(ref).not.toContain('private');
  });

  it('takes a validated SQLSTATE from a wrapped Drizzle cause, never from the message', () => {
    const wrapped = Object.assign(new Error('Failed query: select ... private/repo'), {
      name: 'DrizzleQueryError',
      cause: Object.assign(new Error('duplicate key private/repo'), { code: '23505' }),
    });
    expect(errorClass(wrapped)).toEqual({
      error_class: 'DrizzleQueryError',
      sql_state: '23505',
    });
    expect(JSON.stringify(errorClass(wrapped))).not.toContain('private');

    const invalid = Object.assign(new Error('wrapped'), { cause: { code: 'nope' } });
    expect(errorClass(invalid)).toEqual({ error_class: 'Error' });
  });

  it('emits only the HTTP status and allowlisted operation for a GitHub API error', () => {
    expect(errorClass(new GitHubApiError(403, 'fetch_dependabot_alerts', 42))).toEqual({
      error_class: 'GitHubApiError',
      httpStatus: 403,
      operation: 'fetch_dependabot_alerts',
    });
    expect(errorClass(new GitHubApiError(999, 'fetch_dependabot_alerts', 42))).toEqual({
      error_class: 'GitHubApiError',
    });
  });

  it('keeps allowlisted typed error codes and reasons without exposing messages', () => {
    const conflict = Object.assign(new Error('raw private/acme/widgets details'), {
      name: 'FindingRenameConflictError',
      error_code: 'FINDING_RENAME_CONFLICT',
      reason: 'legacy_finding_conflict',
    });
    expect(errorClass(conflict)).toEqual({
      error_class: 'FindingRenameConflictError',
      error_code: 'FINDING_RENAME_CONFLICT',
      reason: 'legacy_finding_conflict',
    });
    expect(JSON.stringify(errorClass(conflict))).not.toContain('private');

    const unknown = Object.assign(new Error('raw private/acme/widgets details'), {
      error_code: 'PRIVATE_CUSTOM_CODE',
      reason: 'customer@example.com',
    });
    expect(errorClass(unknown)).toEqual({ error_class: 'Error' });
  });
});
