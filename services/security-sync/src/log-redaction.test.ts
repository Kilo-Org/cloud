import { describe, expect, it } from 'vitest';
import { errorClass, redactedRepoRef } from './log-redaction.js';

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
});
